// The real transcript over a stand-in worker, with old messages separated from the live tail by invisible entries.

import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import type { Conversation, EntryId } from "@earendil-works/pi-durable";
import { constant, BACKGROUND_CONTEXT as context, deny, Request, SystemEntry } from "@earendil-works/pi-roam/v1";
import { AgentConversation, type EntriesQuery } from "@earendil-works/pi-roam/v1/sessions";
import { ids, ROOT_CONVERSATION } from "@earendil-works/pi-roam/v1/testing";
import { navigate } from "@earendil-works/pi-roam/v1/web";
import { useRoute } from "@earendil-works/pi-roam/v1/web/kit";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-roam/v1/worker";
import { fireEvent, waitFor } from "@testing-library/dom";
import { useLayoutEffect } from "react";
import { Transcript, useRevealEntry } from "../contract.web.ts";
import { DetailLevel } from "../detail.ts";
import { transcriptWorld } from "./transcript-stand-ins.tsx";

const SESSION = ids.session("message-reveal");

function scroller() {
	return waitFor(() => {
		const element = document.querySelector<HTMLElement>("[data-transcript-scroller]");
		assert.ok(element);
		return element;
	});
}

/** Each row's height in `laidOut`. */
const ROW = 100;

/** jsdom's own `getBoundingClientRect`, put back after each test (`laidOut` replaces it for the rows). */
const UNLAID = HTMLElement.prototype.getBoundingClientRect;
afterEach(() => {
	HTMLElement.prototype.getBoundingClientRect = UNLAID;
});

/**
 * Lays `element` (the scroller) out as a browser would, which jsdom doesn't: its rows each `ROW` px high, one below the
 * other from its content's top, moved by its scroll position. Returns where a row's top lies in the content.
 */
function laidOut(element: HTMLElement): (row: Element) => number {
	const rows = () => [...element.querySelectorAll("[data-selectable] > [data-row-key]")];
	const top = (row: Element) => rows().indexOf(row) * ROW;
	Object.defineProperty(element, "scrollHeight", { configurable: true, get: () => rows().length * ROW });
	HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
		if (this === element) return DOMRect.fromRect({ y: 0, width: this.clientWidth, height: this.clientHeight });
		if (this.parentElement?.parentElement !== element) return UNLAID.call(this);
		return DOMRect.fromRect({ y: top(this) - element.scrollTop, width: element.clientWidth, height: ROW });
	};
	return top;
}

/** Where the list puts a revealed row's top: a quarter of a viewport down, within the scroll range. */
function revealedAt(element: HTMLElement, top: (row: Element) => number, entry: EntryId): number {
	const row = element.querySelector(`[data-reveal-entry="${entry}"]`)!;
	const end = element.scrollHeight - element.clientHeight;
	return Math.max(0, Math.min(top(row) - element.clientHeight / 4, end));
}

