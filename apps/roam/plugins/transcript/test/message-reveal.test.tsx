// The real transcript over a session worker, with old messages separated from the live tail by invisible entries.
// A real 800px-high scroller and rows large enough for a wheel and PageUp even when only the live tail is drawn.
// roam-test: plugins test/plugins/transcript-probe

import assert from "node:assert/strict";
import { it } from "node:test";
import type { EntryId } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { MyPreferences } from "@earendil-works/pi-roam/v1/preferences";
import { AgentConversation, type EntriesQuery } from "@earendil-works/pi-roam/v1/sessions";
import { ids, ROOT_CONVERSATION } from "@earendil-works/pi-roam/v1/testing";
import { navigate } from "@earendil-works/pi-roam/v1/web";
import { useRoute } from "@earendil-works/pi-roam/v1/web/kit";
import { waitFor } from "@testing-library/dom";
import { useLayoutEffect } from "react";
import { Transcript, useRevealEntry } from "../contract.web.ts";
import { DetailLevel } from "../detail.ts";
import { transcriptPage } from "./transcript-page.tsx";

function scroller() {
	return waitFor(() => {
		const element = document.querySelector<HTMLElement>("[data-transcript-scroller]");
		assert.ok(element);
		return element;
	});
}

/** Where the list puts a revealed row's top: a quarter of a viewport down, within the scroll range. */
function revealedAt(element: HTMLElement, entry: EntryId): number {
	const row = element.querySelector(`[data-reveal-entry="${entry}"]`)!;
	const end = element.scrollHeight - element.clientHeight;
	const top = element.scrollTop + row.getBoundingClientRect().top - element.getBoundingClientRect().top;
	return Math.round(Math.max(0, Math.min(top - element.clientHeight / 4, end)));
}

/** A message visit asks for one page each way from the hit. Hold the two reads while another visit or a scroll wins. */
async function fixture(rows: "short" | "tall" = "short", expectErrors?: string) {
	const { session, page, probe } = await transcriptPage(
		{ as: "viewer", name: "Synthetic session", builtIns: ["things"], ...(expectErrors ? { expectErrors } : {}) },
		async () => ({}),
	);
	const entries = await (await probe()).revealWindow({}, context);
	const sheet = document.head.appendChild(document.createElement("style"));
	// The edge and the tail at 1050 px each plus the top 300 give 2400 px. At the end (1600) a PageUp moves up
	// 7/8 of the viewport, to 900. With anchoring off, measuring scrollTop isolates the list's own writes.
	sheet.textContent = `[data-transcript-scroller] { height:800px; flex:none; overflow-anchor:none; }
		[data-transcript-scroller] [data-selectable] { padding-block-start:300px; }
		[data-transcript-scroller] [data-row-key] { min-height:${rows === "tall" ? 1050 : 100}px; }`;
	function AddressedTranscript() {
		const route = useRoute();
		const reveal = route.kind === "home" && route.piece[0] === "message" ? entries.first : undefined;
		return <Transcript session={session} conversation={ROOT_CONVERSATION} revealEntry={reveal} />;
	}
	return {
		addressed: () => page.render(<AddressedTranscript />),
		page,
		session,
		...entries,
		get requests() {
			return page.calls.log
				.filter((call) => call.contract === AgentConversation.name && call.method === "entries")
				.map((call) => call.args[0] as EntriesQuery);
		},
		pending() {
			const pair = [page.calls.hold(AgentConversation, "entries"), page.calls.hold(AgentConversation, "entries")];
			return () => {
				for (const read of pair) read.release();
			};
		},
		showMessage: (entry?: EntryId) =>
			page.render(<Transcript session={session} conversation={ROOT_CONVERSATION} revealEntry={entry} />),
	};
}

