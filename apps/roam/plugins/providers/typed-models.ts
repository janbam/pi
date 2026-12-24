// The session's image and classifier models for other plugins' tools (`TypedModels`, `contract.worker.ts`), over the
// worker's models in use: listed through `SessionModels.typed`, fetched one by one for a call (`ModelsInUse.fetched`);
// a chat model is fetched for a call the same way.

import { type Api, type Context, type Model, PluginError } from "@earendil-works/pi-roam/v1";
import { type AnyModel, isModelType, type ModelType, type ModelTypeMap } from "@earendil-works/pi-roam/v1/worker";
import type { ModelId, ProviderId, TypedModelType } from "./contract.ts";
import type { TypedModelAccess } from "./contract.worker.ts";
import type { ModelsInUse } from "./models-in-use.ts";
import { NOT_OFFERED } from "./own.ts";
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
		model: async <T extends TypedModelType>(
			provider: ProviderId,
			model: ModelId,
			type: T,
			context: Context,
		): Promise<ModelTypeMap[T]> => {
			const found = await inUse.fetched(provider, model, context);
			if (!isModelType(found, type)) throw otherType(found, type);
			return found;
		},
		chat: async (provider: ProviderId, model: ModelId, context: Context): Promise<Model<Api>> => {
			const found = await inUse.fetched(provider, model, context);
			if (!isModelType(found, "chat")) throw otherType(found, "chat");
			return found;
		},
	};
}

/** The refusal of `found`, a model of another type than the call's `type`. */
function otherType(found: AnyModel, type: ModelType): PluginError {
	return new PluginError(
		NOT_OFFERED,
		`providers: ${found.id} of ${found.provider} is ${found.type ?? "chat"}, not ${type}`,
	);
}