async function fixture(gate?: (query: EntriesQuery) => Promise<void>) {
	let conversation: Conversation;
	const requests: EntriesQuery[] = [];
	const replies: EntriesQuery[] = [];
	const world = await transcriptWorld(
		{
			sessions: [{ session: SESSION, name: "Synthetic session", ticks: ["read"] }],
			query: "",
			builtIns: ["things"],
			serve: [
				{
					serve: (host) =>
						host.serve(Request, () => assert.fail("the request was purged"), {
							admit: () => constant(deny("the request was purged")),
						}),
				},
			],
			answers: async (call) => {
				if (call.contract !== AgentConversation.name || call.method !== "entries") return undefined;
				const query = call.args as EntriesQuery;
				requests.push(query);
				await gate?.(query);
				const order = query.order ?? "descending";
				const page = await conversation.entries(
					{
						...(query.minEntry === undefined ? {} : { minEntryId: query.minEntry }),
						...(query.maxEntry === undefined ? {} : { maxEntryId: query.maxEntry }),
						order,
					},
					query.limit,
					undefined,
					context,
				);
				replies.push(query);
				return {
					items: order === "descending" ? page.items.toReversed() : page.items,
					more: page.next !== undefined,
				};
			},
		},
		context,
	);
	const { harness, writes } = world.conversations.get(SESSION)!;
	conversation = await harness.root(context);
	const newest = async () => {
		const page = await conversation.entries({ order: "descending" }, 1, undefined, context);
		return page.items[0]!.id;
	};
	await writes.answer({ text: "The outgoing answer.", at: 1 }, context);
	const first = await newest();
	await writes.step({ text: "The destination note.", tool: "read" }, context);
	const second = await newest();
	await conversation.submit(
		{
			type: "write",
			entry: { kind: "pi.things.request", data: { request: "purged-request", toolCall: "earlier-call" } },
		},
		context,
	);
	const ask = await newest();
	const gap = (from: number, to: number) =>
		harness.commit(async (tx) => {
			for (let i = from; i < to; i++) {
				await tx.appendEntry(SystemEntry, ROOT_CONVERSATION_ID, {
					model: [{ role: "system", content: "", timestamp: i }],
				});
			}
		}, context);
	await gap(3, 5);
	const invisible = await newest();
	await gap(5, 250);
	await writes.answer({ text: "A committed message midway through the gap.", at: 250 }, context);
	const middle = await newest();
	await gap(251, 510);
	await writes.answer({ text: "The live tail.", at: 1_000_000_000_000 }, context);
	const tail = await newest();
	return {
		...world,
		first,
		second,
		ask,
		invisible,
		middle,
		tail,
		requests,
		replies,
		showMessage: (entry?: EntryId) =>
			world.page.render(<Transcript session={SESSION} conversation={ROOT_CONVERSATION} revealEntry={entry} />),
	};
}

it("reveals an stored request at its committed ID without paging from the tail", async () => {
	const w = await fixture();
	try {
		w.showMessage(w.ask);
		await w.page.screen.findByText("Agent sent a request");
		const card = `[data-reveal-entry="${w.ask}"] [data-transcript-entry="pi.things.request"]`;
		assert.ok(document.querySelector(card));
		assert.equal(w.requests.length, 2);
		assert.deepEqual(
			w.requests.map((query) => query.minEntry ?? query.maxEntry),
			[w.ask, w.ask],
		);
		await w.page.user.click(await w.page.screen.findByRole("button", { name: "Load more" }));
		await waitFor(() => assert.equal(w.requests.length, 3));
		assert.equal(document.querySelectorAll(card).length, 1);
	} finally {
		await w.close(context);
	}
});

it("replaces an outstanding reveal without paging an intervening gap", async () => {
	const old = Promise.withResolvers<void>();
	let outgoing: EntryId | undefined;
	const w = await fixture(async (query) => {
		if (query.minEntry === outgoing || query.maxEntry === outgoing) await old.promise;
	});
	try {
		outgoing = w.first;
		w.page.behavior.setPreference(DetailLevel, 1);
		w.showMessage(w.first);
		await waitFor(() => assert.equal(w.requests.length, 2));
		w.showMessage(w.second);
		await waitFor(() =>
			assert.equal(
				document.querySelector(`[data-reveal-entry="${w.second}"] [data-transcript-markdown]`)?.textContent,
				"The destination note.",
			),
		);
		await w.page.screen.findByRole("button", { name: "Load more" });
		old.resolve();
		await waitFor(() => assert.equal(w.replies.length, 4));
		assert.ok(document.querySelector(`[data-reveal-entry="${w.first}"]`) === null);
		assert.equal(w.requests.length, 4, "two reads per reveal, even while the gap remains in the view");
	} finally {
		old.resolve();
		await w.close(context);
	}
});

it("leaving an exact address keeps gaps in the outgoing transcript on demand", async () => {
	const w = await fixture();
	try {
		w.showMessage(w.first);
		await w.page.screen.findByRole("button", { name: "Load more" });
		w.showMessage();
		await waitFor(() => assert.ok(document.querySelector(`[data-reveal-entry="${w.first}"]`) === null));
		const load = w.page.screen.getByRole("button", { name: "Load more" });
		assert.equal(w.requests.length, 2, "dropping the address asks for no intervening page");
		await w.page.user.click(load);
		await waitFor(() => assert.equal(w.replies.length, 3));
		await w.page.screen.findByRole("button", { name: "Load more" });
		assert.equal(w.requests.length, 3, "the remaining gap still waits for a press");
	} finally {
		await w.close(context);
	}
});

