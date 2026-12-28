// The sessions plugin's contract for worker facets (`@earendil-works/pi-roam/v1/worker/sessions`).

import type { Context } from "@earendil-works/pi-roam/v1";
import type { ConversationKey, InputAuthor } from "@earendil-works/pi-roam/v1/harness";
import { sessionsPlugin } from "./plugin.ts";

/**
 * Answer after delivery, not after the agent finishes. Pass to Durable or report an earlier delivery still pending.
 * `context` is the delivery's own, not a caller's: it ends when the handler is unloaded or after 60 s.
 */
export type HandCompactor = (
	request: {
		readonly conversation: ConversationKey;
		readonly by: Extract<InputAuthor, { kind: "person" }>;
		readonly instructions?: string;
	},
	context: Context,
) => Promise<"sent" | "pending" | "pass">;

/** The worker's first responder to a person's manual compaction request, before any Durable task. */
export const HandCompaction = sessionsPlugin.registry<HandCompactor, HandCompactor | undefined>("hand-compaction", {
	version: 1,
});

export {
	MainLine,
	type MainMover,
	type MoveInput,
	type MoveMainRequest,
	type MoveMainResult,
	type MoveRefusalReason,
	type MoveRunningPolicy,
	type MoveTarget,
} from "./main-move.ts";
export { PlaceInput, placeOf } from "./place.ts";
export { emptyQueue, StopsDoc, stopConversation } from "./stop.ts";
