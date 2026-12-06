import {
	chatJsonWithRepair,
	type ChatMessage,
	type ChatOptions,
	type LlmHealthResult,
	type LlmProvider,
} from "./provider.ts";

export interface OpenAiCompatibleConfig {
	baseUrl?: string;
	apiKey?: string;
	model?: string;
	timeoutMs?: number;
}

interface OpenAiChatResponse {
	choices?: Array<{ message?: { content?: string | null } }>;
	error?: { message?: string };
}

interface OpenAiModelsResponse {
	data?: Array<{ id?: string }>;
}

export class OpenAiCompatibleProvider implements LlmProvider {
	readonly name = "openai-compat";
	readonly baseUrl: string;
	readonly apiKey: string | undefined;
	readonly model: string;
	readonly defaultTimeoutMs: number;

	constructor(config: OpenAiCompatibleConfig = {}) {
		const rawBase = config.baseUrl || process.env.TFH_API_BASE || "https://api.openai.com/v1";
		this.baseUrl = rawBase.replace(/\/+$/, "");
		this.apiKey = config.apiKey ?? (process.env.TFH_API_KEY || undefined);
		this.model = config.model || process.env.TFH_MODEL || "gpt-4o-mini";
		this.defaultTimeoutMs = config.timeoutMs ?? 120_000;
	}

	private headers(): Record<string, string> {
		const out: Record<string, string> = { "content-type": "application/json" };
		if (this.apiKey) {
			out.authorization = `Bearer ${this.apiKey}`;
		}
		return out;
	}

	async chat(messages: ReadonlyArray<ChatMessage>, opts: ChatOptions = {}): Promise<string> {
		const controller = new AbortController();
		const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;
		const timer = setTimeout(() => controller.abort(), timeoutMs);

		try {
			const body: Record<string, unknown> = {
				model: this.model,
				messages: messages.map((m) => ({ role: m.role, content: m.content })),
				temperature: opts.temperature ?? 0.2,
			};
			if (opts.jsonMode) {
				body.response_format = { type: "json_object" };
			}

			const response = await fetch(`${this.baseUrl}/chat/completions`, {
				method: "POST",
				headers: this.headers(),
				body: JSON.stringify(body),
				signal: controller.signal,
			});

			if (!response.ok) {
				const text = await response.text().catch(() => "");
				throw new Error(
					`OpenAI-compatible HTTP ${response.status} from ${this.baseUrl}/chat/completions: ${text.slice(0, 300)}`,
				);
			}

			const data = (await response.json()) as OpenAiChatResponse;
			if (data.error?.message) {
				throw new Error(`API error: ${data.error.message}`);
			}
			const content = data.choices?.[0]?.message?.content;
			if (typeof content !== "string") {
				throw new Error("OpenAI-compatible endpoint returned empty message content.");
			}
			return content;
		} finally {
			clearTimeout(timer);
		}
	}

	async chatJson<T>(messages: ReadonlyArray<ChatMessage>, opts?: ChatOptions): Promise<T> {
		return chatJsonWithRepair<T>(this, messages, opts);
	}

	async listModels(): Promise<string[]> {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 5000);
		try {
			const response = await fetch(`${this.baseUrl}/models`, {
				headers: this.headers(),
				signal: controller.signal,
			});
			if (!response.ok) {
				throw new Error(`HTTP ${response.status} from ${this.baseUrl}/models`);
			}
			const data = (await response.json()) as OpenAiModelsResponse;
			return (data.data ?? [])
				.map((m) => m.id || "")
				.filter((id) => id.length > 0);
		} finally {
			clearTimeout(timer);
		}
	}

	async healthCheck(): Promise<LlmHealthResult> {
		try {
			const models = await this.listModels();
			return {
				ok: true,
				provider: this.name,
				model: this.model,
				endpoint: this.baseUrl,
				availableModels: models,
			};
		} catch (err) {
			return {
				ok: false,
				provider: this.name,
				model: this.model,
				endpoint: this.baseUrl,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	}
}
