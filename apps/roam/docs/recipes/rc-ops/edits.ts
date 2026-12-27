// Worker code for an edit on a new line. Check the person's right to edit the message before calling.
import { type Ctx, type PiRoamPrincipal, type Self, until } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import type { SendPart } from "@earendil-works/pi-roam/v1/sessions";
import type { EntryId } from "@earendil-works/pi-roam/v1/worker";
import { MainLine } from "@earendil-works/pi-roam/v1/worker/sessions";

/** A person's edit, only if the main line they saw is still current. */
export function edits(self: Self<PiRoamPrincipal>) {
	const movers = self.registry(MainLine);
	return async (
		from: ConversationKey,
		line: ConversationKey,
		before: EntryId | undefined,
		parts: readonly SendPart[],
		requestId: string,
		ctx: Ctx<PiRoamPrincipal>,
	) => {
		const mover = (await until(movers, (value) => value !== undefined, ctx))!;
		return mover.move(
			{
				requestId,
				from,
				to: before === undefined ? { kind: "fresh" } : { kind: "fork", conversation: line, at: before },
				input: { kind: "person", parts },
				onRunning: { kind: "stop" },
			},
			ctx,
		);
	};
}
