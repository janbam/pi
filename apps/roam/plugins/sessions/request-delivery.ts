// Cards stay on the original line. Once MainLine moves, settlements, notices and elevation ends follow main;
// subagent deliveries always stay on their own line.

import {
	allow,
	awaitWithContext,
	type Context,
	constant,
	deny,
	epochNow,
	type FacetHost,
	type JsonValue,
	type PiRoamPrincipal,
	type SessionRequestDelivery,
	type SessionRequestDeliveryResult,
	until,
} from "@earendil-works/pi-roam/v1";
import { type ConversationKey, conversationId, conversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
	type Conversation,
	type ConversationId,
	type Harness,
	LiveDoc,
	RequestSettled,
	type SubmissionDraft,
	type SubmissionId,
	type SubmissionRecord,
	type TaskId,
	type WatchEnd,
} from "@earendil-works/pi-roam/v1/worker";
import { type OpenHarness, SessionHarness, SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import { RequestDeliveries } from "./own.ts";
import { StopsDoc } from "./stop.ts";

export function serveRequestDeliveries(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(
		RequestDeliveries,
		(_params, _principal, _admitted, self) => {
			const harness = self.registry(SessionHarness);
			const settings = self.registry(SessionSettings);
			return {
				deliver: async (delivery, context) => {
					const open = (await until(harness, (value) => value !== undefined, context))!;
					const known = () => {
						const current = settings.value;
						// Harness readiness can time out before the worker learns which subagents were archived.
						if (current?.known !== true || current.ended)
							throw new Error("sessions: request delivery is waiting for session settings");
						return current;
					};
					const archived = (key: ConversationKey) => known().conversations.get(key)?.archived === true;
					return placeRequestDelivery(open, delivery, archived, context);
				},
				main: async (_args, context) => {
					const current = (await until(
						settings,
						(value) => value?.known === true || value?.ended === true,
						context,
					))!;
					if (current.known !== true) throw new Error("sessions: the session ended");
					return current.main;
				},
			};
		},
		{
			admit: (_params, principal) =>
				constant(principal.kind === "server" ? allow({}) : deny("sessions: the server only delivers requests")),
		},
	);
}

/** Acknowledge the stored transcript entry, including when a previous call placed it and lost its reply. */
export async function placeRequestDelivery(
	open: Pick<OpenHarness, "durable" | "ready" | "closing" | "place">,
	delivery: SessionRequestDelivery,
	archived: (key: ConversationKey) => boolean,
	context: Context,
): Promise<SessionRequestDeliveryResult> {
	context.abortSignal?.throwIfAborted();
	const { durable } = open;
	// The wire schema checks decimal text. Never round an out-of-range key to a different conversation's id.
	const id = conversationId(delivery.conversation as ConversationKey);
	if (!Number.isSafeInteger(id)) return { kind: "gone" };
	// Even display-only writes can resume Durable's scheduler.
	await open.ready(context);
	if (open.closing) throw new Error("sessions: the request's worker is closing");
	if (delivery.kind === "wake") {
		// The wire schema checks decimal text. Never round an out-of-range id to a different task.
		const task = Number(delivery.task);
		if (!Number.isSafeInteger(task)) return { kind: "gone" };
		// A signal starts Durable's scheduling: only now, so the woken call finds the parts back (its gate among them).
		const { status, result } = delivery;
		const value = result === undefined ? { status } : { status, result };
		const sent = await durable.signal(task as TaskId, RequestSettled, delivery.request, value, context);
		// A signal places no entry: "delivered" with none. A task ended meanwhile (the call refused or stopped, its
		// conversation archived) takes nothing: gone.
		return sent === "delivered" || sent === "duplicate" ? { kind: "delivered", entry: "" } : { kind: "gone" };
	}
	const named = await durable.conversation(id, context);
	if (named === undefined) return { kind: "gone" };
	// Keep the legacy `raised:` key distinct from `card:` so retries find the original submission.
	const requestId = delivery.kind === "elevation" ? delivery.id : `${delivery.kind}:${delivery.request}`;
	const namedKey = delivery.conversation as ConversationKey;

	// Cards write on the named line only; work-starting deliveries (and their `run_failed` fallback) route ownerless
	// lines to moved main via `open.place`, while keeping subagent-owned and never-moved lines on the named line.
	const admitAndWait = async (
		draft: SubmissionDraft & { readonly requestId: string },
		movable: boolean,
	): Promise<SubmissionRecord | undefined> => {
		let placed: { readonly submission: SubmissionId; readonly conversation: ConversationId } | undefined;
		if (movable) {
			placed = await open.place(
				{
					conversation: namedKey,
					requestId: draft.requestId,
					toMain: true,
					admit: async (tx, key, target) => {
						if ((await tx.conversation(target.id)) === undefined || archived(key)) return undefined;
						return { submission: await target.admit(tx, draft), conversation: target.id };
					},
					existing: (submission, key) => ({ submission, conversation: conversationId(key) }),
				},
				context,
			);
		} else {
			const submission = await named.commit(async (tx) => {
				const previous = await tx.submissionByRequest(named.id, draft.requestId);
				if (previous !== undefined) return previous.id;
				if ((await tx.conversation(named.id)) === undefined || archived(namedKey)) return undefined;
				return named.admit(tx, draft);
			}, context);
			if (submission !== undefined) placed = { submission, conversation: named.id };
		}
		return placed === undefined
			? undefined
			: waitForPlacement(durable, placed.conversation, placed.submission, archived, context);
	};

	let record: SubmissionRecord | undefined;
	if (delivery.kind === "raised" || delivery.kind === "card") {
		record = await admitAndWait(
			{
				type: "write",
				requestId,
				entry: { kind: "pi.things.request", data: { request: delivery.request, toolCall: delivery.toolCall } },
			},
			false,
		);
	} else {
		const { content, entry } = settlementNotice(delivery);
		record = await admitAndWait(
			{ type: "input", requestId, whenBusy: "steer", onAbort: "keep", content, entry },
			true,
		);
		if (
			record !== undefined &&
			record.entry === undefined &&
			record.status === "unanswered" &&
			record.reason === "run_failed"
		) {
			// The withdraw policy settled the steer before it could place. Leave its text without waking the model.
			record = await admitAndWait(
				{
					type: "write",
					requestId: `${requestId}:passive`,
					entry: { ...entry, model: [{ role: "user", content, timestamp: epochNow() }] },
				},
				true,
			);
		}
	}
	if (record === undefined) return { kind: "gone" };
	const finalId = record.conversationId;
	if (record.entry === undefined) {
		// Archive empties the kept queue too. An aborted queued input never reached the transcript.
		if (record.status === "unanswered" && record.reason === "aborted") return { kind: "gone" };
		if ((await durable.conversation(finalId, context)) === undefined) return { kind: "gone" };
		throw new Error(`sessions: request delivery ${requestId} ended without an entry (${record.reason})`);
	}
	const ancestors = await conversationAncestors(durable, finalId, context);
	return { kind: "delivered", entry: String(record.entry), ...(ancestors.length > 0 && { ancestors }) };
}

/** A settlement's or an elevation's end's input: the text the agent reads, and the entry the transcript draws. */
function settlementNotice(delivery: Extract<SessionRequestDelivery, { kind: "settled" | "notice" | "elevation" }>): {
	readonly content: string;
	readonly entry: { readonly kind: string; readonly data: JsonValue };
} {
	if (delivery.kind === "elevation") {
		const { text, place, why, by } = delivery;
		const data = { kind: "elevation", place, why, ...(by === undefined ? {} : { by }) };
		return { content: text, entry: { kind: "pi.things.elevation-ended", data } };
	}
	const { request, status } = delivery;
	if (delivery.kind === "notice") {
		const data = { request, status };
		return {
			content: `Request status update (JSON): ${JSON.stringify(data)}`,
			entry: { kind: "pi.things.request-status", data },
		};
	}
	const { question } = delivery;
	const answer = status === "resolved" ? delivery.answer : undefined;
	// The model reads what the entry keeps: which question this settles, then what was said to it.
	const data = {
		request,
		status,
		...(question !== undefined && { question }),
		...(answer !== undefined && { answer: { text: answer.text } }),
	};
	return {
		content: `Question status update (JSON): ${JSON.stringify(data)}`,
		entry: { kind: "pi.things.reply", data: { ...data, toolCall: delivery.toolCall } },
	};
}

/** Waits for stored placement, re-acquiring the conversation handle whenever a main-line move re-homes `submission`. */
async function waitForPlacement(
	durable: Harness,
	initialConversationId: ConversationId,
	submission: SubmissionId,
	archived: (key: ConversationKey) => boolean,
	context: Context,
): Promise<SubmissionRecord> {
	let targetId = initialConversationId;
	let changed = Promise.withResolvers<void>();
	let closed: WatchEnd | undefined;
	const observation = durable.observeCommits({
		advance: ({ changes }) => {
			for (const change of changes) {
				if (
					(change.type === "submission" &&
						change.value.id === submission &&
						(change.value.status !== "queued" || change.value.conversationId !== targetId)) ||
					(change.type === "document" &&
						change.kind === "change" &&
						change.conversationId === targetId &&
						change.record.kind === LiveDoc.definition.kind &&
						change.value.run === undefined &&
						change.value.runFailure !== undefined)
				) {
					changed.resolve();
					return;
				}
			}
		},
		end: (end) => {
			closed = end;
			changed.resolve();
		},
	});
	try {
		let conv: Conversation | undefined;
		for (;;) {
			// Immutable destination for this attempt: never admit `continue` through a handle from another line.
			const attemptId = targetId;
			if (conv === undefined || conv.id !== attemptId) {
				conv = await durable.conversation(attemptId, context);
			}
			const handle = conv;
			// Subscribe before reading the submission and failure together. Retry resumes the same queue.
			const updated = changed.promise;
			const outcome = await durable.commit(async (tx) => {
				const current = (await tx.submission(submission))!;
				if (current.status !== "queued") return { kind: "done" as const, record: current };
				if (current.conversationId !== attemptId) {
					return { kind: "rehomed" as const, nextId: current.conversationId };
				}
				const key = conversationKey(attemptId);
				if (current.type !== "input" || archived(key)) return { kind: "wait" as const };
				const { run, runFailure } = await tx.doc(LiveDoc, attemptId);
				if (
					run !== undefined ||
					runFailure === undefined ||
					runFailure.reason === "aborted" ||
					runFailure.reason === "reset"
				) {
					return { kind: "wait" as const };
				}
				const { run: stop } = await tx.doc(StopsDoc, attemptId);
				const stopped =
					stop?.kind === "submission" ? stop.id === runFailure.inputs[0] : stop?.id === runFailure.taskId;
				if (!stopped && !archived(key) && handle !== undefined) {
					await handle.admit(tx, { type: "continue" });
				}
				return { kind: "wait" as const };
			}, context);
			if (outcome.kind === "done") return outcome.record;
			if (outcome.kind === "rehomed") {
				targetId = outcome.nextId;
				changed = Promise.withResolvers();
				continue;
			}
			if (closed !== undefined) {
				if (closed.kind === "failed" || closed.kind === "listener_error") throw closed.error;
				throw new Error(`sessions: request delivery observation ${closed.kind}`);
			}
			await awaitWithContext(updated, context);
			changed = Promise.withResolvers();
		}
	} finally {
		observation.detach();
	}
}

/** Subagents' owning conversation chain, outermost first. Branches without an owner have no ancestors. */
function conversationAncestors(durable: Harness, id: ConversationId, context: Context): Promise<string[]> {
	return durable.commit(async (tx) => {
		const ancestors: string[] = [];
		let parent = (await tx.conversation(id))?.owner?.conversationId;
		while (parent !== undefined) {
			ancestors.push(conversationKey(parent));
			parent = (await tx.conversation(parent))?.owner?.conversationId;
		}
		return ancestors.reverse();
	}, context);
}