it("reveals an stored request at its committed ID without paging from the tail", async () => {
	const w = await fixture();
	w.showMessage(w.ask);
	await w.page.screen.findByText("Agent sent a request");
	await w.page.loaded();
	const card = `[data-reveal-entry="${w.ask}"] [data-transcript-entry="pi.things.request"]`;
	assert.ok(document.querySelector(card));
	assert.equal(w.requests.length, 2);
	assert.deepEqual(
		w.requests.map((query) => query.minEntry ?? query.maxEntry),
		[w.ask, w.ask],
	);
	await w.page.user.click(await w.page.screen.findByRole("button", { name: "Load more" }));
	await waitFor(() => assert.equal(w.requests.length, 3));
	await w.page.loaded();
	assert.equal(w.requests.length, 3);
	assert.equal(document.querySelectorAll(card).length, 1);
});

it("replaces an outstanding reveal without paging an intervening gap", async () => {
	const w = await fixture();
	const preference = await w.page.host.get(MyPreferences, { key: DetailLevel.name }, context);
	await preference.set({ version: DetailLevel.version, value: 1 }, context);
	const release = w.pending();
	w.showMessage(w.first);
	await waitFor(() => assert.equal(w.requests.length, 2));
	assert.deepEqual(
		w.requests.map((q) => q.maxEntry ?? q.minEntry),
		[w.first, w.first],
	);
	w.showMessage(w.second);
	await waitFor(() =>
		assert.equal(
			document.querySelector(`[data-reveal-entry="${w.second}"] [data-transcript-markdown]`)?.textContent,
			"The destination note.",
		),
	);
	await w.page.screen.findByRole("button", { name: "Load more" });
	release();
	await w.page.loaded();
	assert.ok(document.querySelector(`[data-reveal-entry="${w.first}"]`) === null);
	assert.equal(w.requests.length, 4, "two reads per reveal, even while the gap remains in the view");
	assert.deepEqual(
		w.requests.slice(2).map((q) => q.maxEntry ?? q.minEntry),
		[w.second, w.second],
	);
});

it("leaving an exact address keeps gaps in the outgoing transcript on demand", async () => {
	const w = await fixture();
	w.showMessage(w.first);
	await w.page.screen.findByRole("button", { name: "Load more" });
	w.showMessage();
	await waitFor(() => assert.ok(document.querySelector(`[data-reveal-entry="${w.first}"]`) === null));
	const load = w.page.screen.getByRole("button", { name: "Load more" });
	assert.equal(w.requests.length, 2, "dropping the address asks for no intervening page");
	await w.page.user.click(load);
	await waitFor(() => assert.equal(w.requests.length, 3));
	await w.page.loaded();
	await w.page.screen.findByRole("button", { name: "Load more" });
	assert.equal(w.requests.length, 3, "the remaining gap still waits for a press");
});

it("scrolling after an in-window reveal resumes earlier paging", async () => {
	const w = await fixture("tall");
	w.showMessage(w.tail);
	const element = await scroller();
	assert.equal(element.clientHeight, 800);
	// Placed a quarter of a viewport down.
	await waitFor(() => {
		assert.ok(element.querySelector(`[data-reveal-entry="${w.tail}"]`));
		assert.equal(element.scrollTop, revealedAt(element, w.tail));
	});
	await w.page.loaded();
	assert.equal(w.requests.length, 0, "placing the held hit asks for no page");
	const before = element.scrollTop;
	await w.page.user.mouse.move(element);
	await w.page.user.mouse.wheel(-120);
	await waitFor(() => assert.ok(element.scrollTop < before));
	await waitFor(() => assert.equal(w.requests.length, 1));
	await w.page.loaded();
	assert.equal(w.requests.length, 1);
	assert.equal(w.requests[0]?.limit, 100, "the reader's scroll asks for one ordinary page");
});

it("a saved committed anchor in a gap asks for just the pages around its entry", async () => {
	const w = await fixture();
	w.showMessage(w.first);
	const element = await scroller();
	element.dataset.restoring = "";
	element.dataset.scrollWanted = `entry:${w.middle}`;
	await waitFor(() => assert.ok(element.dataset.scrollWantedAt !== undefined));
	assert.deepEqual(w.requests.slice(2), [
		{ maxEntry: w.middle, order: "descending", limit: 34 },
		{ minEntry: w.middle, order: "ascending", limit: 33 },
	]);
});

