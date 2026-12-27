// The sessions plugin's contract for server facets (`@earendil-works/pi-roam/v1/server/sessions`): what other plugins'
// server code uses of sessions, including optional cleanup after permanent session removal (`SessionRemoved`).

import { type Ctx, method, obj, oneOf, type PiRoamPrincipal, SessionId, str } from "@earendil-works/pi-roam/v1";
import { sessionsPlugin } from "./plugin.ts";

/** A repeatable cleanup after worker removal and before the agent thing's rows are deleted. */
export type SessionRemovedStep = (session: SessionId, context: Ctx<PiRoamPrincipal>) => Promise<void>;

/** Cleanup steps in plugin order. A failure keeps the agent thing's rows and retries its deletion hook. */
export const SessionRemoved = sessionsPlugin.registry<SessionRemovedStep, readonly SessionRemovedStep[]>("removed", {
	version: 1,
});

/** Saves a session's list description even when the requested title would replace a person's name. */
export const SessionDescription = sessionsPlugin.local("description", {
	version: 1,
	params: {},
	members: {
		set: method(
			obj({ session: SessionId, title: str({ min: 1, max: 200 }), summary: str({ max: 200 }) }),
			oneOf("named", "kept"),
		),
	},
});

export { modelOfferedCheck } from "./choice-checks.ts";
export { nearestDefaults } from "./defaults.ts";
