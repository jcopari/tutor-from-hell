import assert from "node:assert/strict";
import test from "node:test";
import {
	chatJsonWithRepair,
	createProviderFromEnv,
	extractJsonString,
	FakeLlmProvider,
	OllamaProvider,
	OpenAiCompatibleProvider,
} from "../src/llm/index.ts";

function makeJsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

test("extractJsonString handles raw JSON, markdown fences, prose prefixes, and <think> blocks", () => {
	assert.equal(extractJsonString('{"ok":true}'), '{"ok":true}');
	assert.equal(extractJsonString('[1, 2, 3]'), "[1, 2, 3]");
	assert.equal(extractJsonString('```json\n{"a": 1}\n```'), '{"a": 1}');
	assert.equal(extractJsonString('```\n{"b": 2}\n```'), '{"b": 2}');
	assert.equal(extractJsonString('Here is the JSON:\n{"c": 3}'), '{"c": 3}');
	assert.equal(extractJsonString("Result array: [10, 20]"), "[10, 20]");
	assert.equal(
		extractJsonString('<think>reasoning with {braces} and [brackets]</think>\n{"ok":true}'),
		'{"ok":true}',
	);
	assert.equal(
		extractJsonString('<think>step 1</think>\n```json\n{"a":1}\n```'),
		'{"a":1}',
	);
});

test("chatJsonWithRepair succeeds on valid JSON, repairs malformed JSON once, and fails if repair also fails", async () => {
	const validFake = new FakeLlmProvider({ responses: ['{"x": 42}'] });
	const r1 = await chatJsonWithRepair<{ x: number }>(validFake, [{ role: "user", content: "hi" }]);
	assert.deepEqual(r1, { x: 42 });
	assert.equal(validFake.calls.length, 1);

	const repairFake = new FakeLlmProvider({
		responses: ["{not valid json", '{"x": 99}'],
	});
	const r2 = await chatJsonWithRepair<{ x: number }>(repairFake, [{ role: "user", content: "hi" }]);
	assert.deepEqual(r2, { x: 99 });
	assert.equal(repairFake.calls.length, 2);
	assert.equal(repairFake.calls[1]!.opts?.temperature, 0);
	assert.equal(repairFake.calls[1]!.messages[1]!.role, "assistant");
	assert.equal(repairFake.calls[1]!.messages[1]!.content, "{not valid json");

	const brokenFake = new FakeLlmProvider({
		responses: ["bad1", "still bad"],
	});
	await assert.rejects(
		() => chatJsonWithRepair(brokenFake, [{ role: "user", content: "hi" }]),
		SyntaxError,
	);

	// Schema mismatch (valid JSON, wrong shape) triggers automatic repair when validateJson is supplied
	const wrongSchemaFake = new FakeLlmProvider({
		responses: ['{"id": "top_1", "title": "Misaligned"}', '{"links": [{"a": 1}]}'],
	});
	const repaired = await chatJsonWithRepair<{ links: Array<{ a: number }> }>(
		wrongSchemaFake,
		[{ role: "user", content: "link" }],
		{
			validateJson: (parsed) =>
				typeof parsed === "object" &&
				parsed !== null &&
				Array.isArray((parsed as { links?: unknown }).links)
					? null
					: "Expected JSON object with 'links' array.",
		},
	);
	assert.deepEqual(repaired, { links: [{ a: 1 }] });
	assert.equal(wrongSchemaFake.calls.length, 2);
	assert.match(wrongSchemaFake.calls[1]!.messages[2]!.content, /links/);

	const persistentWrongSchema = new FakeLlmProvider({
		responses: ['{"id": "1"}', '{"still_wrong": true}'],
	});
	await assert.rejects(
		() =>
			chatJsonWithRepair(
				persistentWrongSchema,
				[{ role: "user", content: "link" }],
				{ validateJson: () => "Missing links array." },
			),
		/Missing links array/,
	);
});