it("scrolling after an in-window reveal resumes earlier paging", async () => {
	const w = await fixture();
	try {
		w.showMessage(w.tail);
		const element = await scroller();
		const top = laidOut(element);
		// Placed a quarter of a viewport down.
		await waitFor(() => {
			assert.ok(element.querySelector(`[data-reveal-entry="${w.tail}"]`));
			assert.equal(element.scrollTop, revealedAt(element, top, w.tail));
		});
		assert.equal(w.requests.length, 0, "placing the held hit asks for no page");
		fireEvent.wheel(element, { deltaY: -120 });
		element.scrollTop -= 100;
		fireEvent.scroll(element);
		await waitFor(() => assert.equal(w.replies.length, 1));
		assert.equal(w.requests[0]?.limit, 100, "the reader's scroll asks for one ordinary page");
	} finally {
		await w.close(context);
	}
});

it("a saved committed anchor in a gap asks for just the pages around its entry", async () => {
	const w = await fixture();
	try {
		w.showMessage(w.first);
		const element = await scroller();
		element.dataset.restoring = "";
		element.dataset.scrollWanted = `entry:${w.middle}`;
		await waitFor(() => assert.ok(element.dataset.scrollWantedAt !== undefined));
		assert.deepEqual(w.requests.slice(2), [
			{ maxEntry: w.middle, order: "descending", limit: 34 },
			{ minEntry: w.middle, order: "ascending", limit: 33 },
		]);
	} finally {
		await w.close(context);
	}
});

it("a saved streaming anchor resolves to the committed row without fetching history", async () => {
	const w = await fixture();
	try {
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
	} finally {
		await w.close(context);
	}
});

// The chrome's say-so to put the list at its end (`restoring: "end"`) doesn't take a revealed message's place: the list
// follows its end anyway, and a Back to the message's address is a visit to the message.
it("Back resumes a pending reveal over the chrome's restore to the end", async () => {
	const pending = Promise.withResolvers<void>();
	let target: EntryId | undefined;
	const w = await fixture(async (query) => {
		if (query.maxEntry === target || query.minEntry === target) await pending.promise;
	});
	try {
		target = w.first;
		function AddressedTranscript() {
			const route = useRoute();
			const reveal = route.kind === "home" && route.piece[0] === "message" ? w.first : undefined;
			return <Transcript session={SESSION} conversation={ROOT_CONVERSATION} revealEntry={reveal} />;
		}
		w.page.render(<AddressedTranscript />);
		const element = await scroller();
		const top = laidOut(element);
		navigate("/-/message");
		await w.page.screen.findByText("Finding message…");
		const reads = () => w.requests.filter((query) => query.maxEntry === target || query.minEntry === target).length;
		await waitFor(() => assert.equal(reads(), 2));
		navigate("/");
		await waitFor(() => assert.ok(!w.page.screen.queryByText("Finding message…")));
		w.page.back();
		await w.page.screen.findByText("Finding message…");
		await waitFor(() => assert.equal(reads(), 4));
		element.dataset.restoring = "end";
		element.scrollTop = element.scrollHeight - element.clientHeight;
		pending.resolve();
		// Placed a quarter of a viewport down.
		await waitFor(() => {
			assert.ok(document.querySelector(`[data-reveal-entry="${target}"]`));
			assert.equal(element.scrollTop, revealedAt(element, top, target!));
		});
		assert.equal(element.dataset.restoring, "end", "placed while the chrome still restores to the end");
	} finally {
		pending.resolve();
		await w.close(context);
	}
});

