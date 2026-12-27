// Safe move of a session's main conversation (`MainLine`, target §9): one serialized operation per session worker.
// The worker's Durable `MainDoc` owns `main`, and the server follows via `OwnAgent.report`. Every move is ONE Durable
// commit: re-check preconditions, copy `from`'s model/thinking/compaction onto `to`, transfer queued inputs with
// optional `first` and start `to`'s run (`transferInbox`), carry unheard chat, write `MainDoc` and `MainMoveDoneDoc`.
// Afterwards, stop only the recorded `leaving` run (or let the `afterTools` net terminate a tool's own run).

import {
	awaitWithContext,
	type Context,
	type Ctx,
	contribute,
	epochNow,
	epochPlus,
	type FacetHost,
	forbidden,
	invalid,
	type PiRoamPrincipal,
	type RegistryValue,
	reportError,
	type SessionId,
	until,
	untilAborted,
	withAbortSignal,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import {
	type ConversationKey,
	conversationId,
	conversationKey,
	type DrawnEntry,
	type ExpandedMention,
	type InputAuthor,
	inputDraft,
} from "@earendil-works/pi-roam/v1/harness";
import {
	AgentDoc,
	configure,
	defineDocFamily,
	defineExtension,
	defineTask,
	type EntryId,
	GenerationTask,
	hook,
	hookTask,
	type InputSubmissionDraft,
	LiveDoc,
	type TaskId,
	type Tx,
	WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import {
	HarnessPlugins,
	type LeftRun,
	type LeftRunKey,
	MainDoc,
	type MainState,
	type OpenHarness,
	RESERVED_ENTRY_KINDS,
	runKeyOf,
	SessionHarness,
	SessionSettings,
	sameLeftRun,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { Expansion } from "@earendil-works/pi-roam/v1/worker/mentions";
import { authorOf, said } from "./agent-conversation.ts";
import { chatDigest, primeChat, transferChatInTx } from "./chat.ts";
import { AgentConversation, type SendPart } from "./contract.ts";
import { sessionsPlugin } from "./plugin.ts";
import { StopsDoc } from "./stop.ts";

/** Where a move takes the session's main conversation. */
export type MoveTarget =
	| { readonly kind: "existing"; readonly conversation: ConversationKey }
	| { readonly kind: "fork"; readonly conversation: ConversationKey; readonly at: EntryId }
	| { readonly kind: "fresh" };

/** Optional first input placed on the destination line once it becomes main (before any moved queued inputs). */
export type MoveInput =
	| { readonly kind: "person"; readonly parts: readonly SendPart[]; readonly requestId?: string }
	| {
			readonly kind: "input";
			readonly text: string;
			readonly author: InputAuthor;
			readonly entry?: DrawnEntry;
			readonly requestId?: string;
	  };

/** How a move handles an active run on the line being left. */
export type MoveRunningPolicy =
	| { readonly kind: "refuse" }
	| { readonly kind: "stop" }
	| { readonly kind: "terminate"; readonly taskId: TaskId };

/** Request to move the session's main conversation. */
export type MoveMainRequest = {
	readonly requestId: string;
	readonly to: MoveTarget;
	readonly input?: MoveInput;
	readonly onRunning: MoveRunningPolicy;
	readonly from?: ConversationKey;
	readonly follow?: true;
};

/** Distinguishable refusal reasons returned by `MainMover.move`. */
export type MoveRefusalReason = "working" | "main_changed" | "not_alone" | "not_running" | "invalid_target" | "ended";

/** Outcome of `MainMover.move`. */
export type MoveMainResult =
	| {
			readonly kind: "moved";
			readonly conversation: ConversationKey;
			readonly from: ConversationKey;
			readonly replayed: boolean;
	  }
	| { readonly kind: "refused"; readonly reason: MoveRefusalReason; readonly main: ConversationKey };

/** One safe move of the session's main conversation (served via `MainLine`). */
export type MainMover = { move(request: MoveMainRequest, ctx: Ctx<PiRoamPrincipal>): Promise<MoveMainResult> };

/** The session worker's single serialized main-line mover. */
export const MainLine = sessionsPlugin.registry<MainMover, MainMover | undefined>("main-line", { version: 1 });

/** Bound for mention expansion on a person's `MoveInput` (matches `OpenHarness.submit`). */
const EXPAND_MS = 10_000;

/** Per-`requestId` completion record so `MainDoc` stays bounded while repeating any move returns the same line. */
const MainMoveDoneDoc = defineDocFamily<
	{ readonly from: ConversationKey; readonly to: ConversationKey },
	{ readonly from: ConversationKey; readonly to: ConversationKey }
>({
	kind: sessionsPlugin.id("main-move-done"),
	version: 1,
	family: true,
	scope: "session",
	initial: (seed) => ({ from: seed.from, to: seed.to }),
	checkpointWhen: () => true,
});

/** `afterTools` hook task that terminates a run left behind by a self-transition even if the tool threw. */
const TerminateLeftRun = defineTask<
	{ readonly conversation: ConversationKey; readonly run: LeftRunKey },
	{ readonly phase: "end" },
	{ readonly terminate: true }
>({
	name: sessionsPlugin.id("terminate-left-run"),
	version: 1,
	initial: () => ({ phase: "end" }),
	phases: {
		end: (_task, runtime, ctx) =>
			runtime.commit(
				() => ({ status: "terminal", outcome: { status: "completed", result: { terminate: true } } }),
				ctx,
			),
	},
	abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
});

type PreparedInput = { readonly draft: InputSubmissionDraft; readonly chatUpTo: number };

/** Serves `MainLine` and its `afterTools` termination safety net on `host`. */
export function serveMainLine(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(MainLine, { compose: (table) => table[0]?.value });
	contribute(host, sessionsPlugin.id("main-line"), (self) => {
		const runtime = self.registry(WorkerRuntime);
		const harnesses = self.registry(SessionHarness);
		const settings = self.registry(SessionSettings);
		const queue = moveQueue();
		let facetCtx: Context | undefined;
		let facetRetired = false;
		const liveReady = Promise.withResolvers<Context>();

		// Never borrow a foreign caller's context once the mover's facet has retired.
		const requireFacet = (): Context => {
			facetCtx?.abortSignal?.throwIfAborted();
			if (facetRetired || facetCtx === undefined) {
				throw new DOMException("sessions: main-line mover retired", "AbortError");
			}
			return facetCtx;
		};
		const preCommitCtx = (callerCtx: Context, ownCtx: Context): Context => {
			const signals = [callerCtx.abortSignal, ownCtx.abortSignal].filter((s): s is AbortSignal => s !== undefined);
			if (signals.length === 0) return callerCtx;
			return withAbortSignal(signals.length === 1 ? signals[0]! : AbortSignal.any(signals), callerCtx);
		};

		// Safety net for Guarantee 6: zero storage reads on never-moved sessions.
		self.contribute(HarnessPlugins, [
			defineExtension({
				name: sessionsPlugin.id("main-move-net"),
				tasks: [TerminateLeftRun],
				hooks: [
					hook(GenerationTask, {
						afterTools: async (_assistant, _results, api, ctx) => {
							const open = harnesses.value;
							if (open === undefined || !open.hasMainDoc()) return undefined;
							const main = await api.snapshot(MainDoc, ctx);
							if (main === undefined || main.main === null || main.leaving.length === 0) return undefined;
							const live = await api.snapshot(LiveDoc, api.conversationId, ctx);
							if (live?.run === undefined) return undefined;
							const key = conversationKey(api.conversationId);
							const match = main.leaving.find((e) => e.conversation === key && sameLeftRun(e.run, live.run!));
							return match === undefined
								? undefined
								: { tasks: [hookTask(TerminateLeftRun, { conversation: match.conversation, run: match.run })] };
						},
					}),
				],
			}),
		]);

		// On startup or reload of either plugin, finish stopping any `leaving` runs persisted in `MainDoc`.
		const recoverFor = (open: OpenHarness | undefined, ctx: Context): void => {
			if (open === undefined || open.closing || !open.hasMainDoc()) return;
			void queue
				.run(ctx, async () => {
					if (open.closing || harnesses.value !== open) return;
					await open.ready(ctx);
					if (open.closing || harnesses.value !== open) return;
					const main = await open.durable.snapshot(MainDoc, ctx);
					if (main === undefined || main.main === null || main.leaving.length === 0) return;
					for (const left of main.leaving) if (left.mode === "stop") await stopLeftRun(open, left, ctx);
					await open.durable.commit(async (tx) => pruneStaleLeaving(tx, await tx.doc(MainDoc)), ctx);
				})
				.catch((error: unknown) => {
					if (ctx.abortSignal?.aborted !== true) reportError("sessions: main-line recovery", error, ctx);
				});
		};

		self.onLive(async (ctx) => {
			facetCtx = ctx;
			liveReady.resolve(ctx);
			const watch = await harnesses.watch(ctx);
			try {
				recoverFor(harnesses.value, ctx);
				watch.start(async () => recoverFor(harnesses.value, ctx));
				await untilAborted(ctx);
			} finally {
				facetRetired = true;
				await watch.stop();
			}
		});

		const endedRefusal = (open: OpenHarness): MoveMainResult => ({
			kind: "refused",
			reason: "ended",
			main:
				open.localMain.value ?? (settings.value?.known === true ? settings.value.main : ("1" as ConversationKey)),
		});

		const isEnded = (open: OpenHarness): boolean => open.closing || settings.value?.ended === true;

		self.contribute(MainLine, {
			move: async (request, ctx) => {
				if (facetRetired) requireFacet();
				const ownCtx = facetCtx ?? (await awaitWithContext(liveReady.promise, ctx));
				const workCtx = preCommitCtx(ctx, ownCtx);
				return queue.enqueue(workCtx, ownCtx, async (handoff) => {
					requireFacet();
					const open = (await until(harnesses, (v) => v !== undefined, workCtx))!;
					if (isEnded(open)) return endedRefusal(open);

					// Idempotency check before creating any fork or fresh line.
					const done = await open.durable.snapshot(MainMoveDoneDoc, request.requestId, workCtx);
					if (done !== undefined) return { kind: "moved", conversation: done.to, from: done.from, replayed: true };

					await open.ready(workCtx);
					workCtx.abortSignal?.throwIfAborted();
					if (isEnded(open)) return endedRefusal(open);

					const from = await open.main(workCtx);
					if (request.from !== undefined && request.from !== from) {
						return { kind: "refused", reason: "main_changed", main: from };
					}
					if (request.onRunning.kind !== "stop") {
						const reason = checkRunningLive(
							await open.durable.snapshot(LiveDoc, conversationId(from), workCtx),
							request.onRunning,
						);
						if (reason !== undefined) return { kind: "refused", reason, main: from };
					}

					const prepared =
						request.input === undefined
							? undefined
							: await prepareInput(open, runtime.value.session, from, request, ctx);
					workCtx.abortSignal?.throwIfAborted();
					requireFacet();

					// Step 1 ("Before"): validate or create the destination line (idle, empty, copying `from`'s agent).
					const preparedTarget = await prepareTarget(open, from, request, workCtx);
					if (preparedTarget.kind !== "target") return preparedTarget;
					const toKey = preparedTarget.key;

					await primeChat(open, conversationId(from), workCtx);
					workCtx.abortSignal?.throwIfAborted();
					const commitCtx = requireFacet();

					// Steps 2 & 3: commit + post-commit stop keep the queue slot until settled even if caller cancels.
					return handoff(async () => {
						const committed = await commitMove(open, settings, from, toKey, request, prepared, commitCtx);
						if (committed.kind !== "moved") return committed;
						open.durable.resume();
						if (committed.stop !== undefined) await stopLeftRun(open, committed.stop, commitCtx);
						return { kind: "moved", conversation: committed.conversation, from: committed.from, replayed: false };
					});
				});
			},
		});
	});
}

/** Validates an existing target or creates the fork/fresh line (copying `from`'s agent). */
async function prepareTarget(
	open: OpenHarness,
	from: ConversationKey,
	request: MoveMainRequest,
	ctx: Context,
): Promise<{ readonly kind: "target"; readonly key: ConversationKey } | MoveMainResult> {
	if (request.to.kind === "existing") {
		const targetKey = request.to.conversation;
		const record = await open.durable.commit((tx) => tx.conversation(conversationId(targetKey)), ctx);
		if (record === undefined || record.owner !== undefined) {
			return { kind: "refused", reason: "invalid_target", main: from };
		}
		if (targetKey === from) {
			return request.input !== undefined
				? { kind: "refused", reason: "invalid_target", main: from }
				: { kind: "moved", conversation: from, from, replayed: false };
		}
		return { kind: "target", key: targetKey };
	}
	const snap = await open.durable.snapshot(AgentDoc, conversationId(from), ctx);
	const agent = {
		model: snap?.model ?? null,
		thinkingLevel: snap?.thinkingLevel ?? null,
		compaction: snap?.compaction ?? null,
	};
	if (request.to.kind === "fresh") {
		const created = await open.durable.createConversation({ ownership: { kind: "ownerless" }, agent }, ctx);
		return { kind: "target", key: conversationKey(created.id) };
	}
	const sourceId = conversationId(request.to.conversation);
	const source = await open.durable.conversation(sourceId, ctx);
	const sourceRec =
		source === undefined ? undefined : await open.durable.commit((tx) => tx.conversation(sourceId), ctx);
	if (source === undefined || sourceRec?.owner !== undefined) {
		return { kind: "refused", reason: "invalid_target", main: from };
	}
	const found = (await source.entries({ minEntryId: request.to.at, maxEntryId: request.to.at }, 1, undefined, ctx))
		.items[0];
	if (found === undefined) return { kind: "refused", reason: "invalid_target", main: from };
	const forked = await source.fork(request.to.at, { ownership: { kind: "ownerless" }, agent }, ctx);
	return { kind: "target", key: conversationKey(forked.id) };
}

/** Single atomic Durable commit: preconditions, agent copy, `transferInbox`, chat transfer, `MainDoc`, and `MainMoveDoneDoc`. */
async function commitMove(
	open: OpenHarness,
	settings: RegistryValue<SessionSettings | undefined | null>,
	preparedFrom: ConversationKey,
	to: ConversationKey,
	request: MoveMainRequest,
	prepared: PreparedInput | undefined,
	ctx: Context,
): Promise<
	| {
			readonly kind: "moved";
			readonly conversation: ConversationKey;
			readonly from: ConversationKey;
			readonly stop?: LeftRun;
	  }
	| { readonly kind: "refused"; readonly reason: MoveRefusalReason; readonly main: ConversationKey }
> {
	const toId = conversationId(to);
	return open.durable.commit(async (tx) => {
		// Table read before any table write: verify destination exists and is ownerless.
		const targetRecord = await tx.conversation(toId);
		const rawMain = open.hasMainDoc() ? await tx.doc(MainDoc) : undefined;
		const liveSettings = settings.value;
		const currentMain = rawMain?.main ?? (liveSettings?.known === true ? liveSettings.main : preparedFrom);
		if (open.closing || liveSettings?.ended === true) {
			return { kind: "refused", reason: "ended", main: currentMain };
		}
		// Never commit from a different line than the one input and chat were prepared on (even if `request.from` was omitted).
		if (currentMain !== preparedFrom) {
			return { kind: "refused", reason: "main_changed", main: currentMain };
		}
		const from = preparedFrom;
		const fromId = conversationId(from);

		if (targetRecord === undefined || targetRecord.owner !== undefined)
			return { kind: "refused", reason: "invalid_target", main: from };
		if (to === from) {
			return request.input !== undefined
				? { kind: "refused", reason: "invalid_target", main: from }
				: { kind: "moved", conversation: from, from };
		}

		const fromLive = await tx.doc(LiveDoc, fromId);
		const runProblem = checkRunningLive(fromLive, request.onRunning);
		if (runProblem !== undefined) return { kind: "refused", reason: runProblem, main: from };

		// Copy `from`'s model, thinking level, and compaction onto `to` (pure doc write) before starting `to`'s run.
		const fromAgent = await tx.doc(AgentDoc, fromId);
		await configure(tx, toId, {
			model: fromAgent.model === undefined ? null : { ...fromAgent.model },
			thinkingLevel: fromAgent.thinkingLevel ?? null,
			compaction: fromAgent.compaction === undefined ? null : { ...fromAgent.compaction },
		});

		await open.durable.transferInbox(
			tx,
			fromId,
			toId,
			prepared === undefined ? undefined : { first: prepared.draft },
		);
		await transferChatInTx(tx, open, fromId, toId, prepared?.chatUpTo ?? 0);

		let leftRun: LeftRun | undefined;
		if (fromLive.run !== undefined && request.onRunning.kind !== "refuse") {
			leftRun = { conversation: from, run: runKeyOf(fromLive.run), mode: request.onRunning.kind };
			if (request.onRunning.kind === "stop") {
				const stops = await tx.doc(StopsDoc, fromId);
				stops.count++;
				stops.run = leftRun.run;
			}
		}

		// Mark `MainDoc` present synchronously before staging it so concurrent commits gate on it under group commit.
		open.markMainDoc();
		const doc = await tx.doc(MainDoc);
		await pruneStaleLeaving(tx, doc);
		doc.main = to;
		if (!doc.past.includes(from)) doc.past.push(from);
		delete doc.follows[to];
		if (request.follow === true) doc.follows[from] = to;
		else delete doc.follows[from];
		if (leftRun !== undefined && !doc.leaving.some((e) => sameEntry(e, leftRun))) doc.leaving.push(leftRun);

		await tx.doc(MainMoveDoneDoc, request.requestId, { from, to });
		return { kind: "moved", conversation: to, from, ...(leftRun?.mode === "stop" ? { stop: leftRun } : {}) };
	}, ctx);
}

/** Stops ONLY the exact run `left` on `left.conversation`, never a later run started there. */
async function stopLeftRun(open: OpenHarness, left: LeftRun, ctx: Context): Promise<void> {
	const id = conversationId(left.conversation);
	for (;;) {
		if (open.closing) return;
		const live = await open.durable.snapshot(LiveDoc, id, ctx);
		if (live?.run === undefined || !sameLeftRun(left.run, live.run)) break;
		const taskId = live.run.taskId;
		if ((await open.durable.abortTask(taskId, ctx)) === "marked") await open.durable.waitForTask(taskId, ctx);
	}
	if (open.closing) return;
	await open.durable.commit(async (tx) => {
		const doc = await tx.doc(MainDoc);
		const at = doc.leaving.findIndex((e) => sameEntry(e, left));
		if (at >= 0) doc.leaving.splice(at, 1);
	}, ctx);
}

/** Checks `onRunning` policy against a `LiveDoc` value (`undefined`: idle). */
function checkRunningLive(
	live: { readonly run?: unknown; readonly tools?: readonly { readonly taskId?: TaskId }[] } | undefined,
	policy: MoveRunningPolicy,
): MoveRefusalReason | undefined {
	if (policy.kind === "refuse") return live?.run === undefined ? undefined : "working";
	if (policy.kind === "stop") return undefined;
	if (live?.run === undefined) return "not_running";
	const tools = live.tools ?? [];
	return tools.length === 1 && tools[0]?.taskId === policy.taskId ? undefined : "not_alone";
}

/** Validates and prepares `request.input` (ticks, mention expansion, image fitting, and unheard chat digest). */
async function prepareInput(
	open: OpenHarness,
	session: SessionId,
	from: ConversationKey,
	request: MoveMainRequest,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<PreparedInput> {
	const input = request.input!;
	if (input.kind === "input") {
		if (input.entry !== undefined && RESERVED_ENTRY_KINDS.has(input.entry.kind)) {
			throw invalid("args", `sessions: ${input.entry.kind} is an entry kind the transcript draws itself`);
		}
		const draft = inputDraft(input.author, input.text, [], input.entry);
		return {
			draft: { ...draft, requestId: input.requestId ?? `move:${request.requestId}`, whenBusy: "steer" },
			chatUpTo: 0,
		};
	}

	const author = authorOf(ctx.principal);
	const feed = await ctx.get(AgentConversation, { session, conversation: from });
	if ((request.onRunning.kind === "stop" ? withTicks(feed, "send", "stop") : withTicks(feed, "send")) === undefined) {
		throw forbidden("sessions: sending here takes Send (and Stop when stopping a run)");
	}
	const { text, mentions } = said(input.parts);
	const deadline = epochPlus(epochNow(), EXPAND_MS);
	const expanded =
		mentions.length === 0 && !text.startsWith("/")
			? { text, mentions: [] as readonly ExpandedMention[] }
			: await (await ctx.get(Expansion, {})).expand({ conversation: from, text, mentions, deadline }, ctx);
	const fitted = await open.fitMentions(from, expanded.mentions, ctx);
	const fromConv = await open.durable.conversation(conversationId(from), ctx);
	const chat = fromConv === undefined ? undefined : await chatDigest(open, fromConv, ctx);
	const draft = inputDraft(author, expanded.text, fitted, undefined, chat?.digest);
	return {
		draft: {
			...draft,
			requestId: `sessions:${author.person}:${input.requestId ?? request.requestId}`,
			whenBusy: "steer",
		},
		chatUpTo: chat?.upTo ?? 0,
	};
}

/** Removes any `leaving` entries whose runs have already finished or been replaced by a different run. */
async function pruneStaleLeaving(tx: Tx, doc: MainState): Promise<void> {
	if (doc.leaving.length === 0) return;
	const kept: LeftRun[] = [];
	for (const each of doc.leaving) {
		const live = await tx.doc(LiveDoc, conversationId(each.conversation));
		if (live.run !== undefined && sameLeftRun(each.run, live.run)) kept.push(each);
	}
	if (kept.length !== doc.leaving.length) doc.leaving.splice(0, doc.leaving.length, ...kept);
}

function sameEntry(a: LeftRun, b: LeftRun): boolean {
	return a.conversation === b.conversation && a.run.kind === b.run.kind && a.run.id === b.run.id;
}

/** Serialized queue separating caller cancellation from work ownership after `handoff`. */
function moveQueue() {
	let tail: Promise<void> = Promise.resolve();
	const acquire = async (ctx: Context): Promise<() => void> => {
		const prev = tail;
		let release!: () => void;
		const slot = new Promise<void>((resolve) => {
			release = resolve;
		});
		tail = prev.then(() => slot);
		try {
			await awaitWithContext(prev, ctx);
		} catch (error) {
			release();
			throw error;
		}
		return release;
	};
	return {
		enqueue: async <T>(
			ctx: Context,
			ownCtx: Context,
			body: (handoff: (work: () => Promise<T>) => Promise<T>) => Promise<T>,
		): Promise<T> => {
			const release = await acquire(ctx);
			let handedOff = false;
			try {
				ctx.abortSignal?.throwIfAborted();
				return await body((work) => {
					handedOff = true;
					const running = work();
					running.finally(release).catch((error: unknown) => {
						if (ctx.abortSignal?.aborted === true && ownCtx.abortSignal?.aborted !== true) {
							reportError("sessions: a move", error, ctx);
						}
					});
					return awaitWithContext(running, ctx);
				});
			} finally {
				if (!handedOff) release();
			}
		},
		run: async (ctx: Context, work: () => Promise<void>): Promise<void> => {
			const release = await acquire(ctx);
			try {
				await work();
			} finally {
				release();
			}
		},
	};
}
