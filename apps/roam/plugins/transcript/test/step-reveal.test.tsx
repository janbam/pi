// A real transcript and its steps view: only a page can prove what opens, scrolls and stays marked across visits.
// roam-test: plugins test/plugins/transcript-probe

import assert from "node:assert/strict";
import { it } from "node:test";
import type { EntryId } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { MyPreferences } from "@earendil-works/pi-roam/v1/preferences";
import { AgentConversation } from "@earendil-works/pi-roam/v1/sessions";
import { PHONE, ROOT_CONVERSATION as root } from "@earendil-works/pi-roam/v1/testing";
import { type EntryRecord, useRegistry } from "@earendil-works/pi-roam/v1/web";
import {
	SessionParts,
	type SessionSide,
	SessionSideProvider,
	Transcript,
	useRevealEntry,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { waitFor } from "@testing-library/dom";
import { useLayoutEffect, useMemo, useState } from "react";
import { DetailLevel } from "../detail.ts";
import { transcriptPage } from "./transcript-page.tsx";

/** A visit to the main transcript; the session's area stays mounted between visits. */
type Visit = {
	readonly conversation?: ConversationKey;
	readonly keep?: ConversationKey;
	readonly away?: boolean;
	readonly hidden?: boolean;
	readonly revealEntry?: EntryId;
};

/** Mount the part the transcript opens, with a short scroller so a jump to the wrong end is visible. */
async function fixture() {
	const w = await transcriptPage({ name: "Step reveal", builtIns: ["things"] }, async () => ({}));
	const { page, session } = w;
	const probe = await w.probe();
	const style = document.head.appendChild(document.createElement("style"));
	style.textContent = `[data-transcript-scroller] { height:500px; flex:none; overflow-anchor:none; }
		[data-test-side] [data-step] { min-height:160px; }`;
	let ask: ReturnType<typeof useRevealEntry>;
	let close: () => void;
	/** The host keeps the pane a reader opened even when the main transcript goes away. */
	function View({ conversation = root, keep, away, hidden, revealEntry }: Visit) {
		const reveal = useRevealEntry();
		const parts = useRegistry(SessionParts);
		const [opened, setOpened] = useState<string>();
		const [piece, setPiece] = useState<readonly string[]>([]);
		useLayoutEffect(() => {
			ask = reveal;
			close = () => setOpened(undefined);
		}, [reveal]);
		const side = useMemo<SessionSide>(
			() => ({
				area: "test-area",
				open(part: { readonly part: string } | string, value?: unknown) {
					if (typeof part === "string") return;
					const entry = parts?.find((each) => each.slot === "side" && each.part === part.part);
					assert.ok(entry?.slot === "side");
					setPiece(entry.pieceOf(value));
					setOpened(part.part);
				},
			}),
			[parts],
		);
		const found = parts?.find((each) => each.slot === "side" && each.part === opened);
		const Part = found?.slot === "side" ? found.component : undefined;
		return (
			<SessionSideProvider value={side}>
				<div style={{ display: "flex" }}>
					<div style={{ flex: 1, minWidth: 0 }} hidden={hidden}>
						{away ? null : <Transcript session={session} conversation={conversation} revealEntry={revealEntry} />}
					</div>
					<div data-test-side="" style={{ width: 360, height: 200, overflow: "auto" }}>
						{Part && <Part session={session} conversation={conversation} piece={piece} onPiece={setPiece} />}
					</div>
				</div>
				{keep && (
					<div hidden>
						<Transcript session={session} conversation={keep} revealPlacement="side" />
					</div>
				)}
			</SessionSideProvider>
		);
	}
	return {
		page,
		probe,
		async show(visit: Visit = {}) {
			page.render(<View {...visit} />);
			await page.loaded();
		},
		async entries() {
			const feed = await page.host.get(AgentConversation, { session, conversation: root }, context);
			assert.ok(feed.entries);
			const { items } = await feed.entries({ order: "ascending", limit: 100 }, context);
			return items as readonly EntryRecord[];
		},
		async detail(value: number) {
			const pref = await page.host.get(MyPreferences, { key: DetailLevel.name }, context);
			await pref.set({ version: DetailLevel.version, value }, context);
		},
		call: (what: string) => probe.call({ tool: "bash", what, result: `output of ${what}` }, context),
		answer: (text: string) => probe.stream({ text, deltas: 1 }, context),
		reveal: (entry: EntryId) => ask(session, root, entry),
		close: () => close(),
	};
}

/** Wait for the marked row and its open step, not just for the pane. */
function opened(id: EntryId, output: string) {
	return waitFor(() => {
		assert.ok(document.querySelector(`[data-row-key][data-reveal-entry="${id}"]`));
		const step = document.querySelector(`[data-step][data-reveal-entry="${id}"]`);
		assert.ok(step?.textContent?.includes(output), `expected the open step with ${output}`);
		return step;
	});
}

it("opens a folded call by its own entry or its result, and clears both marks", async () => {
	const w = await fixture();
	await w.call("one");
	await w.call("two");
	await w.answer("Done.");
	const [, , call, result] = await w.entries();
	await w.show();
	w.reveal(call!.id);
	await opened(call!.id, "output of two");
	await waitFor(() => assert.ok(document.querySelector("[data-reveal-entry]") === null));
	w.reveal(result!.id);
	await opened(result!.id, "output of two");
});

it("opens a closed thought at detail 3 and the folded step on a phone at detail 2", async () => {
	const w = await fixture();
	await w.probe.stream({ text: "", thinking: "A private calculation", deltas: 1 }, context);
	await w.answer("Done.");
	const id = (await w.entries())[0]!.id;
	await w.detail(3);
	await w.show();
	assert.ok(document.querySelector("[data-transcript-thought-row]"));
	assert.ok(w.page.screen.queryByText("A private calculation") === null);
	w.reveal(id);
	await w.page.screen.findByText("A private calculation");
	await w.page.setViewport(PHONE);
	await w.detail(2);
	await waitFor(() => assert.ok(document.querySelector("[data-transcript-activity]")));
	w.reveal(id);
	await opened(id, "A private calculation");
	assert.ok(document.querySelector("[data-test-side] [data-step]") === null);
});

it("keeps an addressed thought closed when a later ask expires", async () => {
	const w = await fixture();
	await w.detail(3);
	await w.probe.stream({ text: "", thinking: "Read once.", deltas: 1 }, context);
	await w.answer("Done.");
	const [thought, answer] = await w.entries();
	await w.show({ revealEntry: thought!.id });
	await w.page.screen.findByText("Read once.");
	await w.page.user.click(document.querySelector<HTMLElement>("[data-transcript-thought-row]")!);
	await waitFor(() => assert.ok(w.page.screen.queryByText("Read once.") === null));

	w.reveal(answer!.id);
	await waitFor(() => assert.ok(document.querySelector(`[data-reveal-entry="${answer!.id}"]`)));
	await waitFor(() => assert.ok(document.querySelector(`[data-reveal-entry="${thought!.id}"]`)));
	await w.page.loaded();
	assert.ok(w.page.screen.queryByText("Read once.") === null, "restoring a placed link must not reopen the thought");
});

it("opens the summary of a compaction marker", async () => {
	const w = await fixture();
	const [id] = await w.probe.markers({ entries: [{ kind: "manual", text: "Compacted summary body" }] }, context);
	await w.show();
	w.reveal(id!);
	await waitFor(() =>
		assert.ok(document.querySelector("[data-test-side]")?.textContent?.includes("Compacted summary body")),
	);
	assert.ok(document.querySelector(`[data-row-key][data-reveal-entry="${id}"]`));
});

it("loads a folded step outside the initial window", async () => {
	const w = await fixture();
	await w.call("ancient");
	const result = (await w.entries())[1]!;
	const { tail } = await w.probe.revealWindow({}, context);
	await w.show({ revealEntry: tail });
	await waitFor(() => assert.ok(document.querySelector(`[data-reveal-entry="${tail}"]`)));
	const reads = () =>
		w.page.calls.log.filter((call) => call.contract === AgentConversation.name && call.method === "entries").length;
	const before = reads();
	w.reveal(result.id);
	await opened(result.id, "output of ancient");
	assert.ok(reads() > before, "the reveal read beyond the tail");
});

it("does not reopen a closed pane on remount or when a later ask expires", async () => {
	const w = await fixture();
	await w.call("keep closed");
	await w.answer("Done.");
	const [call, , answer] = await w.entries();
	const visit = { revealEntry: call!.id };
	await w.show(visit);
	await opened(call!.id, "output of keep closed");
	w.close();
	await w.page.loaded();
	await w.show({ away: true });
	await w.show(visit);
	assert.ok(document.querySelector("[data-step]") === null);
	w.reveal(answer!.id);
	await waitFor(() => assert.ok(document.querySelector(`[data-reveal-entry="${answer!.id}"]`)));
	await waitFor(() => assert.ok(document.querySelector(`[data-reveal-entry="${call!.id}"]`)));
	await w.page.loaded();
	assert.ok(document.querySelector("[data-step]") === null);
});

it("waits for the transcript to be visible before opening a step", async () => {
	const w = await fixture();
	await w.call("hidden");
	const revealEntry = (await w.entries())[0]!.id;
	await w.show({ hidden: true, revealEntry });
	assert.ok(document.querySelector("[data-step]") === null);
	await w.show({ revealEntry });
	await opened(revealEntry, "output of hidden");
});

it("leaves the transcript in place for an entry with no row", async () => {
	const w = await fixture();
	await w.answer("");
	await w.answer("Still visible.");
	const id = (await w.entries())[0]!.id;
	await w.show();
	w.reveal(id);
	await w.page.loaded();
	assert.ok(document.querySelector("[data-transcript-message-unavailable]") === null);
	assert.ok(w.page.screen.getByText("Still visible."));
});

it("clears the step mark when leaving and returning, also when the conversation changes in place", async () => {
	const w = await fixture();
	await w.call("first");
	const id = (await w.entries())[1]!.id;
	// Keep the other feed held so changing conversations does not unmount HeldConversation for a loading frame.
	const keep = await w.probe.fork({ at: id }, context);
	await w.show({ keep });
	for (const visit of ["switch", "unmount", "address"]) {
		if (visit === "address") await w.show({ keep, revealEntry: id });
		else w.reveal(id);
		await opened(id, "output of first");
		await w.show(visit === "switch" ? { keep, conversation: keep } : { keep, away: true });
		await w.show({ keep });
		assert.ok(document.querySelector("[data-step]"), "pane is still showing the original run");
		assert.ok(document.querySelector("[data-step][data-reveal-entry]") === null, "no mark from the previous visit");
	}
});

it("does not steer a run opened by hand to another run's marked step", async () => {
	const w = await fixture();
	await w.detail(4);
	await w.call("earlier");
	await w.answer("First run done.");
	for (const what of ["start", "middle", "end"]) await w.call(what);
	const id = (await w.entries())[0]!.id;
	await w.show();
	w.reveal(id);
	const marked = await opened(id, "output of earlier");
	const next = document.querySelectorAll<HTMLElement>("[data-transcript-step-row]")[1]!;
	await w.page.user.click(next);
	await waitFor(() => assert.ok(document.querySelector("[data-test-side]")?.textContent?.includes("output of start")));
	await w.page.loaded();
	const side = document.querySelector("[data-test-side]")!;
	const first = side.querySelector("[data-step]")!;
	assert.ok(marked && !marked.isConnected);
	assert.ok(side.scrollHeight > 2 * side.clientHeight);
	assert.ok(first.getBoundingClientRect().top >= side.getBoundingClientRect().top - 1, "the pressed step is in view");
});
