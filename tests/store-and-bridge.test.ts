import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { exportForLearnHarness, importLearnHarnessGraph } from "../src/bridge/learnharness.ts";
import { TutorStore } from "../src/store/sqlite.ts";

test("TutorStore schema, cycle guard, relation approval, and attempt aggregation", () => {
	const store = new TutorStore(":memory:");
	try {
		assert.equal(store.listStudyModes().length, 4);
		assert.ok(store.listCareerGoals().length >= 6);

		const t1 = store.upsertTopic({ title: "Traps & System Calls", summary: "User to kernel transition" });
		const t2 = store.upsertTopic({ title: "Context Switch", summary: "Saving and restoring registers" });
		store.addTopicDomain(t1.id, "operating_systems");
		store.addTopicDomain(t2.id, "operating_systems");

		store.addRelation({
			source_topic_id: t1.id,
			target_topic_id: t2.id,
			relation_type: "prerequisite_of",
			status: "approved",
		});

		assert.throws(
			() =>
				store.addRelation({
					source_topic_id: t2.id,
					target_topic_id: t1.id,
					relation_type: "prerequisite_of",
					status: "approved",
				}),
			/Cycle rejected/,
		);

		store.addRelation({
			source_topic_id: t2.id,
			target_topic_id: t1.id,
			relation_type: "part_of",
			status: "approved",
		});
		assert.throws(
			() =>
				store.addRelation({
					source_topic_id: t1.id,
					target_topic_id: t2.id,
					relation_type: "part_of",
					status: "approved",
				}),
			/Cycle rejected/,
		);

		const suggested = store.addRelation({
			source_topic_id: t1.id,
			target_topic_id: t2.id,
			relation_type: "deepens",
			status: "suggested",
			rationale: "Trap handling underpins context switch mechanism",
		});
		assert.equal(suggested.status, "suggested");

		const approved = store.updateRelationStatus(suggested.id, "approved");
		assert.equal(approved.status, "approved");

		const { mastery } = store.recordAttempt({
			topic_id: t1.id,
			mode_id: "self_explanation",
			duration_ms: 18_500,
			confidence_pre: 4,
			self_rating: 3,
			ai_outcome: "partial",
			ai_score: 0.65,
			ai_feedback: "Good intuition, missed kernel stack detail.",
			missing_concepts: ["Privilege ring switch", "Trap table boot init"],
		});

		const savedAttempts = store.listAttempts({ topicId: t1.id });
		assert.equal(savedAttempts[0]!.confidence_pre, 4);
		assert.deepEqual(savedAttempts[0]!.missing_concepts, [
			"Privilege ring switch",
			"Trap table boot init",
		]);

		assert.equal(mastery.attempt_count, 1);
		assert.equal(store.getTopic(t1.id)?.status, "in_progress");

		const modeStats = store.getModeStats();
		const selfExp = modeStats.find((m) => m.mode_id === "self_explanation")!;
		assert.equal(selfExp.attempt_count, 1);
		assert.equal(selfExp.partial_count, 1);
		assert.equal(selfExp.avg_duration_ms, 18_500);
	} finally {
		store.close();
	}
});

