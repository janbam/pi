// Safe moves of a session's main conversation (`MainLine`, package 1a): one Durable commit owned by the worker's
// `MainDoc`, followed by the server via `OwnAgent.report`, over real server state (`sessionsServer`) and a real worker
// (`harnessWorld` with `sessionsWorker`, Durable SQLite, and a gated faux model provider).
//
// Proves all six guarantees from WORK.md and every sequence from 1-redesign.md and 1-code-review-2.json:
// 1. Worker, server and SessionSummary agree on main. The old line's choices replace the target's whole;
//    plain AgentKind.setMain is refused once the worker owns main.
// 2. A stop marks the old run aborted at commit. A line still stopping can't become main again, and stale
//    sends and chat to abandoned lines (including empty ones) are refused.
// 3. Inputs and unheard chat arriving before/during a move (person with author + mentions + images, server control,
//    queued inbox items including `onAbort: "keep"`) land exact-once on the line shown afterwards.
// 4. Crash before/after the one commit, server away during a move, and repeating a requestId recover cleanly without
//    duplicating forks or inputs.
// 5. Concurrent moves serialize; the slot stays with the commit even if the caller cancels after
//    the commit begins, while cancellation before the commit leaves without a trace.
// 6. Calling from inside a lone running tool (`onRunning: "terminate"`) returns without waiting for its own run, moves
//    queued inputs, and guarantees the old run ends even if the tool throws (`afterTools` net).
// 7. Placement deduplicates repeated unnamed sends, named sends across follow chains and A -> B -> A, and repeated
//    elevations; sends to the new line at the moment of the move never jump ahead of `first` or moved queue; plugin
//    reloads preserve `MainDoc` and finish `leaving`; never-moved sessions create neither `MainDoc` nor empty `ChatDoc`.

import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { deflateSync } from "node:zlib";
import {
	type Context,
	type Ctx,
	BACKGROUND_CONTEXT as context,
	contribute,
	defineFacet,
	type FacetHost,
	invalid,
	obj,
	type PiRoamPrincipal,
	type RequestId,
	type SessionId,
	until,
	withAbortSignal,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import {
	type ConversationKey,
	conversationId,
	conversationKey,
	INPUT_ENTRY,
	type InputAuthor,
	inputAuthor,
	inputMentions,
} from "@earendil-works/pi-roam/v1/harness";
import type { MentionPart, MentionTypeName } from "@earendil-works/pi-roam/v1/mentions";
import { ModelProvider, type ProviderId } from "@earendil-works/pi-roam/v1/providers";
import { Things } from "@earendil-works/pi-roam/v1/server";
import { ids, ROOT_CONVERSATION, refused, testModelProvider, within } from "@earendil-works/pi-roam/v1/testing";
import {
	AgentDoc,
	type ConversationId,
	defineExtension,
	defineTask,
	type EntryRecord,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	LiveDoc,
	ROOT_CONVERSATION_ID,
	type TaskId,
} from "@earendil-works/pi-roam/v1/worker";
import {
	defineTool,
	HarnessPlugins,
	HarnessSettings,
	MainDoc,
	SessionSettings,
	thingHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { Expansion } from "@earendil-works/pi-roam/v1/worker/mentions";
import { type HarnessWorld, harnessFacet, harnessWorld } from "../../../test/harness-world.ts";
import { FauxModelProvider, sessionsServer as sharedSessionsServer } from "../../../test/sessions-server.ts";
import { eventually as eventuallyValue } from "../../../test/until.ts";

/** Polls `probe` until it returns `true`. */
const eventually = (probe: () => boolean | Promise<boolean>) => eventuallyValue(probe, Boolean);

import { ChatDoc } from "../chat.ts";
import {
	AgentConversation,
	type AgentThingId,
	type SendPart,
	SessionControl,
	type SessionSummary,
} from "../contract.ts";
import { MainLine, type MainMover, type MoveMainRequest, type MoveMainResult } from "../contract.worker.ts";
import type { Report, ReportAnswer } from "../own.ts";
import { placeRequestDelivery } from "../request-delivery.ts";
import sessionsServerFacet from "../server.ts";
import { AgentStore } from "../store.ts";
import sessionsWorker from "../worker.ts";
import { SESSIONS, type SessionsServer, withMachines, withModels } from "./sessions.ts";

/** A plugin author used for transition notifications. */
const TREE_AUTHOR: InputAuthor = { kind: "plugin", plugin: ids.plugin("janbam.sessiontree"), name: "Session tree" };

/** A drawn entry kind used for transition notifications. */
const TRANSITION_KIND = "janbam.sessiontree.transition";

/** A webhook author used for `SessionControl.send`. */
const WEBHOOK_AUTHOR: InputAuthor = { kind: "plugin", plugin: ids.plugin("acme.hook"), name: "Hook" };

/** A subagent report author used to seed queued `onAbort: "keep"` inputs without a requestId. */
const SUBAGENT_AUTHOR: InputAuthor = {
	kind: "subagent",
	conversation: ids.conversation("99"),
	name: "helper",
	outcome: "answered",
};

/** A mention part carried by a person's message to verify author + mentions survive a move. */
const FILE_MENTION: MentionPart = {
	kind: "mention",
	type: "pi.files.file" as MentionTypeName,
	subject: { path: "README.md" },
	label: "README.md",
};

/** An image mention expanded to a 32x32 PNG for testing model-specific `imageLimits`. */
const IMAGE_MENTION: MentionPart = {
	kind: "mention",
	type: "pi.files.file" as MentionTypeName,
	subject: { path: "tight.png" },
	label: "tight.png",
};

/** Builds a valid solid-color RGBA PNG of `width` x `height` pixels (for real `fitImages` resize checks). */
function makePng(width: number, height: number): string {
	const raw = Buffer.alloc((width * 4 + 1) * height);
	const crcTable = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		crcTable[n] = c >>> 0;
	}
	const chunk = (type: string, data: Buffer): Buffer => {
		const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
		let crc = 0xffffffff;
		for (const byte of body) crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
		const len = Buffer.alloc(4);
		len.writeUInt32BE(data.length, 0);
		const outCrc = Buffer.alloc(4);
		outCrc.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
		return Buffer.concat([len, body, outCrc]);
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = 6;
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", ihdr),
		chunk("IDAT", deflateSync(raw)),
		chunk("IEND", Buffer.alloc(0)),
	]).toString("base64");
}

const ANCHOR_TASK = defineTask<null, { readonly phase: "idle" }, null>({
	name: "test:subagent-anchor",
	version: 1,
	initial: () => ({ phase: "idle" }),
	phases: {
		idle: (_task, runtime, ctx) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx),
	},
	abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
});

const PNG_32 = makePng(32, 32);
const MODEL_1 = ids.model("faux-1");
const MODEL_2 = ids.model("faux-thinking");
const MACHINE = ids.thing("box", Machine);

let s: SessionsServer;
let providerId: ProviderId;
let faux: ReturnType<typeof fauxProvider>;
let w: HarnessWorld | undefined;
let stopped: HarnessWorld[] = [];

type ToolAction = (args: {
	readonly api: { readonly conversationId: ConversationId; readonly taskId: TaskId };
	readonly move: MainMover;
	readonly ctx: Ctx<PiRoamPrincipal>;
}) => Promise<{ readonly output: string; readonly terminate?: boolean; readonly throwAfter?: Error }>;

let steeringMode: "one-at-a-time" | undefined;
let toolAction: ToolAction | undefined;
let toolEntered: PromiseWithResolvers<void> | undefined;
let toolGate: PromiseWithResolvers<void> | undefined;
let openGates: PromiseWithResolvers<void>[] = [];

function makeGate(): PromiseWithResolvers<void> {
	const g = Promise.withResolvers<void>();
	openGates.push(g);
	return g;
}

function waitGate(gate: PromiseWithResolvers<void>, signal: AbortSignal | undefined): Promise<void> {
	if (signal === undefined) return gate.promise;
	if (signal.aborted) return Promise.resolve();
	return new Promise<void>((resolve) => {
		const done = (): void => {
			signal.removeEventListener("abort", done);
			resolve();
		};
		signal.addEventListener("abort", done, { once: true });
		void gate.promise.then(done);
	});
}

type ReportHook = (
	args: { readonly session: SessionId; readonly incarnation: string; readonly report: Report },
	callCtx: Context,
	real: (
		args: { readonly session: SessionId; readonly incarnation: string; readonly report: Report },
		callCtx: Context,
	) => Promise<ReportAnswer>,
) => Promise<ReportAnswer>;

let reportHook: ReportHook | undefined;

/** Wraps `sessionsServerFacet` so a case can intercept `AgentStore.report` (simulating server away or delayed reports). */
const interceptableSessionsServer = defineFacet((host, self) => {
	const wrappedHost: FacetHost<PiRoamPrincipal> = {
		...host,
		serve: ((contract: unknown, factory: (...args: unknown[]) => unknown, options?: unknown) => {
			if (contract !== AgentStore) return (host.serve as (...a: unknown[]) => unknown)(contract, factory, options);
			return (host.serve as (...a: unknown[]) => unknown)(
				contract,
				(...args: unknown[]) => {
					const impl = factory(...args) as {
						report: (
							callArgs: { readonly session: SessionId; readonly incarnation: string; readonly report: Report },
							callCtx: Context,
						) => Promise<ReportAnswer>;
					};
					const realReport = impl.report;
					return {
						...impl,
						report: (
							callArgs: { readonly session: SessionId; readonly incarnation: string; readonly report: Report },
							callCtx: Context,
						) => {
							const hook = reportHook;
							if (hook === undefined) return realReport(callArgs, callCtx);
							return hook(callArgs, callCtx, realReport);
						},
					};
				},
				options,
			);
		}) as FacetHost<PiRoamPrincipal>["serve"],
	};
	sessionsServerFacet.setup(wrappedHost, self);
});

/** Test worker facet supplying the gated faux model provider, a mention expander, and a controllable tool. */
function testWorkerFacet(provider: ProviderId) {
	return defineFacet((host, self) => {
		if (steeringMode !== undefined) self.contribute(HarnessSettings, { steeringMode });
		thingHarness(self, FauxModelProvider);
		thingHarness(self, ModelProvider, (things) => ({
			providers: things.length > 0 ? [faux.provider] : [],
		}));
		host.serve(Expansion, () => ({
			expand: async ({ conversation, text, mentions }) => ({
				text,
				mentions: mentions.map((mention) => ({
					mention: { ...mention, outcome: "expanded" as const },
					content:
						mention.label === IMAGE_MENTION.label
							? [{ type: "image" as const, data: PNG_32, mimeType: "image/png" }]
							: [{ type: "text" as const, text: `<expanded:${mention.label}@${conversation}>` }],
				})),
			}),
		}));
		contribute(host, "test.main-move-tools", (toolsSelf) => {
			const runStep = defineTool({
				name: "test_move",
				direct: true,
				description: "Runs the test's move callback.",
				parameters: obj({}),
				execute: async (_args, api, callContext) => {
					toolEntered?.resolve();
					if (toolGate !== undefined) await toolGate.promise;
					const action = toolAction;
					if (action === undefined) return { output: [{ type: "text" as const, text: "ok" }] };
					const reg = await w!.host.registry(MainLine, callContext, { readyTimeout: 500 });
					const mover = await until(reg, (value) => value !== undefined, callContext);
					assert.ok(mover !== undefined, "MainLine registry must be served");
					const outcome = await w!.host.root(
						(ctx) =>
							action({ api: { conversationId: api.conversationId, taskId: api.taskId }, move: mover, ctx }),
						callContext,
					);
					if (outcome.throwAfter !== undefined) throw outcome.throwAfter;
					return {
						output: [{ type: "text" as const, text: outcome.output }],
						...(outcome.terminate === true ? { control: { terminate: true } } : {}),
					};
				},
			});
			const sideStep = defineTool({
				name: "test_side",
				direct: true,
				description: "A second tool for testing parallel rounds.",
				parameters: obj({}),
				execute: async () => ({ output: [{ type: "text" as const, text: "ok" }] }),
			});
			toolsSelf.contribute(HarnessPlugins, [
				defineExtension({ name: "test.main-move-tools", tools: [runStep, sideStep], tasks: [ANCHOR_TASK] }),
			]);
		});
		void provider;
	});
}

before(async () => {
	const shared = await sharedSessionsServer(
		context,
		[...(await withMachines(context)), ...(await withModels(context))],
		"none",
		{ name: SESSIONS, facet: interceptableSessionsServer },
	);
	s = { ...shared, store: await shared.n.host.get(AgentStore, {}, context) };
	const maker = await s.n.person("Maker");
	providerId = await testModelProvider({ host: s.n.host }, { workspace: s.n.pi, by: maker }, context);
});

after(() => s?.close());

beforeEach(() => {
	faux = fauxProvider({
		provider: providerId,
		models: [
			{ id: MODEL_1, input: ["text", "image"] },
			{
				id: MODEL_2,
				input: ["text", "image"],
				inputLimits: { images: { resize: { maxWidth: 8, maxHeight: 8 } } },
			},
		],
	});
	steeringMode = undefined;
	toolAction = undefined;
	toolEntered = undefined;
	toolGate = undefined;
	reportHook = undefined;
});

afterEach(async () => {
	reportHook = undefined;
	for (const g of openGates) g.resolve();
	openGates = [];
	toolGate?.resolve();
	await w?.close(context);
	w = undefined;
	for (const last of stopped) await last.close(context);
	stopped = [];
});

async function startSession(
	name = "MoveTest",
): Promise<{ session: SessionId; agent: AgentThingId; worker: HarnessWorld }> {
	const session = await s.session(name);
	const agent = await s.agentOf(session);
	await s.store.setModel(
		{ agentThing: agent, model: { provider: providerId, model: MODEL_1, thinking: "off" } },
		context,
	);
	const worker = await workerOf(session);
	const harness = await worker.harness(context);
	await harness.ready(context);
	return { session, agent, worker };
}

async function workerOf(session: SessionId, at?: string): Promise<HarnessWorld> {
	w = await harnessWorld(context, {
		standIn: false,
		session,
		server: s.n.host,
		facets: [
			{ name: SESSIONS, facet: sessionsWorker },
			{ name: "test.main-move", facet: testWorkerFacet(providerId) },
		],
		...(at === undefined ? {} : { at }),
	});
	s.current.set(session, w.host.incarnation);
	return w;
}

