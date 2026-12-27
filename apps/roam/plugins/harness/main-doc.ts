// Worker-owned main-line state (`MainDoc`): created on the first safe move, never on sessions that never move.

import { defineDoc, type TaskId } from "@earendil-works/pi-roam/v1/worker";
import type { ConversationKey } from "./contract.ts";
import { harnessPlugin } from "./plugin.ts";

/** One self-terminated run on an abandoned line (`onRunning: "terminate"`) whose `afterTools` net or restart abort must end it. */
export type LeftRun = {
	readonly conversation: ConversationKey;
	readonly task: TaskId;
};

/** Session-wide main-line state stored in Durable once a session has moved via `MainLine` (`main: null` until moved). */
export type MainState = {
	main: ConversationKey | null;
	past: ConversationKey[];
	follows: Record<ConversationKey, ConversationKey>;
	leaving: LeftRun[];
};

/** Durable session document owning the session's main conversation once moved (`main: null` means never moved). */
export const MainDoc = defineDoc<MainState>({
	kind: harnessPlugin.id("main"),
	version: 1,
	scope: "session",
	initial: () => ({ main: null, past: [], follows: {}, leaving: [] }),
	checkpointWhen: () => true,
});

/** Follows `doc.follows` from `from` (cycle-safe), returning `doc.main` only if the chain reaches current `main`. */
export function followChain(
	doc: Pick<MainState, "main" | "follows">,
	from: ConversationKey,
): ConversationKey | undefined {
	if (doc.main === null) return undefined;
	let current = from;
	const seen = new Set<ConversationKey>([current]);
	for (;;) {
		const next = doc.follows[current];
		if (next === undefined || seen.has(next)) return undefined;
		if (next === doc.main) return doc.main;
		seen.add(next);
		current = next;
	}
}