it("a saved streaming anchor resolves to the committed row without fetching history", async () => {
	const w = await fixture();
	w.showMessage(w.first);
	const committed = `[data-scroll-anchor="entry:${w.first}"]`;
	await waitFor(() => assert.ok(document.querySelector(committed)));
	const element = await scroller();
	const alias = '[data-scroll-anchor="a:1"]';
	assert.ok(!element.querySelector(alias));
	element.dataset.restoring = "";
	element.dataset.scrollWanted = "a:1";
	await waitFor(() => assert.ok(element.querySelector(`${committed} ${alias}`)));
	assert.ok(element.dataset.scrollWantedAt !== undefined);
	assert.equal(w.requests.length, 2, "the held committed row needs no further reads");
	delete element.dataset.restoring;
	delete element.dataset.scrollWanted;
	await waitFor(() => assert.ok(!element.querySelector(alias)));
	assert.ok(element.querySelector(committed));
});

// The chrome's say-so to put the list at its end (`restoring: "end"`) doesn't take a revealed message's place: the list
// follows its end anyway, and a Back to the message's address is a visit to the message.
it("Back resumes a pending reveal over the chrome's restore to the end", async () => {
	const w = await fixture("tall");
	const target = w.first;
	const release = w.pending();
	w.addressed();
	const element = await scroller();
	assert.equal(element.clientHeight, 800);
	navigate("/-/message");
	await w.page.screen.findByText("Finding message…");
	const reads = () => w.requests.filter((query) => query.maxEntry === target || query.minEntry === target).length;
	await waitFor(() => assert.equal(reads(), 2));
	const again = w.pending();
	navigate("/");
	await waitFor(() => assert.ok(!w.page.screen.queryByText("Finding message…")));
	history.back();
	await w.page.screen.findByText("Finding message…");
	await waitFor(() => assert.equal(reads(), 4));
	element.dataset.restoring = "end";
	element.scrollTop = element.scrollHeight - element.clientHeight;
	release();
	again();
	// Placed a quarter of a viewport down.
	await waitFor(() => {
		assert.ok(document.querySelector(`[data-reveal-entry="${target}"]`));
		assert.equal(element.scrollTop, revealedAt(element, target));
	});
	assert.equal(element.dataset.restoring, "end", "placed while the chrome still restores to the end");
});

// The list review (Astra, finding 7): a reader scrolling while the message is on its way takes the list; the message
// arriving after doesn't take it from them.
for (const input of ["a wheel", "a key"] as const)
	it(`the reader scrolling (${input}) while a revealed message loads keeps the list where they scrolled it`, async () => {
		const w = await fixture("tall");
		const target = w.first;
		const release = w.pending();
		w.addressed();
		const element = await scroller();
		navigate("/-/message");
		await w.page.screen.findByText("Finding message…");
		await waitFor(() => assert.equal(w.requests.length, 2));
		assert.deepEqual(
			w.requests.map((q) => q.maxEntry ?? q.minEntry),
			[target, target],
		);
		await waitFor(() => assert.equal(element.scrollTop, 1600, "at the end before the reader scrolls"));
		const before = element.scrollTop;
		element.focus({ preventScroll: true });
		await w.page.user.mouse.move(element);
		let ended = false;
		element.addEventListener("scrollend", () => {
			if (element.scrollTop < before) ended = true;
		});
		if (input === "a wheel") await w.page.user.mouse.wheel(900 - before);
		else await w.page.user.keyboard("{PageUp}");
		await waitFor(() => assert.ok(ended, "the reader's scroll ended"));
		assert.equal(element.scrollTop, 900, "the reader moved the list up");
		release();
		// Once the list has laid the message out, an uninterrupted reveal would have steered to it.
		await waitFor(() => assert.ok(element.querySelector(`[data-reveal-entry="${target}"][data-seen]`)));
		await w.page.loaded();
		assert.equal(element.scrollTop, 900, "where the reader scrolled it");
	});

