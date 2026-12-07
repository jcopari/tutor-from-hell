import assert from "node:assert/strict";
import test from "node:test";
import {
	buildProbePlan,
	diagnoseProbeOutcome,
	generateGoalCurriculum,
	generateProbeChallenge,
	getDiagnosticsReport,
} from "../src/engine/index.ts";
import { FakeLlmProvider } from "../src/llm/index.ts";
import { TutorStore } from "../src/store/sqlite.ts";

test("buildProbePlan orders prerequisites foundational-first, skips consolidated by default, and diagnoseProbeOutcome locates first gap", async () => {
	const store = new TutorStore(":memory:");
	try {
		const a = store.upsertTopic({ id: "top_a", title: "Trap Table Mechanics", summary: "Hardware trap table vectors" });
		const b = store.upsertTopic({ id: "top_b", title: "Limited Direct Execution", summary: "Safe user/kernel transitions" });
		const target = store.upsertTopic({ id: "top_target", title: "MLFQ Scheduling", summary: "Multi-level queue preemption" });
		for (const t of [a, b, target]) {
			store.addTopicDomain(t.id, "operating_systems", 1.0);
		}
		store.addRelation({ source_topic_id: a.id, target_topic_id: b.id, relation_type: "prerequisite_of", status: "approved" });
		store.addRelation({ source_topic_id: b.id, target_topic_id: target.id, relation_type: "prerequisite_of", status: "approved" });

		// Consolidate A (3 attempts across >=2 days & >=2 modes, high score)
		store.recordAttempt({ topic_id: a.id, mode_id: "active_recall", timestamp: "2026-12-01T10:00:00Z", duration_ms: 8000, self_rating: 4, ai_outcome: "success", ai_score: 0.9 });
		store.recordAttempt({ topic_id: a.id, mode_id: "self_explanation", timestamp: "2026-12-03T10:00:00Z", duration_ms: 8000, self_rating: 4, ai_outcome: "success", ai_score: 0.9 });
		store.recordAttempt({ topic_id: a.id, mode_id: "practical_transfer", timestamp: "2026-12-05T10:00:00Z", duration_ms: 8000, self_rating: 4, ai_outcome: "success", ai_score: 0.92 });

		const defaultPlan = buildProbePlan(store, target.id, { now: new Date("2026-12-06T12:00:00Z") });
		assert.equal(defaultPlan.ancestors_total, 2);
		assert.equal(defaultPlan.steps.length, 1);
		assert.equal(defaultPlan.steps[0]!.topic.id, b.id);

		const fullPlan = buildProbePlan(store, target.id, {
			includeConsolidated: true,
			now: new Date("2026-12-06T12:00:00Z"),
		});
		assert.equal(fullPlan.steps.length, 2);
		assert.equal(fullPlan.steps[0]!.topic.id, a.id);
		assert.equal(fullPlan.steps[0]!.depth_from_target, 2);
		assert.equal(fullPlan.steps[1]!.topic.id, b.id);
		assert.equal(fullPlan.steps[1]!.depth_from_target, 1);

		const llm = new FakeLlmProvider({
			responses: [
				JSON.stringify({
					prompt: "How does timer preemption trigger control transfer back to the scheduler via LDE?",
					expected_points: ["Timer interrupt raises trap", "Kernel scheduler regains CPU"],
				}),
			],
		});
		const probeChallenge = await generateProbeChallenge(store, llm, b.id, target);
		assert.match(probeChallenge.prompt, /timer preemption/i);
		assert.match(llm.calls[0]!.messages[1]!.content, /MLFQ Scheduling/);

		const gapDiag = diagnoseProbeOutcome(
			[
				{ topic: a, ai_outcome: "success", ai_score: 0.9 },
				{ topic: b, ai_outcome: "fail", ai_score: 0.3 },
			],
			target,
		);
		assert.equal(gapDiag.status, "gap_found");
		assert.equal(gapDiag.recommended_start_topic.id, b.id);
		assert.equal(gapDiag.failed_step_topic?.id, b.id);

		const readyDiag = diagnoseProbeOutcome(
			[
				{ topic: a, ai_outcome: "success", ai_score: 0.9 },
				{ topic: b, ai_outcome: "success", ai_score: 0.85 },
			],
			target,
		);
		assert.equal(readyDiag.status, "ready");
		assert.equal(readyDiag.recommended_start_topic.id, target.id);
	} finally {
		store.close();
	}
});

test("generateGoalCurriculum creates domain career goal, DAG topics, prerequisite edges, rejects cycles, and reuses existing concepts", async () => {
	const store = new TutorStore(":memory:");
	try {
		const existingLex = store.upsertTopic({
			id: "top_existing_lex",
			title: "Lexical Analysis",
			canonical_key: "lexical-analysis",
			summary: "Tokenization via finite automata",
		});

		const llm = new FakeLlmProvider({
			responses: [
				JSON.stringify({
					domain_area: "compiler_design",
					domain_label: "Compiler Design",
					summary: "End-to-end roadmap from lexing to SSA optimization.",
					topics: [
						{
							title: "Lexical Analysis",
							canonical_key: "lexical-analysis",
							summary: "Scanners and regular expressions",
							recommended_resources: ["Crafting Interpreters (Ch. 4-5)", "Engineering a Compiler (Ch. 2)"],
						},
						{
							title: "Parsing & AST",
							canonical_key: "parsing-ast",
							summary: "Recursive descent and LR parsing into syntax trees",
							recommended_resources: ["Crafting Interpreters (Ch. 6)"],
						},
						{
							title: "ssa_optimization",
							canonical_key: "ssa-optimization",
							summary: "Static single assignment passes and dominance frontiers",
							recommended_resources: ["Engineering a Compiler (Ch. 9)"],
						},
					],
					prerequisites: [
						{ source_key: "lexical-analysis", target_key: "parsing-ast", rationale: "Parser consumes tokens" },
						{ source_key: "parsing-ast", target_key: "ssa-optimization", rationale: "IR optimization follows parsing" },
						{ source_key: "ssa-optimization", target_key: "lexical-analysis", rationale: "Invalid cycle test" },
					],
				}),
			],
		});

		const report = await generateGoalCurriculum(store, llm, {
			objective: "Master Compiler Design",
			maxTopics: 5,
		});

		assert.equal(report.domain_area, "compiler_design");
		assert.equal(report.topics_created, 2);
		assert.equal(report.topics_reused, 1);
		assert.equal(report.relations_created, 2);
		assert.equal(report.cycles_rejected, 1);
		assert.ok(report.recommended_resources.length >= 2);
		assert.ok(report.topics.some((t) => t.id === existingLex.id));
		assert.ok(report.topics.some((t) => t.title === "SSA Optimization"));

		const goals = store.listCareerGoals();
		assert.ok(goals.some((g) => g.domain_area === "compiler_design" && g.label === "Compiler Design"));

		const diag = getDiagnosticsReport(store, { domainFilter: "compiler_design" });
		assert.equal(diag.recommendations[0]!.topic.id, existingLex.id);
		assert.equal(diag.recommendations[0]!.unlocked, true);
		const ssaRec = diag.recommendations.find((r) => r.topic.canonical_key === "ssa-optimization")!;
		assert.equal(ssaRec.unlocked, false);
	} finally {
		store.close();
	}
});
