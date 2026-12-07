import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { TutorStore } from "../src/store/sqlite.ts";

test("MCP stdio server responds to initialize, ping, tools/list, all tool calls, and error paths", async () => {
	const tmpDir = mkdtempSync(path.join(os.tmpdir(), "tfh-mcp-"));
	const dbPath = path.join(tmpDir, "mcp-test.db");

	const store = new TutorStore(dbPath);
	store.upsertDocumentBundle({
		schema_version: 1,
		document: {
			id: "doc_ostep",
			title: "OSTEP",
			file_path: "/tmp/ostep.md",
			checksum: "ostep",
			domain_area: "operating_systems",
			total_pages: 10,
			extracted_at: "2026-12-06T12:00:00Z",
			warnings: [],
		},
		toc: [],
		chunks: [],
	});
	store.upsertDocumentBundle({
		schema_version: 1,
		document: {
			id: "doc_csapp",
			title: "CSAPP",
			file_path: "/tmp/csapp.md",
			checksum: "csapp",
			domain_area: "computer_architecture",
			total_pages: 10,
			extracted_at: "2026-12-06T12:00:00Z",
			warnings: [],
		},
		toc: [],
		chunks: [],
	});
	const topic = store.upsertTopic({
		id: "top_ostep_paging",
		title: "Paging & Multi-level Page Tables",
		summary: "Split linear page table into hierarchical tree to save memory.",
		document_id: "doc_ostep",
	});
	store.addTopicDomain(topic.id, "operating_systems", 1.0);
	const csappTopic = store.upsertTopic({
		id: "top_csapp_paging",
		title: "Core i7 Page Tables",
		summary: "4-level x86-64 page table hardware walk.",
		document_id: "doc_csapp",
	});
	store.addTopicDomain(csappTopic.id, "computer_architecture", 1.0);
	const crossRel = store.addRelation({
		source_topic_id: topic.id,
		target_topic_id: csappTopic.id,
		relation_type: "deepens",
		status: "suggested",
		rationale: "CSAPP details hardware PTE format for OSTEP paging",
	});
	const overdueTopic = store.upsertTopic({
		id: "top_ostep_lde",
		title: "Limited Direct Execution",
		summary: "User/kernel mode transitions via trap table.",
		document_id: "doc_ostep",
	});
	store.addTopicDomain(overdueTopic.id, "operating_systems", 1.0);
	store.addRelation({
		source_topic_id: overdueTopic.id,
		target_topic_id: topic.id,
		relation_type: "prerequisite_of",
		status: "approved",
	});
	store.recordAttempt({
		topic_id: overdueTopic.id,
		mode_id: "active_recall",
		timestamp: new Date(Date.now() - 10 * 86_400_000).toISOString(),
		duration_ms: 8000,
		self_rating: 4,
	});
	store.close();

	const serverPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/mcp/server.ts");
	const child = spawn(process.execPath, [serverPath], {
		env: { ...process.env, TFH_DB_PATH: dbPath },
		stdio: ["pipe", "pipe", "pipe"],
	});

	const rl = createInterface({ input: child.stdout });
	const pending = new Map<number | null, (msg: Record<string, unknown>) => void>();

	rl.on("line", (line) => {
		const trimmed = line.trim();
		if (!trimmed) return;
		const parsed = JSON.parse(trimmed) as Record<string, unknown>;
		const id = (parsed.id ?? null) as number | null;
		if (pending.has(id)) {
			const resolve = pending.get(id)!;
			pending.delete(id);
			resolve(parsed);
		}
	});

	const rpc = (id: number, method: string, params?: Record<string, unknown>) =>
		new Promise<Record<string, unknown>>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`RPC timeout for ${method}`)), 5000);
			pending.set(id, (msg) => {
				clearTimeout(timer);
				resolve(msg);
			});
			child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
		});

	const rawLine = (line: string) =>
		new Promise<Record<string, unknown>>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("RPC timeout for raw line")), 5000);
			pending.set(null, (msg) => {
				clearTimeout(timer);
				resolve(msg);
			});
			child.stdin.write(line + "\n");
		});

	try {
		const initRes = await rpc(1, "initialize", {
			protocolVersion: "2024-11-05",
			capabilities: {},
			clientInfo: { name: "test-client", version: "1.0.0" },
		});
		assert.equal((initRes.result as { serverInfo: { name: string } }).serverInfo.name, "tutor-from-hell");

		child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

		const pingRes = await rpc(2, "ping");
		assert.deepEqual(pingRes.result, {});

		const listRes = await rpc(3, "tools/list");
		const tools = (listRes.result as { tools: Array<{ name: string }> }).tools;
		assert.equal(tools.length, 10);
		assert.ok(tools.some((t) => t.name === "tfh_get_due_reviews"));
		assert.ok(tools.some((t) => t.name === "tfh_list_pending_links"));
		assert.ok(tools.some((t) => t.name === "tfh_review_link"));
		assert.ok(tools.some((t) => t.name === "tfh_get_probe_plan"));

		const radarRes = await rpc(4, "tools/call", { name: "tfh_get_radar", arguments: {} });
		const radarParsed = JSON.parse(
			(radarRes.result as { content: Array<{ text: string }> }).content[0]!.text,
		) as { radar: unknown[]; total_topics: number };
		assert.ok(radarParsed.radar.length >= 6);
		assert.equal(radarParsed.total_topics, 3);

		const listTopicsRes = await rpc(5, "tools/call", {
			name: "tfh_list_topics",
			arguments: { domain_area: "operating_systems" },
		});
		const topicsList = JSON.parse(
			(listTopicsRes.result as { content: Array<{ text: string }> }).content[0]!.text,
		) as Array<{ id: string }>;
		assert.equal(topicsList.length, 2);
		assert.ok(topicsList.some((t) => t.id === "top_ostep_paging"));

		const ctxRes = await rpc(6, "tools/call", {
			name: "tfh_get_topic_context",
			arguments: { topic_id: "top_ostep_lde" },
		});
		const ctxParsed = JSON.parse(
			(ctxRes.result as { content: Array<{ text: string }> }).content[0]!.text,
		) as {
			topic: { id: string };
			domains: Array<{ domain_area: string }>;
			fsrs: { is_due: boolean } | null;
			recommended_mode: string;
			recommended_mode_reason: string;
		};
		assert.equal(ctxParsed.topic.id, "top_ostep_lde");
		assert.equal(ctxParsed.domains[0]!.domain_area, "operating_systems");
		assert.equal(ctxParsed.fsrs?.is_due, true);
		assert.ok(
			["active_recall", "self_explanation", "interleaving", "practical_transfer"].includes(
				ctxParsed.recommended_mode,
			),
		);
		assert.ok(ctxParsed.recommended_mode_reason.length > 0);

		const dueRes = await rpc(13, "tools/call", {
			name: "tfh_get_due_reviews",
			arguments: { domain_area: "operating_systems" },
		});
		const dueParsed = JSON.parse(
			(dueRes.result as { content: Array<{ text: string }> }).content[0]!.text,
		) as {
			due_count: number;
			due_reviews: Array<{
				topic_id: string;
				fsrs: { is_due: boolean };
				previews: Record<string, string>;
			}>;
		};
		assert.equal(dueParsed.due_count, 1);
		assert.equal(dueParsed.due_reviews[0]!.topic_id, "top_ostep_lde");
		assert.equal(dueParsed.due_reviews[0]!.fsrs.is_due, true);
		assert.ok(typeof dueParsed.due_reviews[0]!.previews["3"] === "string");

		const roadmapRes = await rpc(7, "tools/call", {
			name: "tfh_get_roadmap",
			arguments: { limit: 3 },
		});
		const roadmapParsed = JSON.parse(
			(roadmapRes.result as { content: Array<{ text: string }> }).content[0]!.text,
		) as { recommendations: Array<{ topic: { id: string } }> };
		assert.equal(roadmapParsed.recommendations[0]!.topic.id, "top_ostep_lde");

		const recordRes = await rpc(8, "tools/call", {
			name: "tfh_record_attempt",
			arguments: {
				topic_id: "top_ostep_paging",
				mode_id: "practical_transfer",
				duration_ms: 9500,
				confidence_pre: 4,
				self_rating: 3,
				ai_outcome: "partial",
				ai_score: 0.7,
				missing_concepts: ["TLB shootdown"],
				notes: "Implemented 2-level page walk simulation",
			},
		});
		const recordParsed = JSON.parse(
			(recordRes.result as { content: Array<{ text: string }> }).content[0]!.text,
		) as { attempt: { confidence_pre: number | null }; mastery: { attempt_count: number } };
		assert.equal(recordParsed.mastery.attempt_count, 1);
		assert.equal(recordParsed.attempt.confidence_pre, 4);

		const pagingCtxRes = await rpc(18, "tools/call", {
			name: "tfh_get_topic_context",
			arguments: { topic_id: "top_ostep_paging" },
		});
		const pagingCtx = JSON.parse(
			(pagingCtxRes.result as { content: Array<{ text: string }> }).content[0]!.text,
		) as { unresolved_gaps: string[] };
		assert.deepEqual(pagingCtx.unresolved_gaps, ["TLB shootdown"]);

		const statsRes = await rpc(9, "tools/call", { name: "tfh_get_stats", arguments: {} });
		const statsParsed = JSON.parse(
			(statsRes.result as { content: Array<{ text: string }> }).content[0]!.text,
		) as { total_attempts: number };
		assert.equal(statsParsed.total_attempts, 2);

		const pendingLinksRes = await rpc(14, "tools/call", {
			name: "tfh_list_pending_links",
			arguments: { cross_book_only: true },
		});
		const pendingLinks = JSON.parse(
			(pendingLinksRes.result as { content: Array<{ text: string }> }).content[0]!.text,
		) as Array<{
			id: string;
			is_cross_book: boolean;
			source_title: string;
			target_title: string;
		}>;
		assert.equal(pendingLinks.length, 1);
		assert.equal(pendingLinks[0]!.id, crossRel.id);
		assert.equal(pendingLinks[0]!.is_cross_book, true);
		assert.equal(pendingLinks[0]!.source_title, "Paging & Multi-level Page Tables");
		assert.equal(pendingLinks[0]!.target_title, "Core i7 Page Tables");

		const reviewLinkRes = await rpc(15, "tools/call", {
			name: "tfh_review_link",
			arguments: { relation_id: crossRel.id, status: "approved" },
		});
		const reviewedLink = JSON.parse(
			(reviewLinkRes.result as { content: Array<{ text: string }> }).content[0]!.text,
		) as { id: string; status: string };
		assert.equal(reviewedLink.id, crossRel.id);
		assert.equal(reviewedLink.status, "approved");

		const invalidReviewStatusRes = await rpc(16, "tools/call", {
			name: "tfh_review_link",
			arguments: { relation_id: crossRel.id, status: "bogus" },
		});
		assert.equal((invalidReviewStatusRes.result as { isError: boolean }).isError, true);

		const missingReviewRes = await rpc(17, "tools/call", {
			name: "tfh_review_link",
			arguments: { relation_id: "rel_missing", status: "approved" },
		});
		assert.equal((missingReviewRes.result as { isError: boolean }).isError, true);

		const probePlanRes = await rpc(19, "tools/call", {
			name: "tfh_get_probe_plan",
			arguments: { topic_id: "top_ostep_paging" },
		});
		const probePlanParsed = JSON.parse(
			(probePlanRes.result as { content: Array<{ text: string }> }).content[0]!.text,
		) as { steps: Array<{ topic: { id: string } }> };
		assert.equal(probePlanParsed.steps.length, 1);
		assert.equal(probePlanParsed.steps[0]!.topic.id, "top_ostep_lde");

		// Error cases
		const parseErr = await rawLine("{not json");
		assert.equal((parseErr.error as { code: number }).code, -32700);

		const methodErr = await rpc(10, "unknown/method");
		assert.equal((methodErr.error as { code: number }).code, -32601);

		const unknownToolRes = await rpc(11, "tools/call", { name: "tfh_does_not_exist", arguments: {} });
		assert.equal((unknownToolRes.result as { isError: boolean }).isError, true);

		const missingTopicRes = await rpc(12, "tools/call", {
			name: "tfh_get_topic_context",
			arguments: { topic_id: "top_missing" },
		});
		assert.equal((missingTopicRes.result as { isError: boolean }).isError, true);
	} finally {
		rl.close();
		child.kill();
		rmSync(tmpDir, { recursive: true, force: true });
	}
});
