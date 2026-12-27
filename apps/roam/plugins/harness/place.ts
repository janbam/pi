// Single placement helper for inputs, chat writes, elevations, and subagent reports on a session's worker.
// Decides destination and deduplication atomically inside the admitting commit against `MainDoc` (when present).

import { type Context, forbidden, invalid, type RegistryValue, until } from "@earendil-works/pi-roam/v1";
import type { Conversation, SubmissionId, Tx } from "@earendil-works/pi-roam/v1/worker";
import { type ConversationKey, conversationId } from "./contract.ts";
import type { SessionSettings } from "./contract.worker.ts";
import { followChain, MainDoc, type MainState } from "./main-doc.ts";
import { messages } from "./messages.ts";
import { refuseUnshown } from "./unshown.ts";

/** Options for `OpenHarness.place`. */
export type PlaceOptions<T> = {
	readonly conversation: ConversationKey | undefined;
	readonly requestId?: string;
	/**
	 * `"main"` always routes to current main (elevations and top-level notices); `"pin"` stays on the named
	 * conversation even if main moved away (question answers and passive writes), while still deduplicating
	 * `requestId` across named, main, and past lines.
	 */
	readonly routing?: "main" | "pin";
	readonly commit?: <R>(
		fn: (tx: Tx) => Promise<{ readonly commit: boolean; readonly result: R }>,
		context: Context,
	) => Promise<R>;
	readonly prepare?: (key: ConversationKey, context: Context) => Promise<void>;
	readonly admit: (tx: Tx, key: ConversationKey, target: Conversation) => Promise<T>;
	readonly existing?: (submission: SubmissionId, conversation: ConversationKey) => T;
};

/** Harness primitives `placeOnLine` reads. */
export type PlaceHost = {
	readonly durable: {
		conversation(id: ReturnType<typeof conversationId>, context: Context): Promise<Conversation | undefined>;
		commit<R>(fn: (tx: Tx) => Promise<R>, context: Context): Promise<R>;
	};
	readonly closing: boolean;
	ready(context: Context): Promise<void>;
	hasMainDoc(): boolean;
	mainState(): Readonly<MainState> | undefined;
	main(context: Context): Promise<ConversationKey>;
};

type CommitOutcome<T> =
	| { readonly kind: "placed"; readonly value: T }
	| { readonly kind: "existing"; readonly submission: SubmissionId; readonly conversation: ConversationKey }
	| { readonly kind: "retry"; readonly next: ConversationKey };

/** Resolves the session's current main conversation (`MainDoc` if present, else `SessionSettings`). */
export async function mainNow(
	open: Pick<PlaceHost, "mainState">,
	settings: RegistryValue<SessionSettings | undefined | null>,
	context: Context,
): Promise<ConversationKey> {
	const local = open.mainState()?.main ?? undefined;
	if (local !== undefined) return local;
	const known = await until(settings, (value) => value !== undefined, context);
	if (known === null || known === undefined)
		throw invalid("args", "harness: no session's settings here: a send needs its conversation");
	if (!known.known) throw forbidden("harness: this session's work ended", { message: messages.message("workEnded") });
	return known.main;
}