test("LearnHarness export and read-only JSONL import roundtrip", () => {
	const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "tfh-bridge-"));
	const lhDataDir = path.join(tmpRoot, "lh-data");
	const lhGraphDir = path.join(lhDataDir, "graph");
	const exportDir = path.join(tmpRoot, "export");

	try {
		mkdirSync(lhGraphDir, { recursive: true });
		const nodesJsonl = [
			JSON.stringify({
				id: "n_aaa111",
				name: "Limited Direct Execution",
				statement: "The CPU runs user code directly with hardware timer and trap protection.",
				aliases: [],
				createdAt: "2026-11-01T10:00:00Z",
				provenance: [{ chatId: "chat_1", messageId: "m1" }],
			}),
			// Link-append line for same node ID
			JSON.stringify({
				id: "n_aaa111",
				name: "LDE duplicate label",
				statement: "Extra phrasing",
				aliases: ["LDE"],
				createdAt: "2026-11-02T10:00:00Z",
				provenance: [{ chatId: "chat_2", messageId: "m2" }],
			}),
			JSON.stringify({
				id: "n_bbb222",
				name: "Timer Interrupt",
				statement: "Periodic hardware interrupt returns control to the OS scheduler.",
				aliases: [],
				createdAt: "2026-11-01T10:05:00Z",
				provenance: [{ chatId: "chat_1", messageId: "m2" }],
			}),
			"{invalid json line should be skipped",
		].join("\n");

		const chainsJsonl = JSON.stringify({
			id: "arg_111",
			premises: ["n_aaa111"],
			conclusion: "n_bbb222",
			provenance: [{ chatId: "chat_1", messageId: "m2" }],
			createdAt: "2026-11-01T10:06:00Z",
		});

		writeFileSync(path.join(lhGraphDir, "nodes.jsonl"), nodesJsonl, "utf-8");
		writeFileSync(path.join(lhGraphDir, "chains.jsonl"), chainsJsonl, "utf-8");

		const store = new TutorStore(":memory:");
		try {
			const imported = importLearnHarnessGraph(store, lhDataDir, "operating_systems");
			assert.equal(imported.nodes_imported, 2);
			assert.equal(imported.relations_imported, 1);
			assert.equal(imported.cycles_rejected, 0);

			// Verify source LearnHarness files were never modified
			assert.equal(readFileSync(path.join(lhGraphDir, "nodes.jsonl"), "utf-8"), nodesJsonl);

			const exported = exportForLearnHarness(store, exportDir);
			assert.equal(exported.topics_exported, 2);
			assert.equal(exported.files.length, 1);
			assert.ok(existsSync(exported.files[0]!));
			const md = readFileSync(exported.files[0]!, "utf-8");
			assert.match(md, /Limited Direct Execution/);
			assert.match(md, /Timer Interrupt/);
		} finally {
			store.close();
		}
	} finally {
		rmSync(tmpRoot, { recursive: true, force: true });
	}
});