// The list review (Astra, finding 7): a reader scrolling while the message is on its way takes the list; the message
// arriving after doesn't take it from them.
for (const input of ["a wheel", "a key"] as const)
	it(`the reader scrolling (${input}) while a revealed message loads keeps the list where they scrolled it`, async () => {
		const pending = Promise.withResolvers<void>();
		let target: EntryId | undefined;
		const w = await fixture(async (query) => {
			if (query.maxEntry === target || query.minEntry === target) await pending.promise;
		});
		try {
			target = w.first;
			function AddressedTranscript() {
				const route = useRoute();
				const reveal = route.kind === "home" && route.piece[0] === "message" ? w.first : undefined;
				return <Transcript session={SESSION} conversation={ROOT_CONVERSATION} revealEntry={reveal} />;
			}
			w.page.render(<AddressedTranscript />);
			const element = await scroller();
			laidOut(element);
			navigate("/-/message");
			await w.page.screen.findByText("Finding message…");
			if (input === "a wheel") fireEvent.wheel(element, { deltaY: -120 });
			else fireEvent.keyDown(element, { key: "PageUp" });
			// 900 px into the rows.
			element.scrollTop = 900;
			fireEvent.scroll(element);
			pending.resolve();
			await waitFor(() => assert.ok(document.querySelector(`[data-reveal-entry="${target}"]`)));
			// A reveal would steer in the next frames: the message takes no position.
			for (let i = 0; i < 3; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
			assert.equal(element.scrollTop, 900, "where the reader scrolled it");
		} finally {
			pending.resolve();
			await w.close(context);
		}
	});

it("retries a transient read and shows unavailable for a committed entry with no message row", async () => {
	let offline = true;
	const w = await fixture(async () => {
		if (offline) throw new Error("Synthetic connection loss");
	});
	try {
		w.showMessage(w.first);
		await w.page.screen.findByText("Couldn't load this message.");
		offline = false;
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
	} finally {
		await w.close(context);
	}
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

/** The transcript's last answer, as the reader sees it: the one of a transcript at its end. */
const atItsEnd = () =>
	waitFor(() =>
		assert.equal([...document.querySelectorAll("[data-transcript-markdown]")].at(-1)?.textContent, "The live tail."),
	);

it("brings a message asked for on the page into view and marks it for a moment, each time, the address untouched", async () => {
	const w = await fixture();
	const { Asker, drawn } = asker();
	try {
		w.page.render(
			<>
				<Asker />
				<Transcript session={SESSION} conversation={ROOT_CONVERSATION} />
			</>,
		);
		const ask = await drawn();
		await atItsEnd();
		const element = await scroller();
		const top = laidOut(element);
		const address = location.href;
		const steps = history.length;
		for (const round of ["first", "again"]) {
			ask(SESSION, ROOT_CONVERSATION, w.first);
			await waitFor(() => {
				assert.ok(element.querySelector(`[data-reveal-entry="${w.first}"]`));
				assert.equal(element.scrollTop, revealedAt(element, top, w.first), round);
			});
			// The reader goes to the end in between.
			fireEvent.wheel(element, { deltaY: 120 });
			element.scrollTop = element.scrollHeight - element.clientHeight;
			fireEvent.scroll(element);
			assert.notEqual(element.scrollTop, revealedAt(element, top, w.first));
		}
		assert.equal(location.href, address);
		assert.equal(history.length, steps, "no step for Back to undo");
		// The last one stays asked for, and yet its mark goes: nothing on the page names the message.
		ask(SESSION, ROOT_CONVERSATION, w.first);
		await waitFor(() => assert.ok(element.querySelector("[data-reveal-entry]")));
		await waitFor(() => assert.ok(element.querySelector("[data-reveal-entry]") === null));
	} finally {
		await w.close(context);
	}
});

it("opens a transcript at a message asked for before it showed, once, and as ever for one that can't be had", async () => {
	const w = await fixture();
	const { Asker, drawn } = asker();
	const shown = (transcript: boolean) =>
		w.page.render(
			<>
				<Asker />
				{transcript ? <Transcript session={SESSION} conversation={ROOT_CONVERSATION} /> : null}
			</>,
		);
	const revealed = () => document.querySelector(`[data-reveal-entry="${w.first}"]`) !== null;
	try {
		shown(false);
		const ask = await drawn();
		ask(SESSION, ROOT_CONVERSATION, w.first);
		shown(true);
		await waitFor(() => assert.ok(revealed()));
		shown(false);
		await waitFor(() => assert.ok(document.querySelector("[data-transcript-scroller]") === null));
		shown(true);
		await atItsEnd();
		assert.ok(!revealed(), "taken once: the next one opens at its end");
		// An entry of no conversation here.
		const nowhere = (w.tail + 1_000) as EntryId;
		ask(SESSION, ROOT_CONVERSATION, nowhere);
		await waitFor(() => assert.ok(w.replies.some(({ minEntry }) => minEntry === nowhere)));
		await waitFor(() => assert.ok(!w.page.screen.queryByText("Finding message…")));
		assert.ok(w.page.screen.queryByText("This message is unavailable.") === null);
		await atItsEnd();
	} finally {
		await w.close(context);
	}
});

it("lets go of a message asked for once the reader goes elsewhere, also when they come back", async () => {
	// The message asked for never arrives, so its ask can't end by having been in view for a moment.
	const pending = Promise.withResolvers<void>();
	let target: EntryId | undefined;
	const w = await fixture(async (query) => {
		if (query.maxEntry === target || query.minEntry === target) await pending.promise;
	});
	const { Asker, drawn } = asker();
	const OTHER = ids.conversation("2");
	/** Shows `conversation` at the address's message, and waits until React did: two renders at once make one. */
	const shown = async (revealEntry: EntryId | undefined, conversation = ROOT_CONVERSATION) => {
		const at = `${conversation}/${revealEntry}`;
		w.page.render(
			<div data-shown={at}>
				<Asker />
				<Transcript session={SESSION} conversation={conversation} revealEntry={revealEntry} />
				{/* Held all along, so the transcript above goes from one conversation to the other without a loading frame,
				    which would take it and what it remembers away. */}
				<Transcript session={SESSION} conversation={OTHER} revealPlacement="side" />
			</div>,
		);
		await waitFor(() => assert.ok(document.querySelector(`[data-shown="${at}"]`) !== null));
	};
	const marked = (entry: EntryId) => document.querySelector(`[data-reveal-entry="${entry}"]`) !== null;
	const finding = () => w.page.screen.queryByText("Finding message…") !== null;
	const reads = () => w.requests.filter((query) => query.maxEntry === target || query.minEntry === target).length;
	/** Asks for the message that never arrives; answers how often it was read for by then. */
	const asked = async (ask: ReturnType<typeof useRevealEntry>) => {
		const before = reads();
		ask(SESSION, ROOT_CONVERSATION, target!);
		await waitFor(() => assert.ok(reads() > before));
		return reads();
	};
	try {
		target = w.middle;
		await shown(w.tail);
		const ask = await drawn();
		await waitFor(() => assert.ok(marked(w.tail)));
		// Taken beside the address's message, whose address then goes: the ask stays.
		let read = await asked(ask);
		await shown(undefined);
		assert.ok(!marked(w.tail));
		assert.equal(reads(), read, "still the one ask");
		// That same address again is the reader's next step.
		await shown(w.tail);
		await waitFor(() => assert.ok(marked(w.tail)));
		await shown(undefined);
		await waitFor(() => assert.ok(!marked(w.tail)));
		await atItsEnd();
		assert.ok(!finding());
		assert.equal(reads(), read, "nobody looks for the message any more");

		read = await asked(ask);
		await shown(undefined, OTHER);
		await waitFor(() => assert.equal(document.querySelectorAll("[data-transcript-missing]").length, 2));
		await shown(undefined);
		await atItsEnd();
		assert.ok(!finding());
		assert.equal(reads(), read, "coming back opens the conversation as ever");
	} finally {
		pending.resolve();
		await w.close(context);
	}
});

it("takes back an ask still waiting, and no other", async () => {
	const w = await fixture();
	const { Asker, drawn } = asker();
	const shown = (transcript: boolean) =>
		w.page.render(
			<>
				<Asker />
				{transcript ? <Transcript session={SESSION} conversation={ROOT_CONVERSATION} /> : null}
			</>,
		);
	const marked = (entry: EntryId) => document.querySelector(`[data-reveal-entry="${entry}"]`) !== null;
	try {
		shown(false);
		const ask = await drawn();
		const refused = ask(SESSION, ROOT_CONVERSATION, w.first);
		ask(SESSION, ROOT_CONVERSATION, w.second);
		refused();
		shown(true);
		await waitFor(() => assert.ok(marked(w.second), "the newer one still stands"));
		shown(false);
		await waitFor(() => assert.ok(document.querySelector("[data-transcript-scroller]") === null));

		ask(SESSION, ROOT_CONVERSATION, w.first)();
		shown(true);
		await scroller();
		await atItsEnd();
		assert.ok(!marked(w.first), "nothing waits for the reader who comes later");
	} finally {
		await w.close(context);
	}
});