/** Places work onto the resolved conversation inside an atomic commit against `MainDoc`. */
export async function placeOnLine<T>(
	open: PlaceHost,
	settings: RegistryValue<SessionSettings | undefined | null>,
	refuseEnded: () => void,
	options: PlaceOptions<T>,
	context: Context,
): Promise<T> {
	await open.ready(context);
	refuseEnded();

	// Predict the initial destination so `prepare` runs once on the common path.
	let key: ConversationKey;
	if (options.conversation === undefined || options.routing === "main") {
		key = await open.main(context);
	} else if (options.routing === "pin") {
		key = options.conversation;
	} else {
		const snap = open.mainState();
		key =
			snap !== undefined &&
			snap.main !== null &&
			snap.main !== options.conversation &&
			snap.past.includes(options.conversation)
				? (followChain(snap, options.conversation) ?? options.conversation)
				: options.conversation;
	}

	const runCommit =
		options.commit ??
		(async <R>(fn: (tx: Tx) => Promise<{ readonly commit: boolean; readonly result: R }>, ctx: Context) =>
			(await open.durable.commit(fn, ctx)).result);

	for (;;) {
		if (options.prepare !== undefined) await options.prepare(key, context);
		refuseEnded();
		const target = await open.durable.conversation(conversationId(key), context);
		refuseEnded();

		const outcome = await runCommit<CommitOutcome<T>>(async (tx) => {
			// Read `MainDoc` only once a move has staged it; a doc with `main: null` still means "never moved".
			const rawMain = open.hasMainDoc() ? await tx.doc(MainDoc) : undefined;
			const movedMain = rawMain?.main ?? undefined;
			// Rule 1: look up `requestId` on named line, `main`, and `past` (skip extra lookup on never-moved single-line).
			if (
				options.requestId !== undefined &&
				(movedMain !== undefined ||
					options.existing !== undefined ||
					(options.conversation !== undefined && options.conversation !== key))
			) {
				const candidates = new Set<ConversationKey>();
				if (options.conversation !== undefined) candidates.add(options.conversation);
				if (movedMain !== undefined) {
					candidates.add(movedMain);
					for (const past of rawMain!.past) candidates.add(past);
				} else candidates.add(key);
				for (const candidate of candidates) {
					const found = await tx.submissionByRequest(conversationId(candidate), options.requestId);
					if (found !== undefined) {
						return { commit: false, result: { kind: "existing", submission: found.id, conversation: candidate } };
					}
				}
			}

			// Rules 2, 3, 4: resolve the exact destination inside this commit.
			let dest: ConversationKey;
			if (options.routing === "pin" && options.conversation !== undefined) {
				dest = options.conversation;
			} else if (movedMain !== undefined) {
				if (options.conversation === undefined || options.routing === "main") dest = movedMain;
				else if (options.conversation === movedMain) dest = options.conversation;
				else if (rawMain!.past.includes(options.conversation)) {
					const followed = followChain(rawMain!, options.conversation);
					if (followed === undefined) {
						throw forbidden(`harness: conversation ${options.conversation} is not the one this session shows`, {
							message: messages.message("notShown"),
						});
					}
					dest = followed;
				} else {
					// Refuse any named ownerless line outside `main` and `past` (even empty), so neither a pre-MainLine
					// root nor an unpromoted target can take work out of sight; subagent-owned lines stay reachable.
					const record = await tx.conversation(conversationId(options.conversation));
					if (record !== undefined && record.owner === undefined) {
						throw forbidden(`harness: conversation ${options.conversation} is not the one this session shows`, {
							message: messages.message("notShown"),
						});
					}
					dest = options.conversation;
				}
			} else if (options.conversation === undefined || options.routing === "main") {
				const now = settings.value;
				if (now?.known === true && now.main !== key) {
					return { commit: false, result: { kind: "retry", next: now.main } };
				}
				dest = key;
			} else {
				await refuseUnshown(settings.value, tx, conversationId(options.conversation), options.requestId ?? "");
				dest = options.conversation;
			}

			if (dest !== key) return { commit: false, result: { kind: "retry", next: dest } };
			if (target === undefined) throw invalid("args", `harness: no conversation ${key}`);
			return { commit: true, result: { kind: "placed", value: await options.admit(tx, dest, target) } };
		}, context);

		if (outcome.kind === "existing") {
			return options.existing !== undefined
				? options.existing(outcome.submission, outcome.conversation)
				: (outcome.submission as T);
		}
		if (outcome.kind === "placed") return outcome.value;
		key = outcome.next;
		// Main moved since readiness ran: wait for the new line's settings to apply before placing on it.
		await open.ready(context);
		refuseEnded();
	}
}