async function restartWorker(session: SessionId): Promise<HarnessWorld> {
	const last = w!;
	await last.stop(context);
	stopped.push(last);
	return workerOf(session, last.path);
}

async function moverOf(worker: HarnessWorld): Promise<MainMover> {
	const reg = await worker.host.registry(MainLine, context, { readyTimeout: 500 });
	const value = await until(reg, (each) => each !== undefined, within("MainLine registry", context));
	assert.ok(value !== undefined, "MainLine registry must provide a mover");
	return value;
}

async function moveAs(
	worker: HarnessWorld,
	request: MoveMainRequest,
	principal?: PiRoamPrincipal,
): Promise<MoveMainResult> {
	const mover = await moverOf(worker);
	return worker.host.root(
		(ctx) => mover.move(request, ctx),
		context,
		principal === undefined ? undefined : { principal },
	);
}

function sendPerson(
	worker: HarnessWorld,
	session: SessionId,
	person: PiRoamPrincipal,
	parts: readonly SendPart[],
	requestId: string,
	conversation = ROOT_CONVERSATION,
	whenBusy: "steer" | "followUp" = "followUp",
	to?: "agent" | "people",
): Promise<null> {
	return worker.host.root(
		async (ctx) => {
			const feed = await ctx.get(AgentConversation, { session, conversation });
			const sender = withTicks(feed, "send");
			assert.ok(sender !== undefined, "person must hold Send");
			return sender.submit({ parts: [...parts], whenBusy, requestId, ...(to === undefined ? {} : { to }) }, ctx);
		},
		context,
		{ principal: person },
	);
}

function sendServer(worker: HarnessWorld, session: SessionId, text: string, requestId: string): Promise<null> {
	return worker.host.root(
		async (ctx) => {
			const control = await ctx.get(SessionControl, { session });
			return control.send({ text, author: WEBHOOK_AUTHOR, requestId }, ctx);
		},
		context,
		{ principal: { kind: "server" } },
	);
}

async function summaryMain(session: SessionId): Promise<ConversationKey | undefined> {
	const things = await s.n.host.get(Things, {}, context);
	const summary = ((await things.factsOf({ rows: [session] }, context))[0]?.summary ?? null) as SessionSummary | null;
	return summary?.main;
}

async function serverMain(agent: AgentThingId): Promise<ConversationKey | undefined> {
	return (await s.store.agents.one.page({ agentThing: agent }, 1, context)).items[0]?.main;
}

async function workerMain(worker: HarnessWorld): Promise<ConversationKey | undefined> {
	const reg = await worker.host.registry(SessionSettings, context);
	const current = reg.value;
	return current?.known === true ? current.main : undefined;
}

async function allEntries(worker: HarnessWorld, key: ConversationKey): Promise<EntryRecord[]> {
	const open = await worker.harness(context);
	const conv = await open.durable.conversation(conversationId(key), context);
	if (conv === undefined) return [];
	const items: EntryRecord[] = [];
	let cursor: undefined | Awaited<ReturnType<typeof conv.entries>>["next"];
	do {
		const page = await conv.entries({ order: "ascending" }, 100, cursor, context);
		items.push(...page.items);
		cursor = page.next;
	} while (cursor !== undefined);
	return items;
}

function entryText(entry: EntryRecord): string {
	const msg = entry.model?.[0];
	if (msg === undefined) return "";
	if (typeof msg.content === "string") return msg.content;
	return msg.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

function userInputs(entries: readonly EntryRecord[]): EntryRecord[] {
	return entries.filter((e) => e.kind === INPUT_ENTRY || e.kind === TRANSITION_KIND || e.kind === "pi.user");
}

async function waitIdle(worker: HarnessWorld, key: ConversationKey): Promise<void> {
	const open = await worker.harness(context);
	await eventually(
		async () => (await open.durable.snapshot(LiveDoc, conversationId(key), context))?.run === undefined,
	);
}

async function waitBusy(worker: HarnessWorld, key: ConversationKey): Promise<void> {
	const open = await worker.harness(context);
	await eventually(
		async () => (await open.durable.snapshot(LiveDoc, conversationId(key), context))?.run !== undefined,
	);
}

describe("guarantee 1: one main line; worker, server and SessionSummary agree; choices follow", () => {
	it("moves main in one commit, reports main to server & SessionSummary, copies model/location/compaction, and refuses subsequent AgentKind.setMain", async () => {
		const { session, agent, worker } = await startSession("G1-agree");
		const alice = await s.n.person("Alice");
		const compaction = { enabled: true, keepRecentTokens: 1234 };
		const loc = { machine: MACHINE, folder: ids.folder("/tmp/g1-loc") };
		await s.store.setModel(
			{
				agentThing: agent,
				conversation: ROOT_CONVERSATION,
				model: { provider: providerId, model: MODEL_2, thinking: "low" },
			},
			context,
		);
		await s.store.moveLocation({ agentThing: agent, conversation: ROOT_CONVERSATION, location: loc }, context);
		await s.store.setCompaction({ agentThing: agent, conversation: ROOT_CONVERSATION, compaction }, context);

		const open = await worker.harness(context);
		await eventually(async () => {
			const a = await open.durable.snapshot(AgentDoc, ROOT_CONVERSATION_ID, context);
			return a?.model?.modelId === MODEL_2 && a?.compaction?.keepRecentTokens === 1234;
		});

		faux.setResponses([fauxAssistantMessage("hello root"), fauxAssistantMessage("hello fresh")]);
		await sendPerson(worker, session, alice, ["hi root"], "g1-1");
		await waitIdle(worker, ROOT_CONVERSATION);

		const moved = await moveAs(
			worker,
			{
				requestId: "move-g1",
				to: { kind: "fresh" },
				input: { kind: "person", parts: ["hi fresh"] },
				onRunning: { kind: "refuse" },
			},
			alice,
		);
		assert.equal(moved.kind, "moved", JSON.stringify(moved));
		const next = moved.conversation;
		assert.notEqual(next, ROOT_CONVERSATION);

		// Worker updates SessionSettings immediately from MainDoc, before even waiting for the server.
		await eventually(async () => (await workerMain(worker)) === next);
		// Server and SessionSummary catch up via OwnAgent.report.
		await eventually(async () => (await serverMain(agent)) === next);
		await eventually(async () => (await summaryMain(session)) === next);
		await waitIdle(worker, next);

		// Model, thinkingLevel, compaction, and location all followed onto `next`.
		const nextAgent = await open.durable.snapshot(AgentDoc, conversationId(next), context);
		assert.equal(nextAgent?.model?.modelId, MODEL_2);
		assert.equal(nextAgent?.thinkingLevel, "low");
		assert.equal(nextAgent?.compaction?.keepRecentTokens, 1234);
		assert.deepEqual(await open.location(next, context), loc);

		const settingRow = (await s.store.settings.one.page({ agentThing: agent, conversation: next }, 1, context))
			.items[0];
		assert.equal(settingRow?.model?.model, MODEL_2);
		assert.deepEqual(settingRow?.location, loc);
		assert.deepEqual(settingRow?.compaction, compaction);

		// Once the worker owns main (MainDoc reported), plain AgentKind.setMain is refused rather than silently undone.
		await refused(s.store.setMain({ agentThing: agent, conversation: ROOT_CONVERSATION }, context), "invalid");
	});

	it("F6: existing target with different model, location, and compaction gets the left line's choices whole on its very first run, before server hears", async () => {
		const { agent, worker } = await startSession("G1-existing");
		const alice = await s.n.person("Alice");
		const loc1 = { machine: MACHINE, folder: ids.folder("/tmp/loc-1") };
		const loc2 = { machine: MACHINE, folder: ids.folder("/tmp/loc-2") };
		const comp1 = { enabled: true, keepRecentTokens: 1111 };
		const comp2 = { enabled: true, keepRecentTokens: 4321 };

		const open = await worker.harness(context);
		// Hold server reports (fail non-move reports) so the server keeps BOTH `ROOT` and `lineB` in `conversations`
		// with DIFFERENT explicit choices for all three (model, location, compaction) on server settings AND Durable!
		const reportGate = makeGate();
		const reportSeen = Promise.withResolvers<void>();
		reportHook = async (args, callCtx, real) => {
			if (args.report.main === ROOT_CONVERSATION) {
				reportSeen.resolve();
				await reportGate.promise;
				return real(args, callCtx);
			}
			throw invalid("args", "server paused during F6 setup");
		};

		const lineB = conversationKey(
			(await open.durable.createConversation({ ownership: { kind: "ownerless" } }, context)).id,
		);
		await s.store.setMain({ agentThing: agent, conversation: lineB }, context);
		await eventually(async () => (await workerMain(worker)) === lineB);

		await s.store.setModel(
			{ agentThing: agent, conversation: lineB, model: { provider: providerId, model: MODEL_2, thinking: "high" } },
			context,
		);
		await s.store.moveLocation({ agentThing: agent, conversation: lineB, location: loc2 }, context);
		await s.store.setCompaction({ agentThing: agent, conversation: lineB, compaction: comp2 }, context);

		// Give the existing target `ROOT` conflicting explicit choices for all three!
		await s.store.setModel(
			{
				agentThing: agent,
				conversation: ROOT_CONVERSATION,
				model: { provider: providerId, model: MODEL_1, thinking: "off" },
			},
			context,
		);
		await s.store.moveLocation({ agentThing: agent, conversation: ROOT_CONVERSATION, location: loc1 }, context);
		await s.store.setCompaction({ agentThing: agent, conversation: ROOT_CONVERSATION, compaction: comp1 }, context);

		await eventually(async () => {
			const b = await open.durable.snapshot(AgentDoc, conversationId(lineB), context);
			const r = await open.durable.snapshot(AgentDoc, ROOT_CONVERSATION_ID, context);
			const reg = await worker.host.registry(SessionSettings, context);
			const cur = reg.value;
			return (
				b?.model?.modelId === MODEL_2 &&
				b?.thinkingLevel === "high" &&
				b?.compaction?.keepRecentTokens === 4321 &&
				r?.model?.modelId === MODEL_1 &&
				r?.compaction?.keepRecentTokens === 1111 &&
				cur?.known === true &&
				cur.conversations.get(lineB)?.location?.folder === loc2.folder &&
				cur.conversations.get(ROOT_CONVERSATION)?.location?.folder === loc1.folder
			);
		});

		// Confirm target ROOT still holds conflicting explicit choices on both server settings and Durable before the move.
		const beforeTarget = (
			await s.store.settings.one.page({ agentThing: agent, conversation: ROOT_CONVERSATION }, 1, context)
		).items[0];
		assert.equal(beforeTarget?.model?.model, MODEL_1);
		assert.deepEqual(beforeTarget?.location, loc1);
		assert.deepEqual(beforeTarget?.compaction, comp1);

		let firstRunLocation: unknown;
		let firstRunModel: string | undefined;
		let firstRunThinking: string | undefined;
		let firstRunCompaction: number | undefined;
		faux.setResponses([
			async () => {
				firstRunLocation = await open.location(ROOT_CONVERSATION, context);
				const agentSnap = await open.durable.snapshot(AgentDoc, ROOT_CONVERSATION_ID, context);
				firstRunModel = agentSnap?.model?.modelId;
				firstRunThinking = agentSnap?.thinkingLevel;
				firstRunCompaction = agentSnap?.compaction?.keepRecentTokens;
				return fauxAssistantMessage("root answered with lineB choices");
			},
		]);

		const m2 = await moveAs(
			worker,
			{
				requestId: "ex-m2",
				to: { kind: "existing", conversation: ROOT_CONVERSATION },
				input: { kind: "person", parts: ["back on root"] },
				onRunning: { kind: "refuse" },
			},
			alice,
		);
		assert.equal(m2.kind, "moved");
		assert.equal(m2.conversation, ROOT_CONVERSATION);
		await waitIdle(worker, ROOT_CONVERSATION);
		await reportSeen.promise;

		// Before server hears: first run ALREADY used lineB's model, thinking, compaction, and folder (NOT ROOT's old ones)!
		assert.equal(await serverMain(agent), lineB);
		assert.equal(firstRunModel, MODEL_2, "first run on existing target must use left line's model");
		assert.equal(firstRunThinking, "high", "first run on existing target must use left line's thinking");
		assert.equal(firstRunCompaction, 4321, "first run on existing target must use left line's compaction");
		assert.deepEqual(firstRunLocation, loc2, "first run on existing target must use left line's folder");

		// Release report and verify server replaced ROOT's conflicting settings row whole with lineB's choices.
		reportGate.resolve();
		reportHook = undefined;
		await eventually(async () => (await serverMain(agent)) === ROOT_CONVERSATION);
		const rootSettings = (
			await s.store.settings.one.page({ agentThing: agent, conversation: ROOT_CONVERSATION }, 1, context)
		).items[0];
		assert.equal(rootSettings?.model?.model, MODEL_2);
		assert.equal(rootSettings?.model?.thinking, "high");
		assert.deepEqual(rootSettings?.location, loc2);
		assert.deepEqual(rootSettings?.compaction, comp2);
	});

	it("F6: server report.main replaces any explicit model, location, and compaction on the target with the left line's choices whole", async () => {
		const session = await s.session("G1-replace-choice");
		const agent = await s.agentOf(session);
		const locA = { machine: MACHINE, folder: ids.folder("/tmp/left-a") };
		const locB = { machine: MACHINE, folder: ids.folder("/tmp/target-b") };
		const compA = { enabled: true, keepRecentTokens: 2222 };
		const compB = { enabled: true, keepRecentTokens: 9999 };
		const branch = ids.conversation("77");
		const inc = "inc-replace";
		s.current.set(session, inc);

		// Report both ROOT and branch so branch exists in conversations table, then pick DIFFERENT explicit choices on both.
		await s.store.report(
			{
				session,
				incarnation: inc,
				report: {
					kind: "whole",
					seq: 1,
					run: { kind: "idle" },
					busy: 0,
					conversations: [
						{
							conversation: ROOT_CONVERSATION,
							name: "main",
							model: null,
							location: null,
							run: { kind: "idle" },
							lastActivityAt: 0 as never,
						},
						{
							conversation: branch,
							name: "main",
							model: null,
							location: null,
							run: { kind: "idle" },
							lastActivityAt: 0 as never,
						},
					],
					lastMessageAt: 0 as never,
					answeredAt: 0 as never,
					wakeAt: null,
					active: false,
				},
			},
			context,
		);
		await s.store.setModel(
			{
				agentThing: agent,
				conversation: ROOT_CONVERSATION,
				model: { provider: providerId, model: MODEL_1, thinking: "low" },
			},
			context,
		);
		await s.store.moveLocation({ agentThing: agent, conversation: ROOT_CONVERSATION, location: locA }, context);
		await s.store.setCompaction({ agentThing: agent, conversation: ROOT_CONVERSATION, compaction: compA }, context);
		// Target `branch` has DIFFERENT explicit choices for all three before report.main arrives.
		await s.store.setModel(
			{
				agentThing: agent,
				conversation: branch,
				model: { provider: providerId, model: MODEL_2, thinking: "high" },
			},
			context,
		);
		await s.store.moveLocation({ agentThing: agent, conversation: branch, location: locB }, context);
		await s.store.setCompaction({ agentThing: agent, conversation: branch, compaction: compB }, context);

		// Report arrives switching main to `branch`: left line's choices replace `branch`'s whole (matching setMain).
		const ans = await s.store.report(
			{
				session,
				incarnation: inc,
				report: { kind: "changes", seq: 2, main: branch, ended: [ROOT_CONVERSATION] },
			},
			context,
		);
		assert.equal(ans.kind, "applied");
		assert.equal(await serverMain(agent), branch);
		const row = (await s.store.settings.one.page({ agentThing: agent, conversation: branch }, 1, context)).items[0];
		assert.equal(row?.model?.model, MODEL_1, "left line's model replaces target's");
		assert.equal(row?.model?.thinking, "low", "left line's thinking replaces target's");
		assert.deepEqual(row?.location, locA, "left line's location replaces target's");
		assert.deepEqual(row?.compaction, compA, "left line's compaction replaces target's");
		const agentRow = (await s.store.agents.one.page({ agentThing: agent }, 1, context)).items[0];
		assert.equal(agentRow?.model?.model, MODEL_1, "session default model stays left line's");
		assert.deepEqual(agentRow?.location, locA, "session default location stays left line's");
	});
});

describe("guarantee 2: no run goes on where nobody sees it", () => {
	it("onRunning: refuse refuses while working and succeeds once idle", async () => {
		const { session, worker } = await startSession("G2-refuse");
		const alice = await s.n.person("Alice");
		const gate = makeGate();
		faux.setResponses([
			async (_c, o) => {
				await waitGate(gate, o?.signal);
				return fauxAssistantMessage("done");
			},
		]);

		await sendPerson(worker, session, alice, ["work"], "g2-r1");
		await waitBusy(worker, ROOT_CONVERSATION);

		const res = await moveAs(worker, {
			requestId: "g2-refuse-1",
			to: { kind: "fresh" },
			onRunning: { kind: "refuse" },
		});
		assert.deepEqual(res, { kind: "refused", reason: "working", main: ROOT_CONVERSATION });

		gate.resolve();
		await waitIdle(worker, ROOT_CONVERSATION);

		const ok = await moveAs(worker, {
			requestId: "g2-refuse-2",
			to: { kind: "fresh" },
			onRunning: { kind: "refuse" },
		});
		assert.equal(ok.kind, "moved", JSON.stringify(ok));
	});

	it("onRunning: stop stops the old run, starts the new line, and refuses stale sends and chat to an abandoned line (including an empty one)", async () => {
		const { session, worker } = await startSession("G2-stop-empty");
		const alice = await s.n.person("Alice");

		// First move an EMPTY root line A -> B without `follow`, and verify stale send & chat to empty A are refused.
		const mEmpty = await moveAs(worker, {
			requestId: "g2-empty",
			to: { kind: "fresh" },
			onRunning: { kind: "refuse" },
		});
		assert.equal(mEmpty.kind, "moved");
		const lineB = mEmpty.conversation;
		await refused(
			sendPerson(worker, session, alice, ["stale to empty A"], "g2-stale-empty", ROOT_CONVERSATION),
			"forbidden",
		);
		await refused(
			sendPerson(
				worker,
				session,
				alice,
				["stale chat to empty A"],
				"g2-stale-chat-empty",
				ROOT_CONVERSATION,
				"followUp",
				"people",
			),
			"forbidden",
		);

		// Now start a run on B, move B -> C with `onRunning: stop` and a first input.
		const gate = makeGate();
		faux.setResponses([
			async (_c, o) => {
				await waitGate(gate, o?.signal);
				return fauxAssistantMessage("never finishes on B");
			},
			fauxAssistantMessage("answered on C"),
		]);
		await sendPerson(worker, session, alice, ["running on B"], "g2-run-b", lineB);
		await waitBusy(worker, lineB);

		const mStop = await moveAs(
			worker,
			{
				requestId: "g2-stop-move",
				to: { kind: "fresh" },
				input: { kind: "person", parts: ["edited on C"] },
				onRunning: { kind: "stop" },
			},
			alice,
		);
		assert.equal(mStop.kind, "moved");
		const lineC = mStop.conversation;
		await waitIdle(worker, lineB);
		await waitIdle(worker, lineC);

		// B's run was aborted, C answered, and stale send to B is refused.
		const open = await worker.harness(context);
		const bLive = await open.durable.snapshot(LiveDoc, conversationId(lineB), context);
		assert.equal(bLive?.run, undefined);
		assert.equal(bLive?.runFailure?.reason, "aborted");
		assert.ok(entryText((await allEntries(worker, lineC)).at(-1)!).includes("answered on C"));
		await refused(sendPerson(worker, session, alice, ["stale to B"], "g2-stale-b", lineB), "forbidden");
	});

	it("G3: onRunning: stop returns once committed and frees the queue even when a tool on the left line ignores its abort signal", async () => {
		const { session, worker } = await startSession("G3-stuck-tool");
		const alice = await s.n.person("Alice");

		toolEntered = Promise.withResolvers<void>();
		// Gate intentionally ignores `ctx.abortSignal` to simulate a tool that never reacts to abort.
		const stuckTool = makeGate();
		toolGate = stuckTool;
		let rootModelCallsAfterMove = 0;
		let movedCommitted = false;

		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("test_move", {})], { stopReason: "toolUse" }),
			async (ctx) => {
				const text = JSON.stringify(ctx.messages);
				if (text.includes("first on B")) return fauxAssistantMessage("B answered");
				if (movedCommitted) rootModelCallsAfterMove++;
				return fauxAssistantMessage("UNEXPECTED ROOT");
			},
		]);

		await sendPerson(worker, session, alice, ["start stuck tool"], "g3-start");
		await toolEntered.promise;

		const open = await worker.harness(context);
		const leftTaskId = (await open.durable.snapshot(LiveDoc, ROOT_CONVERSATION_ID, context))!.run!.taskId;

		// Move 1 commits and answers immediately even though the tool on ROOT ignores abort and stays blocked.
		const m1 = await moveAs(
			worker,
			{
				requestId: "g3-move-1",
				to: { kind: "fresh" },
				input: { kind: "person", parts: ["first on B"] },
				onRunning: { kind: "stop" },
			},
			alice,
		);
		assert.equal(m1.kind, "moved", JSON.stringify(m1));
		movedCommitted = true;
		assert.equal((await open.durable.getTask(leftTaskId, context))?.abortRequested, true);
		await waitIdle(worker, m1.conversation);

		// Move 2 works right away while ROOT's tool is still stuck, proving the queue slot was released at commit.
		const m2 = await moveAs(worker, {
			requestId: "g3-move-2",
			from: m1.conversation,
			to: { kind: "fresh" },
			onRunning: { kind: "refuse" },
		});
		assert.equal(m2.kind, "moved", JSON.stringify(m2));
		assert.equal(await workerMain(worker), m2.conversation);

		// Moving back before the abort ends would strand both the first input and C's queue on ROOT.
		const busy = makeGate();
		const onC = Promise.withResolvers<void>();
		faux.setResponses([
			async (_c, o) => {
				onC.resolve();
				await waitGate(busy, o?.signal);
				return fauxAssistantMessage("C stopped");
			},
			async () => {
				rootModelCallsAfterMove++;
				return fauxAssistantMessage("UNEXPECTED ROOT");
			},
		]);
		await sendPerson(worker, session, alice, ["busy on C"], "h1-busy", m2.conversation);
		await onC.promise;
		await open.submit(
			m2.conversation,
			{ text: "queued on C", requestId: "h1-queued", author: WEBHOOK_AUTHOR },
			context,
		);
		const back: MoveMainRequest = {
			requestId: "h1-back",
			from: m2.conversation,
			to: { kind: "existing", conversation: ROOT_CONVERSATION },
			input: { kind: "input", text: "return to root", author: WEBHOOK_AUTHOR },
			onRunning: { kind: "stop" },
		};
		assert.deepEqual(await moveAs(worker, back), {
			kind: "refused",
			main: m2.conversation,
			reason: "target_running",
		});
		assert.equal(await workerMain(worker), m2.conversation);
		await open.durable.commit(async (tx) => {
			assert.equal((await tx.submissionByRequest(conversationId(m2.conversation), "h1-queued"))?.status, "queued");
			assert.equal(await tx.submissionByRequest(ROOT_CONVERSATION_ID, "move:h1-back"), undefined);
		}, context);

		// Once the stuck tool finally settles, the abort-marked left run ends with zero further model calls.
		stuckTool.resolve();
		await waitIdle(worker, ROOT_CONVERSATION);
		assert.equal(rootModelCallsAfterMove, 0);

		faux.setResponses([fauxAssistantMessage("ROOT answered")]);
		assert.equal((await moveAs(worker, back)).kind, "moved");
		await waitIdle(worker, ROOT_CONVERSATION);
		const returned = userInputs(await allEntries(worker, ROOT_CONVERSATION)).slice(1);
		assert.equal(returned.length, 2);
		assert.ok(entryText(returned[0]!).includes("return to root"));
		assert.ok(entryText(returned[1]!).includes("queued on C"));
	});
});

