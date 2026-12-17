import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	getModel,
	type Model,
} from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../src/core/agent-session.ts";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import type { LoadExtensionsResult } from "../src/core/extensions/index.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import {
	RpcClient,
	type RpcNavigationOptions,
	type RpcNavigationResult,
	type RpcPauseAction,
	type RpcPauseState,
} from "../src/index.ts";
import { runRpcMode } from "../src/modes/rpc/rpc-mode.ts";
import type * as Shell from "../src/utils/shell.ts";
import { killTrackedDetachedChildren } from "../src/utils/shell.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "./utilities.ts";

const rpcIo = vi.hoisted(() => ({
	outputLines: [] as string[],
	lineHandler: undefined as ((line: string) => void) | undefined,
}));

vi.mock("../src/core/output-guard.js", () => ({
	flushRawStdout: vi.fn(async () => {}),
	takeOverStdout: vi.fn(),
	waitForRawStdoutBackpressure: vi.fn(async () => {}),
	writeRawStdout: (line: string) => {
		rpcIo.outputLines.push(line);
	},
}));

vi.mock("../src/modes/interactive/theme/theme.js", () => ({ theme: {} }));

vi.mock("../src/utils/shell.js", async (importOriginal) => {
	const actual = await importOriginal<typeof Shell>();
	return { ...actual, killTrackedDetachedChildren: vi.fn(actual.killTrackedDetachedChildren) };
});

vi.mock("../src/modes/rpc/jsonl.js", () => ({
	attachJsonlLineReader: vi.fn((_stream: NodeJS.ReadableStream, onLine: (line: string) => void) => {
		rpcIo.lineHandler = onLine;
		return () => {};
	}),
	serializeJsonLine: (value: unknown) => `${JSON.stringify(value)}\n`,
}));

function createAssistantMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

type ParsedOutputLine = Record<string, unknown>;

function parseOutputLines(outputLines: string[]): ParsedOutputLine[] {
	return outputLines
		.flatMap((line) => line.split("\n"))
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as ParsedOutputLine);
}

