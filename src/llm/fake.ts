import {
	chatJsonWithRepair,
	type ChatMessage,
	type ChatOptions,
	type LlmHealthResult,
	type LlmProvider,
} from "./provider.ts";

export type FakeChatHandler = (
	messages: ReadonlyArray<ChatMessage>,
	opts?: ChatOptions,
) => string | Promise<string>;

export class FakeLlmProvider implements LlmProvider {
	readonly name = "fake";
	readonly model: string;
	private readonly queue: string[] = [];
	private readonly handler?: FakeChatHandler;
	readonly calls: Array<{ messages: ReadonlyArray<ChatMessage>; opts?: ChatOptions }> = [];

	constructor(options: { model?: string; responses?: string[]; handler?: FakeChatHandler } = {}) {
		this.model = options.model ?? "fake-local-model";
		if (options.responses) {
			this.queue.push(...options.responses);
		}
		this.handler = options.handler;
	}

	enqueue(response: string): void {
		this.queue.push(response);
	}

	async chat(messages: ReadonlyArray<ChatMessage>, opts?: ChatOptions): Promise<string> {
		this.calls.push({ messages, opts });
		if (this.queue.length > 0) {
			return this.queue.shift()!;
		}
		if (this.handler) {
			return this.handler(messages, opts);
		}
		throw new Error("FakeLlmProvider has no queued responses or handler.");
	}

	async chatJson<T>(messages: ReadonlyArray<ChatMessage>, opts?: ChatOptions): Promise<T> {
		return chatJsonWithRepair<T>(this, messages, opts);
	}

	async listModels(): Promise<string[]> {
		return [this.model];
	}

	async healthCheck(): Promise<LlmHealthResult> {
		return {
			ok: true,
			provider: this.name,
			model: this.model,
			availableModels: [this.model],
		};
	}
}