describe("guarantee 3: exact-once delivery of inputs & chat across a move", () => {
	it("delivers queued person (with author & mentions), server, and kept-inbox inputs behind first, carries unheard chat without repeating on return, and fits images in person MoveInput", async () => {
		const { session, agent, worker } = await startSession("G3-transfer");
		const alice = await s.n.person("Alice");
		const bob = await s.n.person("Bob");
		await s.store.setModel(
			{
				agentThing: agent,
				conversation: ROOT_CONVERSATION,
				model: { provider: providerId, model: MODEL_2, thinking: "off" },
			},
			context,
		);
		const open = await worker.harness(context);
		await eventually(
			async () => (await open.durable.snapshot(AgentDoc, ROOT_CONVERSATION_ID, context))?.model?.modelId === MODEL_2,
		);

		const runGate = makeGate();
		faux.setResponses([
			async (_c, o) => {
				await waitGate(runGate, o?.signal);
				return fauxAssistantMessage("aborted root");
			},
			fauxAssistantMessage("answered moved batch"),
			fauxAssistantMessage("answered after return"),
		]);

		// Start run on root, then queue: person with mention, server send, subagent kept input, and chat message.
		await sendPerson(worker, session, alice, ["busy on root"], "g3-busy");
		await waitBusy(worker, ROOT_CONVERSATION);
		await sendPerson(worker, session, bob, ["queued with ", FILE_MENTION], "g3-bob-q", ROOT_CONVERSATION, "followUp");
		await sendServer(worker, session, "webhook queued", "g3-hook-q");
		const rootConv = (await open.durable.conversation(ROOT_CONVERSATION_ID, context))!;
		await rootConv.submit(
			{
				type: "input",
				content: "subagent kept",
				onAbort: "keep",
				entry: { kind: INPUT_ENTRY, data: { author: SUBAGENT_AUTHOR } },
			},
			context,
		);
		await sendPerson(
			worker,
			session,
			bob,
			["unheard chat before move"],
			"g3-chat-1",
			ROOT_CONVERSATION,
			"followUp",
			"people",
		);

		// Move with a person MoveInput carrying an image mention (tests image fitting against MODEL_2's 8x8 limit).
		const moved = await moveAs(
			worker,
			{
				requestId: "g3-move-1",
				to: { kind: "fresh" },
				input: { kind: "person", parts: ["first with ", IMAGE_MENTION] },
				onRunning: { kind: "stop" },
			},
			alice,
		);
		assert.equal(moved.kind, "moved", JSON.stringify(moved));
		const next = moved.conversation;
		await waitIdle(worker, ROOT_CONVERSATION);
		await waitIdle(worker, next);

		const nextEntries = await allEntries(worker, next);
		const inputs = userInputs(nextEntries);
		assert.equal(inputs.length, 4, "first + 3 moved queued inputs placed exact-once");
		assert.ok(entryText(inputs[0]!).includes("first with"));
		// Person MoveInput carried unheard chat digest AND fitted the 32x32 PNG to <= 8x8 (producing a resize note).
		assert.ok(entryText(inputs[0]!).includes("unheard chat before move"));
		assert.equal(inputAuthor(inputs[1]!)?.kind, "person");
		assert.equal(inputMentions(inputs[1]!).length, 1);
		assert.ok(entryText(inputs[2]!).includes("webhook queued"));
		assert.ok(entryText(inputs[3]!).includes("subagent kept"));

		// Returning to ROOT and sending a person message must NOT repeat the already-heard chat!
		const back = await moveAs(worker, {
			requestId: "g3-back",
			to: { kind: "existing", conversation: ROOT_CONVERSATION },
			onRunning: { kind: "refuse" },
		});
		assert.equal(back.kind, "moved");
		await sendPerson(worker, session, alice, ["after return"], "g3-after-return", ROOT_CONVERSATION);
		await waitIdle(worker, ROOT_CONVERSATION);
		const lastUser = userInputs(await allEntries(worker, ROOT_CONVERSATION)).at(-1)!;
		assert.ok(
			!entryText(lastUser).includes("unheard chat before move"),
			"chat already heard must not repeat on return",
		);
	});

	it("a repeated send before the first move leaves new chat for the next input", async () => {
		const { session, worker } = await startSession("H5-chat-retry");
		const alice = await s.n.person("Alice");
		faux.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
		await sendPerson(worker, session, alice, ["first"], "h5-first");
		await waitIdle(worker, ROOT_CONVERSATION);
		await sendPerson(worker, session, alice, ["still unheard"], "h5-chat", ROOT_CONVERSATION, "followUp", "people");
		await sendPerson(worker, session, alice, ["first"], "h5-first");
		await sendPerson(worker, session, alice, ["next"], "h5-next");
		await waitIdle(worker, ROOT_CONVERSATION);
		const inputs = userInputs(await allEntries(worker, ROOT_CONVERSATION));
		assert.equal(inputs.length, 2);
		assert.ok(entryText(inputs[1]!).includes("still unheard"), "retry must not consume unheard chat");
	});

	it("AgentConversation.submit reads/marks chatDigest and expands mentions on the redirected destination line", async () => {
		const { session, worker } = await startSession("G3-redirect-chat");
		const alice = await s.n.person("Alice");
		faux.setResponses([fauxAssistantMessage("ok")]);

		// Chat on root, then move A -> B with follow: true (no first input, so chat carries over to B).
		await sendPerson(worker, session, alice, ["talk on A"], "g3r-chat", ROOT_CONVERSATION, "followUp", "people");
		const m = await moveAs(worker, {
			requestId: "g3r-move",
			to: { kind: "fresh" },
			follow: true,
			onRunning: { kind: "refuse" },
		});
		assert.equal(m.kind, "moved");
		const lineB = m.conversation;

		// Send naming A (stale page with follow: true): expands mention for B and consumes B's carried chat!
		await sendPerson(worker, session, alice, ["check ", FILE_MENTION], "g3r-send", ROOT_CONVERSATION);
		await waitIdle(worker, lineB);

		const bInputs = userInputs(await allEntries(worker, lineB));
		assert.equal(bInputs.length, 1);
		assert.ok(
			entryText(bInputs[0]!).includes(`<expanded:README.md@${lineB}>`),
			"mentions expanded for destination line B",
		);
		assert.ok(entryText(bInputs[0]!).includes("talk on A"), "unheard chat delivered on destination line B");
		const open = await worker.harness(context);
		assert.equal((await open.durable.snapshot(ChatDoc, conversationId(lineB), context))?.items.length ?? 0, 0);
	});
});

