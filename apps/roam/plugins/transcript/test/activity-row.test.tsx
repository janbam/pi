// A run's line (`rows/activity-row.tsx`, `ActivityRow`) on page stand-ins, counting renders: while the answer streams
// the arguments of 20 calls, a token of one call's arguments renders that call's words alone, never its 19 siblings';
// a going run of 30 done steps renders only the step that joins it, and only it again when its result comes; the steps
// view showing another run renders only the lines of the run it left and the run it shows.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { collectedByKey, BACKGROUND_CONTEXT as context, defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { pageStandIns } from "@earendil-works/pi-roam/v1/testing/page";
import type { EntryRecord } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import { useState } from "react";
import { CODEMODE_TOOL } from "../cards.ts";
import { codemodeWords } from "../codemode-card.ts";
import { type SessionSide, SessionSideProvider, type ToolCardEntry, ToolCards, toolCard } from "../contract.web.ts";
import { LiveStore } from "../live-store.ts";
import { messages } from "../messages.ts";
import { ActivityRow, NO_STEPS } from "../rows/activity-row.tsx";
import type { CallRef, Step } from "../rows.ts";
import { useRunShown, useShowRun } from "../steps-shown.ts";
import { TranscriptContext, type TranscriptShared, useLiveSelection } from "../transcript-context.ts";

/** A live store flushed by the test, not by frames. */
function liveStore(): { readonly live: LiveStore; readonly flush: () => void } {
	let frame: (() => void) | undefined;
	const live = new LiveStore((flush) => {
		frame = flush;
		return () => {
			frame = undefined;
		};
	});
	return {
		live,
		flush: () => {
			const run = frame;
			frame = undefined;
			run?.();
		},
	};
}

/** 20 calls whose arguments stream. */
const PARTS = Array.from({ length: 20 }, (_, at) => ({
	type: "toolCall",
	id: `call${at}`,
	name: `tool${at}`,
	arguments: { path: `file${at}` },
}));

/** `pi.live` with a run going and the streaming answer holding `content`. */
function docs(content: readonly unknown[]) {
	return {
		"pi.live": {
			run: { taskId: 1, inputs: [], turns: 1 },
			generation: { attempt: 1, message: { timestamp: 1, content } },
		},
	};
}

/** The last call's path, shown: the change has reached the page once it shows. */
function LastPath() {
	const path = useLiveSelection("answer", (answer) => {
		const part = answer?.content.at(-1);
		return part?.type === "toolCall" ? String(part.arguments.path) : undefined;
	});
	return <output data-last="">{path}</output>;
}

/** Committed entry `id` of `kind` with `model` (only the fields the line reads). */
function entry(id: number, kind: string, model: object): EntryRecord {
	return { id, conversationId: 1, kind, createdAt: id, model: [model] } as unknown as EntryRecord;
}

/** Step `at` of a run: a read call, with its result once `done`. */
function callStep(at: number, done: boolean): Step {
	const call: CallRef = {
		kind: "call",
		toolCall: `call${at}`,
		name: "read",
		args: { path: `file${at}.ts` },
		entry: entry(2 * at + 1, "pi.assistant", { role: "assistant", timestamp: 2 * at + 1, content: [] }),
		result: done
			? entry(2 * at + 2, "pi.tool-result", {
					role: "toolResult",
					toolCallId: `call${at}`,
					content: [{ type: "text", text: "ok" }],
					isError: false,
				})
			: undefined,
	};
	return { kind: "call", call };
}

