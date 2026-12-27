// A version of the session nobody is shown any more takes no input (target §9, "Who is main"). A move of main races the
// inputs on their way to the conversation it leaves: a page that hasn't heard of the move yet, a subagent's report that
// looked main up a moment ago. Placed there, a run would work out of everyone's sight, with the session read as idle.
// So whoever places one asks here inside the commit that places it: whoever moves main and then looks for a run on the
// conversation left sees every one.

import {
	AssistantEntry,
	CompactionEntry,
	forbidden,
	ResetEntry,
	SystemEntry,
	ToolResultEntry,
	UserEntry,
} from "@earendil-works/pi-roam/v1";
import type { ConversationId, EntryId, Tx } from "@earendil-works/pi-roam/v1/worker";
import { type ConversationKey, conversationKey, INPUT_ENTRY } from "./contract.ts";
import type { SessionSettings } from "./contract.worker.ts";
import { messages } from "./messages.ts";

/** Entry kinds no drawn input takes: Durable's own and the harness's input, which the transcript draws itself. */
export const RESERVED_ENTRY_KINDS: ReadonlySet<string> = new Set([
	INPUT_ENTRY,
	UserEntry.kind,
	AssistantEntry.kind,
	ToolResultEntry.kind,
	CompactionEntry.kind,
	ResetEntry.kind,
	SystemEntry.kind,
]);

/** Whether `settings` name another main conversation than `key` (none known: no). */
export function mainMoved(settings: SessionSettings | undefined | null, key: ConversationKey): boolean {
	return settings?.known === true && settings.main !== key;
}

/**
 * Refuses, in the commit `tx` that would place it, input `requestId` named to conversation `id` when `settings` (as
 * they are now) show another version of the session: `id` is top-level, not main, and was written to before. A
 * version's first input is let through, as a switch to a new version places it before it shows it; so is a repeat of an
 * input placed already, which places nothing.
 */
export async function refuseUnshown(
	settings: SessionSettings | undefined | null,
	tx: Tx,
	id: ConversationId,
	requestId: string,
): Promise<void> {
	if (!mainMoved(settings, conversationKey(id))) return;
	if ((await tx.submissionByRequest(id, requestId)) !== undefined) return;
	const record = await tx.conversation(id);
	if (record === undefined || record.owner !== undefined) return;
	const own = { conversationId: id, minEntryId: ((record.parent?.at ?? 0) + 1) as EntryId } as const;
	if ((await tx.scanEntries(own, 1)).items.length === 0) return;
	throw forbidden(`harness: conversation ${conversationKey(id)} is not the one this session shows`, {
		message: messages.message("notShown"),
	});
}