it("retries a transient read and shows unavailable for a committed entry with no message row", async () => {
	const w = await fixture("short", "a read of the revealed message failed");
	for (const _ of [1, 2]) w.page.calls.refuse(AgentConversation, "entries", new Error("Synthetic connection loss"));
	w.showMessage(w.first);
	await w.page.screen.findByText("Couldn't load this message.");

	await w.page.user.click(w.page.screen.getByRole("button", { name: "Retry" }));
	await waitFor(() =>
		assert.equal(
			document.querySelector(`[data-reveal-entry="${w.first}"] [data-transcript-markdown]`)?.textContent,
			"The outgoing answer.",
		),
	);
	w.showMessage(w.invisible);
	await w.page.screen.findByText("This message is unavailable.");
	assert.ok(w.page.screen.queryByRole("button", { name: "Retry" }) === null);
	await w.page.loaded();
	assert.equal(w.page.errors.length, 1);
	assert.match(String(w.page.errors[0]), /transcript: revealed entry: Synthetic connection loss$/);
});

/** A control of the page that asks for a message: its component, and what it answers once drawn. */
function asker() {
	let reveal: ReturnType<typeof useRevealEntry> | undefined;
	function Asker() {
		const answer = useRevealEntry();
		useLayoutEffect(() => {
			reveal = answer;
		}, [answer]);
		return null;
	}
	const drawn = () =>
		waitFor(() => {
			assert.ok(reveal);
			return reveal;
		});
	return { Asker, drawn };
}

/** The transcript at its end, following it: its last answer there, no message revealed. */
const atItsEnd = () =>
	waitFor(() => {
		const element = document.querySelector<HTMLElement>("[data-transcript-scroller]");
		assert.ok(element !== null);
		assert.equal([...element.querySelectorAll("[data-transcript-markdown]")].at(-1)?.textContent, "The live tail.");
		assert.ok(element.scrollHeight - element.clientHeight - element.scrollTop <= 1, "at its end");
	});

/** Whether message `entry` is marked as the one revealed. */
const marked = (entry: EntryId) => document.querySelector(`[data-reveal-entry="${entry}"]`) !== null;

it("brings a message asked for on the page into view and marks it for a moment, each time, the address untouched", async () => {
	const w = await fixture("tall");
	const { Asker, drawn } = asker();
	w.page.render(
		<>
			<Asker />
			<Transcript session={w.session} conversation={ROOT_CONVERSATION} />
		</>,
	);
	const ask = await drawn();
	await atItsEnd();
	const element = await scroller();
	const address = location.href;
	const moves = w.page.moves.length;
	for (const round of ["first", "again"]) {
		ask(w.session, ROOT_CONVERSATION, w.first);
		await waitFor(() => {
			assert.ok(marked(w.first));
			assert.equal(element.scrollTop, revealedAt(element, w.first), round);
		});
		await w.page.loaded();
		// The reader goes to the end in between.
		await w.page.user.mouse.move(element);
		await w.page.user.mouse.wheel(element.scrollHeight);
		await atItsEnd();
	}
	assert.equal(location.href, address);
	assert.equal(w.page.moves.length, moves, "no step for Back to undo");
	// The last one stays asked for, and yet its mark goes: nothing on the page names the message.
	ask(w.session, ROOT_CONVERSATION, w.first);
	await waitFor(() => assert.ok(marked(w.first)));
	await waitFor(() => assert.ok(!marked(w.first)));
});

it("opens a transcript at a message asked for before it showed, once, and as ever for one that can't be had", async () => {
	const w = await fixture();
	const { Asker, drawn } = asker();
	const shown = (transcript: boolean) =>
		w.page.render(
			<>
				<Asker />
				{transcript ? <Transcript session={w.session} conversation={ROOT_CONVERSATION} /> : null}
			</>,
		);
	shown(false);
	const ask = await drawn();
	ask(w.session, ROOT_CONVERSATION, w.first);
	shown(true);
	await waitFor(() => assert.ok(marked(w.first)));
	shown(false);
	await waitFor(() => assert.ok(document.querySelector("[data-transcript-scroller]") === null));
	shown(true);
	await atItsEnd();
	assert.ok(!marked(w.first), "taken once: the next one opens at its end");
	// An entry of no conversation here.
	const nowhere = (w.tail + 1_000) as EntryId;
	ask(w.session, ROOT_CONVERSATION, nowhere);
	await waitFor(() => assert.ok(w.requests.some(({ minEntry }) => minEntry === nowhere)));
	await w.page.loaded();
	await waitFor(() => assert.ok(!w.page.screen.queryByText("Finding message…")));
	assert.ok(w.page.screen.queryByText("This message is unavailable.") === null);
	await atItsEnd();
});