describe("a run's line", () => {
	it("a token of one streaming call's arguments renders that call's words alone", async () => {
		const { live, flush } = liveStore();
		live.set(docs(PARTS));
		flush();
		// The line reads the shared parts' live store, session and conversation: calls only, no answer or thought.
		const shared = {
			model: { live },
			session: ids.session("session"),
			conversation: ids.conversation("1"),
		} as unknown as TranscriptShared;
		const page = await pageStandIns({}, context);
		try {
			page.render(
				<TranscriptContext value={shared}>
					<ActivityRow line="activity" steps={NO_STEPS} state="going" after={false} answeredAt={undefined} />
					<LastPath />
				</TranscriptContext>,
			);
			await waitFor(() => assert.equal(document.querySelector("[data-last]")?.textContent, "file19"));
			page.rendered("StreamingCallWords");
			page.rendered("CallWords");
			live.set(docs(PARTS.map((part, at) => (at === 19 ? { ...part, arguments: { path: "file19-more" } } : part))));
			flush();
			await waitFor(() => assert.equal(document.querySelector("[data-last]")?.textContent, "file19-more"));
			assert.equal(page.rendered("StreamingCallWords").length, 1, "the one call's words");
			assert.ok(page.rendered("CallWords").length <= 1, "no sibling's words");
			assert.deepEqual(page.errors, []);
		} finally {
			await page.close(context);
		}
	});

	it("a step joining a going run renders that step's words alone, and again alone when its result comes", async () => {
		const { live, flush } = liveStore();
		live.set({ "pi.live": { run: { taskId: 1, inputs: [], turns: 1 } } });
		flush();
		// The line reads the shared parts' live store, session and conversation, and the answers' trackers it waits by.
		const shared = {
			model: { live },
			session: ids.session("session"),
			conversation: ids.conversation("1"),
			shown: { watch: () => () => {} },
			waiting: { show: () => () => {} },
		} as unknown as TranscriptShared;
		const page = await pageStandIns({}, context);
		const thirty = Array.from({ length: 30 }, (_, at) => callStep(at, true));
		const view = (steps: readonly Step[]) => (
			<TranscriptContext value={shared}>
				<ActivityRow line="act" steps={steps} state="going" after={false} answeredAt={undefined} />
			</TranscriptContext>
		);
		try {
			page.render(view(thirty));
			await waitFor(() => assert.ok(document.querySelector("[data-transcript-activity]") !== null));
			page.rendered("CallParts");
			const running = callStep(30, false);
			page.render(view([...thirty, running]));
			await waitFor(() => assert.equal(document.querySelectorAll("[data-transcript-activity] code").length, 31));
			assert.equal(page.rendered("CallParts").length, 1, "the joining step's words alone");
			page.render(view([...thirty, callStep(30, true)]));
			await waitFor(() => assert.equal(page.rendered("CallParts").length, 1));
			assert.deepEqual(page.errors, []);
		} finally {
			await page.close(context);
		}
	});

	it("the steps view showing another run renders only the lines of the run it left and the run it shows", async () => {
		const { live, flush } = liveStore();
		live.set({});
		flush();
		const session = ids.session("session");
		const conversation = ids.conversation("1");
		const shared = { model: { live }, session, conversation } as unknown as TranscriptShared;
		const page = await pageStandIns({}, context);
		/** A steps view showing run `call0`, then `call1` once pressed; and which of the two show as marked. */
		function Showing() {
			const [run, setRun] = useState("call0");
			useShowRun(session, conversation, run);
			const first = useRunShown(session, conversation, "call0");
			const next = useRunShown(session, conversation, "call1");
			return <button type="button" data-marked={`${first} ${next}`} onClick={() => setRun("call1")} />;
		}
		try {
			page.render(
				<SessionSideProvider value={AREA}>
					<TranscriptContext value={shared}>
						{[0, 1, 2].map((at) => (
							<ActivityRow
								key={at}
								line={`act${at}`}
								steps={[callStep(at, true)]}
								state="settled"
								after={false}
								answeredAt={undefined}
							/>
						))}
						<Showing />
					</TranscriptContext>
				</SessionSideProvider>,
			);
			await waitFor(() => assert.equal(document.querySelectorAll("[data-transcript-activity]").length, 3));
			await waitFor(() => assert.ok(document.querySelector('[data-marked="true false"]') !== null));
			page.rendered("ActivityRow");
			await page.user.click(document.querySelector("[data-marked]")!);
			await waitFor(() => assert.ok(document.querySelector('[data-marked="false true"]') !== null));
			assert.deepEqual([...page.rendered("ActivityRow")].sort(), ["0", "1"], "the line left and the line shown");
			assert.deepEqual(page.errors, []);
		} finally {
			await page.close(context);
		}
	});

	it("a streaming script shows Running a script until code arrives, then colors it and skips re-renders past the cap", async () => {
		const { live, flush } = liveStore();
		const stream = (args: Record<string, unknown>) =>
			docs([{ type: "toolCall", id: "s1", name: CODEMODE_TOOL, arguments: args }]);
		live.set(stream({}));
		flush();
		const shared = {
			model: { live },
			session: ids.session("session"),
			conversation: ids.conversation("1"),
		} as unknown as TranscriptShared;
		const facet = defineFacet((host, self) => {
			host.serve(ToolCards, {
				compose: (table, { report }) => collectedByKey<ToolCardEntry>(table, (each) => each.tool, report),
			});
			toolCard(self, CODEMODE_TOOL, codemodeWords);
			self.contribute(Translations, messages.translations);
		});
		const page = await pageStandIns({ facets: [{ name: "codemode-probe", facet }] }, context);
		try {
			page.render(
				<TranscriptContext value={shared}>
					<ActivityRow line="activity" steps={NO_STEPS} state="going" after={false} answeredAt={undefined} />
				</TranscriptContext>,
			);
			const current = () => document.querySelector("[data-transcript-activity] [data-current]");
			await waitFor(() => assert.equal(current()?.textContent, "Running a script"));

			// Pragma alone keeps the generic running label until real code follows it.
			live.set(stream({ code: '// @options: {"timeout_ms": 5000}\n' }));
			flush();
			await waitFor(() => assert.equal(current()?.textContent, "Running a script"));

			// Once code arrives, the row flattens and highlights it.
			const head = `const label = "${"x".repeat(260)}";\n`;
			live.set(stream({ code: `// @options: {"timeout_ms": 5000}\n${head}` }));
			flush();
			await waitFor(() => {
				const spans = [...(current()?.querySelectorAll<HTMLElement>("code span[style]") ?? [])];
				assert.ok(
					spans.some(
						(span) =>
							span.textContent === "const" && span.style.color.includes("--semantic-color-text-code-keyword"),
					),
				);
			});
			assert.ok(current()?.textContent?.startsWith("Running const label = "));

			// Additional tokens past the 240-char preview cap leave ColoredCode untouched.
			page.rendered("StreamingCallWords");
			page.rendered("ColoredCode");
			live.set(stream({ code: `// @options: {"timeout_ms": 5000}\n${head}const tail = 1;` }));
			flush();
			await waitFor(() => assert.ok(page.rendered("StreamingCallWords").length >= 1));
			assert.deepEqual(page.rendered("ColoredCode"), [], "preview unchanged past cap");
			assert.deepEqual(page.errors, []);
		} finally {
			await page.close(context);
		}
	});
});

/** A session area around the lines and the steps view: a line is marked only where its area's view shows its run. */
const AREA: SessionSide = { area: "area", open: () => {} };
