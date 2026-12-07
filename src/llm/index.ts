import { OllamaProvider } from "./ollama.ts";
import { OpenAiCompatibleProvider } from "./openai-compat.ts";
import type { LlmProvider } from "./provider.ts";

export * from "./provider.ts";
export * from "./ollama.ts";
export * from "./openai-compat.ts";
export * from "./fake.ts";

export interface ProviderFactoryOverrides {
	provider?: string;
	model?: string;
	host?: string;
	apiBase?: string;
	apiKey?: string;
	think?: boolean;
}

export function createProviderFromEnv(overrides: ProviderFactoryOverrides = {}): LlmProvider {
	const providerName =
		overrides.provider ||
		process.env.TFH_PROVIDER ||
		(overrides.apiBase || process.env.TFH_API_BASE ? "openai-compat" : "ollama");

	if (providerName === "openai-compat" || providerName === "openai") {
		return new OpenAiCompatibleProvider({
			baseUrl: overrides.apiBase,
			apiKey: overrides.apiKey,
			model: overrides.model,
		});
	}

	return new OllamaProvider({
		host: overrides.host,
		model: overrides.model,
		think: overrides.think,
	});
}
