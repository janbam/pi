// Reopen a version 1 agent store: existing names must not become automatic titles.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	createHost,
	defineFacet,
	type Facet,
	type Host,
	method,
	NO_TIME,
	obj,
	openStore,
	type PiRoamPrincipal,
	Server,
	sqliteBackend,
} from "@earendil-works/pi-roam/v1";
import { callerKey, openNodeSqliteDatabase } from "@earendil-works/pi-roam/v1/server";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { AgentKind, ROOT_MAIN } from "../contract.ts";
import { sessionsPlugin } from "../plugin.ts";
import { AgentStore, serveStore } from "../store.ts";
import { AgentsV1, NO_MACHINE, NO_PROVIDER } from "../tables.ts";
import { SESSIONS, storeBase } from "./sessions.ts";

it("opens an old agent row without claiming its name or inventing a description", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "agent-store-"));
	t.after(() => rm(dir, { recursive: true }));
	const agentThing = ids.thing("a", AgentKind);
	const session = ids.session("s");
	const old = sessionsPlugin.local("store", { version: 1, params: {}, members: { seed: method(obj({})) } });
	const before = defineFacet((host) => {
		host.serve(old, (_params, self) => {
			const agents = self.table(AgentsV1);
			return {
				seed: (_args, ctx) =>
					self.tx(async (tx) => {
						tx.put(agents, {
							agentThing,
							session,
							createdAt: NO_TIME,
							model: null,
							location: null,
							machine: NO_MACHINE,
							provider: NO_PROVIDER,
							incarnation: "",
							seq: 0,
							run: { kind: "idle" },
							busy: 0,
							pending: 0,
							lastMessageAt: NO_TIME,
							answeredAt: NO_TIME,
							wakeAt: NO_TIME,
							standIn: "",
							main: ROOT_MAIN,
							active: 0,
						});
						return null;
					}, ctx),
			};
		});
	});
	/** Close both host and database between deployments. */
	async function on(facet: Facet<PiRoamPrincipal>, work: (host: Host<PiRoamPrincipal>) => Promise<void>) {
		const store = await openStore(sqliteBackend(await openNodeSqliteDatabase(join(dir, "store.db"))), context);
		const host = createHost<PiRoamPrincipal>({
			address: Server(),
			principal: { kind: "server" },
			principalKey: callerKey,
			store,
			onError: (error) => assert.fail(error.kind),
		});
		try {
			await host.load([storeBase(() => undefined), { name: SESSIONS, facet }], context);
			await work(host);
		} finally {
			await host.close(context);
			await store.close(context);
		}
	}
	await on(before, async (host) => {
		await (await host.get(old, {}, context)).seed({}, context);
	});
	await on(
		defineFacet((host) => serveStore(host)),
		async (host) => {
			const agents = await host.get(AgentStore, {}, context);
			const [row] = (await agents.agents.ofSession.page({ session }, 1, context)).items;
			assert.equal(row?.agentThing, agentThing);
			assert.equal(row?.automaticName, undefined);
			assert.equal(row?.description, undefined);
			await agents.describe({ agentThing, description: "Now described" }, context);
			assert.equal(
				(await agents.agents.one.page({ agentThing }, 1, context)).items[0]?.description,
				"Now described",
			);
		},
	);
});
