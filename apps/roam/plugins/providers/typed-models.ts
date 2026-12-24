// The session's image and classifier models for other plugins' tools (`TypedModels`, `contract.worker.ts`), over the
// worker's models in use: listed through `SessionModels.typed`, fetched one by one for a call (`ModelsInUse.fetched`);
// a chat model is fetched for a call the same way.

import { PluginError } from "@earendil-works/pi-roam/v1";
import type { TypedModelAccess } from "./contract.worker.ts";
import type { ModelsInUse } from "./models-in-use.ts";
import { providersPlugin } from "./plugin.ts";

/** `TypedModels`' value over `inUse` (see `TypedModelAccess`). */
export function typedModelAccess(inUse: ModelsInUse): TypedModelAccess {
	return {
		list: async (type, query, context) => {
			const typed = inUse.sessionModels()?.typed;
			if (typed === undefined)
				throw new PluginError(providersPlugin.id("loading"), "providers: the session's models are still loading");
			return typed(query === undefined ? { type } : { type, query }, context);
		},
		model: (provider, model, type, context) => inUse.fetched(provider, model, type, context),
		chat: (provider, model, context) => inUse.fetched(provider, model, "chat", context),
	};
}
