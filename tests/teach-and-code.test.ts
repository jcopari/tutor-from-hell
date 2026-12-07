import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
	answerSideQuestion,
	applyPromptOverride,
	buildStudyChallengeMessages,
	evaluateCodingSubmission,
	evaluateTeachStep,
	generateCodingChallenge,
	listPromptOverrides,
	planLessonSteps,
	runCodeSubmission,
	summarizeTeachSession,
} from "../src/engine/index.ts";
import { FakeLlmProvider } from "../src/llm/index.ts";
import { TutorStore } from "../src/store/sqlite.ts";

test("answerSideQuestion answers clarifying questions cleanly without modifying attempt history", async () => {
	const store = new TutorStore(":memory:");
	try {
		const topic = store.upsertTopic({
			id: "top_side_tlb",
			title: "Translation Lookaside Buffer",
			summary: "Hardware cache for recent virtual-to-physical translations.",
		});

		const llm = new FakeLlmProvider({
			responses: [
				"<think>internal reasoning</think>ASIDs tag TLB entries with an address space identifier so switches need not flush everything.",
				"Consider how per-process hardware tags preserve cached translations without leaking the topic name.",
			],
		});

		const reply1 = await answerSideQuestion(
			store,
			llm,
			topic.id,
			"Why do we need ASIDs?",
			{ modeId: "active_recall", activePrompt: "Explain TLB management across context switches." },
		);
		assert.equal(reply1.includes("<think>"), false);
		assert.match(reply1, /ASIDs tag TLB entries/);
		assert.equal(store.listAttempts({ topicId: topic.id }).length, 0);

		const reply2 = await answerSideQuestion(store, llm, topic.id, "Am I on the right track?", {
			blind: true,
			activePrompt: "Unknown mechanism question.",
		});
		assert.match(reply2, /per-process hardware tags/);
		assert.match(llm.calls[1]!.messages[0]!.content, /BLIND PRACTICE/i);
		assert.equal(store.listAttempts({ topicId: topic.id }).length, 0);
	} finally {
		store.close();
	}
});

test("planLessonSteps, evaluateTeachStep, and summarizeTeachSession drive one-step-at-a-time guided teaching", async () => {
	const store = new TutorStore(":memory:");
	try {
		const topic = store.upsertTopic({
			id: "top_teach_paging",
			title: "Multi-Level Page Tables",
			summary: "Hierarchical page tables avoid allocating empty inner regions.",
		});
		const prereq = store.upsertTopic({
			id: "top_teach_linear",
			title: "Linear Page Tables",
			summary: "Contiguous array indexed by VPN.",
		});
		store.addRelation({
			source_topic_id: prereq.id,
			target_topic_id: topic.id,
			relation_type: "prerequisite_of",
			status: "approved",
		});

		store.recordAttempt({
			topic_id: topic.id,
			mode_id: "active_recall",
			timestamp: "2026-12-06T10:00:00Z",
			duration_ms: 15_000,
			self_rating: 2,
			ai_outcome: "partial",
			ai_score: 0.5,
			missing_concepts: ["Page Directory invalid bit saves memory"],
		});

		const llm = new FakeLlmProvider({
			responses: [
				JSON.stringify({
					lesson_goal: "Understand how a page directory eliminates wasted linear table space.",
					steps: [
						{
							title: "Problem with Linear Page Tables",
							explanation: "Most virtual address spaces are sparse, leaving huge unused holes in a flat array.",
							micro_check: "If only 2 pages at opposite ends of a 32-bit space are used, why does a flat table waste memory?",
							expected_points: ["Must allocate PTEs for all unmapped VPNs in between"],
						},
						{
							title: "Adding a Page Directory",
							explanation: "Split the VPN into directory index and table index; invalid directory entries need no child table.",
							micro_check: "What happens during lookup when the Page Directory Entry (PDE) valid bit is 0?",
							expected_points: ["No page table allocated; fault/trap without traversing second level"],
						},
					],
				}),
				JSON.stringify({
					understood: false,
					score: 0.35,
					feedback: "You focused on disk swap rather than page table allocation.",
					missing_concepts: ["Page table itself occupies contiguous physical frames for invalid regions"],
					repair_explanation: "The waste is in the page table array itself: an array indexed by VPN allocates entries for unused virtual pages.",
					follow_up_question: "Knowing it is a flat array indexed by VPN, what must still be allocated for the empty middle hole?",
				}),
				JSON.stringify({
					understood: true,
					score: 0.9,
					feedback: "Exact! Every virtual page slot in the flat array must exist.",
					missing_concepts: [],
					repair_explanation: "",
					follow_up_question: "",
				}),
			],
		});

		const plan = await planLessonSteps(store, llm, topic.id, { maxSteps: 2 });
		assert.equal(plan.steps.length, 2);
		assert.match(plan.lesson_goal, /page directory/i);
		assert.match(llm.calls[0]!.messages[1]!.content, /Page Directory invalid bit saves memory/);

		const firstTry = await evaluateTeachStep(store, llm, plan, 0, "Because programs swap to disk?", {
			attemptInStep: 1,
		});
		assert.equal(firstTry.understood, false);
		assert.ok(firstTry.repair_explanation.length > 0);
		assert.ok(firstTry.follow_up_question.length > 0);

		const secondTry = await evaluateTeachStep(store, llm, plan, 0, "The flat array allocates PTEs for unused VPNs.", {
			attemptInStep: 2,
		});
		assert.equal(secondTry.understood, true);
		assert.equal(secondTry.score, 0.9);

		const summary = summarizeTeachSession([
			{ score: 0.9, missing_concepts: [] },
			{ score: 0.8, missing_concepts: ["TLB caching of PDEs"] },
		]);
		assert.equal(summary.ai_outcome, "success");
		assert.equal(summary.ai_score, 0.85);
		assert.deepEqual(summary.missing_concepts, ["TLB caching of PDEs"]);
	} finally {
		store.close();
	}
});