describe("guarantee 4: crash atomicity, idempotency, and server away", () => {
	it("repeating the same requestId returns the same line (replayed: true) without duplicating fork or first input, across restart", async () => {
		const { session, worker } = await startSession("G4-idem");
		const alice = await s.n.person("Alice");
		faux.setResponses([fauxAssistantMessage("r1"), fauxAssistantMessage("f1")]);
		await sendPerson(worker, session, alice, ["base"], "g4-base");
		await waitIdle(worker, ROOT_CONVERSATION);
		const baseEntries = await allEntries(worker, ROOT_CONVERSATION);
		const at = baseEntries.at(-1)!.id;

		const req: MoveMainRequest = {
			requestId: "g4-move-idem",
			to: { kind: "fork", conversation: ROOT_CONVERSATION, at },
			input: {
				kind: "input",
				text: "transition msg",
				author: TREE_AUTHOR,
				entry: { kind: TRANSITION_KIND, data: { n: 1 } },
			},
			onRunning: { kind: "refuse" },
		};
		const first = await moveAs(worker, req);
		assert.equal(first.kind, "moved");
		assert.equal(first.replayed, false);
		await waitIdle(worker, first.conversation);

		const second = await moveAs(worker, req);
		assert.deepEqual(second, {
			kind: "moved",
			conversation: first.conversation,
			from: ROOT_CONVERSATION,
			replayed: true,
		});

		// Restart worker and repeat again: still returns the exact same line and input count stays 1!
		const restarted = await restartWorker(session);
		const third = await moveAs(restarted, req);
		assert.deepEqual(third, {
			kind: "moved",
			conversation: first.conversation,
			from: ROOT_CONVERSATION,
			replayed: true,
		});
		const forkInputs = userInputs(await allEntries(restarted, first.conversation));
		assert.equal(forkInputs.filter((e) => e.kind === TRANSITION_KIND).length, 1);
	});

	it("crash before the one commit leaves old main intact; crash after the one commit (before server hears or stop finishes) keeps new main on restart, reports to server, and ends the left run", async () => {
		const { session, agent, worker } = await startSession("G4-crash");
		const alice = await s.n.person("Alice");
		const runGate = makeGate();
		faux.setResponses([
			async (_c, o) => {
				await waitGate(runGate, o?.signal);
				return fauxAssistantMessage("root still running");
			},
			fauxAssistantMessage("new line answer"),
		]);

		await sendPerson(worker, session, alice, ["start root"], "g4c-root");
		await waitBusy(worker, ROOT_CONVERSATION);

		// Crash BEFORE the one commit: abort caller during fork/prep -> nothing committed, old main stays.
		const preAbort = new AbortController();
		preAbort.abort(new Error("crash before commit"));
		const mover = await moverOf(worker);
		await assert.rejects(() =>
			worker.host.root(
				(ctx) => mover.move({ requestId: "g4c-pre", to: { kind: "fresh" }, onRunning: { kind: "stop" } }, ctx),
				withAbortSignal(preAbort.signal, context),
			),
		);
		assert.equal(await workerMain(worker), ROOT_CONVERSATION);
		assert.equal(await serverMain(agent), ROOT_CONVERSATION);

		// Crash AFTER the one commit, BEFORE server hears and BEFORE Durable resumes the left run's abort cleanup.
		reportHook = async () => {
			throw invalid("args", "server temporarily unreachable");
		};
		const open = await worker.harness(context);
		let skippedResume = false;
		(open.durable as unknown as { resume: typeof open.durable.resume }).resume = () => {
			skippedResume = true;
		};

		const moved = await moveAs(
			worker,
			{
				requestId: "g4c-after",
				to: { kind: "fresh" },
				input: { kind: "person", parts: ["go on new"] },
				onRunning: { kind: "stop" },
			},
			alice,
		);
		assert.equal(moved.kind, "moved", JSON.stringify(moved));
		assert.equal(skippedResume, true);

		// Simulate sudden worker crash right here (before report applied and before left run cleanup ran).
		assert.equal(await serverMain(agent), ROOT_CONVERSATION, "server has not heard yet");
		const crashed = worker;
		runGate.resolve();
		await crashed.stop(context);
		stopped.push(crashed);

		// Server is back; restart worker on the same Durable store.
		reportHook = undefined;
		faux.setResponses([fauxAssistantMessage("new line answer after restart")]);
		const restarted = await workerOf(session, crashed.path);
		const restartedOpen = await restarted.harness(context);
		await restartedOpen.ready(context);

		const persisted = await restartedOpen.durable.snapshot(MainDoc, context);
		assert.ok(persisted !== undefined && persisted.main !== null);
		const next = persisted.main;
		assert.notEqual(next, ROOT_CONVERSATION);

		// Restarted worker keeps `next`, reports `next` to server + SessionSummary, and stops the left run on ROOT!
		await eventually(async () => (await workerMain(restarted)) === next);
		await eventually(async () => (await serverMain(agent)) === next);
		await eventually(async () => (await summaryMain(session)) === next);
		await waitIdle(restarted, ROOT_CONVERSATION);
		await waitIdle(restarted, next);
		const afterLeaving = await restartedOpen.durable.snapshot(MainDoc, context);
		assert.equal(afterLeaving?.leaving.length, 0, "left run was stopped and pruned on restart");
	});

	it("moves and runs normally while the server is away, then syncs main to server and pages once server returns", async () => {
		const { session, agent, worker } = await startSession("G4-server-away");
		const alice = await s.n.person("Alice");
		faux.setResponses([fauxAssistantMessage("answered offline")]);

		// Simulate server reports failing continuously while worker moves and runs.
		reportHook = async () => {
			throw invalid("args", "server away");
		};

		const moved = await moveAs(
			worker,
			{
				requestId: "g4-offline-move",
				to: { kind: "fresh" },
				input: { kind: "person", parts: ["hello while server away"] },
				onRunning: { kind: "refuse" },
			},
			alice,
		);
		assert.equal(moved.kind, "moved", JSON.stringify(moved));
		const next = moved.conversation;

		// Worker switches immediately and completes the run while server still sees ROOT.
		await eventually(async () => (await workerMain(worker)) === next);
		await waitIdle(worker, next);
		assert.equal(await serverMain(agent), ROOT_CONVERSATION);
		assert.ok(entryText((await allEntries(worker, next)).at(-1)!).includes("answered offline"));

		// Server returns; trigger reconnect / next report and verify server and SessionSummary converge.
		reportHook = undefined;
		const m2 = await moveAs(worker, {
			requestId: "g4-offline-move-2",
			to: { kind: "fresh" },
			onRunning: { kind: "refuse" },
		});
		assert.equal(m2.kind, "moved");
		await eventually(async () => (await serverMain(agent)) === m2.conversation);
		await eventually(async () => (await summaryMain(session)) === m2.conversation);
	});
});

describe("guarantee 5: concurrency, queue ownership, and caller cancellation", () => {
	it("serializes concurrent moves, refuses stale or invalid ones (main_changed, invalid_target), and treats same-line without input as a no-op", async () => {
		const { worker } = await startSession("G5-serial");
		const alice = await s.n.person("Alice");

		// Moving to current line with an input is refused as invalid_target (F5).
		const sameWithInput = await moveAs(
			worker,
			{
				requestId: "g5-same-input",
				to: { kind: "existing", conversation: ROOT_CONVERSATION },
				input: { kind: "person", parts: ["nope"] },
				onRunning: { kind: "refuse" },
			},
			alice,
		);
		assert.deepEqual(sameWithInput, { kind: "refused", reason: "invalid_target", main: ROOT_CONVERSATION });

		// Moving to current line without an input is a no-op that creates no MainDoc.
		const sameNoop = await moveAs(worker, {
			requestId: "g5-same-noop",
			to: { kind: "existing", conversation: ROOT_CONVERSATION },
			onRunning: { kind: "refuse" },
		});
		assert.equal(sameNoop.kind, "moved");
		assert.equal(sameNoop.conversation, ROOT_CONVERSATION);

		// Two concurrent moves naming `from: ROOT`: first wins, second serialized and refused with `main_changed`.
		const [r1, r2] = await Promise.all([
			moveAs(worker, {
				requestId: "g5-c1",
				from: ROOT_CONVERSATION,
				to: { kind: "fresh" },
				onRunning: { kind: "refuse" },
			}),
			moveAs(worker, {
				requestId: "g5-c2",
				from: ROOT_CONVERSATION,
				to: { kind: "fresh" },
				onRunning: { kind: "refuse" },
			}),
		]);
		assert.equal(r1.kind, "moved");
		assert.deepEqual(r2, { kind: "refused", reason: "main_changed", main: r1.conversation });
	});

	it("caller cancellation before commit leaves without a trace; caller cancellation during commit keeps the queue slot until the commit settles", async () => {
		const { worker } = await startSession("G5-cancel-slot");
		const open = await worker.harness(context);
		const mover = await moverOf(worker);

		// 1. Caller cancels BEFORE commit (during target creation): releases slot immediately and leaves main untouched.
		const realCreate = open.durable.createConversation.bind(open.durable);
		const createEntered = Promise.withResolvers<void>();
		const createRelease = makeGate();
		let interceptCreate = true;
		(open.durable as unknown as { createConversation: typeof open.durable.createConversation }).createConversation =
			async (opts, ctx) => {
				if (interceptCreate) {
					interceptCreate = false;
					createEntered.resolve();
					await waitGate(createRelease, ctx.abortSignal);
					ctx.abortSignal?.throwIfAborted();
				}
				return realCreate(opts, ctx);
			};
		const cancelPre = new AbortController();
		const preMove = worker.host.root(
			(ctx) => mover.move({ requestId: "g5c-pre", to: { kind: "fresh" }, onRunning: { kind: "refuse" } }, ctx),
			withAbortSignal(cancelPre.signal, context),
		);
		await createEntered.promise;
		cancelPre.abort(new Error("caller gave up before commit"));
		await assert.rejects(() => preMove);
		createRelease.resolve();
		assert.equal(await workerMain(worker), ROOT_CONVERSATION);
		assert.equal(await open.durable.snapshot(MainDoc, context), undefined);

		// 2. Caller cancels DURING commit: Move 2 must wait in the queue until Move 1's commit finishes.
		const realCommit = open.durable.commit.bind(open.durable);
		const commitEntered = Promise.withResolvers<void>();
		const commitRelease = makeGate();
		let interceptCommit = true;
		let move1CommitFinished = false;
		(open.durable as unknown as { commit: typeof open.durable.commit }).commit = async (fn, ctx) => {
			if (interceptCommit) {
				interceptCommit = false;
				commitEntered.resolve();
				await commitRelease.promise;
				const result = await realCommit(fn, ctx);
				move1CommitFinished = true;
				return result;
			}
			return realCommit(fn, ctx);
		};

		const cancel1 = new AbortController();
		const move1 = worker.host.root(
			(ctx) => mover.move({ requestId: "g5c-m1", to: { kind: "fresh" }, onRunning: { kind: "refuse" } }, ctx),
			withAbortSignal(cancel1.signal, context),
		);
		await commitEntered.promise;

		cancel1.abort(new Error("caller 1 gave up during commit"));
		await assert.rejects(() => move1);

		let move2Resolved = false;
		const move2 = moveAs(worker, {
			requestId: "g5c-m2",
			from: ROOT_CONVERSATION,
			to: { kind: "fresh" },
			onRunning: { kind: "refuse" },
		}).then((res) => {
			move2Resolved = true;
			return res;
		});

		await new Promise((r) => setTimeout(r, 40));
		assert.equal(move2Resolved, false, "Move 2 must wait while canceled Move 1 finishes its commit");
		assert.equal(move1CommitFinished, false);

		commitRelease.resolve();
		const r2 = await move2;
		assert.equal(move1CommitFinished, true);
		assert.equal(r2.kind, "refused");
		assert.equal(r2.reason, "main_changed");
		assert.notEqual(r2.main, ROOT_CONVERSATION);
	});
});

