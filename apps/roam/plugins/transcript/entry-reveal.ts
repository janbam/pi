// A message brought into view from code on the page, where no address can name it: a switch between two versions of a
// message changes which conversation the session shows, and an address naming a message of the one left would open that
// one beside it. An ask waits in a page slot, so it may come before its conversation shows: the transcript that comes
// then opens at the message, never at its end first. The transcript takes it out of the slot, goes to the message as to
// an address's, and marks it for a moment: nothing names it afterwards, so no mark stays.

import type { EntryId } from "@earendil-works/pi-durable";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { slotOf, useHost, usePageSlot } from "@earendil-works/pi-roam/v1/web";
import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import { transcriptWeb } from "./web-plugin.ts";

/** A message asked for, `visit` telling two asks for one message apart. */
type Ask = { readonly entry: EntryId; readonly visit: string };

/** How long a message asked for stays marked once it is in view: long enough to find it, gone before it is in the way. */
const MARKED_MS = 2_500;

/** The ask waiting for its conversation's transcript, by `partOf`. */
const EntryReveal = transcriptWeb.pageSlot<Ask | undefined>("entry-reveal", { initial: undefined });

/** The part of `EntryReveal` for a session's conversation. */
const partOf = (session: SessionId, conversation: ConversationKey) => `${session}/${conversation}`;

/**
 * Brings message `entry` (a sent message's or an answer's entry) into view in `conversation`'s transcript, without
 * a step in the history: now where the session shows that conversation, else once it does. One function for the page's
 * life. It focuses nothing: a transcript behind another view is the caller's to bring forward (`useOpenConversation`).
 */
export function useRevealEntry(): (session: SessionId, conversation: ConversationKey, entry: EntryId) => void {
	const host = useHost();
	return useCallback(
		(session, conversation, entry) => {
			slotOf(host, EntryReveal, partOf(session, conversation)).set({ entry, visit: crypto.randomUUID() });
		},
		[host],
	);
}

/**
 * The ask the transcript of `conversation` goes by, taken once by the one that `takes` them (the main transcript, not a
 * side tab of the same conversation): the last one, until `address` (which message the address names, if any) names
 * another than it did then, or until its message was in view for a moment (`landed`, called once it is). `drop` gives
 * it up.
 */
export function useAsked(at: {
	readonly session: SessionId;
	readonly conversation: ConversationKey;
	readonly address: string | undefined;
	readonly takes: boolean;
}): { readonly ask: Ask | undefined; readonly landed: () => void; readonly drop: () => void } {
	const { address, takes } = at;
	const part = partOf(at.session, at.conversation);
	const [waiting, setWaiting] = usePageSlot(EntryReveal, part);
	const [taken, setTaken] = useState<{ readonly ask: Ask; readonly part: string; readonly address: typeof address }>();
	// Taken in the render that first sees it, so no frame shows the conversation's end before the message.
	if (takes && waiting !== undefined && waiting !== taken?.ask) setTaken({ ask: waiting, part, address });
	useLayoutEffect(() => {
		// The next transcript of this conversation opens as ever.
		if (taken !== undefined) setWaiting((now) => (now === taken.ask ? undefined : now));
	}, [taken, setWaiting]);
	const holds = taken?.part === part && (address === undefined || address === taken.address);
	const ask = holds ? taken.ask : undefined;
	const drop = useCallback(() => setTaken(undefined), []);
	const [seen, setSeen] = useState<Ask>();
	const landed = useCallback(() => setSeen(ask), [ask]);
	useEffect(() => {
		if (ask === undefined || seen !== ask) return;
		const timer = setTimeout(drop, MARKED_MS);
		return () => clearTimeout(timer);
	}, [ask, seen, drop]);
	return { ask, landed, drop };
}