it("lets go of a message asked for once the reader goes elsewhere, also when they come back", async () => {
	const w = await fixture();
	const { Asker, drawn } = asker();
	const OTHER = ids.conversation("99");
	/** Shows `conversation` at the address's message, and waits until React did: two renders at once make one. */
	const shown = async (revealEntry: EntryId | undefined, conversation = ROOT_CONVERSATION) => {
		const at = `${conversation}/${revealEntry}`;
		w.page.render(
			<div data-shown={at}>
				<Asker />
				<Transcript session={w.session} conversation={conversation} revealEntry={revealEntry} />
				{/* Held all along, so the transcript above goes from one conversation to the other without a loading frame,
				    which would take it and what it remembers away. */}
				<Transcript session={w.session} conversation={OTHER} revealPlacement="side" />
			</div>,
		);
		await waitFor(() => assert.ok(document.querySelector(`[data-shown="${at}"]`) !== null));
	};
	const finding = () => w.page.screen.queryByText("Finding message…") !== null;
	const target = w.middle;
	const reads = () => w.requests.filter((query) => query.maxEntry === target || query.minEntry === target).length;
	// The message asked for doesn't arrive until the end, so its ask can't end by having been in view for a moment.
	const releases: (() => void)[] = [];
	/** Asks for that message; answers how often it was read for by then. */
	const asked = async (ask: ReturnType<typeof useRevealEntry>) => {
		const before = reads();
		releases.push(w.pending());
		ask(w.session, ROOT_CONVERSATION, target);
		await waitFor(() => assert.equal(reads(), before + 2));
		return reads();
	};
	await shown(w.tail);
	const ask = await drawn();
	await waitFor(() => assert.ok(marked(w.tail)));
	await w.page.loaded();
	// Taken beside the address's message, whose address then goes: the ask stays.
	let read = await asked(ask);
	await shown(undefined);
	assert.ok(!marked(w.tail));
	assert.ok(finding(), "still looked for");
	assert.equal(reads(), read, "still the one ask");
	// That same address again is the reader's next step.
	await shown(w.tail);
	await waitFor(() => assert.ok(marked(w.tail)));
	await shown(undefined);
	await waitFor(() => assert.ok(!marked(w.tail)));
	await waitFor(() => assert.ok(!finding()));
	assert.equal(reads(), read, "nobody looks for the message any more");

	read = await asked(ask);
	await shown(undefined, OTHER);
	await waitFor(() => assert.equal(document.querySelectorAll("[data-transcript-missing]").length, 2));
	await shown(undefined);
	await waitFor(() => assert.equal(document.querySelectorAll("[data-transcript-missing]").length, 1));
	assert.ok(!finding());
	assert.equal(reads(), read, "coming back opens the conversation as ever");
	for (const release of releases) release();
	await w.page.loaded();
	assert.ok(!marked(target), "its late arrival moves nobody");
});

it("takes back an ask still waiting, and no other", async () => {
	const w = await fixture();
	const { Asker, drawn } = asker();
	const shown = (transcript: boolean) =>
		w.page.render(
			<>
				<Asker />
				{transcript ? <Transcript session={w.session} conversation={ROOT_CONVERSATION} /> : null}
			</>,
		);
	shown(false);
	const ask = await drawn();
	const refused = ask(w.session, ROOT_CONVERSATION, w.first);
	ask(w.session, ROOT_CONVERSATION, w.second);
	refused();
	shown(true);
	await waitFor(() => assert.ok(marked(w.second), "the newer one still stands"));
	shown(false);
	await waitFor(() => assert.ok(document.querySelector("[data-transcript-scroller]") === null));

	ask(w.session, ROOT_CONVERSATION, w.first)();
	shown(true);
	await scroller();
	await atItsEnd();
	assert.ok(!marked(w.first), "nothing waits for the reader who comes later");
});