test("OllamaProvider chat, listModels, healthCheck, and error handling with mocked fetch", async () => {
	const origFetch = globalThis.fetch;
	try {
		const calls: Array<{ url: string; init?: RequestInit }> = [];
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			calls.push({ url, init });
			if (url.endsWith("/api/chat")) {
				return makeJsonResponse({ message: { content: '{"answer": "ok"}' } });
			}
			if (url.endsWith("/api/tags")) {
				return makeJsonResponse({
					models: [{ name: "qwen2.5:14b" }, { model: "llama3.2:3b" }],
				});
			}
			return makeJsonResponse({}, 404);
		}) as typeof fetch;

		const provider = new OllamaProvider({ host: "http://127.0.0.1:11434/", model: "qwen2.5:14b" });
		const chatOut = await provider.chatJson<{ answer: string }>([{ role: "user", content: "ping" }]);
		assert.deepEqual(chatOut, { answer: "ok" });
		assert.equal(calls[0]!.url, "http://127.0.0.1:11434/api/chat");
		const sentBody = JSON.parse(String(calls[0]!.init?.body)) as {
			stream: boolean;
			format?: string;
			model: string;
		};
		assert.equal(sentBody.stream, false);
		assert.equal(sentBody.format, "json");
		assert.equal(sentBody.model, "qwen2.5:14b");

		const models = await provider.listModels();
		assert.deepEqual(models, ["qwen2.5:14b", "llama3.2:3b"]);

		const healthOk = await provider.healthCheck();
		assert.equal(healthOk.ok, true);
		assert.equal(healthOk.error, undefined);

		const missingModelProvider = new OllamaProvider({ model: "deepseek-r1:70b" });
		const healthMissing = await missingModelProvider.healthCheck();
		assert.equal(healthMissing.ok, true);
		assert.match(healthMissing.error ?? "", /ollama pull deepseek-r1:70b/);

		// HTTP 500
		globalThis.fetch = (async () => new Response("server boom", { status: 500 })) as typeof fetch;
		await assert.rejects(() => provider.chat([{ role: "user", content: "hi" }]), /Ollama HTTP 500/);
		await assert.rejects(() => provider.listModels(), /Ollama HTTP 500/);

		// Ollama error payload and empty content
		globalThis.fetch = (async () => makeJsonResponse({ error: "model not found" })) as typeof fetch;
		await assert.rejects(() => provider.chat([{ role: "user", content: "hi" }]), /Ollama error: model not found/);

		globalThis.fetch = (async () => makeJsonResponse({ message: {} })) as typeof fetch;
		await assert.rejects(() => provider.chat([{ role: "user", content: "hi" }]), /empty message content/);

		// Network refusal
		globalThis.fetch = (async () => {
			throw new TypeError("fetch failed");
		}) as typeof fetch;
		await assert.rejects(() => provider.chat([{ role: "user", content: "hi" }]), /ollama serve/);
		const healthDown = await provider.healthCheck();
		assert.equal(healthDown.ok, false);
		assert.match(healthDown.error ?? "", /ollama serve/);

		// Abort timeout
		globalThis.fetch = (async () => {
			const err = new Error("Aborted");
			err.name = "AbortError";
			throw err;
		}) as typeof fetch;
		await assert.rejects(
			() => provider.chat([{ role: "user", content: "hi" }], { timeoutMs: 25 }),
			/timed out after 25ms/,
		);
	} finally {
		globalThis.fetch = origFetch;
	}
});

test("OpenAiCompatibleProvider chat, auth headers, listModels, and healthCheck with mocked fetch", async () => {
	const origFetch = globalThis.fetch;
	try {
		const captured: Array<{ url: string; headers: Record<string, string>; body?: string }> = [];
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			const headers = (init?.headers ?? {}) as Record<string, string>;
			captured.push({
				url,
				headers,
				body: init?.body ? String(init.body) : undefined,
			});
			if (url.endsWith("/chat/completions")) {
				return makeJsonResponse({
					choices: [{ message: { content: '{"score": 1}' } }],
				});
			}
			if (url.endsWith("/models")) {
				return makeJsonResponse({ data: [{ id: "gpt-4o-mini" }, { id: "local-llm" }] });
			}
			return makeJsonResponse({}, 404);
		}) as typeof fetch;

		const keyed = new OpenAiCompatibleProvider({
			baseUrl: "https://api.example.com/v1/",
			apiKey: "secret-key",
			model: "gpt-4o-mini",
		});
		const out = await keyed.chatJson<{ score: number }>([{ role: "user", content: "test" }]);
		assert.deepEqual(out, { score: 1 });
		assert.equal(captured[0]!.url, "https://api.example.com/v1/chat/completions");
		assert.equal(captured[0]!.headers.authorization, "Bearer secret-key");
		assert.deepEqual(JSON.parse(captured[0]!.body!).response_format, { type: "json_object" });

		// Keyless endpoint omits authorization header
		const keyless = new OpenAiCompatibleProvider({
			baseUrl: "http://127.0.0.1:1234/v1",
			apiKey: "",
			model: "local-llm",
		});
		await keyless.chat([{ role: "user", content: "hello" }]);
		assert.equal(captured[1]!.headers.authorization, undefined);

		const models = await keyed.listModels();
		assert.deepEqual(models, ["gpt-4o-mini", "local-llm"]);
		const healthOk = await keyed.healthCheck();
		assert.equal(healthOk.ok, true);

		// Error cases
		globalThis.fetch = (async () => new Response("unauthorized", { status: 401 })) as typeof fetch;
		await assert.rejects(() => keyed.chat([{ role: "user", content: "hi" }]), /HTTP 401/);
		const healthFail = await keyed.healthCheck();
		assert.equal(healthFail.ok, false);
		assert.match(healthFail.error ?? "", /HTTP 401/);

		globalThis.fetch = (async () => makeJsonResponse({ error: { message: "bad quota" } })) as typeof fetch;
		await assert.rejects(() => keyed.chat([{ role: "user", content: "hi" }]), /API error: bad quota/);

		globalThis.fetch = (async () => makeJsonResponse({ choices: [{ message: { content: null } }] })) as typeof fetch;
		await assert.rejects(() => keyed.chat([{ role: "user", content: "hi" }]), /empty message content/);
	} finally {
		globalThis.fetch = origFetch;
	}
});

