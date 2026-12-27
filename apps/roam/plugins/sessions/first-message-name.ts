// Automatic session names: replace only the stand-in or the last name we wrote, never a different name.

import {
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

/** Offers the session agent's title and publishes its description even if a person chose the name. */
export function serveDescription(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(SessionDescription, (_params, self) => {
		const store = self.get(AgentStore, {});
		const facts = self.get(FactsPublisher, {});
		const runtime = self.registry(ServerRuntime);
		return {
			set: async ({ session, title, summary }, ctx) => {
				const result = await nameSession(store, runtime.value.host, session, title, ctx, summary);
				await facts.publish({ session }, ctx);
				return result;
			},
		};
	});
}

/** The first message may only replace a stand-in. A description may also replace a previous automatic title. */
export async function nameSession(
	store: Reference<typeof AgentStore>,
	host: Host<PiRoamPrincipal>,
	session: SessionId,
	name: string,
	ctx: Ctx<PiRoamPrincipal>,
	description?: string,
): Promise<"named" | "kept"> {
	const [row] = (await store.agents.ofSession.page({ session }, 1, ctx)).items;
	if (row === undefined) {
		if (description === undefined) return "kept";
		throw invalid("args", "sessions: no such session");
	}
	if (description === undefined && row.standIn === "") return "kept";
	const was = row.automaticName ?? row.standIn;
	// A first input with no text leaves the stand-in replaceable, but ends the worker's wait.
	let automaticName = name === "" ? was : undefined;
	if (name !== "" && was !== "") {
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
				description === undefined ? {} : { principal: { kind: "worker", session } },
			);
			automaticName = name;
		} catch (error) {
			if (!isChordError(error) || error.code !== "invalid" || error.details !== "name_changed") throw error;
		}
	}
	// Remember only after the rename: a crash in between protects the new name as if a person chose it.
	await store.named(
		{
			agentThing: row.agentThing,
			...(automaticName === undefined ? {} : { automaticName }),
			...(description === undefined ? {} : { description }),
		},
		ctx,
	);
	return automaticName === undefined ? "kept" : "named";
}
