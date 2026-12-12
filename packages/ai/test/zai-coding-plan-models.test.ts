import { expect, it } from "vitest";
import { getSupportedThinkingLevels } from "../src/models.ts";
import { getBuiltinModel, getBuiltinModels } from "../src/providers/all.ts";

it("exposes GLM-5.3-Flash on the China Coding Plan catalog", () => {
	const model = getBuiltinModel("zai-coding-cn", "glm-5.3-flash");

	expect(model).toMatchObject({
		id: "glm-5.3-flash",
		provider: "zai-coding-cn",
		api: "openai-completions",
		baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 },
		contextWindow: 1000000,
		maxTokens: 131072,
		compat: {
			maxTokensField: "max_tokens",
			thinkingFormat: "zai",
			zaiToolStream: true,
		},
	});
});

it("uses API-equivalent reference costs for Coding Plan models", () => {
	for (const provider of ["zai", "zai-coding-cn"] as const) {
		for (const id of ["glm-5.3", "glm-5.4"] as const) {
			expect(getBuiltinModel(provider, id).cost).toEqual({
				input: 1.4,
				output: 4.4,
				cacheRead: 0.26,
				cacheWrite: 0,
			});
		}
	}
});

it("marks GLM-5.3 models as always-thinking across providers", () => {
	for (const [provider, modelId, expectedLevels] of [
		["cloudflare-ai-gateway", "workers-ai/@cf/zai-org/glm-5.3", ["low", "medium", "high"]],
		["cloudflare-workers-ai", "@cf/zai-org/glm-5.3", ["low", "medium", "high"]],
		["opencode-go", "glm-5.3", ["low", "high", "max"]],
		["opencode-go", "glm-5.3-flash", ["low", "high", "max"]],
		["openrouter", "z-ai/glm-5.3", ["low", "high", "max"]],
		["openrouter", "z-ai/glm-5.3-flash", ["low", "high", "max"]],
		["openrouter", "z-ai/glm-5.3-flash:batch", ["low", "high", "max"]],
		["vercel-ai-gateway", "zai/glm-5.3", ["low", "high", "max"]],
		["vercel-ai-gateway", "zai/glm-5.3-flash", ["low", "high", "max"]],
		["zai", "glm-5.3", ["low", "high", "max"]],
		["zai", "glm-5.3-flash", ["low", "high", "max"]],
		["zai-coding-cn", "glm-5.3", ["low", "high", "max"]],
		["zai-coding-cn", "glm-5.3-flash", ["low", "high", "max"]],
	] as const) {
		const model = getBuiltinModels(provider).find((entry) => entry.id === modelId);
		if (!model) throw new Error(`Missing ${provider}/${modelId}`);

		expect(model.thinkingLevelMap?.off).toBeNull();
		expect(getSupportedThinkingLevels(model)).toEqual(expectedLevels);
	}
});
