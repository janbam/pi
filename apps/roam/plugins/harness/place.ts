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
	 * When `true`, a named ownerless conversation routes to current main instead of being refused as `notShown` once
	 * `MainDoc` has moved (and stays on the named line before any move, also after legacy `setMain`). Subagent-owned
	 * lines always stay on themselves.
	 */
	readonly toMain?: true;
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
	if (options.conversation === undefined) {
		key = await open.main(context);
	} else {
		const snap = open.mainState();
		key =
			snap !== undefined &&
			snap.main !== null &&
			snap.main !== options.conversation &&
			snap.past.includes(options.conversation)
				? options.toMain === true
					? snap.main
					: (followChain(snap, options.conversation) ?? options.conversation)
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
			const named = options.conversation;
			// Check ownership when `MainDoc` moved away from a named line so subagent-owned (and missing) lines stay isolated.
			const namedRecord =
				named !== undefined && movedMain !== undefined && named !== movedMain
					? await tx.conversation(conversationId(named))
					: undefined;
			const isolated =
				named !== undefined &&
				movedMain !== undefined &&
				named !== movedMain &&
				(namedRecord === undefined || namedRecord.owner !== undefined);

			// Rule 1: deduplicate `requestId`. Owned/missing lines look up only on themselves; moved ownerless work
			// searches named, main, and `past`; never-moved single-line sends skip extra lookup.
			if (options.requestId !== undefined) {
				const candidates = isolated
					? [named]
					: movedMain !== undefined
						? new Set<ConversationKey>([...(named === undefined ? [] : [named]), movedMain, ...rawMain!.past])
						: options.existing !== undefined || (named !== undefined && named !== key)
							? new Set<ConversationKey>([...(named === undefined ? [] : [named]), key])
							: undefined;
				if (candidates !== undefined) {
					for (const candidate of candidates) {
						const found = await tx.submissionByRequest(conversationId(candidate), options.requestId);
						if (found !== undefined) {
							return {
								commit: false,
								result: { kind: "existing", submission: found.id, conversation: candidate },
							};
						}
					}
				}
			}

			// Rules 2, 3, 4: resolve the exact destination inside this commit.
			let dest: ConversationKey;
			if (isolated) {
				dest = named;
			} else if (movedMain !== undefined) {
				if (named === undefined || named === movedMain || options.toMain === true) {
					dest = movedMain;
				} else {
					const followed = rawMain!.past.includes(named) ? followChain(rawMain!, named) : undefined;
					if (followed === undefined) {
						throw forbidden(`harness: conversation ${named} is not the one this session shows`, {
							message: messages.message("notShown"),
						});
					}
					dest = followed;
				}
			} else if (named === undefined) {
				const now = settings.value;
				if (now?.known === true && now.main !== key) {
					return { commit: false, result: { kind: "retry", next: now.main } };
				}
				dest = key;
			} else {
				if (options.toMain !== true) {
					await refuseUnshown(settings.value, tx, conversationId(named), options.requestId ?? "");
				}
				dest = named;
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
