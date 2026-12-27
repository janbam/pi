// Page code for revealing a step once its conversation is main, without switching the conversation itself.
import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import type { EntryRecord } from "@earendil-works/pi-roam/v1/web";
import { useRevealEntry } from "@earendil-works/pi-roam/v1/web/transcript";

/** A press handler for a step of this line, even one folded inside a run. */
export function useShowStep(session: SessionId, conversation: ConversationKey, entry: EntryRecord) {
	const reveal = useRevealEntry();
	return () => reveal(session, conversation, entry.id);
}
