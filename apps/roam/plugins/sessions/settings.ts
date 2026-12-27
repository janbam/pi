// The settings follower on a session's worker (`SessionSettings`, target §9 "Models and locations: one writer"; §19).
// A set compaction gives the field, its `null` included, so a clear applies at a worker's first follow too; one never
// set leaves it out, so an inherited compaction stays. The choices' map is made again only when the list changes, so a
// change of the defaults alone keeps it and the harness applies no conversation's entry again.
//
// Once `OwnAgent` is denied (the session archived or removed) it ends, keeping the choices last followed, and ends the
// worker at once, as the first to see it; once the session is restored, its next worker does the work.

import {
	type Context,
	contribute,
	type FacetHost,
	type PiRoamPrincipal,
	type Reference,
	type RefState,
	until,
	untilAborted,
	withCancel,
} from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import {
	type OpenHarness,
	SessionHarness,
	SessionSettings,
	type SessionSettings as Settings,
} from "@earendil-works/pi-roam/v1/worker/harness";
import type { ConversationSetting } from "./contract.ts";
import { type FollowedSettings, OwnAgent } from "./own.ts";
import { sessionsPlugin } from "./plugin.ts";

/** The settings once known. */
type Known = Extract<Settings, { known: true }>;

/** Serves the settings follower on `host`. */
export function serveSettings(host: FacetHost<PiRoamPrincipal>): void {
	contribute(host, sessionsPlugin.id("settings"), (self) => {
		const runtime = self.registry(WorkerRuntime);
		const harnesses = self.registry(SessionHarness);
		const published = self.writable<Settings | undefined>(undefined);
		self.contribute(SessionSettings, published);
		/** The server's settings last followed while admitted (what an ended or disconnected session keeps). */
		let followed: Known | undefined;
		/** Whether the session was denied (ended for good). */
		let ended = false;
		/** Worker-owned `MainDoc.main` when present (`undefined` on never-moved sessions). */
		let localMain: ConversationKey | undefined = harnesses.value?.localMain.value;
		/** The server's defaults and choices they were made from: unchanged ones make no new settings. */
		let from: FollowedSettings | null | undefined;
		let chosen: readonly ConversationSetting[] | undefined;
		let archived: readonly ConversationKey[] | undefined;
		/** The choices by conversation, made again only from new `chosen` or `archived` rows. */
		let conversations: Known["conversations"] = new Map();
		/** Publishes `followed` overridden by `localMain` (if any), projecting main's choices until the server catches up. */
		const publishEffective = () => {
			if (ended) {
				published.set(
					followed === undefined
						? { known: false, ended: true }
						: { ...effectiveOf(followed, localMain), ended: true },
				);
				return;
			}
			published.set(followed === undefined ? undefined : effectiveOf(followed, localMain));
		};
		/** Publishes the live members (all followed: the choices and the archived are lists, with no value until then). */
		const publishLive = (own: Reference<typeof OwnAgent>) => {
			ended = false;
			const value = own.settings.value;
			const rows = own.choices.value.rows;
			const fold = own.archived.value.rows;
			if (value !== from || rows !== chosen || fold !== archived) {
				if (rows !== chosen || fold !== archived) conversations = choicesOf(rows, fold);
				from = value;
				chosen = rows;
				archived = fold;
				followed =
					value === null
						? undefined
						: {
								known: true,
								ended: false,
								main: value.main,
								model: value.model,
								location: value.location,
								conversations,
							};
			}
			publishEffective();
		};
		// `OwnAgent` is held here, not declared: the contribution stands from the facet's load (the harness waits on it).
		// Its state is followed on its own, from the start, so a denial at any point (while the members are still being
		// opened too) publishes `ended`; the members are followed only while it is live, again after a restore.
		self.onLive(async (ctx) => {
			const own = runtime.value.host.hold(OwnAgent, { session: runtime.value.session }, ctx);
			const states = await own.state.watch(ctx);
			const harnessWatch = await harnesses.watch(ctx);
			let stopLocalMain: (() => void) | undefined;
			const attachLocalMain = (open: OpenHarness | undefined) => {
				stopLocalMain?.();
				stopLocalMain = undefined;
				if (open === undefined) return;
				const next = open.localMain.value;
				if (next !== localMain) {
					localMain = next;
					publishEffective();
				}
				void open.localMain.watch(ctx).then(
					(watch) => {
						if (harnesses.value !== open) return void watch.stop();
						stopLocalMain = () => void watch.stop();
						watch.start(async () => {
							const current = open.localMain.value;
							if (current !== localMain) {
								localMain = current;
								publishEffective();
							}
						});
					},
					() => {},
				);
			};
			/** Ends the members' follow of the current live spell. */
			let leave: ((reason: Error) => void) | undefined;
			const changed = (state: RefState) => {
				if (state.kind === "live") return;
				leave?.(LEFT);
				if (state.kind === "failed" && state.cause.kind === "denied") {
					ended = true;
					publishEffective();
					// The end is the worker's, at once and for good: a restore before the harness saw it erases nothing.
					runtime.value.end();
				}
			};
			try {
				attachLocalMain(harnesses.value);
				harnessWatch.start(async () => attachLocalMain(harnesses.value));
				changed(states.value);
				states.start(async (call) => {
					if (call.kind === "value") changed(call.value);
				});
				for (;;) {
					await until(own.state, (state) => state.kind === "live", ctx);
					const spell = withCancel(ctx);
					leave = spell.cancel;
					// Left again before this turn ran: its observer ended no spell.
					if (own.state.value.kind !== "live") spell.cancel(LEFT);
					await followMembers(own, publishLive, spell.context);
				}
			} finally {
				leave?.(LEFT);
				stopLocalMain?.();
				await Promise.all([states.stop(), harnessWatch.stop()]);
				own.release();
			}
		});
	});
}

