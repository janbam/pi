// A compaction a person asks for by hand (`AgentConversation.compact`, pi's `/compact [instructions]`): Durable's manual
// compaction, started once the harness is ready (the summary is a request of the conversation's model), and answered
// once it ended, as pi's `/compact` answers: made (its summary placed at once when idle, else at the run's next step),
// refused when it made none (nothing to cut, or a plugin's hook declined it: "Nothing to compact yet"), refused with
// the command's name and Durable's error when its summary failed.
// Meanwhile the transcript shows it running from Durable's own list; without this answer a failure would only make
// that marker go, saying nothing. One asked by hand at a time per conversation: of two asked at once (two people, a
// pick twice) the later task (the higher task id) withdraws itself and is refused, whatever order the two read
// Durable's list in: its task was made after the earlier one's, so its read always finds that one, and the earlier
// never finds an earlier one. It is withdrawn at once, not before it starts: `compact()` resumes Durable's scheduler,
// so its first phase may begin meanwhile, and at most the summary request it started then is wasted. An automatic
// compaction doesn't count (Durable lets those overlap, the furthest cut winning).

import {
	awaitWithContext,
	BACKGROUND_CONTEXT,
	type Context,
	invalid,
	type RegistryValue,
	until,
	withCancel,
} from "@earendil-works/pi-roam/v1";
import { type Conversation, LiveDoc } from "@earendil-works/pi-roam/v1/worker";
import type { OpenHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import type { HandCompactor } from "./contract.worker.ts";
import { messages } from "./messages.ts";

/** Share one delivery across simultaneous callers of the same conversation, never across sessions. */
export function handRequests() {
	const active = new Map<string, ReturnType<HandCompactor>>();
	return async (
		handlers: RegistryValue<HandCompactor | undefined>,
		request: Parameters<HandCompactor>[0],
		ctx: Context,
	) => {
		const handler = handlers.value;
		if (!handler) return "pass";
		const key = request.conversation;
		const prior = active.get(key);
		if (prior) return (await awaitWithContext(prior, ctx)) === "pass" ? "pass" : "pending";

		// The delivery belongs to no caller: each one, the first too, only waits for it, and it stays the one delivery of
		// its conversation until it settles, so a caller who left never makes a request run twice.
		const delivery = deliver(handlers, handler, request).finally(() => active.delete(key));
		active.set(key, delivery);
		// Its failure may find every caller gone.
		void delivery.catch(() => {});
		return awaitWithContext(delivery, ctx);
	};
}

/** How long a delivery may take, in milliseconds: a handler that never settles would hold its conversation for good. */
const DELIVERY_MS = 60_000;

/** Runs `handler` under a context of its own, ended only by the handler's unload or `DELIVERY_MS`; either fails it. */
async function deliver(
	handlers: RegistryValue<HandCompactor | undefined>,
	handler: HandCompactor,
	request: Parameters<HandCompactor>[0],
): ReturnType<HandCompactor> {
	const { context: own, cancel } = withCancel(BACKGROUND_CONTEXT);
	const timer = setTimeout(() => cancel(failed("The compaction handler didn't answer in time.")), DELIVERY_MS);
	void until(handlers, (value) => value !== handler, own).then(
		() => cancel(failed("The compaction handler was unloaded.")),
		cancel,
	);
	try {
		// Also releases the callers of a handler that ignores its cancellation.
		return await awaitWithContext(handler(request, own), own);
	} finally {
		clearTimeout(timer);
		cancel();
	}
}

/** Compacts `conversation` of `open` with `instructions`, answering once done; refused when it made no summary. */
export async function compactByHand(
	open: OpenHarness,
	conversation: Conversation,
	context: Context,
	instructions?: string,
): Promise<void> {
	const task = await conversation.compact(instructions, context);
	const live = await open.durable.snapshot(LiveDoc, conversation.id, context);
	if (live?.compactions?.some(({ trigger, taskId }) => trigger === "manual" && taskId < task) === true) {
		await open.durable.abortTask(task, context);
		throw invalid("args", "sessions: a compaction is already running", {
			message: messages.message("compactionRunning"),
		});
	}
	const { outcome } = (await open.durable.waitForTask(task, context)).state;
	switch (outcome.status) {
		case "completed":
			// A summary placed has its entry (idle) or its placing submission (busy); neither: nothing was cut, or a hook
			// declined it.
			if (outcome.result.entryId === undefined && outcome.result.submissionId === undefined)
				throw invalid("args", "sessions: nothing to compact yet", {
					message: messages.message("nothingToCompact"),
				});
			return;
		// Stopped meanwhile (a Stop aborts a manual compaction): nothing to say.
		case "aborted":
			return;
		case "failed":
		case "faulted":
			throw failed(outcome.error.message);
		case "orphaned":
			throw failed(outcome.reason);
	}
}

/** The refusal of a compaction that failed with `error`: Durable's words as they are, logged with what failed. */
function failed(error: string) {
	return invalid("args", `sessions: the compaction failed: ${error}`, {
		message: messages.message("compactionFailed", error),
	});
}
