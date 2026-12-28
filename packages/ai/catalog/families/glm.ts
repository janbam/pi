import { type ChatModel, mergeThinking } from "../define.ts";

/** Match GLM-5.3 and Flash across provider prefixes and batch aliases. */
function isGlm53ReasoningEffortModelId(modelId: string): boolean {
	return /(?:^|\/)glm-5\.3(?:-flash)?(?::batch)?$/i.test(modelId);
}

/**
 * Keep GLM-5.3 thinking enabled with its three effort levels, also on hosts whose catalog source lists none.
 * Hosts map any other effort to one of these (Cloudflare turns medium into max), so only these are offered.
 */
export function applyGlmFamilyRules(model: ChatModel): void {
	// Together's API exposes a toggle, so keep its provider-specific levels.
	if (model.provider === "together" || !isGlm53ReasoningEffortModelId(model.id)) return;
	mergeThinking(model, {
		off: null,
		minimal: null,
		low: "low",
		medium: null,
		high: "high",
		xhigh: null,
		max: "max",
	});
}