/**
 * Applies worker-owned `localMain` over the server's `followed` settings. While the server has not yet caught up
 * (`localMain !== followed.main`), projects the server main's choices onto `localMain` while preserving any choice
 * already explicitly set for `localMain`.
 */
function effectiveOf(followed: Known, localMain: ConversationKey | undefined): Known {
	if (localMain === undefined || localMain === followed.main) return followed;
	const left = followed.conversations.get(followed.main);
	const existing = followed.conversations.get(localMain);
	const projected = new Map(followed.conversations);
	const model = existing?.model !== undefined ? existing.model : (left?.model ?? followed.model);
	const location = existing?.location !== undefined ? existing.location : left?.location;
	const compaction = existing?.compaction !== undefined ? existing.compaction : left?.compaction;
	projected.set(localMain, {
		...existing,
		...(model === undefined ? {} : { model }),
		...(location === undefined ? {} : { location }),
		...(compaction === undefined ? {} : { compaction }),
	});
	return { ...followed, main: localMain, conversations: projected };
}

/**
 * Each conversation's own choices by key (`rows`), the archived subagents (`archived`, A's conversations' rows) marked
 * so, also one with no choice of its own.
 */
function choicesOf(rows: readonly ConversationSetting[], archived: readonly ConversationKey[]): Known["conversations"] {
	const choices = new Map<ConversationKey, Choices>(rows.map((entry) => [entry.conversation, entry]));
	for (const conversation of archived) choices.set(conversation, { ...choices.get(conversation), archived: true });
	return choices;
}

/** One conversation's own choices, as the settings give them. */
type Choices = NonNullable<ReturnType<Known["conversations"]["get"]>>;

/** Why a live spell's follow ended: the reference left `live` (denied, ended), or the follower stopped. */
const LEFT = new Error("sessions: OwnAgent is no longer live");

/**
 * Follows `own`'s members until `context` aborts, publishing through `publish` once both have a value and at each
 * change. A denial while they open ends their watch; the state's observer published what it means, so that end is
 * no failure.
 */
async function followMembers(
	own: Reference<typeof OwnAgent>,
	publish: (own: Reference<typeof OwnAgent>) => void,
	context: Context,
): Promise<void> {
	const opened: { stop(): Promise<unknown> }[] = [];
	try {
		const settings = await own.settings.watch(context);
		opened.push(settings);
		const choices = await own.choices.watch(context);
		opened.push(choices);
		const archived = await own.archived.watch(context);
		opened.push(archived);
		publish(own);
		// A denied reference's member gets one failed call: the state's observer handles that.
		for (const member of [settings, choices, archived]) {
			member.start(async () => {
				if (own.state.value.kind === "live") publish(own);
			});
		}
		await untilAborted(context);
	} catch (error) {
		if (context.abortSignal?.aborted !== true && own.state.value.kind === "live") throw error;
	} finally {
		await Promise.all(opened.map((watch) => watch.stop()));
	}
}
