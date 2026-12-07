export type ChatRole = "system" | "user" | "assistant";

export interface ChatMessage {
	role: ChatRole;
	content: string;
}

export interface ChatOptions {
	temperature?: number;
	jsonMode?: boolean;
	timeoutMs?: number;
	think?: boolean;
	validateJson?: (parsed: unknown) => string | null;
}

export interface LlmHealthResult {
	ok: boolean;
	provider: string;
	model: string;
	endpoint?: string;
	availableModels?: string[];
	error?: string;
}

export interface LlmProvider {
	readonly name: string;
	readonly model: string;
	chat(messages: ReadonlyArray<ChatMessage>, opts?: ChatOptions): Promise<string>;
	chatJson<T>(messages: ReadonlyArray<ChatMessage>, opts?: ChatOptions): Promise<T>;
	listModels(): Promise<string[]>;
	healthCheck(): Promise<LlmHealthResult>;
}

/**
 * Extract JSON object/array from raw model text, stripping markdown fences if present.
 */
export function extractJsonString(raw: string): string {
	const trimmed = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
	const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
	if (fenced?.[1]) {
		return fenced[1].trim();
	}
	const firstBrace = trimmed.indexOf("{");
	const firstBracket = trimmed.indexOf("[");
	let start = -1;
	if (firstBrace >= 0 && firstBracket >= 0) {
		start = Math.min(firstBrace, firstBracket);
	} else {
		start = Math.max(firstBrace, firstBracket);
	}
	if (start > 0) {
		return trimmed.slice(start);
	}
	return trimmed;
}

function parseAndValidate<T>(raw: string, validateJson?: (parsed: unknown) => string | null): T {
	const parsed = JSON.parse(extractJsonString(raw)) as unknown;
	if (validateJson) {
		const schemaErr = validateJson(parsed);
		if (schemaErr) {
			throw new Error(`JSON schema mismatch: ${schemaErr}`);
		}
	}
	return parsed as T;
}

/**
 * Execute chat() expecting JSON and perform one automatic repair turn if parsing or schema validation fails.
 */
export async function chatJsonWithRepair<T>(
	provider: LlmProvider,
	messages: ReadonlyArray<ChatMessage>,
	opts?: ChatOptions,
): Promise<T> {
	const firstRaw = await provider.chat(messages, { ...opts, jsonMode: true });
	try {
		return parseAndValidate<T>(firstRaw, opts?.validateJson);
	} catch (firstErr) {
		const repairPrompt: ChatMessage[] = [
			...messages,
			{ role: "assistant", content: firstRaw },
			{
				role: "user",
				content:
					`Your previous response did not match the required JSON schema (${firstErr instanceof Error ? firstErr.message : String(firstErr)}). ` +
					"Return ONLY valid JSON matching the exact requested schema keys, with no extra prose or markdown.",
			},
		];
		const repairedRaw = await provider.chat(repairPrompt, {
			...opts,
			jsonMode: true,
			temperature: 0,
		});
		return parseAndValidate<T>(repairedRaw, opts?.validateJson);
	}
}