test("prompt-overrides loads shared.md and role-specific markdown via TFH_PROMPTS_DIR and listPromptOverrides reports status", () => {
	const tmpDir = mkdtempSync(path.join(os.tmpdir(), "tfh-prompts-"));
	try {
		assert.equal(applyPromptOverride("Base sys.", "study", tmpDir), "Base sys.");

		writeFileSync(path.join(tmpDir, "shared.md"), "Always ask in Portuguese and emphasize invariants.", "utf-8");
		writeFileSync(path.join(tmpDir, "study.md"), "Prefer concrete hardware counterexamples.", "utf-8");

		const status = listPromptOverrides(tmpDir);
		assert.equal(status.dir, tmpDir);
		assert.equal(status.shared_active, true);
		const studyRole = status.roles.find((r) => r.role === "study")!;
		assert.equal(studyRole.active, true);
		assert.ok(studyRole.bytes > 0);
		assert.equal(status.roles.find((r) => r.role === "teach")!.active, false);

		const merged = applyPromptOverride("Base sys.", "study", tmpDir);
		assert.match(merged, /^Base sys\./);
		assert.match(merged, /Always ask in Portuguese/);
		assert.match(merged, /Prefer concrete hardware counterexamples/);

		// Prompt builders honor TFH_PROMPTS_DIR automatically
		const origDir = process.env.TFH_PROMPTS_DIR;
		process.env.TFH_PROMPTS_DIR = tmpDir;
		try {
			const msgs = buildStudyChallengeMessages({
				topic: {
					id: "t1",
					title: "Paging",
					canonical_key: "paging",
					summary: "Virtual to physical mapping",
					document_id: null,
					section_ref: null,
					status: "not_started",
					created_at: "2026-12-07T00:00:00Z",
				},
				modeId: "active_recall",
				chunks: [],
				neighbors: [],
				recentAttempts: [],
			});
			assert.match(msgs[0]!.content, /Always ask in Portuguese/);
			assert.match(msgs[0]!.content, /Prefer concrete hardware counterexamples/);
		} finally {
			if (origDir === undefined) delete process.env.TFH_PROMPTS_DIR;
			else process.env.TFH_PROMPTS_DIR = origDir;
		}
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("runCodeSubmission executes isolated js/py/c tests with timeout and compile-error guards", () => {
	// JS pass
	const jsPass = runCodeSubmission(
		"js",
		"function translate(vpn) { return vpn + 10; }",
		'if (translate(5) !== 15) process.exit(1); console.log("PASS");',
	);
	assert.equal(jsPass.passed, true);
	assert.match(jsPass.stdout, /PASS/);

	// JS fail
	const jsFail = runCodeSubmission(
		"js",
		"function translate(vpn) { return vpn; }",
		"if (translate(5) !== 15) { console.error('mismatch'); process.exit(1); }",
	);
	assert.equal(jsFail.passed, false);
	assert.match(jsFail.stderr, /mismatch/);

	// JS timeout
	const jsTimeout = runCodeSubmission("js", "while (true) {}", "", { timeoutMs: 250 });
	assert.equal(jsTimeout.passed, false);
	assert.equal(jsTimeout.timed_out, true);

	// Python pass & fail
	const pyPass = runCodeSubmission(
		"py",
		"def mask_offset(addr):\n    return addr & 0xfff",
		"assert mask_offset(0x1234) == 0x234\nprint('PY_OK')",
	);
	assert.equal(pyPass.passed, true);
	assert.match(pyPass.stdout, /PY_OK/);

	const pyFail = runCodeSubmission(
		"py",
		"def mask_offset(addr):\n    return 0",
		"assert mask_offset(0x1234) == 0x234",
	);
	assert.equal(pyFail.passed, false);

	// C pass & compile error
	const cPass = runCodeSubmission(
		"c",
		"#include <stdio.h>\nint add_pfn(int a, int b) { return a + b; }",
		'int main(void) { if (add_pfn(2, 3) != 5) return 1; printf("C_OK\\n"); return 0; }',
	);
	assert.equal(cPass.passed, true);
	assert.match(cPass.stdout, /C_OK/);

	const cCompileErr = runCodeSubmission("c", "int broken( { return 0; }", "int main(void){return 0;}");
	assert.equal(cCompileErr.passed, false);
	assert.ok(cCompileErr.compile_error);
});

test("evaluateCodingSubmission caps optimistic LLM outcome when automated tests fail", async () => {
	const store = new TutorStore(":memory:");
	try {
		const topic = store.upsertTopic({
			id: "top_code_pte",
			title: "Page Table Entry Lookup",
			summary: "Compute physical address from PFN and offset.",
		});

		const llm = new FakeLlmProvider({
			responses: [
				JSON.stringify({
					prompt: "Implement pfn_to_pa(pfn, offset) in JS for 4KB pages.",
					starter_code: "function pfn_to_pa(pfn, offset) {\n  // TODO\n}",
					test_harness: "if (pfn_to_pa(3, 16) !== (3 * 4096 + 16)) process.exit(1);",
					expected_points: ["Shift PFN by 12 bits", "Add page offset"],
				}),
				// Overly generous LLM rubric says success=0.95 even though tests failed
				JSON.stringify({
					ai_outcome: "success",
					ai_score: 0.95,
					missing_concepts: [],
					feedback: "Looks plausible.",
					reference_answer: "(pfn << 12) | offset",
				}),
				// Passing submission
				JSON.stringify({
					ai_outcome: "success",
					ai_score: 0.95,
					missing_concepts: [],
					feedback: "Clean bitwise shift!",
					reference_answer: "(pfn << 12) | offset",
				}),
			],
		});

		const challenge = await generateCodingChallenge(store, llm, topic.id, "js");
		assert.equal(challenge.language, "js");
		assert.match(challenge.starter_code, /pfn_to_pa/);

		const failedEval = await evaluateCodingSubmission(
			store,
			llm,
			challenge,
			"function pfn_to_pa(pfn, offset) { return pfn + offset; }",
		);
		assert.equal(failedEval.execution.passed, false);
		assert.equal(failedEval.ai_outcome, "partial");
		assert.ok(failedEval.ai_score <= 0.6);

		const passedEval = await evaluateCodingSubmission(
			store,
			llm,
			challenge,
			"function pfn_to_pa(pfn, offset) { return (pfn << 12) | offset; }",
		);
		assert.equal(passedEval.execution.passed, true);
		assert.equal(passedEval.ai_outcome, "success");
		assert.equal(passedEval.ai_score, 0.95);
	} finally {
		store.close();
	}
});
