import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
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
			self_rating: 3,
			ai_outcome: "partial",
			ai_score: 0.65,
			ai_feedback: "Good intuition, missed kernel stack detail.",
		});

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