describe("guarantee 6: self-transition from inside a running tool", () => {
	it("returns without waiting for its own run, moves queued inputs, and terminates the old run even if the tool throws", async () => {
		const { session, worker } = await startSession("G6-self-transition");
		const alice = await s.n.person("Alice");
		let movedTo: ConversationKey | undefined;
		toolEntered = Promise.withResolvers();
		toolGate = makeGate();
		toolAction = async ({ api, move, ctx }) => {
			const res = await move.move(
				{
					requestId: "g6-transition",
					from: conversationKey(api.conversationId),
					to: { kind: "fresh" },
					input: {
						kind: "input",
						text: "transition note",
						author: TREE_AUTHOR,
						entry: { kind: TRANSITION_KIND, data: {} },
					},
					onRunning: { kind: "terminate", taskId: api.taskId },
					follow: true,
				},
				ctx,
			);
			assert.equal(res.kind, "moved");
			movedTo = res.conversation;
			// Throw after moving without returning `control: { terminate: true }`: `afterTools` net must still end old run!
			return { output: "moved", throwAfter: new Error("tool crashed after move") };
		};

		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("test_move", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("new branch answered"),
			fauxAssistantMessage("SHOULD NEVER RUN ON OLD LINE"),
		]);

		await sendPerson(worker, session, alice, ["trigger tool"], "g6-trigger");
		await toolEntered.promise;
		// Queue a person input while the tool is paused; it must transfer to the new line.
		await sendPerson(worker, session, alice, ["arrived during tool"], "g6-during", ROOT_CONVERSATION, "followUp");
		toolGate.resolve();

		await eventually(async () => movedTo !== undefined);
		await waitIdle(worker, ROOT_CONVERSATION);
		await waitIdle(worker, movedTo!);

		// Old line did NOT run a second LLM turn after the tool threw!
		const rootEntries = await allEntries(worker, ROOT_CONVERSATION);
		assert.ok(!rootEntries.some((e) => entryText(e).includes("SHOULD NEVER RUN ON OLD LINE")));

		// New line got transition note + queued person input and answered.
		const newEntries = await allEntries(worker, movedTo!);
		const newInputs = userInputs(newEntries);
		assert.equal(newInputs.length, 2);
		assert.equal(newInputs[0]!.kind, TRANSITION_KIND);
		assert.ok(entryText(newInputs[1]!).includes("arrived during tool"));
		assert.ok(entryText(newEntries.at(-1)!).includes("new branch answered"));
	});

	it("refuses with not_alone when another tool shares the round, and does not deadlock when a stop move waits on a tool that queued a move behind it", async () => {
		const { session, worker } = await startSession("G6-not-alone-deadlock");
		const alice = await s.n.person("Alice");

		// 1. Parallel round with two tools -> refused with `not_alone`.
		let parallelRes: MoveMainResult | undefined;
		toolAction = async ({ api, move, ctx }) => {
			parallelRes = await move.move(
				{
					requestId: "g6-parallel",
					to: { kind: "fresh" },
					onRunning: { kind: "terminate", taskId: api.taskId },
				},
				ctx,
			);
			return { output: "done" };
		};
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("test_move", {}), fauxToolCall("test_side", {})], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("finished parallel"),
		]);
		await sendPerson(worker, session, alice, ["parallel"], "g6-p1");
		await waitIdle(worker, ROOT_CONVERSATION);
		assert.deepEqual(parallelRes, { kind: "refused", reason: "not_alone", main: ROOT_CONVERSATION });

		// 2. Stop move starts while tool is running, tool queues a second move behind it -> must not deadlock!
		toolEntered = Promise.withResolvers();
		toolGate = makeGate();
		const nestedMoveStarted = Promise.withResolvers<void>();
		toolAction = async ({ api, move, ctx }) => {
			nestedMoveStarted.resolve();
			await move.move(
				{ requestId: "g6-nested", to: { kind: "fresh" }, onRunning: { kind: "terminate", taskId: api.taskId } },
				ctx,
			);
			return { output: "unreachable" };
		};
		faux.setResponses([fauxAssistantMessage([fauxToolCall("test_move", {})], { stopReason: "toolUse" })]);
		await sendPerson(worker, session, alice, ["deadlock probe"], "g6-dl");
		await toolEntered.promise;

		const stopMove = moveAs(worker, {
			requestId: "g6-stop-outer",
			to: { kind: "fresh" },
			onRunning: { kind: "stop" },
		});
		toolGate.resolve();
		await nestedMoveStarted.promise;
		const stopRes = await stopMove;
		assert.equal(stopRes.kind, "moved");
		await waitIdle(worker, ROOT_CONVERSATION);
	});
});