test("TutorStore idempotently migrates legacy attempts table missing missing_concepts_json column", () => {
	const tmpDir = mkdtempSync(path.join(os.tmpdir(), "tfh-migrate-"));
	const dbPath = path.join(tmpDir, "legacy.db");

	try {
		const rawDb = new DatabaseSync(dbPath);
		rawDb.exec(`
			CREATE TABLE topics (
				id TEXT PRIMARY KEY,
				title TEXT NOT NULL,
				canonical_key TEXT NOT NULL,
				summary TEXT NOT NULL DEFAULT '',
				document_id TEXT,
				section_ref TEXT,
				status TEXT NOT NULL DEFAULT 'not_started',
				created_at TEXT NOT NULL
			);
			CREATE TABLE study_modes (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				prompt_goal TEXT NOT NULL
			);
			CREATE TABLE attempts (
				id TEXT PRIMARY KEY,
				topic_id TEXT NOT NULL,
				mode_id TEXT NOT NULL,
				timestamp TEXT NOT NULL,
				duration_ms INTEGER NOT NULL,
				self_rating INTEGER NOT NULL,
				ai_outcome TEXT,
				ai_score REAL,
				ai_feedback TEXT,
				prompt_text TEXT,
				user_response TEXT,
				notes TEXT
			);
			INSERT INTO topics (id, title, canonical_key, created_at) VALUES ('t_legacy', 'Legacy Topic', 'legacy-topic', '2026-12-01T00:00:00Z');
			INSERT INTO study_modes (id, name, prompt_goal) VALUES ('active_recall', 'Active Recall', 'Recall');
			INSERT INTO attempts (id, topic_id, mode_id, timestamp, duration_ms, self_rating) VALUES ('a_legacy', 't_legacy', 'active_recall', '2026-12-02T00:00:00Z', 5000, 3);
		`);
		rawDb.close();

		const store = new TutorStore(dbPath);
		try {
			const attempts = store.listAttempts({ topicId: "t_legacy" });
			assert.equal(attempts.length, 1);
			assert.deepEqual(attempts[0]!.missing_concepts, []);
			assert.equal(attempts[0]!.confidence_pre, null);

			store.recordAttempt({
				topic_id: "t_legacy",
				mode_id: "active_recall",
				duration_ms: 4000,
				confidence_pre: 3,
				self_rating: 2,
				missing_concepts: ["Kernel stack frame"],
			});
			const after = store.listAttempts({ topicId: "t_legacy" });
			assert.equal(after.length, 2);
			assert.deepEqual(after[1]!.missing_concepts, ["Kernel stack frame"]);
			assert.equal(after[1]!.confidence_pre, 3);
		} finally {
			store.close();
		}
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("TutorStore migrates legacy chunks table for llm_processed and preserves flag across unchanged upserts", () => {
	const tmpDir = mkdtempSync(path.join(os.tmpdir(), "tfh-chunk-migrate-"));
	const dbPath = path.join(tmpDir, "legacy-chunks.db");
	try {
		const rawDb = new DatabaseSync(dbPath);
		rawDb.exec(`
			CREATE TABLE documents (
				id TEXT PRIMARY KEY,
				title TEXT NOT NULL,
				file_path TEXT NOT NULL,
				checksum TEXT NOT NULL,
				domain_area TEXT NOT NULL,
				total_pages INTEGER NOT NULL,
				extracted_at TEXT NOT NULL,
				warnings_json TEXT NOT NULL DEFAULT '[]'
			);
			CREATE TABLE chunks (
				id TEXT PRIMARY KEY,
				document_id TEXT NOT NULL,
				chunk_index INTEGER NOT NULL,
				section_ref TEXT NOT NULL,
				heading_path_json TEXT NOT NULL DEFAULT '[]',
				page_start INTEGER NOT NULL,
				page_end INTEGER NOT NULL,
				content TEXT NOT NULL,
				char_count INTEGER NOT NULL,
				token_estimate INTEGER NOT NULL
			);
			INSERT INTO documents VALUES ('doc_leg', 'OSTEP', '/tmp/a.pdf', 'abc', 'operating_systems', 1, '2026-12-01T00:00:00Z', '[]');
			INSERT INTO chunks VALUES ('c_leg_0', 'doc_leg', 0, 'Sec 1', '["Sec 1"]', 1, 1, 'Same content', 12, 3);
		`);
		rawDb.close();

		const store = new TutorStore(dbPath);
		try {
			assert.equal(store.getProcessedChunkIds("doc_leg").size, 0);
			store.markChunkLlmProcessed("c_leg_0");
			assert.equal(store.getProcessedChunkIds("doc_leg").has("c_leg_0"), true);

			// Re-upserting identical content preserves llm_processed = 1
			store.upsertDocumentBundle({
				schema_version: 1,
				document: {
					id: "doc_leg",
					title: "OSTEP",
					file_path: "/tmp/a.pdf",
					checksum: "abc",
					domain_area: "operating_systems",
					total_pages: 1,
					extracted_at: "2026-12-07T00:00:00Z",
					warnings: [],
				},
				toc: [],
				chunks: [
					{
						id: "c_leg_0",
						chunk_index: 0,
						section_ref: "Sec 1",
						heading_path: ["Sec 1"],
						page_start: 1,
						page_end: 1,
						content: "Same content",
						char_count: 12,
						token_estimate: 3,
					},
				],
			});
			assert.equal(store.getProcessedChunkIds("doc_leg").has("c_leg_0"), true);

			// Changing chunk content resets llm_processed = 0
			store.upsertDocumentBundle({
				schema_version: 1,
				document: {
					id: "doc_leg",
					title: "OSTEP",
					file_path: "/tmp/a.pdf",
					checksum: "abc",
					domain_area: "operating_systems",
					total_pages: 1,
					extracted_at: "2026-12-07T00:00:00Z",
					warnings: [],
				},
				toc: [],
				chunks: [
					{
						id: "c_leg_0",
						chunk_index: 0,
						section_ref: "Sec 1",
						heading_path: ["Sec 1"],
						page_start: 1,
						page_end: 1,
						content: "Updated content!",
						char_count: 16,
						token_estimate: 4,
					},
				],
			});
			assert.equal(store.getProcessedChunkIds("doc_leg").has("c_leg_0"), false);
		} finally {
			store.close();
		}
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
});
