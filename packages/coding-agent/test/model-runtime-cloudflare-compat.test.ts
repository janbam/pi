import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProvider, type ImageModel } from "@earendil-works/pi-ai";
import { complete, resetApiProviders } from "@earendil-works/pi-ai/compat";
import { describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRegistry } from "../src/core/model-registry.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";

interface CapturedRequest {
	url: string;
	headers: Headers;
}

function createCapturingFetch(): { fetch: typeof globalThis.fetch; requests: CapturedRequest[] } {
	const requests: CapturedRequest[] = [];
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init);
		requests.push({ url: request.url, headers: request.headers });
		const chunk = {
			id: "chatcmpl-test",
			object: "chat.completion.chunk",
			created: 0,
			model: "test",
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
		};
		return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
	};
	return { fetch, requests };
}

async function createCloudflareRuntime(): Promise<{ modelRuntime: ModelRuntime; modelRegistry: ModelRegistry }> {
	const authStorage = AuthStorage.inMemory();
	await authStorage.modify("cloudflare-ai-gateway", async () => ({
		type: "api_key",
		key: "test-token",
		env: {
			CLOUDFLARE_ACCOUNT_ID: "test-account",
			CLOUDFLARE_GATEWAY_ID: "test-gateway",
		},
	}));
	const modelRuntime = await ModelRuntime.create({ credentials: authStorage, modelsPath: null });
	return { modelRuntime, modelRegistry: new ModelRegistry(modelRuntime) };
}

const CLOUDFLARE_COMPAT_URL = "https://gateway.ai.cloudflare.com/v1/test-account/test-gateway/compat/chat/completions";

describe("ModelRegistry Cloudflare compat streaming", () => {
	it("logs a physical coding-agent request once through the pi-ai usage observer", async () => {
		const { modelRuntime, modelRegistry } = await createCloudflareRuntime();
		const model = modelRuntime.getModel("cloudflare-ai-gateway", "workers-ai/@cf/zai-org/glm-5.3");
		const home = mkdtempSync(join(tmpdir(), "runtime-usage-"));
		vi.stubEnv("HOME", home);
		vi.stubEnv("USERPROFILE", home);
		vi.stubEnv("PI_AI_USAGE_LOG", undefined);
		try {
			// Exercise the SDK dispatch path with a synthetic provider response.
			const { fetch } = createCapturingFetch();
			const result = await modelRuntime.completeSimple(model!, { messages: [] }, { fetch });
			expect(result.stopReason).toBe("stop");
			const file = join(home, ".local", "share", "pi-ai", "usage.jsonl");
			await vi.waitFor(() => {
				expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
					clientId: "pi",
					provider: "cloudflare-ai-gateway",
					responseId: "chatcmpl-test",
					usage: { input: 1, output: 1 },
				});
			});

			// Extensions share Pi's runtime and label their own requests per call.
			await modelRegistry.completeSimple(model!, { messages: [] }, { fetch, clientId: "pi-recast" });
			await vi.waitFor(() => {
				const lines = readFileSync(file, "utf8").trim().split("\n");
				expect(lines.map((line) => JSON.parse(line).clientId)).toEqual(["pi", "pi-recast"]);
			});

			// Virtual routing re-dispatches to the physical model and must keep the request label.
			modelRegistry.registerVirtualModel({
				provider: "router",
				id: "auto",
				name: "Auto",
				route: () => ({ model: model!, thinkingLevel: "off" }),
			});
			await modelRuntime.refresh({ allowNetwork: false });
			const virtual = modelRuntime.getModel("router", "auto")!;
			await modelRegistry.completeSimple(virtual, { messages: [] }, { fetch, clientId: "pi-recast-routed" });
			await vi.waitFor(() => {
				const last = JSON.parse(readFileSync(file, "utf8").trim().split("\n").at(-1)!);
				expect(last).toMatchObject({ clientId: "pi-recast-routed", provider: "cloudflare-ai-gateway" });
			});

			// Image generation is accounted like chat, with the same labelling.
			const imageModel: ImageModel<"image-test"> = {
				type: "image",
				id: "painter",
				name: "Painter",
				api: "image-test",
				provider: "image-test",
				baseUrl: "https://example.test",
				input: ["text"],
				output: ["image"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			};
			const usage = { input: 3, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 7 };
			const received: unknown[] = [];
			modelRegistry.registerProvider(
				createProvider({
					id: "image-test",
					models: [imageModel],
					auth: { apiKey: { name: "Test", resolve: async () => ({ auth: {} }) } },
					images: {
						"image-test": {
							generateImages: async (requested, _context, options) => {
								received.push(options);
								return {
									api: requested.api,
									provider: requested.provider,
									model: requested.id,
									output: [],
									usage: { ...usage, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
									stopReason: "stop",
									timestamp: 1,
								};
							},
						},
					},
				}),
			);
			const images = await modelRegistry.generateImages(imageModel, { input: [] }, { clientId: "pi-recast" });
			expect(images.stopReason, images.errorMessage).toBe("stop");
			// The runtime strips the Models-only label before provider dispatch.
			expect(received).toHaveLength(1);
			expect(received[0]).not.toHaveProperty("clientId");
			await vi.waitFor(() => {
				const last = JSON.parse(readFileSync(file, "utf8").trim().split("\n").at(-1)!);
				expect(last).toMatchObject({ clientId: "pi-recast", model: "painter", usage: { input: 3, output: 4 } });
			});
		} finally {
			vi.unstubAllEnvs();
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("materializes the Cloudflare endpoint through ModelRuntime streaming", async () => {
		const { modelRuntime } = await createCloudflareRuntime();
		const model = modelRuntime.getModel("cloudflare-ai-gateway", "workers-ai/@cf/zai-org/glm-5.3");
		expect(model).toBeDefined();

		resetApiProviders();
		const { fetch, requests } = createCapturingFetch();
		const result = await modelRuntime.completeSimple(model!, { messages: [] }, { fetch });

		expect(result.stopReason).toBe("stop");
		expect(requests).toHaveLength(1);
		expect(requests[0].url).toBe(CLOUDFLARE_COMPAT_URL);
		expect(requests[0].headers.get("cf-aig-authorization")).toBe("Bearer test-token");
	});

	it("materializes the Cloudflare endpoint after extension-style auth resolution", async () => {
		const { modelRegistry } = await createCloudflareRuntime();
		const model = modelRegistry.find("cloudflare-ai-gateway", "workers-ai/@cf/zai-org/glm-5.3");
		expect(model).toBeDefined();

		resetApiProviders();
		const auth = await modelRegistry.getApiKeyAndHeaders(model!);
		expect(auth.ok).toBe(true);
		if (!auth.ok) throw new Error(auth.error);
		expect(auth.headers).toMatchObject({
			"cf-aig-authorization": "Bearer test-token",
			Authorization: null,
			"x-api-key": null,
		});

		const { fetch, requests } = createCapturingFetch();
		const result = await complete(model!, { messages: [] }, { ...auth, fetch });

		expect(result.stopReason).toBe("stop");
		expect(requests).toHaveLength(1);
		expect(requests[0].url).toBe(CLOUDFLARE_COMPAT_URL);
		expect(requests[0].headers.get("cf-aig-authorization")).toBe("Bearer test-token");
		expect(requests[0].headers.has("authorization")).toBe(false);
		expect(requests[0].headers.has("x-api-key")).toBe(false);
	});
});