test("createProviderFromEnv and FakeLlmProvider contract", async () => {
	const defaultProv = createProviderFromEnv({});
	assert.equal(defaultProv.name, "ollama");

	const compatProv = createProviderFromEnv({
		provider: "openai-compat",
		apiBase: "http://127.0.0.1:8080/v1",
		model: "qwen2.5",
	});
	assert.equal(compatProv.name, "openai-compat");
	assert.equal(compatProv.model, "qwen2.5");

	const fake = new FakeLlmProvider({ model: "fake-m" });
	fake.enqueue("one");
	assert.equal(await fake.chat([{ role: "user", content: "1" }]), "one");
	assert.deepEqual(await fake.listModels(), ["fake-m"]);
	assert.equal((await fake.healthCheck()).ok, true);
	await assert.rejects(() => fake.chat([{ role: "user", content: "2" }]), /no queued responses/);
});

test("OllamaProvider think control via config, per-call override, createProviderFromEnv, and env vars", async () => {
	const origFetch = globalThis.fetch;
	const origTfhNoThink = process.env.TFH_NO_THINK;
	const origOllamaThink = process.env.OLLAMA_THINK;
	try {
		const bodies: Array<Record<string, unknown>> = [];
		globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			if (init?.body) {
				bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
			}
			return makeJsonResponse({ message: { content: "ok" } });
		}) as typeof fetch;

		delete process.env.TFH_NO_THINK;
		delete process.env.OLLAMA_THINK;

		const defaultProv = new OllamaProvider({ model: "qwen3:14b" });
		assert.equal(defaultProv.think, undefined);
		await defaultProv.chat([{ role: "user", content: "hi" }]);
		assert.equal("think" in bodies[0]!, false);

		await defaultProv.chat([{ role: "user", content: "hi" }], { think: false });
		assert.equal(bodies[1]!.think, false);

		const noThinkProv = new OllamaProvider({ model: "qwen3:14b", think: false });
		assert.equal(noThinkProv.think, false);
		await noThinkProv.chat([{ role: "user", content: "hi" }]);
		assert.equal(bodies[2]!.think, false);

		await noThinkProv.chat([{ role: "user", content: "hi" }], { think: true });
		assert.equal(bodies[3]!.think, true);

		const factoryProv = createProviderFromEnv({ model: "qwen3:14b", think: false }) as OllamaProvider;
		assert.equal(factoryProv.think, false);

		process.env.TFH_NO_THINK = "1";
		const envNoThink = new OllamaProvider();
		assert.equal(envNoThink.think, false);
		delete process.env.TFH_NO_THINK;

		process.env.OLLAMA_THINK = "false";
		const envOllamaFalse = new OllamaProvider();
		assert.equal(envOllamaFalse.think, false);

		process.env.OLLAMA_THINK = "true";
		const envOllamaTrue = new OllamaProvider();
		assert.equal(envOllamaTrue.think, true);
	} finally {
		globalThis.fetch = origFetch;
		if (origTfhNoThink === undefined) delete process.env.TFH_NO_THINK;
		else process.env.TFH_NO_THINK = origTfhNoThink;
		if (origOllamaThink === undefined) delete process.env.OLLAMA_THINK;
		else process.env.OLLAMA_THINK = origOllamaThink;
	}
});