function getPromptResponses(outputLines: string[], id: string): ParsedOutputLine[] {
	return parseOutputLines(outputLines).filter(
		(record) => record.id === id && record.type === "response" && record.command === "prompt",
	);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function createRuntimeHost(options: {
	withAuth: boolean;
	responseDelayMs: number;
	model?: Model<any>;
	extensionsResult?: LoadExtensionsResult;
	persist?: boolean;
}): Promise<{
	runtimeHost: AgentSessionRuntime;
	cleanup: () => Promise<void>;
}> {
	const tempDir = join(tmpdir(), `pi-rpc-prompt-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	mkdirSync(tempDir, { recursive: true });

	const model = options.model ?? getModel("anthropic", "claude-sonnet-4-6");
	if (!model) {
		throw new Error("Test model not found");
	}

	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: {
			model,
			systemPrompt: "Test",
			tools: [],
		},
		streamFn: (_model, _context, _options) => {
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({ type: "start", partial: createAssistantMessage("") });
				setTimeout(() => {
					stream.push({ type: "done", reason: "stop", message: createAssistantMessage("done") });
				}, options.responseDelayMs);
			});
			return stream;
		},
	});

	const sessionManager = options.persist ? SessionManager.create(tempDir, tempDir) : SessionManager.inMemory();
	const settingsManager = SettingsManager.create(tempDir, tempDir);
	const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
	const modelRegistry = await createInMemoryModelRegistry(authStorage);
	if (options.withAuth) {
		await authStorage.modify("anthropic", async () => ({ type: "api_key", key: "test-key" }));
	}

	const session = new AgentSession({
		agent,
		sessionManager,
		settingsManager,
		cwd: tempDir,
		modelRuntime: getModelRuntime(modelRegistry),
		resourceLoader: createTestResourceLoader({ extensionsResult: options.extensionsResult }),
	});

	const runtimeHost = {
		session,
		newSession: vi.fn(async () => ({ cancelled: true })),
		switchSession: vi.fn(async () => ({ cancelled: true })),
		fork: vi.fn(async () => ({ cancelled: true, selectedText: "" })),
		dispose: vi.fn(async () => {}),
		setRebindSession: vi.fn(),
	} as unknown as AgentSessionRuntime;

	return {
		runtimeHost,
		cleanup: async () => {
			try {
				await session.abort();
			} catch {
				// ignore test cleanup failures
			}
			session.dispose();
			if (existsSync(tempDir)) {
				rmSync(tempDir, { recursive: true });
			}
		},
	};
}

async function startRpcMode(options: Parameters<typeof createRuntimeHost>[0]): Promise<{
	lineHandler: (line: string) => void;
	runtimeHost: AgentSessionRuntime;
	cleanup: () => Promise<void>;
}> {
	rpcIo.outputLines = [];
	rpcIo.lineHandler = undefined;

	const { runtimeHost, cleanup } = await createRuntimeHost(options);
	// RPC normally exits with the process. Retire only the listeners installed by this instance.
	const signals = ["SIGTERM", "SIGHUP"] as const;
	const previous = signals.map((signal) => process.listeners(signal));
	const endListeners = process.stdin.listeners("end");
	void runRpcMode(runtimeHost);
	await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());

	return {
		lineHandler: rpcIo.lineHandler!,
		runtimeHost,
		cleanup: async () => {
			signals.forEach((signal, index) => {
				for (const listener of process.listeners(signal)) {
					if (!previous[index].includes(listener)) process.off(signal, listener);
				}
			});
			for (const listener of process.stdin.listeners("end") as Array<() => void>) {
				if (!endListeners.includes(listener)) process.stdin.off("end", listener);
			}
			await cleanup();
		},
	};
}

/** Drive real RPC commands while the test controls exactly when each model call completes. */
async function startControlledRpc(extensionsResult?: LoadExtensionsResult) {
	const { lineHandler, runtimeHost, cleanup } = await startRpcMode({
		withAuth: true,
		responseDelayMs: 0,
		persist: true,
		extensionsResult,
	});
	const session = runtimeHost.session;
	const streams: ReturnType<typeof createAssistantMessageEventStream>[] = [];
	session.agent.streamFunction = (_model, _context, options) => {
		const stream = createAssistantMessageEventStream();
		streams.push(stream);
		stream.push({ type: "start", partial: createAssistantMessage("") });
		options?.signal?.addEventListener(
			"abort",
			() => {
				if (streams[0] === stream) streams.shift();
				stream.push({
					type: "error",
					reason: "aborted",
					error: { ...createAssistantMessage(""), stopReason: "aborted" },
				});
			},
			{ once: true },
		);
		return stream;
	};

	// Correlate responses even when commands overlap an outstanding summary or continuation.
	let sequence = 0;
	async function send(type: string, fields: Record<string, unknown> = {}) {
		const id = String(++sequence);
		lineHandler(JSON.stringify({ id, type, ...fields }));
		return vi.waitFor(
			() => {
				const responses = parseOutputLines(rpcIo.outputLines).filter(
					(line) => line.id === id && line.type === "response",
				);
				expect(responses).toHaveLength(1);
				return responses[0];
			},
			{ interval: 5 },
		);
	}

	/** Push the next response without waiting for idle, for inspecting mid-settlement windows. */
	async function pushTurn(tool = false) {
		await vi.waitFor(() => expect(streams).toHaveLength(1), { interval: 5 });
		const message = createAssistantMessage("done");
		if (tool) {
			message.stopReason = "toolUse";
			message.content = [{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "settings.json" } }];
		}
		streams.shift()!.push({ type: "done", reason: tool ? "toolUse" : "stop", message });
	}

	/** Complete the next request, optionally leaving a tool result that requires another turn. */
	async function finish(tool = false) {
		await pushTurn(tool);
		await session.waitForIdle();
	}

	/** Land a hold on the first tool batch. */
	async function hold() {
		await send("prompt", { message: "first" });
		await send("pause");
		await finish(true);
		expect(session.isPaused).toBe(true);
	}

	return { send, pushTurn, finish, hold, session, streams, cleanup };
}

describe("RPC turn boundaries and in-place navigation", () => {
	const inactive = { isPauseRequested: false, isPaused: false };
	const requested = { isPauseRequested: true, isPaused: false };
	const held = { isPauseRequested: false, isPaused: true };

	/** Read transitions from serialized stdout, including any accidental duplicates. */
	function transitions() {
		return parseOutputLines(rpcIo.outputLines).filter((line) => line.type === "pause_state_change");
	}

	it("publishes only actual transitions and accepts commands before a resumed run settles", async () => {
		const { send, finish, cleanup } = await startControlledRpc();
		try {
			expect(await send("pause")).toMatchObject({ data: inactive });
			await send("prompt", { message: "first" });
			expect(await send("pause")).toMatchObject({ data: requested });
			await send("pause", { action: "arm" });
			expect(await send("get_state")).toMatchObject({ data: { ...requested, isStreaming: true } });
			expect(await send("pause", { action: "cancel" })).toMatchObject({ data: inactive });
			await send("pause", { action: "cancel" });
			await send("pause", { action: "arm" });
			expect(await send("navigate_tree", { targetId: "busy" })).toMatchObject({
				success: false,
				error: expect.stringContaining("current response"),
			});
			expect(await send("prompt", { message: "busy" })).toMatchObject({
				success: false,
				error: expect.stringContaining("streamingBehavior"),
			});
			expect(await send("prompt", { message: "queued", streamingBehavior: "steer" })).toMatchObject({
				data: { disposition: "queued" },
			});
			await finish(true);
			expect(await send("get_state")).toMatchObject({ data: { ...held, isStreaming: false } });

			// A blocking resume would time out here, since the model is waiting for finish().
			expect(await send("resume")).toMatchObject({ data: { resumed: true } });
			expect(await send("resume")).toMatchObject({ data: { resumed: false } });
			expect(await send("get_state")).toMatchObject({ data: { ...inactive, isStreaming: true } });
			await send("pause");
			await finish();
			expect(transitions()).toMatchObject([requested, inactive, requested, held, inactive, requested, inactive]);
			expect(parseOutputLines(rpcIo.outputLines).filter((line) => line.type === "agent_settled")).toHaveLength(2);
		} finally {
			await cleanup();
		}
	});

	it("persists and emits a single aborted assistant marker for abort_paused", async () => {
		const { send, hold, session, cleanup } = await startControlledRpc();
		try {
			await hold();
			expect(await send("abort_paused")).toMatchObject({ data: { aborted: true } });
			expect(await send("abort_paused")).toMatchObject({ data: { aborted: false } });
			const marker = { role: "assistant", stopReason: "aborted" };
			expect(transitions()).toMatchObject([requested, held, inactive]);
			expect(parseOutputLines(rpcIo.outputLines)).toContainEqual(
				expect.objectContaining({ type: "message_end", message: expect.objectContaining(marker) }),
			);
			const saved = SessionManager.open(session.sessionFile!).getEntries();
			expect(saved.at(-1)).toMatchObject({ type: "message", message: marker });
		} finally {
			await cleanup();
		}
	});

	it("supersedes a hold with a fresh prompt and clears both armed and held pauses on abort", async () => {
		const { send, hold, streams, cleanup } = await startControlledRpc();
		try {
			await hold();
			expect(await send("prompt", { message: "replace" })).toMatchObject({ data: { disposition: "started" } });
			await send("pause");
			await vi.waitFor(() => expect(streams).toHaveLength(1));
			await send("abort");
			expect(streams).toHaveLength(0);
			await hold();
			await send("abort");
			expect(await send("resume")).toMatchObject({ data: { resumed: false } });
			expect(transitions()).toMatchObject([
				requested,
				held,
				inactive,
				requested,
				inactive,
				requested,
				held,
				inactive,
			]);
		} finally {
			await cleanup();
		}
	});

	it("rewinds a held session in place and retains the abandoned branch for summarization", async () => {
		const { send, hold, session, finish, streams, cleanup } = await startControlledRpc();
		try {
			await hold();
			const user = session.sessionManager
				.getEntries()
				.find((entry) => entry.type === "message" && entry.message.role === "user")!;
			const leafId = session.sessionManager.getLeafId();
			const target = { targetId: user.id };
			expect(await send("navigate_tree", target)).toMatchObject({
				data: { cancelled: false, editorText: "first", leafId: user.parentId },
			});
			expect(transitions()).toMatchObject([requested, held, inactive]);
			expect(await send("get_tree")).toMatchObject({ data: { leafId: user.parentId } });
			expect(await send("get_messages")).toMatchObject({
				data: { messages: expect.not.arrayContaining([expect.objectContaining({ role: "user" })]) },
			});
			expect(await send("navigate_tree", { targetId: leafId })).toMatchObject({ data: { leafId } });
			expect(await send("navigate_tree", { targetId: "missing" })).toMatchObject({ success: false });
			expect(await send("navigate_tree")).toMatchObject({ success: false });

			const model = vi.spyOn(session, "model", "get").mockReturnValue(undefined);
			expect(await send("navigate_tree", { ...target, summarize: true })).toMatchObject({
				success: false,
				error: "No model available for summarization",
			});
			model.mockRestore();

			// Abort while the summarizer holds the session lock, then retry from the same leaf.
			const pending = send("navigate_tree", { ...target, summarize: true });
			await vi.waitFor(() => expect(streams).toHaveLength(1));
			expect(await send("navigate_tree", target)).toMatchObject({
				success: false,
				error: expect.stringContaining("compaction"),
			});
			await send("abort");
			expect(await pending).toMatchObject({ data: { cancelled: true, aborted: true, leafId } });
			expect(streams).toHaveLength(0);
			const retry = send("navigate_tree", {
				...target,
				summarize: true,
				customInstructions: "brief",
				replaceInstructions: true,
				label: "rewind",
			});
			await finish();
			expect(await retry).toMatchObject({
				data: {
					cancelled: false,
					summaryEntry: { type: "branch_summary", summary: expect.stringContaining("done") },
					leafId: session.sessionManager.getLeafId(),
				},
			});
		} finally {
			await cleanup();
		}
	});

	it("rejects abort_paused and resume until the paused run finishes agent_end and agent_settled", async () => {
		let inAgentEnd = false;
		let releaseAgentEnd = () => {};
		const agentEndGate = new Promise<void>((resolve) => {
			releaseAgentEnd = resolve;
		});
		let inAgentSettled = false;
		let releaseAgentSettled = () => {};
		const agentSettledGate = new Promise<void>((resolve) => {
			releaseAgentSettled = resolve;
		});

		const { send, pushTurn, session, streams, cleanup } = await startControlledRpc(
			await createTestExtensionsResult([
				(pi) => {
					pi.on("agent_end", async () => {
						inAgentEnd = true;
						await agentEndGate;
					});
					pi.on("agent_settled", async () => {
						inAgentSettled = true;
						await agentSettledGate;
					});
				},
			]),
		);

		try {
			await send("prompt", { message: "first" });
			await send("pause", { action: "arm" });
			await send("steer", { message: "queued steer" });
			await pushTurn(true);

			// finishTurn already emitted pause_state_change(false, true), while agent_end is still running.
			await vi.waitFor(() => expect(inAgentEnd).toBe(true), { interval: 5 });
			expect(session.isPaused).toBe(true);
			expect(session.isStreaming).toBe(true);
			expect(await send("abort_paused")).toMatchObject({ data: { aborted: false } });
			expect(await send("resume")).toMatchObject({ data: { resumed: false } });
			expect(session.isPaused).toBe(true);

			// Releasing agent_end must not auto-continue the queued steering message; now pause in agent_settled.
			releaseAgentEnd();
			await vi.waitFor(() => expect(inAgentSettled).toBe(true), { interval: 5 });
			expect(session.isStreaming).toBe(false);
			expect(session.isPaused).toBe(true);
			expect(streams).toHaveLength(0);
			expect(await send("resume")).toMatchObject({ data: { resumed: false } });
			expect(await send("abort_paused")).toMatchObject({ data: { aborted: false } });
			expect(session.isPaused).toBe(true);

			// Once agent_settled completes and is emitted, abort_paused succeeds after it.
			releaseAgentSettled();
			await vi.waitFor(
				() => expect(parseOutputLines(rpcIo.outputLines).some((line) => line.type === "agent_settled")).toBe(true),
				{ interval: 5 },
			);
			expect(await send("abort_paused")).toMatchObject({ data: { aborted: true } });

			const lines = parseOutputLines(rpcIo.outputLines);
			const settledIndex = lines.findIndex((line) => line.type === "agent_settled");
			const abortedMarkerIndex = lines.findIndex(
				(line) =>
					line.type === "message_end" &&
					typeof line.message === "object" &&
					line.message !== null &&
					"stopReason" in line.message &&
					line.message.stopReason === "aborted",
			);
			expect(settledIndex).toBeGreaterThanOrEqual(0);
			expect(abortedMarkerIndex).toBeGreaterThan(settledIndex);
			expect(transitions()).toMatchObject([requested, held, inactive]);
		} finally {
			releaseAgentEnd();
			releaseAgentSettled();
			await cleanup();
		}
	});

	it("preserves a held pause on failed, no-op, or cancelled navigate_tree and blocks overlap with summarization", async () => {
		let cancelTree = false;
		const { send, hold, finish, session, streams, cleanup } = await startControlledRpc(
			await createTestExtensionsResult([
				(pi) => {
					pi.on("session_before_tree", () => (cancelTree ? { cancel: true } : undefined));
				},
			]),
		);

		try {
			await hold();
			const user = session.sessionManager
				.getEntries()
				.find((entry) => entry.type === "message" && entry.message.role === "user")!;
			const leafId = session.sessionManager.getLeafId()!;

			// Validation error, no-op target, missing summarization model, and extension cancellation keep the hold.
			expect(await send("navigate_tree", { targetId: "missing" })).toMatchObject({ success: false });
			expect(await send("navigate_tree", { targetId: leafId })).toMatchObject({
				data: { cancelled: false, leafId },
			});

			const modelSpy = vi.spyOn(session, "model", "get").mockReturnValue(undefined);
			expect(await send("navigate_tree", { targetId: user.id, summarize: true })).toMatchObject({
				success: false,
				error: "No model available for summarization",
			});
			modelSpy.mockRestore();

			cancelTree = true;
			expect(await send("navigate_tree", { targetId: user.id })).toMatchObject({
				data: { cancelled: true, leafId },
			});
			cancelTree = false;

			expect(session.isPaused).toBe(true);
			expect(transitions()).toMatchObject([requested, held]);

			// While branch summarization runs, resume and abort_paused must not overlap it.
			const pending = send("navigate_tree", { targetId: user.id, summarize: true });
			await vi.waitFor(() => expect(streams).toHaveLength(1), { interval: 5 });
			expect(await send("resume")).toMatchObject({ data: { resumed: false } });
			expect(await send("abort_paused")).toMatchObject({ data: { aborted: false } });

			// Cancelling only the branch summary leaves the leaf and held pause intact so resume still works.
			session.abortBranchSummary();
			expect(await pending).toMatchObject({ data: { cancelled: true, aborted: true, leafId } });
			expect(session.isPaused).toBe(true);

			expect(await send("resume")).toMatchObject({ data: { resumed: true } });
			await finish();
			expect(transitions()).toMatchObject([requested, held, inactive]);
		} finally {
			await cleanup();
		}
	});

	it("defers extension ctx.shutdown() requested during a resumed run until settlement", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
			rpcIo.outputLines.push(`${JSON.stringify({ type: "exit" })}\n`);
		}) as never);
		let starts = 0;
		const { send, hold, finish, streams, cleanup } = await startControlledRpc(
			await createTestExtensionsResult([
				(pi) => {
					pi.on("agent_start", (_event, ctx) => {
						starts++;
						if (starts === 2) ctx.shutdown();
					});
				},
			]),
		);

		try {
			await hold();
			expect(await send("resume")).toMatchObject({ data: { resumed: true } });
			await vi.waitFor(() => expect(streams).toHaveLength(1), { interval: 5 });
			await sleep(20);
			expect(exitSpy).not.toHaveBeenCalled();

			await finish();
			await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));
			expect(exitSpy).toHaveBeenCalledTimes(1);

			const lines = parseOutputLines(rpcIo.outputLines);
			const settledIndices = lines
				.map((line, index) => (line.type === "agent_settled" ? index : -1))
				.filter((index) => index !== -1);
			const exitIndex = lines.findIndex((line) => line.type === "exit");
			expect(settledIndices).toHaveLength(2);
			expect(exitIndex).toBeGreaterThan(settledIndices[1]);
		} finally {
			exitSpy.mockRestore();
			await cleanup();
		}
	});
});

describe("RpcClient pause and navigation commands", () => {
	type RpcClientPrivate = {
		send: (command: Record<string, unknown>) => Promise<unknown>;
		getData: <T>(response: unknown) => T;
	};

	it("sends pause, resume, abort_paused, and navigate_tree commands with exported types", async () => {
		const client = new RpcClient();
		const privateClient = client as unknown as RpcClientPrivate;
		const send = vi.fn(async (command: Record<string, unknown>) => {
			switch (command.type) {
				case "pause": {
					const data: RpcPauseState = { isPauseRequested: command.action !== "cancel", isPaused: false };
					return { type: "response", command: "pause", success: true, data };
				}
				case "resume":
					return { type: "response", command: "resume", success: true, data: { resumed: true } };
				case "abort_paused":
					return { type: "response", command: "abort_paused", success: true, data: { aborted: true } };
				case "navigate_tree": {
					const data: RpcNavigationResult = { cancelled: false, editorText: "first", leafId: "leaf-1" };
					return { type: "response", command: "navigate_tree", success: true, data };
				}
				default:
					throw new Error(`Unexpected command: ${String(command.type)}`);
			}
		});
		privateClient.send = send;

		const action: RpcPauseAction = "arm";
		const options: RpcNavigationOptions = {
			summarize: true,
			customInstructions: "brief",
			replaceInstructions: true,
			label: "rewind",
		};

		expect(await client.pause()).toEqual({ isPauseRequested: true, isPaused: false });
		expect(await client.pause(action)).toEqual({ isPauseRequested: true, isPaused: false });
		expect(await client.resume()).toEqual({ resumed: true });
		expect(await client.abortPaused()).toEqual({ aborted: true });
		expect(await client.navigateTree("entry-1", options)).toEqual({
			cancelled: false,
			editorText: "first",
			leafId: "leaf-1",
		});

		expect(send).toHaveBeenNthCalledWith(1, { type: "pause", action: "toggle" });
		expect(send).toHaveBeenNthCalledWith(2, { type: "pause", action: "arm" });
		expect(send).toHaveBeenNthCalledWith(3, { type: "resume" });
		expect(send).toHaveBeenNthCalledWith(4, { type: "abort_paused" });
		expect(send).toHaveBeenNthCalledWith(5, { type: "navigate_tree", targetId: "entry-1", ...options });
	});
});

describe("RPC prompt response semantics", () => {
	afterEach(() => {
		rpcIo.outputLines = [];
		rpcIo.lineHandler = undefined;
	});

	it("emits one failure response when prompt preflight rejects", async () => {
		const { lineHandler, cleanup } = await startRpcMode({
			withAuth: false,
			responseDelayMs: 0,
			model: {
				id: "fake-model",
				name: "Fake Model",
				api: "openai-completions",
				provider: "fake-provider",
				baseUrl: "https://example.invalid",
				reasoning: false,
				input: [],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 0,
				maxTokens: 0,
			},
		});

		try {
			lineHandler(JSON.stringify({ id: "b1", type: "prompt", message: "Hello" }));

			await vi.waitFor(() => {
				const responses = getPromptResponses(rpcIo.outputLines, "b1");
				expect(responses).toHaveLength(1);
				expect(responses[0]).toMatchObject({
					id: "b1",
					type: "response",
					command: "prompt",
					success: false,
					error: expect.stringContaining(
						"No API key found for fake-provider.\n\nUse /login to log into a provider via OAuth or API key. See:",
					),
				});
			});
		} finally {
			await cleanup();
		}
	});

	// #9098: a successful prompt may start an agent run or be consumed by an extension.
	it("emits one started response when prompt preflight succeeds", async () => {
		const { lineHandler, cleanup } = await startRpcMode({ withAuth: true, responseDelayMs: 0 });

		try {
			lineHandler(JSON.stringify({ id: "b2", type: "prompt", message: "Hello" }));

			await vi.waitFor(() => {
				const responses = getPromptResponses(rpcIo.outputLines, "b2");
				expect(responses).toHaveLength(1);
				expect(responses[0]).toMatchObject({
					id: "b2",
					type: "response",
					command: "prompt",
					success: true,
					data: { disposition: "started" },
				});
			});
		} finally {
			await cleanup();
		}
	});

	it("cycles thinking levels forward and backward via cycle_thinking_level", async () => {
		const { lineHandler, cleanup } = await startRpcMode({
			withAuth: false,
			responseDelayMs: 0,
			model: {
				id: "fake-model",
				name: "Fake Model",
				api: "openai-completions",
				provider: "fake-provider",
				baseUrl: "https://example.invalid",
				reasoning: true,
				input: [],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 0,
				maxTokens: 0,
			},
		});

		try {
			lineHandler(JSON.stringify({ id: "t1", type: "set_thinking_level", level: "high" }));
			await vi.waitFor(() => {
				expect(parseOutputLines(rpcIo.outputLines)).toContainEqual(
					expect.objectContaining({ id: "t1", command: "set_thinking_level", success: true }),
				);
			});

			// Backward steps down the level list (high -> medium).
			lineHandler(JSON.stringify({ id: "t2", type: "cycle_thinking_level", direction: "backward" }));
			await vi.waitFor(() => {
				expect(parseOutputLines(rpcIo.outputLines)).toContainEqual(
					expect.objectContaining({
						id: "t2",
						command: "cycle_thinking_level",
						success: true,
						data: { level: "medium" },
					}),
				);
			});

			// Omitted direction defaults to forward (medium -> high).
			lineHandler(JSON.stringify({ id: "t3", type: "cycle_thinking_level" }));
			await vi.waitFor(() => {
				expect(parseOutputLines(rpcIo.outputLines)).toContainEqual(
					expect.objectContaining({
						id: "t3",
						command: "cycle_thinking_level",
						success: true,
						data: { level: "high" },
					}),
				);
			});
		} finally {
			await cleanup();
		}
	});

	it("reports extension commands and intercepted input as handled without starting a run", async () => {
		const { lineHandler, cleanup } = await startRpcMode({
			withAuth: false,
			responseDelayMs: 0,
			extensionsResult: await createTestExtensionsResult([
				(pi) => {
					pi.registerCommand("handled", { handler: async () => {} });
					pi.on("input", (event) => {
						if (event.text === "handled input") return { action: "handled" };
					});
				},
			]),
		});

		try {
			for (const [id, message] of [
				["command", "/handled"],
				["input", "handled input"],
			]) {
				lineHandler(JSON.stringify({ id, type: "prompt", message }));
				await vi.waitFor(() => {
					expect(getPromptResponses(rpcIo.outputLines, id)).toEqual([
						{ id, type: "response", command: "prompt", success: true, data: { disposition: "handled" } },
					]);
				});
			}
			expect(parseOutputLines(rpcIo.outputLines).filter((line) => line.type === "agent_start")).toHaveLength(0);
		} finally {
			await cleanup();
		}
	});

	it("emits one success response when prompt is queued during streaming", async () => {
		const { lineHandler, cleanup } = await startRpcMode({ withAuth: true, responseDelayMs: 100 });

		try {
			lineHandler(JSON.stringify({ id: "b3-start", type: "prompt", message: "Start" }));
			await vi.waitFor(() => {
				expect(getPromptResponses(rpcIo.outputLines, "b3-start")).toHaveLength(1);
			});

			rpcIo.outputLines = [];
			lineHandler(
				JSON.stringify({
					id: "b3",
					type: "prompt",
					message: "Queue this",
					streamingBehavior: "followUp",
				}),
			);

			await vi.waitFor(() => {
				const responses = getPromptResponses(rpcIo.outputLines, "b3");
				expect(responses).toHaveLength(1);
				expect(responses[0]).toMatchObject({
					id: "b3",
					type: "response",
					command: "prompt",
					success: true,
					data: { disposition: "queued" },
				});
			});

			await sleep(150);
		} finally {
			await cleanup();
		}
	});

	// #9803: a handler can consume A while independently queueing B; report A's outcome.
	it.each(["steer", "follow_up"] as const)(
		"reports %s as handled even when an extension queues another message",
		async (type) => {
			const { lineHandler, cleanup } = await startRpcMode({
				withAuth: true,
				responseDelayMs: 500,
				extensionsResult: await createTestExtensionsResult([
					(pi) => {
						pi.on("input", (event) => {
							if (event.text === "A" && event.source === "rpc") {
								pi.sendUserMessage("B", { deliverAs: type === "steer" ? "steer" : "followUp" });
								return { action: "handled" };
							}
						});
					},
				]),
			});

			try {
				lineHandler(JSON.stringify({ id: "start", type: "prompt", message: "Start" }));
				await vi.waitFor(() => expect(getPromptResponses(rpcIo.outputLines, "start")).toHaveLength(1));

				lineHandler(JSON.stringify({ id: "A", type, message: "A" }));
				await vi.waitFor(() => {
					expect(parseOutputLines(rpcIo.outputLines)).toContainEqual({
						id: "A",
						type: "response",
						command: type,
						success: true,
						data: { disposition: "handled" },
					});
					expect(parseOutputLines(rpcIo.outputLines)).toContainEqual({
						type: "queue_update",
						steering: type === "steer" ? ["B"] : [],
						followUp: type === "follow_up" ? ["B"] : [],
					});
				});
				await vi.waitFor(() => {
					expect(
						parseOutputLines(rpcIo.outputLines).filter((line) => line.type === "response" && line.id === "A"),
					).toHaveLength(1);
				});
			} finally {
				await cleanup();
			}
		},
	);

	it.each(["steer", "follow_up"] as const)("reports %s as queued after input transformation", async (type) => {
		const { lineHandler, cleanup } = await startRpcMode({
			withAuth: false,
			responseDelayMs: 0,
			extensionsResult: await createTestExtensionsResult([
				(pi) => {
					pi.on("input", (event) => {
						if (event.text === "A") return { action: "transform", text: "B" };
					});
				},
			]),
		});

		try {
			lineHandler(JSON.stringify({ id: "A", type, message: "A" }));
			await vi.waitFor(() => {
				expect(parseOutputLines(rpcIo.outputLines)).toContainEqual({
					id: "A",
					type: "response",
					command: type,
					success: true,
					data: { disposition: "queued" },
				});
				expect(parseOutputLines(rpcIo.outputLines)).toContainEqual({
					type: "queue_update",
					steering: type === "steer" ? ["B"] : [],
					followUp: type === "follow_up" ? ["B"] : [],
				});
			});
		} finally {
			await cleanup();
		}
	});

	it("returns and clears queued steering and follow-up messages", async () => {
		const { lineHandler, cleanup } = await startRpcMode({ withAuth: true, responseDelayMs: 500 });

		try {
			lineHandler(JSON.stringify({ id: "clear-start", type: "prompt", message: "Start" }));
			await vi.waitFor(() => {
				expect(getPromptResponses(rpcIo.outputLines, "clear-start")).toHaveLength(1);
			});

			lineHandler(
				JSON.stringify({
					id: "clear-steering",
					type: "prompt",
					message: "Change direction",
					streamingBehavior: "steer",
				}),
			);
			await vi.waitFor(() => {
				expect(getPromptResponses(rpcIo.outputLines, "clear-steering")).toMatchObject([
					{ data: { disposition: "queued" } },
				]);
			});

			lineHandler(
				JSON.stringify({
					id: "clear-follow-up",
					type: "prompt",
					message: "Summarize when finished",
					streamingBehavior: "followUp",
				}),
			);
			await vi.waitFor(() => {
				expect(getPromptResponses(rpcIo.outputLines, "clear-follow-up")).toHaveLength(1);
			});

			lineHandler(JSON.stringify({ id: "clear", type: "clear_queue" }));
			await vi.waitFor(() => {
				expect(parseOutputLines(rpcIo.outputLines)).toContainEqual({
					id: "clear",
					type: "response",
					command: "clear_queue",
					success: true,
					data: {
						steering: ["Change direction"],
						followUp: ["Summarize when finished"],
					},
				});
			});

			await sleep(600);
			expect(parseOutputLines(rpcIo.outputLines).filter((record) => record.type === "agent_start")).toHaveLength(1);
		} finally {
			await cleanup();
		}
	});
});

describe("RPC extension shutdown requests", () => {
	afterEach(() => {
		rpcIo.outputLines = [];
		rpcIo.lineHandler = undefined;
		vi.restoreAllMocks();
	});

	// #11599: an async ctx.shutdown() while idle must not wait for another stdin command.
	it("shuts down an idle session when an extension requests shutdown asynchronously", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
		let requestShutdown: (() => void) | undefined;
		const { cleanup } = await startRpcMode({
			withAuth: false,
			responseDelayMs: 0,
			extensionsResult: await createTestExtensionsResult([
				(pi) => {
					pi.on("session_start", (_event, ctx) => {
						requestShutdown = () => ctx.shutdown();
					});
				},
			]),
		});

		try {
			await vi.waitFor(() => expect(requestShutdown).toBeDefined());
			expect(exitSpy).not.toHaveBeenCalled();
			requestShutdown!();
			await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));
			expect(exitSpy).toHaveBeenCalledTimes(1);
		} finally {
			await cleanup();
		}
	});

	it("writes the command response before shutting down for a shutdown requested by an extension command", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
			rpcIo.outputLines.push(`${JSON.stringify({ type: "exit" })}\n`);
		}) as never);
		const { lineHandler, cleanup } = await startRpcMode({
			withAuth: false,
			responseDelayMs: 0,
			extensionsResult: await createTestExtensionsResult([
				(pi) => {
					pi.registerCommand("quit-now", {
						handler: async (_args, ctx) => {
							ctx.shutdown();
							await sleep(10);
						},
					});
				},
			]),
		});

		try {
			lineHandler(JSON.stringify({ id: "q", type: "prompt", message: "/quit-now" }));
			await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledTimes(1));
			const types = parseOutputLines(rpcIo.outputLines).map((line) => (line.id === "q" ? "response" : line.type));
			expect(types.indexOf("response")).toBeGreaterThanOrEqual(0);
			expect(types.indexOf("response")).toBeLessThan(types.indexOf("exit"));
		} finally {
			await cleanup();
		}
	});

	it("waits for a command that arrives before an idle shutdown request is processed", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
			rpcIo.outputLines.push(`${JSON.stringify({ type: "exit" })}\n`);
		}) as never);
		let requestShutdown: (() => void) | undefined;
		const { lineHandler, cleanup } = await startRpcMode({
			withAuth: false,
			responseDelayMs: 0,
			extensionsResult: await createTestExtensionsResult([
				(pi) => {
					pi.on("session_start", (_event, ctx) => {
						requestShutdown = () => ctx.shutdown();
					});
					pi.registerCommand("slow", {
						handler: async () => {
							await sleep(50);
						},
					});
				},
			]),
		});

		try {
			await vi.waitFor(() => expect(requestShutdown).toBeDefined());
			// The idle check is scheduled for the next tick; the command starts before it runs.
			requestShutdown!();
			lineHandler(JSON.stringify({ id: "s", type: "prompt", message: "/slow" }));
			await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledTimes(1));
			const types = parseOutputLines(rpcIo.outputLines).map((line) => (line.id === "s" ? "response" : line.type));
			expect(types.filter((type) => type === "response" || type === "exit")).toEqual(["response", "exit"]);
		} finally {
			await cleanup();
		}
	});
});

describe("RPC shutdown triggers", () => {
	// Isolate process signals and stdin EOF so only this test receives the simulated shutdown.
	const signals: NodeJS.Signals[] = ["SIGTERM", "SIGHUP"];
	let savedSignalListeners: Array<[NodeJS.Signals, NodeJS.SignalsListener[]]> = [];
	let savedEndListeners: Array<() => void> = [];

	beforeEach(() => {
		savedSignalListeners = signals.map((signal) => [signal, process.listeners(signal)]);
		savedEndListeners = process.stdin.listeners("end") as Array<() => void>;
		for (const signal of signals) process.removeAllListeners(signal);
		process.stdin.removeAllListeners("end");
	});

	afterEach(() => {
		for (const signal of signals) process.removeAllListeners(signal);
		process.stdin.removeAllListeners("end");
		for (const [signal, listeners] of savedSignalListeners) {
			for (const listener of listeners) process.on(signal, listener);
		}
		for (const listener of savedEndListeners) process.stdin.on("end", listener);
		rpcIo.outputLines = [];
		rpcIo.lineHandler = undefined;
		vi.restoreAllMocks();
	});

	async function startWithSlowDispose() {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
		vi.spyOn(process.stdin, "pause").mockImplementation(() => process.stdin);
		const started = await startRpcMode({ withAuth: false, responseDelayMs: 0 });
		let finishDispose = () => {};
		const disposeFinished = new Promise<void>((resolve) => {
			finishDispose = resolve;
		});
		vi.mocked(started.runtimeHost.dispose).mockImplementation(() => disposeFinished);
		return { ...started, exitSpy, finishDispose };
	}

	// fcatuhe's report on #11599: Paseo closes stdin and sends SIGTERM together.
	it("lets a shutdown started by stdin EOF finish when one SIGTERM follows", async () => {
		const { runtimeHost, exitSpy, finishDispose, cleanup } = await startWithSlowDispose();
		try {
			process.stdin.emit("end");
			await vi.waitFor(() => expect(runtimeHost.dispose).toHaveBeenCalledTimes(1));
			// Without a listener, a real SIGTERM would kill the process mid-dispose.
			expect(process.listenerCount("SIGTERM")).toBe(1);
			process.emit("SIGTERM");
			await sleep(10);
			expect(exitSpy).not.toHaveBeenCalled();

			finishDispose();
			await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));
			expect(exitSpy).toHaveBeenCalledTimes(1);
		} finally {
			await cleanup();
		}
	});

	it("lets a shutdown started by SIGTERM finish when stdin EOF follows", async () => {
		const { runtimeHost, exitSpy, finishDispose, cleanup } = await startWithSlowDispose();
		try {
			process.emit("SIGTERM");
			await vi.waitFor(() => expect(runtimeHost.dispose).toHaveBeenCalledTimes(1));
			process.stdin.emit("end");
			await sleep(10);
			expect(exitSpy).not.toHaveBeenCalled();

			finishDispose();
			await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(143));
			expect(exitSpy).toHaveBeenCalledTimes(1);
			expect(runtimeHost.dispose).toHaveBeenCalledTimes(1);
		} finally {
			await cleanup();
		}
	});

	// On Windows, dispose() kills a running `bash` command with an asynchronous taskkill, which lost the
	// race with process.exit and left the command's processes running.
	it("kills tracked shell trees after dispose on stdin EOF", async () => {
		vi.mocked(killTrackedDetachedChildren).mockClear();
		const { runtimeHost, exitSpy, finishDispose, cleanup } = await startWithSlowDispose();
		try {
			process.stdin.emit("end");
			await vi.waitFor(() => expect(runtimeHost.dispose).toHaveBeenCalledTimes(1));
			expect(killTrackedDetachedChildren).not.toHaveBeenCalled();

			finishDispose();
			await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));
			expect(killTrackedDetachedChildren).toHaveBeenCalledTimes(1);
		} finally {
			await cleanup();
		}
	});

	it("exits at once on a repeated signal during shutdown", async () => {
		const { runtimeHost, exitSpy, cleanup } = await startWithSlowDispose();
		try {
			process.stdin.emit("end");
			await vi.waitFor(() => expect(runtimeHost.dispose).toHaveBeenCalledTimes(1));
			process.emit("SIGTERM");
			process.emit("SIGTERM");
			expect(exitSpy).toHaveBeenCalledTimes(1);
			expect(exitSpy).toHaveBeenCalledWith(143);
		} finally {
			await cleanup();
		}
	});
});
