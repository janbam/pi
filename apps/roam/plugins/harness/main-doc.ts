// Worker-owned main-line state (`MainDoc`): created on the first safe move, never on sessions that never move.

import { defineDoc, type LiveRun, type SubmissionId, type TaskId } from "@earendil-works/pi-roam/v1/worker";
import type { ConversationKey } from "./contract.ts";
import { harnessPlugin } from "./plugin.ts";

/** Stable identity of a run left behind on an abandoned line (generation task IDs change across tool rounds). */
export type LeftRunKey =
	| { readonly kind: "submission"; readonly id: SubmissionId }
	| { readonly kind: "task"; readonly id: TaskId };

/** One run on an abandoned line that must still end (`stop`: abort that run; `terminate`: `afterTools` net ends it). */
export type LeftRun = {
	readonly conversation: ConversationKey;
	readonly run: LeftRunKey;
	readonly mode: "stop" | "terminate";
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

/** Stable run identity for `MainDoc.leaving`. */
export function runKeyOf(run: LiveRun): LeftRunKey {
	const submission = run.inputs[0];
	return submission !== undefined ? { kind: "submission", id: submission } : { kind: "task", id: run.taskId };
}

/** Whether `live` is the exact same run as `left` (never matches a later run started on the same conversation). */
export function sameLeftRun(left: LeftRunKey, live: LiveRun): boolean {
	return left.kind === "submission" ? live.inputs[0] === left.id : live.taskId === left.id;
}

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
