// The sessions plugin's contract for server facets (`@earendil-works/pi-roam/v1/server/sessions`): what other plugins'
// server code uses of sessions, including optional cleanup after permanent session removal (`SessionRemoved`).

import { type Ctx, method, obj, oneOf, opt, type PiRoamPrincipal, SessionId, str } from "@earendil-works/pi-roam/v1";
import { sessionsPlugin } from "./plugin.ts";

/** A repeatable cleanup after worker removal and before the agent thing's rows are deleted. */
export type SessionRemovedStep = (session: SessionId, context: Ctx<PiRoamPrincipal>) => Promise<void>;

/** Cleanup steps in plugin order. A failure keeps the agent thing's rows and retries its deletion hook. */
export const SessionRemoved = sessionsPlugin.registry<SessionRemovedStep, readonly SessionRemovedStep[]>("removed", {
	version: 1,
});

/**
 * A session's title and list description, each optional. The title never replaces a name somebody chose; the
 * description is saved either way. `"kept"`: the name is as it was, also when no title was given.
 */
export const SessionDescription = sessionsPlugin.local("description", {
	version: 1,
	params: {},
	members: {
		set: method(
			obj({ session: SessionId, title: opt(str({ min: 1, max: 200 })), summary: opt(str({ max: 200 })) }),
			oneOf("named", "kept"),
		),
	},
});

export { modelOfferedCheck } from "./choice-checks.ts";
export { nearestDefaults } from "./defaults.ts";
