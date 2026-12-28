// Automatic session names: replace only the stand-in or the last name we wrote, never a different name.

import {
	BACKGROUND_CONTEXT,
	type Ctx,
	type FacetHost,
	forbidden,
	type Host,
	invalid,
	isChordError,
	type PiRoamPrincipal,
	type Reference,
	type SessionId,
	Workspace,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { SessionDescription } from "./contract.server.ts";
import { FactsPublisher } from "./facts.ts";
import { AgentStore } from "./store.ts";

/** Offers the session agent's title and publishes its description, each on its own. */
export function serveDescription(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(SessionDescription, (_params, self) => {
		const store = self.get(AgentStore, {});
		const facts = self.get(FactsPublisher, {});
		const runtime = self.registry(ServerRuntime);
		return {
			set: async ({ session, title, summary }, ctx) => {
				const row = await rowOf(store, session, ctx);
				if (row === undefined) throw invalid("args", "sessions: no such session");
				// The description first, and by itself: whatever becomes of the title, it is saved.
				if (summary !== undefined) {
					await store.describe({ agentThing: row.agentThing, description: summary }, ctx);
					await facts.publish({ session }, ctx);
				}
				if (title === undefined) return "kept";
				// As the session's agents, so their Rename decides.
				return replaceName(store, runtime.value.host, row, title, ctx, { kind: "worker", session });
			},
		};
	});
}

/** Names `session` from its first message, as the server, while it still has its stand-in. */
export async function nameSession(
	store: Reference<typeof AgentStore>,
	host: Host<PiRoamPrincipal>,
	session: SessionId,
	name: string,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<void> {
	const row = await rowOf(store, session, ctx);
	if (row !== undefined && row.standIn !== "") await replaceName(store, host, row, name, ctx);
}

/** Session `session`'s agent thing's row, if it has one. */
async function rowOf(store: Reference<typeof AgentStore>, session: SessionId, ctx: Ctx<PiRoamPrincipal>) {
	return (await store.agents.ofSession.page({ session }, 1, ctx)).items[0];
}

/** Renames `row`'s session to `name` as `principal` (none: the server) if its name is still the one we know as ours. */
async function replaceName(
	store: Reference<typeof AgentStore>,
	host: Host<PiRoamPrincipal>,
	row: NonNullable<Awaited<ReturnType<typeof rowOf>>>,
	name: string,
	ctx: Ctx<PiRoamPrincipal>,
	principal?: PiRoamPrincipal,
): Promise<"named" | "kept"> {
	const { agentThing, session } = row;
	const was = row.automaticName ?? row.standIn;
	if (was === "") return "kept";
	// A first input with no text leaves the stand-in replaceable, but ends the worker's wait.
	if (name !== "") {
		// Check the expected name in the rename's own transaction, not against a possibly stale reference.
		try {
			await host.root(
				async (server) => {
					const ref = await server.get(Workspace, { workspace: session });
					try {
						const rename = withTicks(ref, "rename");
						if (!rename) throw forbidden("sessions: no Rename here");
						await rename.setName({ name, was }, server);
					} finally {
						ref.release();
					}
				},
				ctx,
				principal === undefined ? {} : { principal },
			);
		} catch (error) {
			if (!isChordError(error)) throw error;
			// Agents that may not rename keep the name, and what we know of it: nobody else chose one.
			if (principal !== undefined && error.code === "forbidden") return "kept";
			if (error.code !== "invalid" || error.details !== "name_changed") throw error;
			// Somebody chose a name: ours is forgotten, so theirs stays even if they rename back to the same words.
			await store.nameTaken({ agentThing, was }, ctx);
			return "kept";
		}
	}
	// Remember only after the rename: a crash in between protects the new name as if a person chose it. A caller leaving
	// must not do the same, so this write doesn't end with them.
	await store.named({ agentThing, automaticName: name || was }, BACKGROUND_CONTEXT);
	return "named";
}