describe("review 2 sequences: retries, elevations, follow chains, move-moment sends, reloads, and never-moved cost", () => {
	it("deduplicates repeated unnamed sends across A -> B, named sends across follow chains and A -> B -> A, and repeated elevations whose receipt was lost", async () => {
		const { session, worker } = await startSession("R2-dedup");
		const alice = await s.n.person("Alice");
		const open = await worker.harness(context);
		faux.setResponses([
			fauxAssistantMessage("a1"),
			fauxAssistantMessage("b1"),
			fauxAssistantMessage("elev1"),
			fauxAssistantMessage("f1"),
		]);

		// 1. Unnamed submit(undefined, R) placed on A, then A -> B, then retry submit(undefined, R) -> NO duplicate on B!
		const u1 = await open.submit(
			undefined,
			{ text: "unnamed once", requestId: "r2-unnamed", author: WEBHOOK_AUTHOR },
			context,
		);
		await waitIdle(worker, ROOT_CONVERSATION);
		const m1 = await moveAs(worker, { requestId: "r2-m1", to: { kind: "fresh" }, onRunning: { kind: "refuse" } });
		assert.equal(m1.kind, "moved");
		const lineB = m1.conversation;
		const u2 = await open.submit(
			undefined,
			{ text: "unnamed once", requestId: "r2-unnamed", author: WEBHOOK_AUTHOR },
			context,
		);
		assert.equal(u2, u1, "unnamed retry after A -> B returns original submission on A without duplicating on B");
		assert.equal(userInputs(await allEntries(worker, lineB)).length, 0);

		// 2. Elevation placed on B, receipt lost, move B -> C, retry elevation naming B -> returns existing on B, NO duplicate on C!
		const elevDelivery = {
			kind: "elevation" as const,
			conversation: lineB,
			id: "r2-elev-1",
			text: "elevation ended",
			place: "Pi",
			why: "expired" as const,
		};
		const d1 = await placeRequestDelivery(open, elevDelivery, () => false, context);
		assert.equal(d1.kind, "delivered");
		await waitIdle(worker, lineB);
		const m2 = await moveAs(worker, { requestId: "r2-m2", to: { kind: "fresh" }, onRunning: { kind: "refuse" } });
		assert.equal(m2.kind, "moved");
		const lineC = m2.conversation;
		const d2 = await placeRequestDelivery(open, elevDelivery, () => false, context);
		assert.deepEqual(d2, d1, "retried elevation after move returns original delivery without duplicating on C");
		assert.equal(userInputs(await allEntries(worker, lineC)).length, 0);

		// 3. New elevation naming stale B follows to current main C!
		const elevNew = {
			kind: "elevation" as const,
			conversation: lineB,
			id: "r2-elev-2",
			text: "new elevation on C",
			place: "Pi",
			why: "taken-back" as const,
		};
		await assert.doesNotReject(async () => {
			const d3 = await placeRequestDelivery(open, elevNew, () => false, context);
			assert.equal(d3.kind, "delivered");
		}, "new elevation follows main even without a follow link");
		await waitIdle(worker, lineC);
		assert.ok((await allEntries(worker, lineC)).some((e) => entryText(e).includes("new elevation on C")));

		// 4. Queued named send on C -> moved to D (follow: true) -> return D -> C -> retry naming C -> NO duplicate on C!
		const runGate = makeGate();
		faux.setResponses([
			async (_c, o) => {
				await waitGate(runGate, o?.signal);
				return fauxAssistantMessage("c busy");
			},
			fauxAssistantMessage("d answered"),
		]);
		await sendPerson(worker, session, alice, ["busy on C"], "r2-c-busy", lineC);
		await waitBusy(worker, lineC);
		await sendPerson(worker, session, alice, ["rehomed msg"], "r2-rehome", lineC, "followUp");
		const m3 = await moveAs(worker, {
			requestId: "r2-m3",
			to: { kind: "fresh" },
			follow: true,
			onRunning: { kind: "stop" },
		});
		assert.equal(m3.kind, "moved");
		const lineD = m3.conversation;
		await waitIdle(worker, lineC);
		await waitIdle(worker, lineD);

		const m4 = await moveAs(worker, {
			requestId: "r2-m4",
			to: { kind: "existing", conversation: lineC },
			onRunning: { kind: "refuse" },
		});
		assert.equal(m4.kind, "moved");
		await sendPerson(worker, session, alice, ["rehomed msg"], "r2-rehome", lineC);
		await waitIdle(worker, lineC);
		assert.equal(
			userInputs(await allEntries(worker, lineC)).filter((e) => entryText(e).includes("rehomed msg")).length,
			0,
			"retried send after C -> D -> C finds re-homed submission on D without duplicating on C",
		);
	});

	it("send to the new line at the moment of the move lands behind first and moved queue, never before them", async () => {
		const { session, worker } = await startSession("R2-send-new-line");
		const alice = await s.n.person("Alice");
		faux.setResponses([fauxAssistantMessage("m1"), fauxAssistantMessage("m2")]);

		// Create an existing empty line B that was main once (so it is in `past` while A is main).
		const toB = await moveAs(worker, { requestId: "sn-1", to: { kind: "fresh" }, onRunning: { kind: "refuse" } });
		assert.equal(toB.kind, "moved");
		const lineB = toB.conversation;
		const backA = await moveAs(worker, {
			requestId: "sn-2",
			to: { kind: "existing", conversation: ROOT_CONVERSATION },
			onRunning: { kind: "refuse" },
		});
		assert.equal(backA.kind, "moved");

		// Start a run on A, queue Q1 on A, then concurrently move A -> B (with first F) and send S to B.
		const runGate = makeGate();
		faux.setResponses([
			async (_c, o) => {
				await waitGate(runGate, o?.signal);
				return fauxAssistantMessage("root stop");
			},
			fauxAssistantMessage("b done"),
		]);
		await sendPerson(worker, session, alice, ["busy A"], "sn-busy");
		await waitBusy(worker, ROOT_CONVERSATION);
		await sendPerson(worker, session, alice, ["queued Q1"], "sn-q1");

		const [moved, sendOutcome] = await Promise.all([
			moveAs(
				worker,
				{
					requestId: "sn-move",
					to: { kind: "existing", conversation: lineB },
					input: { kind: "person", parts: ["first F"] },
					onRunning: { kind: "stop" },
				},
				alice,
			),
			sendPerson(worker, session, alice, ["race S"], "sn-race-s", lineB).then(
				() => "accepted" as const,
				() => "refused" as const,
			),
		]);
		assert.equal(moved.kind, "moved", JSON.stringify(moved));
		await waitIdle(worker, ROOT_CONVERSATION);
		await waitIdle(worker, lineB);

		const bInputs = userInputs(await allEntries(worker, lineB));
		assert.ok(entryText(bInputs[0]!).includes("first F"), "first F must be first on B");
		assert.ok(entryText(bInputs[1]!).includes("queued Q1"), "moved Q1 must follow first F");
		if (sendOutcome === "accepted") {
			assert.ok(
				bInputs.length === 3 && entryText(bInputs[2]!).includes("race S"),
				"accepted S must land after F and Q1",
			);
		}
	});

	it("follows inputs across chained follow: true moves, refuses if a later non-follow move abandons the chain, and clears on return", async () => {
		const { session, worker } = await startSession("R2-follow-chain");
		const alice = await s.n.person("Alice");
		faux.setResponses([fauxAssistantMessage("c1"), fauxAssistantMessage("a1")]);

		// A -> B (follow), B -> C (follow): send naming A lands on C.
		const m1 = await moveAs(worker, {
			requestId: "fc-1",
			to: { kind: "fresh" },
			follow: true,
			onRunning: { kind: "refuse" },
		});
		assert.equal(m1.kind, "moved");
		const lineB = m1.conversation;
		const m2 = await moveAs(worker, {
			requestId: "fc-2",
			to: { kind: "fresh" },
			follow: true,
			onRunning: { kind: "refuse" },
		});
		assert.equal(m2.kind, "moved");
		const lineC = m2.conversation;

		await sendPerson(worker, session, alice, ["follows A->B->C"], "fc-send-1", ROOT_CONVERSATION);
		await waitIdle(worker, lineC);
		assert.ok(userInputs(await allEntries(worker, lineC)).some((e) => entryText(e).includes("follows A->B->C")));

		// Now C -> D WITHOUT follow: stale send naming A or B must be REFUSED (must not land on unshown C!).
		const m3 = await moveAs(worker, { requestId: "fc-3", to: { kind: "fresh" }, onRunning: { kind: "refuse" } });
		assert.equal(m3.kind, "moved");
		await refused(
			sendPerson(worker, session, alice, ["stale A after non-follow"], "fc-send-2", ROOT_CONVERSATION),
			"forbidden",
		);
		await refused(sendPerson(worker, session, alice, ["stale B after non-follow"], "fc-send-3", lineB), "forbidden");

		// Return D -> A: A is main again, sends to A succeed, and moving A -> E without follow refuses A.
		const m4 = await moveAs(worker, {
			requestId: "fc-4",
			to: { kind: "existing", conversation: ROOT_CONVERSATION },
			onRunning: { kind: "refuse" },
		});
		assert.equal(m4.kind, "moved");
		await sendPerson(worker, session, alice, ["on A again"], "fc-send-4", ROOT_CONVERSATION);
		await waitIdle(worker, ROOT_CONVERSATION);
		const m5 = await moveAs(worker, { requestId: "fc-5", to: { kind: "fresh" }, onRunning: { kind: "refuse" } });
		assert.equal(m5.kind, "moved");
		await refused(sendPerson(worker, session, alice, ["stale A again"], "fc-send-5", ROOT_CONVERSATION), "forbidden");
	});

	it("reloading harness or sessions after a move preserves the main conversation in MainDoc", async () => {
		const { session, agent, worker } = await startSession("R2-reloads");
		const alice = await s.n.person("Alice");
		faux.setResponses([fauxAssistantMessage("after reload")]);

		// Move A -> B while server reports are blocked, then reload `sessions`, then reload `harness`.
		reportHook = async () => {
			throw invalid("args", "server away during reload");
		};
		const moved = await moveAs(worker, { requestId: "rel-1", to: { kind: "fresh" }, onRunning: { kind: "refuse" } });
		assert.equal(moved.kind, "moved", JSON.stringify(moved));
		const lineB = moved.conversation;
		await eventually(async () => (await workerMain(worker)) === lineB);

		// Reload sessions facet: SessionSettings must stay on lineB even though server still says ROOT!
		await worker.reload(SESSIONS, context);
		await eventually(async () => (await workerMain(worker)) === lineB);
		assert.equal(await serverMain(agent), ROOT_CONVERSATION);

		// Reload harness facet: MainDoc is re-read from Durable on open(), SessionSettings stays on lineB!
		await worker.reload((await harnessFacet(context)).name, context);
		await eventually(async () => (await workerMain(worker)) === lineB);

		// Re-enable server reports and send on lineB: works cleanly and server converges to lineB.
		reportHook = undefined;
		await sendPerson(worker, session, alice, ["works after both reloads"], "rel-send", lineB);
		await waitIdle(worker, lineB);
		await eventually(async () => (await serverMain(agent)) === lineB);
	});

	it("never-moved session creates neither MainDoc nor empty ChatDoc on ordinary sends, and reports never override legacy AgentKind.setMain", async () => {
		const { session, agent, worker } = await startSession("R2-never-moved");
		const alice = await s.n.person("Alice");
		faux.setResponses([fauxAssistantMessage("ordinary answer")]);

		await sendPerson(worker, session, alice, ["ordinary message"], "nm-1");
		await waitIdle(worker, ROOT_CONVERSATION);

		const open = await worker.harness(context);
		assert.equal(
			await open.durable.snapshot(MainDoc, context),
			undefined,
			"no MainDoc created on never-moved session",
		);
		assert.equal(
			await open.durable.snapshot(ChatDoc, ROOT_CONVERSATION_ID, context),
			undefined,
			"no empty ChatDoc created when nobody chatted",
		);

		// Legacy AgentKind.setMain still works on a never-moved session and is never reverted by worker reports.
		const legacyBranch = conversationKey(
			(await open.durable.createConversation({ ownership: { kind: "ownerless" } }, context)).id,
		);
		await s.store.setMain({ agentThing: agent, conversation: legacyBranch }, context);
		await eventually(async () => (await workerMain(worker)) === legacyBranch);
		assert.equal(await serverMain(agent), legacyBranch);
	});

	it("F2: failed first move after staging MainDoc leaves legacy non-root main intact for subsequent sends", async () => {
		const { session, agent, worker } = await startSession("F2-missing-main");
		const alice = await s.n.person("Alice");
		faux.setResponses([fauxAssistantMessage("on legacy"), fauxAssistantMessage("after real move")]);

		const open = await worker.harness(context);
		const legacyBranch = conversationKey(
			(await open.durable.createConversation({ ownership: { kind: "ownerless" } }, context)).id,
		);
		await s.store.setMain({ agentThing: agent, conversation: legacyBranch }, context);
		await eventually(async () => (await workerMain(worker)) === legacyBranch);

		// Simulate a non-fatal failure right after `markMainDoc()` during the first move commit so the latch is set
		// while `MainDoc` has no committed main yet.
		const realMark = open.markMainDoc.bind(open);
		let failOnce = true;
		(open as { markMainDoc: () => void }).markMainDoc = () => {
			realMark();
			if (failOnce) {
				failOnce = false;
				throw invalid("args", "injected staging failure");
			}
		};
		try {
			await assert.rejects(() =>
				moveAs(worker, { requestId: "f2-fail", to: { kind: "fresh" }, onRunning: { kind: "refuse" } }),
			);
		} finally {
			(open as { markMainDoc: () => void }).markMainDoc = realMark;
		}

		// Unnamed send right behind the failed move must land on `legacyBranch`, NOT on root "1".
		await sendServer(worker, session, "land on legacy", "f2-send-1");
		await waitIdle(worker, legacyBranch);
		assert.equal(await workerMain(worker), legacyBranch);
		assert.equal(await serverMain(agent), legacyBranch);
		assert.ok(
			userInputs(await allEntries(worker, legacyBranch)).some((e) => entryText(e).includes("land on legacy")),
		);
		assert.equal(userInputs(await allEntries(worker, ROOT_CONVERSATION)).length, 0);

		// A later real move from `legacyBranch` still works cleanly.
		const moved = await moveAs(
			worker,
			{
				requestId: "f2-ok",
				to: { kind: "fresh" },
				input: { kind: "person", parts: ["now moving"] },
				onRunning: { kind: "refuse" },
			},
			alice,
		);
		assert.equal(moved.kind, "moved", JSON.stringify(moved));
		assert.equal(moved.from, legacyBranch);
		await waitIdle(worker, moved.conversation);
		assert.equal(await workerMain(worker), moved.conversation);
	});

	it("F3: retired sessions mover ends without committing after its replacement has moved", async () => {
		const { worker } = await startSession("F3-retired-mover");
		const alice = await s.n.person("Alice");
		faux.setResponses([fauxAssistantMessage("ok")]);

		const open = await worker.harness(context);
		const oldMover = await moverOf(worker);
		const entered = Promise.withResolvers<void>();
		const release = makeGate();
		const realFit = open.fitMentions.bind(open);
		let gateOnce = true;
		(open as { fitMentions: typeof open.fitMentions }).fitMentions = async (conv, mentions, ctx) => {
			if (gateOnce) {
				gateOnce = false;
				entered.resolve();
				await waitGate(release, undefined);
			}
			return realFit(conv, mentions, ctx);
		};

		// Start M1 on the old mover with no explicit `from`, paused inside `prepareInput`.
		const m1 = worker.host.root(
			(ctx) =>
				oldMover.move(
					{
						requestId: "f3-old",
						to: { kind: "fresh" },
						input: { kind: "person", parts: ["from retired mover"] },
						onRunning: { kind: "refuse" },
					},
					ctx,
				),
			context,
			{ principal: alice },
		);
		await entered.promise;

		// Reload sessions facet and commit M2 on the replacement mover.
		await worker.reload(SESSIONS, context);
		const reg = await worker.host.registry(MainLine, context, { readyTimeout: 500 });
		const newMover = await until(
			reg,
			(each) => each !== undefined && each !== oldMover,
			within("replacement MainLine", context),
		);
		assert.notEqual(newMover, oldMover, "reload must replace MainLine mover");
		const m2 = await moveAs(worker, { requestId: "f3-new", to: { kind: "fresh" }, onRunning: { kind: "refuse" } });
		assert.equal(m2.kind, "moved", JSON.stringify(m2));
		const lineB = m2.conversation;

		// Release M1: the retired mover must end without committing or rebasing onto lineB.
		release.resolve();
		await assert.rejects(() => m1);
		assert.equal(await workerMain(worker), lineB);
		assert.equal(userInputs(await allEntries(worker, lineB)).length, 0);
	});

	it("F3: first move omitting from refuses main_changed if legacy setMain moved main during preparation", async () => {
		const { agent, worker } = await startSession("F3-legacy-setmain-race");
		const alice = await s.n.person("Alice");
		const open = await worker.harness(context);
		const legacyC = conversationKey(
			(await open.durable.createConversation({ ownership: { kind: "ownerless" } }, context)).id,
		);
		const entered = Promise.withResolvers<void>();
		const release = makeGate();
		const realFit = open.fitMentions.bind(open);
		let gateOnce = true;
		(open as { fitMentions: typeof open.fitMentions }).fitMentions = async (conv, mentions, ctx) => {
			if (gateOnce) {
				gateOnce = false;
				entered.resolve();
				await waitGate(release, undefined);
			}
			return realFit(conv, mentions, ctx);
		};

		const racingMove = moveAs(
			worker,
			{
				requestId: "f3-race",
				to: { kind: "fresh" },
				input: { kind: "person", parts: ["prepared on root"] },
				onRunning: { kind: "refuse" },
			},
			alice,
		);
		await entered.promise;
		await s.store.setMain({ agentThing: agent, conversation: legacyC }, context);
		await eventually(async () => (await workerMain(worker)) === legacyC);
		release.resolve();

		const raced = await racingMove;
		assert.deepEqual(raced, { kind: "refused", reason: "main_changed", main: legacyC });
		assert.equal(await workerMain(worker), legacyC);
	});

	it("F4: with MainDoc, named ownerless lines outside main and past are refused even when empty, while subagent lines stay reachable", async () => {
		const { session, agent, worker } = await startSession("F4-unshown-ownerless");
		const alice = await s.n.person("Alice");
		faux.setResponses([fauxAssistantMessage("root msg"), fauxAssistantMessage("subagent answer")]);

		// Write to ROOT, then legacy-switch to `legacyA`, then MainLine-move `legacyA -> lineB` so ROOT is NOT in `past`.
		await sendPerson(worker, session, alice, ["on root"], "f4-root-1", ROOT_CONVERSATION);
		await waitIdle(worker, ROOT_CONVERSATION);

		const open = await worker.harness(context);
		const legacyA = conversationKey(
			(await open.durable.createConversation({ ownership: { kind: "ownerless" } }, context)).id,
		);
		await s.store.setMain({ agentThing: agent, conversation: legacyA }, context);
		await eventually(async () => (await workerMain(worker)) === legacyA);

		const moved = await moveAs(worker, { requestId: "f4-m1", to: { kind: "fresh" }, onRunning: { kind: "refuse" } });
		assert.equal(moved.kind, "moved", JSON.stringify(moved));
		const lineB = moved.conversation;

		// Create an empty unpromoted ownerless branch and a task-owned subagent line.
		const unpromoted = conversationKey(
			(await open.durable.createConversation({ ownership: { kind: "ownerless" } }, context)).id,
		);
		const subKey = conversationKey(
			await open.durable.commit(async (tx) => {
				const taskId = await tx.createTask(ANCHOR_TASK, null, {
					ownership: { kind: "conversation" },
					conversationId: conversationId(lineB),
					background: true,
				});
				return (await tx.createConversation({ ownership: { kind: "task", taskId } })).id;
			}, context),
		);

		// Pre-MainLine ROOT (not in `past`) is refused for sends and chat.
		await refused(
			sendPerson(worker, session, alice, ["stale root"], "f4-stale-root", ROOT_CONVERSATION),
			"forbidden",
		);
		await refused(
			sendPerson(worker, session, alice, ["chat on root"], "f4-chat-root", ROOT_CONVERSATION, "followUp", "people"),
			"forbidden",
		);

		// Empty unpromoted ownerless branch (not in `past`) is ALSO refused (no first-send exemption once MainDoc exists).
		await refused(sendPerson(worker, session, alice, ["sneak onto empty"], "f4-empty", unpromoted), "forbidden");
		await refused(
			sendPerson(worker, session, alice, ["chat on empty"], "f4-chat-empty", unpromoted, "followUp", "people"),
			"forbidden",
		);

		// Subagent-owned line outside `main` and `past` stays reachable.
		await sendPerson(worker, session, alice, ["hello subagent"], "f4-sub", subKey);
		await waitIdle(worker, subKey);
		assert.ok(userInputs(await allEntries(worker, subKey)).some((e) => entryText(e).includes("hello subagent")));
	});

	it("F1: stop at a tool boundary marks abort inside the move commit so the left line starts zero further model requests or tools", async () => {
		const { session, worker } = await startSession("F1-stop-tool-boundary");
		const alice = await s.n.person("Alice");

		let rootModelCallsAfterMove = 0;
		let rootToolStartsAfterMove = 0;
		let movedCommitted = false;

		toolEntered = Promise.withResolvers<void>();
		toolGate = makeGate();
		toolAction = async () => {
			if (movedCommitted) rootToolStartsAfterMove++;
			return { output: "tool finished" };
		};

		const hasText = (ctx: { readonly messages: readonly { readonly content: unknown }[] }, needle: string): boolean =>
			ctx.messages.some((m) =>
				typeof m.content === "string"
					? m.content.includes(needle)
					: Array.isArray(m.content) &&
						m.content.some(
							(p) => typeof p === "object" && p !== null && "text" in p && String(p.text).includes(needle),
						),
			);

		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("test_move", {})], { stopReason: "toolUse" }),
			async (ctx) => {
				const isNewLine = hasText(ctx, "new line prompt");
				if (!isNewLine && movedCommitted) rootModelCallsAfterMove++;
				return fauxAssistantMessage(isNewLine ? "new line answered" : "UNEXPECTED ROOT MODEL CALL");
			},
			async (ctx) => {
				const isNewLine = hasText(ctx, "new line prompt");
				if (!isNewLine && movedCommitted) rootModelCallsAfterMove++;
				return fauxAssistantMessage(isNewLine ? "new line answered" : "UNEXPECTED ROOT MODEL CALL");
			},
		]);

		await sendPerson(worker, session, alice, ["run tool on root"], "f1-tb-1");
		await toolEntered.promise;

		// Trigger stop-move while the tool is at its boundary: move returns once committed with the task abort-marked.
		const open = await worker.harness(context);
		const leftTaskId = (await open.durable.snapshot(LiveDoc, ROOT_CONVERSATION_ID, context))!.run!.taskId;

		const moved = await moveAs(
			worker,
			{
				requestId: "f1-tb-move",
				to: { kind: "fresh" },
				input: { kind: "person", parts: ["new line prompt"] },
				onRunning: { kind: "stop" },
			},
			alice,
		);
		assert.equal(moved.kind, "moved", JSON.stringify(moved));
		movedCommitted = true;
		const taskRec = await open.durable.getTask(leftTaskId, context);
		assert.equal(taskRec?.abortRequested, true, "left generation task must be abortRequested in the move commit");
		toolGate!.resolve();
		await waitIdle(worker, ROOT_CONVERSATION);
		await waitIdle(worker, moved.conversation);

		assert.equal(rootModelCallsAfterMove, 0, "left line must make zero model requests after stop move");
		assert.equal(rootToolStartsAfterMove, 0, "left line must start zero tools after stop move");
	});

	it("F1: crash right after a stop commit or a terminate commit starts zero model requests or tools on the left line on restart", async () => {
		// Part A: crash right after a `stop` commit (at a tool boundary) before any post-commit work runs.
		const { session, worker } = await startSession("F1-crash-stop");
		const alice = await s.n.person("Alice");

		let rootModelCallsAfterCrash = 0;
		let rootToolStartsAfterCrash = 0;
		let crashedNow = false;

		toolEntered = Promise.withResolvers<void>();
		toolGate = makeGate();
		toolAction = async () => {
			if (crashedNow) rootToolStartsAfterCrash++;
			return { output: "done" };
		};

		const hasText = (ctx: { readonly messages: readonly { readonly content: unknown }[] }, needle: string): boolean =>
			ctx.messages.some((m) =>
				typeof m.content === "string"
					? m.content.includes(needle)
					: Array.isArray(m.content) &&
						m.content.some(
							(p) => typeof p === "object" && p !== null && "text" in p && String(p.text).includes(needle),
						),
			);

		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("test_move", {})], { stopReason: "toolUse" }),
			async (ctx) => {
				const isNew = hasText(ctx, "after stop crash");
				if (!isNew && crashedNow) rootModelCallsAfterCrash++;
				return fauxAssistantMessage(isNew ? "new answered" : "UNEXPECTED ROOT");
			},
			async (ctx) => {
				const isNew = hasText(ctx, "after stop crash");
				if (!isNew && crashedNow) rootModelCallsAfterCrash++;
				return fauxAssistantMessage(isNew ? "new answered" : "UNEXPECTED ROOT");
			},
		]);

		await sendPerson(worker, session, alice, ["start tool"], "f1-cs-1");
		await toolEntered.promise;

		const open = await worker.harness(context);
		(open.durable as unknown as { resume: typeof open.durable.resume }).resume = () => {};

		const moved = await moveAs(
			worker,
			{
				requestId: "f1-cs-move",
				to: { kind: "fresh" },
				input: { kind: "person", parts: ["after stop crash"] },
				onRunning: { kind: "stop" },
			},
			alice,
		);
		assert.equal(moved.kind, "moved", JSON.stringify(moved));

		// Crash right after the commit!
		crashedNow = true;
		const crashedPath = worker.path;
		toolGate.resolve();
		await worker.stop(context);
		stopped.push(worker);

		const restarted = await workerOf(session, crashedPath);
		const rOpen = await restarted.harness(context);
		await rOpen.ready(context);
		const nextLine = (await rOpen.durable.snapshot(MainDoc, context))!.main!;
		await waitIdle(restarted, ROOT_CONVERSATION);
		await waitIdle(restarted, nextLine);
		assert.equal(rootModelCallsAfterCrash, 0, "left line must issue zero model requests after stop-move crash");
		assert.equal(rootToolStartsAfterCrash, 0, "left line must start zero tools after stop-move crash");
		await restarted.close(context);
		w = undefined;

		// Part B: crash right after a `terminate` self-move commit (before the tool returns)!
		const s2 = await startSession("F1-crash-terminate");
		let termModelCallsAfterCrash = 0;
		let termToolStartsAfterCrash = 0;
		let termCrashed = false;
		const termMoved = Promise.withResolvers<ConversationKey>();
		const holdToolAfterMove = makeGate();

		toolEntered = undefined;
		toolGate = undefined;
		toolAction = async ({ api, move, ctx }) => {
			if (termCrashed) {
				termToolStartsAfterCrash++;
				return { output: "SHOULD NOT RE-RUN" };
			}
			const res = await move.move(
				{
					requestId: "f1-ct-move",
					to: { kind: "fresh" },
					input: { kind: "input", text: "after terminate crash", author: WEBHOOK_AUTHOR },
					onRunning: { kind: "terminate", taskId: api.taskId },
				},
				ctx,
			);
			assert.equal(res.kind, "moved");
			termMoved.resolve(res.conversation);
			// Hang while executing until worker shutdown interrupts us (simulating crash right after commit!).
			await waitGate(holdToolAfterMove, ctx.abortSignal);
			return { output: "interrupted" };
		};

		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("test_move", {})], { stopReason: "toolUse" }),
			async (ctx) => {
				const isNew = hasText(ctx, "after terminate crash");
				if (!isNew && termCrashed) termModelCallsAfterCrash++;
				return fauxAssistantMessage(isNew ? "new terminate line answered" : "UNEXPECTED TERMINATE ROOT");
			},
			async (ctx) => {
				const isNew = hasText(ctx, "after terminate crash");
				if (!isNew && termCrashed) termModelCallsAfterCrash++;
				return fauxAssistantMessage(isNew ? "new terminate line answered" : "UNEXPECTED TERMINATE ROOT");
			},
		]);

		await sendPerson(s2.worker, s2.session, alice, ["start self-move tool"], "f1-ct-1");
		const termNext = await termMoved.promise;
		const beforeCrash = await s2.worker.harness(context);
		const generation = (await beforeCrash.durable.snapshot(LiveDoc, ROOT_CONVERSATION_ID, context))!.run!.taskId;

		// Stop the worker while the tool is STILL paused (never having returned!), then reopen on the same store!
		termCrashed = true;
		const termPath = s2.worker.path;
		await s2.worker.stop(context);
		holdToolAfterMove.resolve();
		stopped.push(s2.worker);

		const termRestarted = await workerOf(s2.session, termPath);
		const termOpen = await termRestarted.harness(context);
		// `open()` must abort-mark the left run and clear `leaving` BEFORE `ready()`/`resume()` can run a single step.
		assert.equal(
			(await termOpen.durable.snapshot(MainDoc, context))?.leaving.length,
			0,
			"leaving must be reconciled before Durable resumes",
		);
		assert.equal(
			(await termOpen.durable.getTask(generation, context))?.abortRequested,
			true,
			"restart must abort-mark the self-moving generation",
		);
		await termOpen.ready(context);
		await waitIdle(termRestarted, ROOT_CONVERSATION);
		await waitIdle(termRestarted, termNext);

		assert.equal(termToolStartsAfterCrash, 0, "left line must not re-run the tool after terminate-move crash");
		assert.equal(termModelCallsAfterCrash, 0, "left line must make zero model requests after terminate-move crash");
	});

	it("G1: question answers before, during (abort handler held), and after a move are each delivered once on main, and top-level notices follow main and deduplicate", async () => {
		const { session, worker } = await startSession("G1-answers-and-notices");
		const alice = await s.n.person("Alice");
		toolEntered = Promise.withResolvers<void>();
		// Gate ignores abort so ROOT's abort handler stays held (`LiveDoc.run !== undefined`) across the "during" delivery.
		const holdAbort = makeGate();
		toolGate = holdAbort;
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("test_move", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("lineB handled before"),
			fauxAssistantMessage("lineB handled during"),
			fauxAssistantMessage("lineB handled after"),
			fauxAssistantMessage("lineB handled notice"),
		]);

		await sendPerson(worker, session, alice, ["start tool on root"], "g1-busy");
		await toolEntered.promise;
		const open = await worker.harness(context);

		// 1. Before move: queue a question answer and a top-level status notice on busy ROOT.
		const answerBefore = {
			kind: "settled" as const,
			request: "req-g1-before" as RequestId,
			conversation: ROOT_CONVERSATION,
			toolCall: "tc-before",
			status: "resolved" as const,
			answer: { text: "before move" },
		};
		const noticeBefore = {
			kind: "notice" as const,
			request: "req-g1-notice" as RequestId,
			conversation: ROOT_CONVERSATION,
			status: "resolved" as const,
		};
		const deliverBefore = placeRequestDelivery(open, answerBefore, () => false, context);
		const deliverNotice = placeRequestDelivery(open, noticeBefore, () => false, context);
		await eventually(
			async () =>
				(await open.durable.commit(
					(tx) => tx.submissionByRequest(ROOT_CONVERSATION_ID, "settled:req-g1-before"),
					context,
				)) !== undefined &&
				(await open.durable.commit(
					(tx) => tx.submissionByRequest(ROOT_CONVERSATION_ID, "notice:req-g1-notice"),
					context,
				)) !== undefined,
		);

		// Move ROOT -> lineB while ROOT's tool holds its abort handler open.
		const moved = await moveAs(worker, { requestId: "g1-m1", to: { kind: "fresh" }, onRunning: { kind: "stop" } });
		assert.equal(moved.kind, "moved", JSON.stringify(moved));
		const lineB = moved.conversation;

		// Confirm ROOT's abort handler is still held (`LiveDoc.run !== undefined`).
		assert.notEqual(
			(await open.durable.snapshot(LiveDoc, ROOT_CONVERSATION_ID, context))?.run,
			undefined,
			"ROOT abort handler must still be held during the second answer",
		);
		const rBefore = await deliverBefore;
		const rNotice = await deliverNotice;
		assert.equal(rBefore.kind, "delivered");
		assert.equal(rNotice.kind, "delivered");

		// 2. During move (abort handler STILL held): answer naming ROOT routes straight to lineB and delivers without waiting on ROOT.
		const answerDuring = {
			kind: "settled" as const,
			request: "req-g1-during" as RequestId,
			conversation: ROOT_CONVERSATION,
			toolCall: "tc-during",
			status: "resolved" as const,
			answer: { text: "during move" },
		};
		const rDuring = await placeRequestDelivery(open, answerDuring, () => false, context);
		assert.equal(rDuring.kind, "delivered");

		// Release ROOT's abort handler and let ROOT finish stopping.
		holdAbort.resolve();
		await waitIdle(worker, ROOT_CONVERSATION);
		await waitIdle(worker, lineB);

		// 3. After move (ROOT idle): answer naming ROOT still routes to lineB.
		const answerAfter = {
			kind: "settled" as const,
			request: "req-g1-after" as RequestId,
			conversation: ROOT_CONVERSATION,
			toolCall: "tc-after",
			status: "resolved" as const,
			answer: { text: "after move" },
		};
		const rAfter = await placeRequestDelivery(open, answerAfter, () => false, context);
		assert.equal(rAfter.kind, "delivered");
		await waitIdle(worker, lineB);

		// Retrying all four naming original ROOT returns the exact same receipts without duplicating.
		assert.deepEqual(await placeRequestDelivery(open, answerBefore, () => false, context), rBefore);
		assert.deepEqual(await placeRequestDelivery(open, answerDuring, () => false, context), rDuring);
		assert.deepEqual(await placeRequestDelivery(open, answerAfter, () => false, context), rAfter);
		assert.deepEqual(await placeRequestDelivery(open, noticeBefore, () => false, context), rNotice);

		assert.equal((await allEntries(worker, ROOT_CONVERSATION)).filter((e) => e.kind === "pi.things.reply").length, 0);
		assert.equal(
			(await allEntries(worker, ROOT_CONVERSATION)).filter((e) => e.kind === "pi.things.request-status").length,
			0,
		);
		assert.equal((await allEntries(worker, lineB)).filter((e) => e.kind === "pi.things.reply").length, 3);
		assert.equal((await allEntries(worker, lineB)).filter((e) => e.kind === "pi.things.request-status").length, 1);
	});

	it("G1: joined card and notice for main and a subagent in a moved session are both written and isolated", async () => {
		const { worker } = await startSession("G1-joined-card-and-notice");
		faux.setResponses([fauxAssistantMessage("main got notice"), fauxAssistantMessage("sub got notice")]);

		const moved = await moveAs(worker, { requestId: "g1j-m1", to: { kind: "fresh" }, onRunning: { kind: "refuse" } });
		assert.equal(moved.kind, "moved", JSON.stringify(moved));
		const lineB = moved.conversation;

		const open = await worker.harness(context);
		const subKey = conversationKey(
			await open.durable.commit(async (tx) => {
				const taskId = await tx.createTask(ANCHOR_TASK, null, {
					ownership: { kind: "conversation" },
					conversationId: conversationId(lineB),
					background: true,
				});
				return (await tx.createConversation({ ownership: { kind: "task", taskId } })).id;
			}, context),
		);

		// Same request ID for a joined elevation card on main and on subagent: both must be written separately.
		// A card naming a past line also writes on that named line only (never redirected to main).
		const req = "req-g1-joined" as RequestId;
		const mainCard = await placeRequestDelivery(
			open,
			{ kind: "card", request: req, conversation: lineB, toolCall: "tc-main" },
			() => false,
			context,
		);
		const subCard = await placeRequestDelivery(
			open,
			{ kind: "card", request: req, conversation: subKey, toolCall: "tc-sub" },
			() => false,
			context,
		);
		const pastCard = await placeRequestDelivery(
			open,
			{ kind: "card", request: req, conversation: ROOT_CONVERSATION, toolCall: "tc-past" },
			() => false,
			context,
		);
		assert.equal(mainCard.kind, "delivered");
		assert.equal(subCard.kind, "delivered");
		assert.equal(pastCard.kind, "delivered");
		assert.deepEqual(subCard.ancestors, [lineB]);
		assert.equal((await allEntries(worker, lineB)).filter((e) => e.kind === "pi.things.request").length, 1);
		assert.equal((await allEntries(worker, subKey)).filter((e) => e.kind === "pi.things.request").length, 1);
		assert.equal(
			(await allEntries(worker, ROOT_CONVERSATION)).filter((e) => e.kind === "pi.things.request").length,
			1,
		);

		// Same request ID for a status notice on main and on subagent: subagent lookup must stay on subKey only.
		const mainNotice = await placeRequestDelivery(
			open,
			{ kind: "notice", request: req, conversation: lineB, status: "resolved" },
			() => false,
			context,
		);
		const subNotice = await placeRequestDelivery(
			open,
			{ kind: "notice", request: req, conversation: subKey, status: "resolved" },
			() => false,
			context,
		);
		assert.equal(mainNotice.kind, "delivered");
		assert.equal(subNotice.kind, "delivered");
		assert.deepEqual(subNotice.ancestors, [lineB], "a subagent notice must not reuse main’s receipt");
		await waitIdle(worker, lineB);
		await waitIdle(worker, subKey);
		assert.equal((await allEntries(worker, lineB)).filter((e) => e.kind === "pi.things.request-status").length, 1);
		assert.equal((await allEntries(worker, subKey)).filter((e) => e.kind === "pi.things.request-status").length, 1);
	});

	it("G1: repeated notice around legacy setMain without MainDoc stays on its named line and deduplicates", async () => {
		const { agent, worker } = await startSession("G1-legacy-notice");
		faux.setResponses([fauxAssistantMessage("root handled legacy notice")]);
		const open = await worker.harness(context);
		const branchB = conversationKey(
			(await open.durable.createConversation({ ownership: { kind: "ownerless" } }, context)).id,
		);
		const branchC = conversationKey(
			(await open.durable.createConversation({ ownership: { kind: "ownerless" } }, context)).id,
		);

		// Switch main to B via legacy `setMain` (no MainDoc).
		await s.store.setMain({ agentThing: agent, conversation: branchB }, context);
		await eventually(async () => (await workerMain(worker)) === branchB);

		const notice = {
			kind: "notice" as const,
			request: "req-g1-legacy" as RequestId,
			conversation: ROOT_CONVERSATION,
			status: "resolved" as const,
		};
		const r1 = await placeRequestDelivery(open, notice, () => false, context);
		assert.equal(r1.kind, "delivered");
		await waitIdle(worker, ROOT_CONVERSATION);

		// Switch main again to C via legacy `setMain`, then retry the same notice naming ROOT.
		await s.store.setMain({ agentThing: agent, conversation: branchC }, context);
		await eventually(async () => (await workerMain(worker)) === branchC);

		const r2 = await placeRequestDelivery(open, notice, () => false, context);
		assert.deepEqual(r2, r1);
		assert.equal(
			(await allEntries(worker, ROOT_CONVERSATION)).filter((e) => e.kind === "pi.things.request-status").length,
			1,
		);
		assert.equal((await allEntries(worker, branchB)).filter((e) => e.kind === "pi.things.request-status").length, 0);
		assert.equal((await allEntries(worker, branchC)).filter((e) => e.kind === "pi.things.request-status").length, 0);
	});

	it("G2: waitForPlacement re-acquires the new conversation handle when a move happens between taking the handle and committing", async () => {
		// Only the first steer starts B's run; the moved elevation stays queued when that run fails.
		steeringMode = "one-at-a-time";
		const { session, worker } = await startSession("G2-waiter-handle-rehome");
		const alice = await s.n.person("Alice");

		const aBusyEntered = Promise.withResolvers<void>();
		const aBusyGate = makeGate();
		faux.setResponses([
			async (_c, o) => {
				aBusyEntered.resolve();
				await waitGate(aBusyGate, o?.signal);
				return fauxAssistantMessage("A stopped");
			},
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 invalid api key" }),
			// B's continuation run after G2 re-acquires handle B and admits `continue` on B.
			fauxAssistantMessage("B recovered moved elevation"),
		]);

		const open = await worker.harness(context);
		// Start a busy run on A.
		await sendPerson(worker, session, alice, ["busy on A"], "g2-a-busy", ROOT_CONVERSATION);
		await aBusyEntered.promise;

		// Intercept `waitForPlacement` right after `open.place` returns: after it takes handle A, pause right before
		// its `durable.commit`, move A -> B, fail B so the elevation stays queued on idle failed B, then release.
		const realPlace = open.place.bind(open);
		const realConversation = open.durable.conversation.bind(open.durable);
		const realCommit = open.durable.commit.bind(open.durable);
		let armed = false;
		let handleATaken = false;
		let pausedCommit = false;
		let continuesOnA = 0;
		const waiterPaused = Promise.withResolvers<void>();
		const releaseWaiter = makeGate();

		const instrumentedOpen = {
			...open,
			place: async <T>(opts: Parameters<typeof open.place<T>>[0], ctx: Context) => {
				const res = await realPlace(opts, ctx);
				armed = true;
				return res;
			},
		};
		(open.durable as unknown as { conversation: typeof open.durable.conversation }).conversation = async (
			id,
			ctx,
		) => {
			const conv = await realConversation(id, ctx);
			if (armed && !handleATaken && id === ROOT_CONVERSATION_ID && conv !== undefined) {
				handleATaken = true;
				const realAdmit = conv.admit.bind(conv);
				return {
					...conv,
					admit: (tx, draft) => {
						if (draft.type === "continue") continuesOnA++;
						return realAdmit(tx, draft);
					},
				};
			}
			return conv;
		};
		(open.durable as unknown as { commit: typeof open.durable.commit }).commit = async (fn, ctx) => {
			if (handleATaken && !pausedCommit) {
				pausedCommit = true;
				waiterPaused.resolve();
				await releaseWaiter.promise;
			}
			return realCommit(fn, ctx);
		};

		const elevPromise = placeRequestDelivery(
			instrumentedOpen,
			{
				kind: "elevation",
				id: "elev-g2-1",
				conversation: ROOT_CONVERSATION,
				text: "elevation survives handle-to-commit move",
				place: "Pi",
				why: "taken-back",
			},
			() => false,
			context,
		);
		await waiterPaused.promise;

		// While the waiter holds A's handle, move to B and let its first input fail.
		const m3 = await moveAs(worker, {
			requestId: "g2-m3",
			to: { kind: "fresh" },
			input: { kind: "input", text: "fail on B", author: WEBHOOK_AUTHOR },
			onRunning: { kind: "stop" },
		});
		assert.equal(m3.kind, "moved", JSON.stringify(m3));
		const lineB = m3.conversation;
		const id = conversationId(lineB);
		await waitIdle(worker, ROOT_CONVERSATION);
		await waitIdle(worker, lineB);
		const queuedOnB = await realCommit((tx) => tx.submissionByRequest(id, "elev-g2-1"), context);
		assert.equal(queuedOnB?.status, "queued");
		assert.equal((await open.durable.snapshot(LiveDoc, id, context))?.runFailure?.reason, "model_error");

		// Release `waitForPlacement`: it must NOT admit `continue` through handle A; it must re-acquire B and deliver on B.
		releaseWaiter.resolve();
		const receipt = await elevPromise;
		assert.equal(receipt.kind, "delivered");
		await waitIdle(worker, lineB);

		assert.equal(continuesOnA, 0, "waitForPlacement must never admit continue through stale handle A");
		assert.ok(
			(await allEntries(worker, lineB)).some(
				(e) => e.kind === "pi.things.elevation-ended" && entryText(e).includes("survives handle-to-commit move"),
			),
			"moved elevation placed on B after re-acquiring handle B",
		);
		assert.equal(
			(await allEntries(worker, ROOT_CONVERSATION)).filter((e) => e.kind === "pi.things.elevation-ended").length,
			0,
		);
	});

	it("F7: unheard chat is taken atomically inside the move commit (no duplicate with concurrent send, includes chat arriving during prep)", async () => {
		const { session, worker } = await startSession("F7-atomic-chat");
		const alice = await s.n.person("Alice");
		const bob = await s.n.person("Bob");
		const rootEntered = Promise.withResolvers<void>();
		const rootGate = makeGate();
		faux.setResponses([
			async (_c, o) => {
				rootEntered.resolve();
				await waitGate(rootGate, o?.signal);
				return fauxAssistantMessage("root stopped");
			},
			fauxAssistantMessage("lineB answered"),
		]);

		// Keep ROOT busy and write chat M1 before the move starts.
		await sendPerson(worker, session, alice, ["busy on root"], "f7-busy");
		await rootEntered.promise;
		await sendPerson(
			worker,
			session,
			bob,
			["chat M1 before prep"],
			"f7-chat-1",
			ROOT_CONVERSATION,
			"followUp",
			"people",
		);

		// Pause the person move inside `fitMentions` (pre-commit).
		const open = await worker.harness(context);
		const fitEntered = Promise.withResolvers<void>();
		const fitRelease = makeGate();
		const realFit = open.fitMentions.bind(open);
		let gateOnce = true;
		(open as { fitMentions: typeof open.fitMentions }).fitMentions = async (conv, mentions, ctx) => {
			if (gateOnce) {
				gateOnce = false;
				fitEntered.resolve();
				await waitGate(fitRelease, undefined);
			}
			return realFit(conv, mentions, ctx);
		};

		const movePromise = moveAs(
			worker,
			{
				requestId: "f7-move",
				to: { kind: "fresh" },
				input: { kind: "person", parts: ["move first message"] },
				onRunning: { kind: "stop" },
			},
			alice,
		);
		await fitEntered.promise;

		// While the move is paused in prep:
		// 1. A normal person send Q takes and clears M1 atomically into queued Q.
		await sendPerson(worker, session, alice, ["concurrent queued Q"], "f7-q", ROOT_CONVERSATION, "followUp");
		// 2. Chat M2 arrives AFTER prep began, before the move commits!
		await sendPerson(
			worker,
			session,
			bob,
			["chat M2 during prep"],
			"f7-chat-2",
			ROOT_CONVERSATION,
			"followUp",
			"people",
		);

		fitRelease.resolve();
		const moved = await movePromise;
		assert.equal(moved.kind, "moved", JSON.stringify(moved));
		const lineB = moved.conversation;
		await waitIdle(worker, lineB);

		const inputs = userInputs(await allEntries(worker, lineB));
		const firstEntry = inputs.find((e) => entryText(e).includes("move first message"));
		const qEntry = inputs.find((e) => entryText(e).includes("concurrent queued Q"));
		assert.ok(firstEntry !== undefined && qEntry !== undefined);
		const firstModel = JSON.stringify(firstEntry.model);
		const qModel = JSON.stringify(qEntry.model);

		// M1 was taken by Q (not duplicated in `first`), and M2 (arriving during prep) was taken by `first`!
		assert.ok(qModel.includes("chat M1 before prep"), "queued Q carries M1");
		assert.ok(!firstModel.includes("chat M1 before prep"), "first must not duplicate M1 already taken by Q");
		assert.ok(firstModel.includes("chat M2 during prep"), "first takes M2 arriving during prep inside commit");
		const bChat = await open.durable.snapshot(ChatDoc, conversationId(lineB), context);
		assert.equal(bChat?.items.length ?? 0, 0, "no leftover unheard chat on lineB");
	});

	it("F9 & F10: move first input uses move: namespace apart from ordinary sends, and same-line no-op records done without creating MainDoc", async () => {
		const { session, worker } = await startSession("F9-F10");
		const alice = await s.n.person("Alice");
		faux.setResponses([fauxAssistantMessage("ordinary"), fauxAssistantMessage("moved first")]);
		const open = await worker.harness(context);

		// F10: same-line no-op records MainMoveDoneDoc without creating MainDoc.
		const noop = await moveAs(worker, {
			requestId: "f10-noop",
			to: { kind: "existing", conversation: ROOT_CONVERSATION },
			onRunning: { kind: "refuse" },
		});
		assert.deepEqual(noop, {
			kind: "moved",
			conversation: ROOT_CONVERSATION,
			from: ROOT_CONVERSATION,
			replayed: false,
		});
		assert.equal(await open.durable.snapshot(MainDoc, context), undefined, "same-line no-op creates no MainDoc");

		// F9: ordinary send uses `sessions:<person>:<id>`, while a move's first input uses `move:<requestId>`.
		await sendPerson(worker, session, alice, ["ordinary send"], "shared-id");
		await waitIdle(worker, ROOT_CONVERSATION);
		const moved = await moveAs(
			worker,
			{
				requestId: "shared-id",
				to: { kind: "fresh" },
				input: { kind: "person", parts: ["move first with same id"] },
				onRunning: { kind: "refuse" },
			},
			alice,
		);
		assert.equal(moved.kind, "moved", JSON.stringify(moved));
		const lineB = moved.conversation;
		await waitIdle(worker, lineB);
		assert.ok(
			userInputs(await allEntries(worker, lineB)).some((e) => entryText(e).includes("move first with same id")),
		);
		assert.ok(
			(await open.durable.commit(
				(tx) => tx.submissionByRequest(conversationId(lineB), "move:shared-id"),
				context,
			)) !== undefined,
			"move first input stored under move: namespace",
		);

		// F10: repeating the earlier same-line no-op requestId after moving to lineB replays without moving back!
		const replayNoop = await moveAs(worker, {
			requestId: "f10-noop",
			to: { kind: "existing", conversation: ROOT_CONVERSATION },
			onRunning: { kind: "refuse" },
		});
		assert.deepEqual(replayNoop, {
			kind: "moved",
			conversation: ROOT_CONVERSATION,
			from: ROOT_CONVERSATION,
			replayed: true,
		});
		assert.equal(await workerMain(worker), lineB, "replayed same-line no-op must not move back from lineB");
	});

	it("G5: reloading only the sessions plugin while a self-moving tool is still running leaves the old line with zero further model requests", async () => {
		const { session, worker } = await startSession("G5-sessions-reload-self-move");
		const alice = await s.n.person("Alice");
		const oldMover = await moverOf(worker);

		const movedTo = Promise.withResolvers<ConversationKey>();
		const holdToolAfterMove = makeGate();
		let rootModelCallsAfterMove = 0;
		let movedCommitted = false;

		toolAction = async ({ api, move, ctx }) => {
			const res = await move.move(
				{
					requestId: "g5-self-reload",
					from: conversationKey(api.conversationId),
					to: { kind: "fresh" },
					input: { kind: "input", text: "after self-move reload", author: TREE_AUTHOR },
					onRunning: { kind: "terminate", taskId: api.taskId },
				},
				ctx,
			);
			assert.equal(res.kind, "moved", JSON.stringify(res));
			movedCommitted = true;
			movedTo.resolve(res.conversation);
			// Stay inside the tool while sessions reloads, then return normally (no `terminate: true`) so `afterTools` must stop ROOT.
			await holdToolAfterMove.promise;
			return { output: "tool returned after reload" };
		};

		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("test_move", {})], { stopReason: "toolUse" }),
			async (ctx) => {
				const text = JSON.stringify(ctx.messages);
				if (text.includes("after self-move reload")) return fauxAssistantMessage("new line answered");
				if (movedCommitted) rootModelCallsAfterMove++;
				return fauxAssistantMessage("UNEXPECTED OLD LINE MODEL CALL");
			},
			async (ctx) => {
				const text = JSON.stringify(ctx.messages);
				if (text.includes("after self-move reload")) return fauxAssistantMessage("new line answered");
				if (movedCommitted) rootModelCallsAfterMove++;
				return fauxAssistantMessage("UNEXPECTED OLD LINE MODEL CALL");
			},
		]);

		await sendPerson(worker, session, alice, ["trigger self-move"], "g5-sr-1");
		const lineB = await movedTo.promise;

		// Reload ONLY the sessions plugin while the self-moving tool is still running.
		await worker.reload(SESSIONS, context);
		const reg = await worker.host.registry(MainLine, context, { readyTimeout: 500 });
		const newMover = await until(
			reg,
			(each) => each !== undefined && each !== oldMover,
			within("replacement MainLine", context),
		);
		assert.notEqual(newMover, oldMover);

		// Release the tool so it returns after the sessions-only reload.
		holdToolAfterMove.resolve();
		await waitIdle(worker, ROOT_CONVERSATION);
		await waitIdle(worker, lineB);

		assert.equal(rootModelCallsAfterMove, 0, "old line must make zero further model requests after sessions reload");
		assert.equal(await workerMain(worker), lineB);
		const open = await worker.harness(context);
		assert.equal((await open.durable.snapshot(MainDoc, context))?.leaving.length, 0);
		assert.ok((await allEntries(worker, lineB)).some((e) => entryText(e).includes("new line answered")));
	});
});
