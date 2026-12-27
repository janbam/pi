// Chat mode on a session's worker (`sessions.md`, "Chat mode"): a person's message to the people in a session is a chat
// entry the agent doesn't act on (`ChatEntry`, a display-only write: it shows at once, also while the agent works),
// and the next input a person sends the agent carries what was said since it last heard (`ChatDigest`). Whom a message
// goes to is its sender's choice (`SendTo`), made on their page; a chat message mentioning the session's own agent
// (`@Pi`) goes to the agent instead.
//
// What the agent hasn't heard is kept beside the entries (`ChatDoc`, written in the chat entry's own commit), so a
// digest reads one document, never the transcript: a conversation's entries since its last input can be thousands of
// tool calls. Taking the digest and marking it heard happen atomically inside the admitting commit on the resolved
// destination line, and conversations where nobody chatted never create an empty `ChatDoc`.

import { type Context, checkValue, type JsonValue, type SessionId } from "@earendil-works/pi-roam/v1";
import type { ChatDigest, ConversationKey, PlacedMention } from "@earendil-works/pi-roam/v1/harness";
import { PartyMention, type PartySubject } from "@earendil-works/pi-roam/v1/mentions";
import {
	type Conversation,
	type ConversationId,
	defineDoc,
	type Harness,
	type Tx,
} from "@earendil-works/pi-roam/v1/worker";
import type { OpenHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { type ChatData, ChatEntry, type ChatMention } from "./contract.ts";
import { sessionsPlugin } from "./plugin.ts";

/** At most this many chat messages wait for the agent; older ones are dropped and counted in the digest. */
export const MAX_DIGEST_MESSAGES = 100;

/** A chat message the agent hasn't heard: its number in the conversation, its person's name and what they said. */
type Waiting = { seq: number; name: string; said: string };

/**
 * The chat messages of a conversation the agent hasn't heard yet, oldest first (at most `MAX_DIGEST_MESSAGES`), the
 * next message's number (`next`) and the last one passed on to it (`heard`): the messages between `heard` and the
 * first one kept were dropped. A fork starts with none: chat belongs to the conversation it was said in.
 */
export const ChatDoc = defineDoc<{ next: number; heard: number; items: Waiting[] }>({
	kind: sessionsPlugin.id("chat"),
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ next: 1, heard: 0, items: [] }),
	checkpointWhen: () => true,
});

/** Per-harness cache of whether a conversation has a `ChatDoc` on disk, avoiding empty doc creation on ordinary sends. */
const knownChat = new WeakMap<Harness, Map<ConversationId, boolean>>();

function chatMap(durable: Harness): Map<ConversationId, boolean> {
	let map = knownChat.get(durable);
	if (map === undefined) {
		map = new Map();
		knownChat.set(durable, map);
	}
	return map;
}

/** Marks `id` as having a `ChatDoc` synchronously before the writing commit finishes (group-commit safe). */
function markHasChat(durable: Harness, id: ConversationId): void {
	chatMap(durable).set(id, true);
}

/** Checks once per `(durable, id)` whether a `ChatDoc` exists on disk and caches the answer. */
export async function primeChat(open: OpenHarness, id: ConversationId, context: Context): Promise<void> {
	const map = chatMap(open.durable);
	if (map.has(id)) return;
	const doc = await open.durable.snapshot(ChatDoc, id, context);
	// Only cache `false` if no concurrent `writeChat` / `transferChatInTx` set `true` while awaiting snapshot.
	if (!map.has(id)) map.set(id, doc !== undefined);
}

/**
 * Whether `mentions` name the session `session`'s own agent (the people-and-agents type's `{ kind: "agent" }`): such a
 * chat message goes to the agent. A subject the type's schema refuses names nothing (wire input).
 */
export function mentionsOwnAgent(mentions: readonly PlacedMention[], session: SessionId): boolean {
	return mentions.some(({ type, subject }) => {
		if (type !== PartyMention.name || checkValue(PartyMention.subject, subject) !== undefined) return false;
		// Checked against the type's schema just above.
		const party = subject as PartySubject;
		return party.kind === "agent" && party.session === session;
	});
}

/**
 * `mentions` as a chat entry stores them: as sent. A subject is wire JSON no expansion read, and a page draws it only
 * once its type's schema checked it (a stored mention whose subject doesn't check shows as its words), as a draft's.
 */
export function chatMentions(mentions: readonly PlacedMention[]): ChatMention[] {
	// Cast: a subject arrived as JSON (`MentionPart`'s `unknown` hides it from TypeScript).
	return mentions.map(({ type, subject, label, at, end }) => ({
		type,
		subject: subject as JsonValue,
		label,
		at,
		end,
	}));
}

/**
 * Writes `data` as a chat message on `conversation` (routed through `open.place`, so abandoned lines refuse and
 * `follow` chains follow) and keeps it for the agent's next digest in one commit; a retry of `requestId` writes nothing
 * again.
 */
