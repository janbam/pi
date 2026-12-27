// Stores a request entry or a settlement in the request's original Durable conversation, and an elevation's end in the
// conversation the server chose for it (the session's main, which `main` answers).

import {
	allow,
	awaitWithContext,
	type Context,
	constant,
	deny,
	epochNow,
	type FacetHost,
	type JsonValue,
	type PiRoamPrincipal,
	type SessionRequestDelivery,
	type SessionRequestDeliveryResult,
	until,
} from "@earendil-works/pi-roam/v1";
import { type ConversationKey, conversationId, conversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
	type ConversationId,
	type Harness,
	LiveDoc,
	RequestSettled,
	type SubmissionDraft,
	type SubmissionId,
	type SubmissionRecord,
	type TaskId,
	type WatchEnd,
} from "@earendil-works/pi-roam/v1/worker";
import { type OpenHarness, SessionHarness, SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import { RequestDeliveries } from "./own.ts";
import { StopsDoc } from "./stop.ts";

export function serveRequestDeliveries(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(
		RequestDeliveries,
		(_params, _principal, _admitted, self) => {
			const harness = self.registry(SessionHarness);
			const settings = self.registry(SessionSettings);
			return {
				deliver: async (delivery, context) => {
					const open = (await until(harness, (value) => value !== undefined, context))!;
					const known = () => {
						const current = settings.value;
						// Harness readiness can time out before the worker learns which subagents were archived.
						if (current?.known !== true || current.ended)
							throw new Error("sessions: request delivery is waiting for session settings");
						return current;
					};
					const archived = (key: ConversationKey) => known().conversations.get(key)?.archived === true;
					return placeRequestDelivery(open, delivery, archived, context);
				},
				main: async (_args, context) => {
					const current = (await until(
						settings,
						(value) => value?.known === true || value?.ended === true,
						context,
					))!;
					if (current.known !== true) throw new Error("sessions: the session ended");
					return current.main;
				},
			};
		},
		{
			admit: (_params, principal) =>
				constant(principal.kind === "server" ? allow({}) : deny("sessions: the server only delivers requests")),
		},
	);
}

/** Acknowledge the stored transcript entry, including when a previous call placed it and lost its reply. */
export async function placeRequestDelivery(
	open: Pick<OpenHarness, "durable" | "ready" | "closing" | "place">,
	delivery: SessionRequestDelivery,
	archived: (key: ConversationKey) => boolean,
	context: Context,
): Promise<SessionRequestDeliveryResult> {
	context.abortSignal?.throwIfAborted();
	const { durable } = open;
	// The wire schema checks decimal text. Never round an out-of-range key to a different conversation's id.
	const id = conversationId(delivery.conversation as ConversationKey);
	if (!Number.isSafeInteger(id)) return { kind: "gone" };
	// Even display-only writes can resume Durable's scheduler.
	await open.ready(context);
	if (open.closing) throw new Error("sessions: the request's worker is closing");
	if (delivery.kind === "wake") {
		// The wire schema checks decimal text. Never round an out-of-range id to a different task.
		const task = Number(delivery.task);
		if (!Number.isSafeInteger(task)) return { kind: "gone" };
		// A signal starts Durable's scheduling: only now, so the woken call finds the parts back (its gate among them).
		const { status, result } = delivery;
		const value = result === undefined ? { status } : { status, result };
		const sent = await durable.signal(task as TaskId, RequestSettled, delivery.request, value, context);
		// A signal places no entry: "delivered" with none. A task ended meanwhile (the call refused or stopped, its
		// conversation archived) takes nothing: gone.
		return sent === "delivered" || sent === "duplicate" ? { kind: "delivered", entry: "" } : { kind: "gone" };
	}
	// Keep the legacy `raised:` key distinct from `card:` so retries find the original submission.
	const requestId = delivery.kind === "elevation" ? delivery.id : `${delivery.kind}:${delivery.request}`;
	const namedKey = delivery.conversation as ConversationKey;

	// Elevations and top-level status notices follow main; subagent notices, question answers, and cards stay pinned
	// to their asking line (while still deduplicating moved submissions across main and past lines).
	let routing: "main" | "pin";
	if (delivery.kind === "elevation") {
		routing = "main";
	} else {
		const namedRecord = await durable.commit((tx) => tx.conversation(id), context);
		if (namedRecord === undefined) return { kind: "gone" };
		routing = delivery.kind === "notice" && namedRecord.owner === undefined ? "main" : "pin";
	}

	const admitDraft = (
		conversation: ConversationKey,
		placeRouting: "main" | "pin",
		draft: SubmissionDraft & { readonly requestId: string },
	) =>
		open.place<{ readonly submission: SubmissionId; readonly conversation: ConversationKey } | undefined>(
			{
				conversation,
				requestId: draft.requestId,
				routing: placeRouting,
				admit: async (tx, key, target) => {
					if ((await tx.conversation(target.id)) === undefined || archived(key)) return undefined;
					return { submission: await target.admit(tx, draft), conversation: key };
				},
				existing: (submission, key) => ({ submission, conversation: key }),
			},
			context,
		);

	let record: SubmissionRecord;
	if (delivery.kind === "raised" || delivery.kind === "card") {
		const draft = {
			type: "write",
			requestId,
			entry: { kind: "pi.things.request", data: { request: delivery.request, toolCall: delivery.toolCall } },
		} as const;
		const placed = await admitDraft(namedKey, "pin", draft);
		if (placed === undefined) return { kind: "gone" };
		record = await waitForPlacement(
			durable,
			conversationId(placed.conversation),
			placed.submission,
			archived,
			context,
		);
	} else {
		const { content, entry } = settlementNotice(delivery);
		const draft = {
			type: "input" as const,
			requestId,
			whenBusy: "steer" as const,
			onAbort: "keep" as const,
			content,
			entry,
		};
		const placed = await admitDraft(namedKey, routing, draft);
		if (placed === undefined) return { kind: "gone" };
		record = await waitForPlacement(
			durable,
			conversationId(placed.conversation),
			placed.submission,
			archived,
			context,
		);
		if (record.entry === undefined && record.status === "unanswered" && record.reason === "run_failed") {
			// The withdraw policy settled the steer before it could place. Leave its text on the line it landed on.
			const passive = await admitDraft(conversationKey(record.conversationId), "pin", {
				type: "write",
				requestId: `${requestId}:passive`,
				entry: { ...entry, model: [{ role: "user", content, timestamp: epochNow() }] },
			});
			if (passive === undefined) return { kind: "gone" };
			record = await waitForPlacement(
				durable,
				conversationId(passive.conversation),
				passive.submission,
				archived,
				context,
			);
		}
	}
	const finalId = record.conversationId;
	if (record.entry === undefined) {
		// Archive empties the kept queue too. An aborted queued input never reached the transcript.
		if (record.status === "unanswered" && record.reason === "aborted") return { kind: "gone" };
		if ((await durable.conversation(finalId, context)) === undefined) return { kind: "gone" };
		throw new Error(`sessions: request delivery ${requestId} ended without an entry (${record.reason})`);
	}
	const ancestors = await conversationAncestors(durable, finalId, context);
	return { kind: "delivered", entry: String(record.entry), ...(ancestors.length > 0 && { ancestors }) };
}

/** A settlement's or an elevation's end's input: the text the agent reads, and the entry the transcript draws. */
function settlementNotice(delivery: Extract<SessionRequestDelivery, { kind: "settled" | "notice" | "elevation" }>): {
	readonly content: string;
	readonly entry: { readonly kind: string; readonly data: JsonValue };
} {
	if (delivery.kind === "elevation") {
		const { text, place, why, by } = delivery;
		const data = { kind: "elevation", place, why, ...(by === undefined ? {} : { by }) };
		return { content: text, entry: { kind: "pi.things.elevation-ended", data } };
	}
	const { request, status } = delivery;
	if (delivery.kind === "notice") {
		const data = { request, status };
		return {
			content: `Request status update (JSON): ${JSON.stringify(data)}`,
			entry: { kind: "pi.things.request-status", data },
		};
	}
	const answer = status === "resolved" ? delivery.answer : undefined;
	const data = { request, status, ...(answer !== undefined && { answer: { text: answer.text } }) };
	return {
		content: `Question status update (JSON): ${JSON.stringify(data)}`,
		entry: { kind: "pi.things.reply", data: { ...data, toolCall: delivery.toolCall } },
	};
}

/** Waits for stored placement, following `SubmissionRecord.conversationId` if a main-line move re-homes it. */
async function waitForPlacement(
	durable: Harness,
	initialConversationId: ConversationId,
	submission: SubmissionId,
	archived: (key: ConversationKey) => boolean,
	context: Context,
): Promise<SubmissionRecord> {
	let currentConvId = initialConversationId;
	let changed = Promise.withResolvers<void>();
	let closed: WatchEnd | undefined;
	const observation = durable.observeCommits({
		advance: ({ changes }) => {
			let wake = false;
			for (const change of changes) {
				if (change.type === "submission" && change.value.id === submission) {
					if (change.value.conversationId !== currentConvId) {
						currentConvId = change.value.conversationId;
						wake = true;
					}
					if (change.value.status !== "queued") wake = true;
				} else if (
					change.type === "document" &&
					change.kind === "change" &&
					change.conversationId === currentConvId &&
					change.record.kind === LiveDoc.definition.kind &&
					change.value.run === undefined &&
					change.value.runFailure !== undefined
				) {
					wake = true;
				}
			}
			if (wake) changed.resolve();
		},
		end: (end) => {
			closed = end;
			changed.resolve();
		},
	});
	try {
		let conv = await durable.conversation(currentConvId, context);
		for (;;) {
			if (conv === undefined || conv.id !== currentConvId) {
				conv = await durable.conversation(currentConvId, context);
			}
			// Subscribe before reading the submission and failure together. Retry resumes the same queue.
			const updated = changed.promise;
			const outcome = await durable.commit(async (tx) => {
				const current = (await tx.submission(submission))!;
				if (current.conversationId !== currentConvId) {
					currentConvId = current.conversationId;
					return { kind: "rehomed" as const, record: current };
				}
				const key = conversationKey(currentConvId);
				if (current.status !== "queued" || current.type !== "input" || archived(key)) {
					return { kind: "checked" as const, record: current };
				}
				const { run, runFailure } = await tx.doc(LiveDoc, currentConvId);
				if (
					run !== undefined ||
					runFailure === undefined ||
					runFailure.reason === "aborted" ||
					runFailure.reason === "reset"
				)
					return { kind: "checked" as const, record: current };
				const { run: stop } = await tx.doc(StopsDoc, currentConvId);
				const stopped =
					stop?.kind === "submission" ? stop.id === runFailure.inputs[0] : stop?.id === runFailure.taskId;
				if (!stopped && !archived(key) && conv !== undefined) {
					await conv.admit(tx, { type: "continue" });
				}
				return { kind: "checked" as const, record: current };
			}, context);
			if (outcome.record.status !== "queued") return outcome.record;
			if (outcome.kind === "rehomed") continue;
			if (closed !== undefined) {
				if (closed.kind === "failed" || closed.kind === "listener_error") throw closed.error;
				throw new Error(`sessions: request delivery observation ${closed.kind}`);
			}
			await awaitWithContext(updated, context);
			changed = Promise.withResolvers();
		}
	} finally {
		observation.detach();
	}
}

/** Subagents' owning conversation chain, outermost first. Branches without an owner have no ancestors. */
function conversationAncestors(durable: Harness, id: ConversationId, context: Context): Promise<string[]> {
	return durable.commit(async (tx) => {
		const ancestors: string[] = [];
		let parent = (await tx.conversation(id))?.owner?.conversationId;
		while (parent !== undefined) {
			ancestors.push(conversationKey(parent));
			parent = (await tx.conversation(parent))?.owner?.conversationId;
		}
		return ancestors.reverse();
	}, context);
}
