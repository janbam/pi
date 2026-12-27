// The providers plugin's contract for worker facets (`@earendil-works/pi-roam/v1/worker/providers`, target §7, §19).
// Each model provider kind's request code, keyed by kind: a held model provider gets a provider only when its kind has
// an entry here, and the code loads at its first request. The session's image and classifier models (`TypedModels`),
// for another plugin's tools: listed and fetched for a call, then called through the harness's `Models`; and a chat
// model no conversation chose, fetched the same way. And the session's prompt cache warming, for another plugin to stop
// (`WarmingControl`).

import type { Context, KindName, Provider, TableItem } from "@earendil-works/pi-roam/v1";
import type { Api, Model, ModelTypeMap } from "@earendil-works/pi-roam/v1/worker";
import type { ModelId, ProviderId, TypedModelType, TypedProviderRows } from "./contract.ts";
import { providersPlugin } from "./plugin.ts";

/** A model provider kind's request code: its kind's name and how to load pi-ai's provider that makes its requests. */
export type ModelProviderRequests = { readonly kind: KindName; load(): Promise<Provider> };

/** The request code by kind name: one entry per kind; the first by plugin name wins, a duplicate is reported. */
export const ModelProviderCode = providersPlugin.registry<
	readonly ModelProviderRequests[],
	ReadonlyMap<KindName, TableItem<ModelProviderRequests>>
>("code", { version: 1 });

/**
 * The image and classifier models the session's agents may use: `list` answers them by provider (`SessionModels.typed`,
 * filtered by `query` as the chat list is); `model` fetches one for a call, as pi-ai's model under its model provider's
 * id, what `Models.generateImages` and `Models.classify` of the harness take. `model` is refused for a provider not held
 * with Use, a model it doesn't offer, and one of another type (`pi.providers.not-offered`; another type's message says
 * which it is), and while the session's models are still loading (`pi.providers.loading`). `chat` fetches a chat model
 * for a call as `model` does, also one no conversation of the session chose, for `Models.completeSimple` and the like:
 * the session's models stay the chosen ones (`Models.getModel` doesn't list it). `SessionModels.list` names the chat
 * models offered. The definition a call is made with is the one fetched last: fetch it for each call.
 */
export type TypedModelAccess = {
	list(type: TypedModelType, query: string | undefined, context: Context): Promise<TypedProviderRows[]>;
	model<T extends TypedModelType>(
		provider: ProviderId,
		model: ModelId,
		type: T,
		context: Context,
	): Promise<ModelTypeMap[T]>;
	chat(provider: ProviderId, model: ModelId, context: Context): Promise<Model<Api>>;
};

/** The session's image and classifier models (see `TypedModelAccess`); `undefined` until the providers part is up. */
export const TypedModels = providersPlugin.registry<TypedModelAccess, TypedModelAccess | undefined>("typed-models", {
	version: 2,
});

/**
 * What another plugin may do to the session's prompt cache warming: `stopIdle` ends it at once for every conversation
 * whose run ended, a refresh in flight aborted, and lets the worker sleep. Nothing is remembered: a conversation's next
 * response warms again, whoever asked for it. One at work is left alone.
 */
export type WarmingControls = { stopIdle(): void };

/** The session's prompt cache warming (see `WarmingControls`); `undefined` until the providers part is up. */
export const WarmingControl = providersPlugin.registry<WarmingControls, WarmingControls | undefined>("warming", {
	version: 1,
});
