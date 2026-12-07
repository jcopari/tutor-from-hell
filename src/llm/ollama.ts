import {
	chatJsonWithRepair,
	type ChatMessage,
	type ChatOptions,
	type LlmHealthResult,
	type LlmProvider,
} from "./provider.ts";

export interface OllamaProviderConfig {
	host?: string;
	model?: string;
	timeoutMs?: number;
	think?: boolean;
}

function parseOptionalBooleanEnv(raw: string | undefined): boolean | undefined {
	if (!raw) return undefined;
	const lower = raw.trim().toLowerCase();
	if (lower === "1" || lower === "true" || lower === "yes") return true;
	if (lower === "0" || lower === "false" || lower === "no") return false;
	return undefined;
}

interface OllamaChatResponse {
	message?: { content?: string };
	error?: string;
}

interface OllamaTagsResponse {
	models?: Array<{ name?: string; model?: string }>;
}

export class OllamaProvider implements LlmProvider {
	readonly name = "ollama";
	readonly host: string;
	readonly model: string;
	readonly defaultTimeoutMs: number;
	readonly think: boolean | undefined;

	constructor(config: OllamaProviderConfig = {}) {
		const rawHost = config.host || process.env.OLLAMA_HOST || "http://127.0.0.1:11434";
		this.host = rawHost.replace(/\/+$/, "");
		this.model = config.model || process.env.OLLAMA_MODEL || "qwen2.5:14b";
		this.defaultTimeoutMs = config.timeoutMs ?? 120_000;
		if (typeof config.think === "boolean") {
			this.think = config.think;
		} else if (parseOptionalBooleanEnv(process.env.TFH_NO_THINK) === true) {
			this.think = false;
		} else {
			this.think = parseOptionalBooleanEnv(process.env.OLLAMA_THINK);
		}
	}

	async chat(messages: ReadonlyArray<ChatMessage>, opts: ChatOptions = {}): Promise<string> {
		const controller = new AbortController();
		const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;
		const timer = setTimeout(() => controller.abort(), timeoutMs);

		try {
			const body: Record<string, unknown> = {
				model: this.model,
				messages: messages.map((m) => ({ role: m.role, content: m.content })),
				stream: false,
				options: {
					temperature: opts.temperature ?? 0.2,
				},
			};
			if (opts.jsonMode) {
				body.format = "json";
			}
			const effectiveThink = opts.think ?? this.think;
			if (typeof effectiveThink === "boolean") {
				body.think = effectiveThink;
			}

			const response = await fetch(`${this.host}/api/chat`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
				signal: controller.signal,
			});

			if (!response.ok) {
				const text = await response.text().catch(() => "");
				throw new Error(
					`Ollama HTTP ${response.status} from ${this.host}/api/chat (model=${this.model}): ${text.slice(0, 300)}`,
				);
			}

			const data = (await response.json()) as OllamaChatResponse;
			if (data.error) {
				throw new Error(`Ollama error: ${data.error}`);
			}
			const content = data.message?.content;
			if (typeof content !== "string") {
				throw new Error("Ollama returned empty message content.");
			}
			return content;
		} catch (err) {
			if (err instanceof Error && err.name === "AbortError") {
				throw new Error(`Ollama request timed out after ${timeoutMs}ms (${this.host}).`);
			}
			if (err instanceof TypeError || (err instanceof Error && /fetch failed|ECONNREFUSED/i.test(err.message))) {
				throw new Error(
					`Could not reach Ollama at ${this.host}. Start it with \`ollama serve\` or set OLLAMA_HOST.`,
				);
			}
			throw err;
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
			const response = await fetch(`${this.host}/api/tags`, { signal: controller.signal });
			if (!response.ok) {
				throw new Error(`Ollama HTTP ${response.status} from ${this.host}/api/tags`);
			}
			const data = (await response.json()) as OllamaTagsResponse;
			return (data.models ?? [])
				.map((m) => m.name || m.model || "")
				.filter((name) => name.length > 0);
		} catch (err) {
			if (err instanceof TypeError || (err instanceof Error && /fetch failed|ECONNREFUSED/i.test(err.message))) {
				throw new Error(
					`Could not reach Ollama at ${this.host}. Start it with \`ollama serve\` or set OLLAMA_HOST.`,
				);
			}
			throw err;
		} finally {
			clearTimeout(timer);
		}
	}

	async healthCheck(): Promise<LlmHealthResult> {
		try {
			const models = await this.listModels();
			const hasSelected = models.includes(this.model);
			return {
				ok: true,
				provider: this.name,
				model: this.model,
				endpoint: this.host,
				availableModels: models,
				...(hasSelected
					? {}
					: {
							error: `Ollama is reachable, but model '${this.model}' was not found in /api/tags. Pull it with \`ollama pull ${this.model}\` or pass --model.`,
						}),
			};
		} catch (err) {
			return {
				ok: false,
				provider: this.name,
				model: this.model,
				endpoint: this.host,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	}
}
