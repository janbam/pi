// An entry brought into view from code on the page, where no address can name it: a switch between two versions of a
// message changes which conversation the session shows, and an address naming a message of the one left would open that
// one beside it. An ask waits in a page slot, so it may come before its conversation shows: the transcript that comes
// then opens at the message, never at its end first. The transcript takes it out of the slot, goes to the message as to
// an address's, and marks it for a moment: nothing names it afterwards, so no mark stays.

import type { EntryId } from "@earendil-works/pi-durable";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { slotOf, useHost, usePageSlot } from "@earendil-works/pi-roam/v1/web";
import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import type { StepsSpot } from "./contract.web.ts";
import { transcriptWeb } from "./web-plugin.ts";

/** An entry asked for, `visit` telling two asks for one message apart. */
type Ask = { readonly entry: EntryId; readonly visit: string };

/** How long a message asked for stays marked once it is in view: long enough to find it, gone before it is in the way. */
const MARKED_MS = 2_500;

/** The ask waiting for its conversation's transcript, by `partOf`. */
const EntryReveal = transcriptWeb.pageSlot<Ask | undefined>("entry-reveal", { initial: undefined });

/** The part of `EntryReveal` for a session's conversation. */
const partOf = (session: SessionId, conversation: ConversationKey) => `${session}/${conversation}`;

/**
 * Brings a committed entry into view now or when the session shows its conversation. Opens folded steps and
 * marks the target briefly. An entry with no row is ignored. The ask itself changes no address; opening a pane
 * or sheet works like pressing the row. Bring the conversation forward separately (`useOpenConversation`).
 * It answers how to take this one ask back while it still waits, for a caller whose switch to that conversation was
 * refused: left waiting, it would move a reader who gets there later for another reason. Never a newer ask, or one a
 * transcript took already.
 */
export function useRevealEntry(): (session: SessionId, conversation: ConversationKey, entry: EntryId) => () => void {
	const host = useHost();
	return useCallback(
		(session, conversation, entry) => {
			const waiting = slotOf(host, EntryReveal, partOf(session, conversation));
			const ask: Ask = { entry, visit: crypto.randomUUID() };
			waiting.set(ask);
			return () => void waiting.set((now) => (now === ask ? undefined : now));
		},
		[host],
	);
}

/**
 * The ask the transcript of `conversation` goes by, taken once by the one that `takes` them (the main transcript, not a
 * side tab of the same conversation): the last one, until its message was in view for a moment (`landed`, called once it
 * is), or until the reader goes elsewhere: `address` (which message the address names, if any) names one it didn't when
 * the ask was taken, or another conversation shows. Then it is over for good, also when the reader comes back. `drop`
 * gives it up.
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
	// This ask alone: an answer or a timer of an earlier one ends no later one.
	const drop = useCallback(() => setTaken((now) => (now?.ask === ask ? undefined : now)), [ask]);
	useLayoutEffect(() => {
		if (taken === undefined) return;
		// Once the reader has gone elsewhere, not only while they are there: coming back must not jump. At the commit, as
		// React may abandon a render that got there.
		if (!holds) setTaken(undefined);
		// The address it was taken beside is gone: the same one again is the reader's own next step.
		else if (address !== taken.address) setTaken({ ...taken, address });
	}, [taken, holds, address]);
	const [seen, setSeen] = useState<Ask>();
	const landed = useCallback(() => setSeen(ask), [ask]);
	useEffect(() => {
		if (ask === undefined || seen !== ask) return;
		const timer = setTimeout(drop, MARKED_MS);
		return () => clearTimeout(timer);
	}, [ask, seen, drop]);
	return { ask, landed, drop };
}

/** A short-lived mark shared with a steps pane or sheet. The spot, not the mark, decides where it scrolls. */
export type StepMark = { readonly entry: EntryId; readonly run: string; readonly step: string };

/** The marked step of a conversation, only while the visit that opened it lasts. */
const StepReveal = transcriptWeb.pageSlot<StepMark | undefined>("step-reveal", { initial: undefined });

/** The mark for this exact run and step, never a destination for a later press. */
export function useRevealedStep(session: SessionId, spot: StepsSpot): StepMark | undefined {
	const [mark] = usePageSlot(StepReveal, partOf(session, spot.conversation));
	return mark?.run === spot.run && mark.step === spot.step ? mark : undefined;
}

/**
 * Mark the step briefly or until the visit ends, whichever comes first. In a wide session frame opening Steps
 * can replace a message link's address immediately, ending its visit and clearing its mark.
 */
export function useStepMark(session: SessionId, conversation: ConversationKey, mark: StepMark | undefined) {
	const host = useHost();
	useLayoutEffect(() => {
		if (!mark) return;
		// Release the original slot, and only this visit's value, even across a conversation change in place.
		const slot = slotOf(host, StepReveal, partOf(session, conversation));
		slot.set(mark);
		const clear = () => void slot.set((current) => (current === mark ? undefined : current));
		const timer = setTimeout(clear, MARKED_MS);
		return () => {
			clearTimeout(timer);
			clear();
		};
	}, [host, session, conversation, mark]);
}