export async function writeChat(
	open: OpenHarness,
	conversation: ConversationKey,
	data: ChatData,
	requestId: string,
	context: Context,
): Promise<void> {
	await open.place(
		{
			conversation,
			requestId,
			admit: async (tx, _key, target) => {
				if ((await tx.submissionByRequest(target.id, requestId)) !== undefined) return null;
				await target.admit(tx, { type: "write", requestId, entry: { kind: ChatEntry.kind, data } });
				markHasChat(open.durable, target.id);
				const doc = await tx.doc(ChatDoc, target.id);
				doc.items.push({ seq: doc.next, name: data.author.name, said: data.said });
				doc.next++;
				if (doc.items.length > MAX_DIGEST_MESSAGES) doc.items.splice(0, doc.items.length - MAX_DIGEST_MESSAGES);
				return null;
			},
			existing: () => null,
		},
		context,
	);
}

/**
 * Reads the digest of unheard chat on `conversation` (`undefined`: none) and marks it heard in the same admitting
 * commit `tx`. Skips `tx.doc(ChatDoc)` when `primeChat` saw no `ChatDoc`, avoiding empty doc creation.
 */
export async function takeChatDigestInTx(
	tx: Tx,
	open: OpenHarness,
	id: ConversationId,
): Promise<ChatDigest | undefined> {
	if (chatMap(open.durable).get(id) === false) return undefined;
	const doc = await tx.doc(ChatDoc, id);
	const newest = doc.items.at(-1);
	if (newest === undefined) return undefined;
	const dropped = doc.items[0]!.seq - doc.heard - 1;
	const digest: ChatDigest = { text: digestText(doc.items, dropped), messages: doc.items.length };
	doc.heard = newest.seq;
	doc.items.splice(0, doc.items.length);
	return digest;
}

/**
 * Reads the digest of unheard chat on `conversation` (`undefined`: none) with its newest sequence number, for a
 * person's `MoveInput` prepared before the move commit.
 */
export async function chatDigest(
	open: OpenHarness,
	conversation: Conversation,
	context: Context,
): Promise<{ readonly digest: ChatDigest; readonly upTo: number } | undefined> {
	const doc = await open.durable.snapshot(ChatDoc, conversation.id, context);
	const newest = doc?.items.at(-1);
	if (doc === undefined || newest === undefined) return undefined;
	const dropped = doc.items[0]!.seq - doc.heard - 1;
	return { digest: { text: digestText(doc.items, dropped), messages: doc.items.length }, upTo: newest.seq };
}

/**
 * Transfers unheard chat messages from `fromId` to `toId` inside the move commit `tx` and marks them heard on `fromId`
 * so returning to `fromId` never repeats them. Messages up to `alreadyHeardUpTo` (carried by a person's `MoveInput`)
 * are marked heard on `fromId` without copying to `toId`.
 */
export async function transferChatInTx(
	tx: Tx,
	open: OpenHarness,
	fromId: ConversationId,
	toId: ConversationId,
	alreadyHeardUpTo = 0,
): Promise<void> {
	if (fromId === toId || chatMap(open.durable).get(fromId) === false) return;
	const fromChat = await tx.doc(ChatDoc, fromId);
	if (fromChat.items.length === 0) return;
	const newestSeq = fromChat.items.at(-1)!.seq;
	const toMove = fromChat.items.filter((item) => item.seq > alreadyHeardUpTo);
	if (toMove.length > 0) {
		markHasChat(open.durable, toId);
		const toChat = await tx.doc(ChatDoc, toId);
		for (const item of toMove) {
			toChat.items.push({ seq: toChat.next, name: item.name, said: item.said });
			toChat.next++;
		}
		if (toChat.items.length > MAX_DIGEST_MESSAGES) {
			toChat.items.splice(0, toChat.items.length - MAX_DIGEST_MESSAGES);
		}
	}
	if (newestSeq > fromChat.heard) fromChat.heard = newestSeq;
	fromChat.items.splice(0, fromChat.items.length);
}

/**
 * The digest's text as the model reads it: a `<chat>` block with a line per message by its person's name, `dropped`
 * earlier ones counted. A person's words never close the block early: a `</chat` of theirs is escaped (the senders
 * section says how to read the block).
 */
export function digestText(items: readonly Pick<Waiting, "name" | "said">[], dropped: number): string {
	const lines = items.map(({ name, said }) => `${escaped(name)}: ${escaped(said)}`);
	return [
		"<chat>",
		"People in this session talked to each other since you last heard (chat mode). They did not address you:",
		...(dropped > 0 ? [`(${dropped} earlier messages left out)`] : []),
		...lines,
		"</chat>",
	].join("\n");
}

/** `text` with every `</chat` (any case) escaped, so it can't end the block. */
function escaped(text: string): string {
	return text.replace(/<(\/chat)/gi, "&lt;$1");
}
