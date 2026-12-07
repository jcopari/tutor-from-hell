import assert from "node:assert/strict";
import test from "node:test";
import {
	canonicalizeKey,
	collectPrerequisiteAncestors,
	computeSkillRadar,
	computeTopicMastery,
	createSchedule,
	DEFAULT_CAREER_GOALS,
	findCrossBookCandidates,
	isFrontMatterSection,
	normalizeTopicTitle,
	rate,
	recommendNextTopics,
	recommendStudyMode,
	replayScheduleFromAttempts,
	summarizeFsrsSchedule,
	topologicalSortTopics,
	wouldCreatePrerequisiteCycle,
	wouldCreateRelationCycle,
	type Attempt,
	type FsrsSchedule,
	type Topic,
	type TopicDomain,
	type TopicRelation,
} from "../src/core/index.ts";

test("canonicalizeKey normalizes accents, punctuation, and whitespace", () => {
	assert.equal(canonicalizeKey("Paginação & Memória Virtual!"), "paginacao-memoria-virtual");
	assert.equal(canonicalizeKey("  Limited Direct Execution (LDE) "), "limited-direct-execution-lde");
});

test("normalizeTopicTitle converts snake_case LLM titles to readable Title Case while preserving normal titles", () => {
	assert.equal(normalizeTopicTitle("abstraction_in_os_design"), "Abstraction in OS Design");
	assert.equal(normalizeTopicTitle("process_isolation"), "Process Isolation");
	assert.equal(normalizeTopicTitle("tlb_and_cpu_cache"), "TLB and CPU Cache");
	assert.equal(normalizeTopicTitle("Limited Direct Execution"), "Limited Direct Execution");
	assert.equal(normalizeTopicTitle("copy-on-write"), "copy-on-write");
});

test("isFrontMatterSection identifies Contents, Preface, and Index sections", () => {
	assert.equal(isFrontMatterSection("Contents"), true);
	assert.equal(isFrontMatterSection("Book > Table of Contents"), true);
	assert.equal(isFrontMatterSection("Preface"), true);
	assert.equal(isFrontMatterSection("Index"), true);
	assert.equal(isFrontMatterSection("Virtualization > Limited Direct Execution"), false);
});

test("wouldCreatePrerequisiteCycle prevents cycles and ignores rejected edges", () => {
	const edges = [
		{
			source_topic_id: "a",
			target_topic_id: "b",
			relation_type: "prerequisite_of" as const,
			status: "approved" as const,
		},
		{
			source_topic_id: "b",
			target_topic_id: "c",
			relation_type: "prerequisite_of" as const,
			status: "approved" as const,
		},
		{
			source_topic_id: "c",
			target_topic_id: "a",
			relation_type: "prerequisite_of" as const,
			status: "rejected" as const,
		},
	];

	assert.equal(wouldCreatePrerequisiteCycle(edges, "a", "a"), true);
	assert.equal(wouldCreatePrerequisiteCycle(edges, "c", "a"), true);
	assert.equal(wouldCreatePrerequisiteCycle(edges, "b", "a"), true);
	assert.equal(wouldCreatePrerequisiteCycle(edges, "a", "d"), false);
	assert.equal(wouldCreatePrerequisiteCycle(edges, "c", "d"), false);
});

test("topologicalSortTopics orders prerequisites before dependents", () => {
	const order = topologicalSortTopics(
		["paging", "lde", "scheduling"],
		[
			{ source_topic_id: "lde", target_topic_id: "scheduling" },
			{ source_topic_id: "scheduling", target_topic_id: "paging" },
		],
	);
	assert.deepEqual(order, ["lde", "scheduling", "paging"]);
});

test("computeTopicMastery calculates 3 dimensions, single-mode cap, trend, and calibration gap", () => {
	const now = new Date("2026-12-06T12:00:00Z");

	// Single-mode practice caps overall_score at 0.72
	const singleMode: Attempt[] = [
		{
			id: "a1",
			topic_id: "t1",
			mode_id: "active_recall",
			timestamp: "2026-12-05T10:00:00Z",
			duration_ms: 20_000,
			self_rating: 4,
			ai_outcome: "success",
			ai_score: 0.95,
			ai_feedback: null,
			prompt_text: null,
			user_response: null,
			notes: null,
		},
	];
	const m1 = computeTopicMastery("t1", singleMode, now);
	assert.ok(m1.overall_score <= 0.72);
	assert.equal(m1.derived_status, "in_progress");

	// Multi-day + multi-mode consolidated mastery
	const consolidated: Attempt[] = [
		{
			id: "c1",
			topic_id: "t2",
			mode_id: "self_explanation",
			timestamp: "2026-12-01T10:00:00Z",
			duration_ms: 40_000,
			self_rating: 3,
			ai_outcome: "success",
			ai_score: 0.85,
			ai_feedback: null,
			prompt_text: null,
			user_response: null,
			notes: null,
		},
		{
			id: "c2",
			topic_id: "t2",
			mode_id: "practical_transfer",
			timestamp: "2026-12-04T10:00:00Z",
			duration_ms: 25_000,
			self_rating: 4,
			ai_outcome: "success",
			ai_score: 0.9,
			ai_feedback: null,
			prompt_text: null,
			user_response: null,
			notes: null,
		},
		{
			id: "c3",
			topic_id: "t2",
			mode_id: "interleaving",
			timestamp: "2026-12-06T11:00:00Z",
			duration_ms: 20_000,
			self_rating: 4,
			ai_outcome: "success",
			ai_score: 0.95,
			ai_feedback: null,
			prompt_text: null,
			user_response: null,
			notes: null,
		},
	];
	const m2 = computeTopicMastery("t2", consolidated, now);
	assert.ok(m2.overall_score >= 0.75);
	assert.equal(m2.derived_status, "consolidated");
	assert.ok((m2.duration_trend_pct ?? 0) < 0);

	// Overconfident calibration gap: user rates 4 (1.0) while AI scores 0.2
	const overconfident: Attempt[] = [
		{
			id: "o1",
			topic_id: "t3",
			mode_id: "active_recall",
			timestamp: "2026-12-06T11:00:00Z",
			duration_ms: 15_000,
			self_rating: 4,
			ai_outcome: "fail",
			ai_score: 0.2,
			ai_feedback: "Missed trap table",
			prompt_text: null,
			user_response: null,
			notes: null,
		},
	];
	const m3 = computeTopicMastery("t3", overconfident, now);
	assert.ok((m3.calibration_gap ?? 0) > 0.7);
});

test("computeSkillRadar and recommendNextTopics prioritize unlocked prerequisites and bottlenecks", () => {
	const topics: Topic[] = [
		{
			id: "lde",
			title: "Limited Direct Execution",
			canonical_key: "limited-direct-execution",
			summary: "",
			document_id: "d1",
			section_ref: null,
			status: "not_started",
			created_at: "2026-12-01T00:00:00Z",
		},
		{
			id: "paging",
			title: "Paging",
			canonical_key: "paging",
			summary: "",
			document_id: "d1",
			section_ref: null,
			status: "not_started",
			created_at: "2026-12-01T00:00:00Z",
		},
	];
	const domains: TopicDomain[] = [
		{ topic_id: "lde", domain_area: "operating_systems", weight: 1 },
		{ topic_id: "paging", domain_area: "operating_systems", weight: 1 },
	];
	const relations: TopicRelation[] = [
		{
			id: "r1",
			source_topic_id: "lde",
			target_topic_id: "paging",
			relation_type: "prerequisite_of",
			status: "approved",
			confidence: 1,
			evidence_chunk_id: null,
			rationale: null,
			created_at: "2026-12-01T00:00:00Z",
		},
	];
	const mastery = new Map([
		["lde", computeTopicMastery("lde", [])],
		["paging", computeTopicMastery("paging", [])],
	]);

	const radar = computeSkillRadar(DEFAULT_CAREER_GOALS, topics, domains, mastery);
	const osEntry = radar.find((r) => r.domain_area === "operating_systems")!;
	assert.equal(osEntry.topic_count, 2);
	assert.equal(osEntry.current_score, 0);

	const { recommendations, bottlenecks } = recommendNextTopics({
		topics,
		topicDomains: domains,
		relations,
		masteryByTopic: mastery,
		radar,
	});
	assert.equal(recommendations[0]!.topic.id, "lde");
	assert.equal(recommendations[0]!.unlocked, true);
	assert.equal(recommendations[1]!.topic.id, "paging");
	assert.equal(recommendations[1]!.unlocked, false);
	assert.equal(bottlenecks.length, 1);
	assert.equal(bottlenecks[0]!.topic_id, "lde");

	const netEntry = radar.find((r) => r.domain_area === "networking")!;
	assert.equal(netEntry.topic_count, 0);
	assert.equal(netEntry.gap, netEntry.target_level);
});

test("core edge cases: cyclic fallback in topologicalSortTopics and uncalibrated attempts", () => {
	const cyclicOrder = topologicalSortTopics(
		["b", "a"],
		[
			{ source_topic_id: "a", target_topic_id: "b" },
			{ source_topic_id: "b", target_topic_id: "a" },
		],
	);
	assert.deepEqual(cyclicOrder.sort(), ["a", "b"]);

	const empty = computeTopicMastery("none", []);
	assert.equal(empty.derived_status, "not_started");
	assert.equal(empty.avg_duration_ms, null);
	assert.equal(empty.calibration_gap, null);

	// Fallback to normalized self_rating when ai_score is null
	const selfOnly = computeTopicMastery("t_self", [
		{
			id: "s1",
			topic_id: "t_self",
			mode_id: "active_recall",
			timestamp: "2026-12-06T10:00:00Z",
			duration_ms: 5000,
			self_rating: 4,
			ai_outcome: null,
			ai_score: null,
			ai_feedback: null,
			prompt_text: null,
			user_response: null,
			notes: null,
		},
	]);
	assert.equal(selfOnly.comprehension_score, 1);
	assert.equal(selfOnly.calibration_gap, null);
});

test("recommendNextTopics prioritizes FSRS due reviews (even consolidated) and cools down future reviews", () => {
	const tDue = new Date("2026-11-20T10:00:00Z").getTime();
	const tFuture = new Date("2026-12-06T10:00:00Z").getTime();
	const now = new Date("2026-12-06T12:00:00Z");

	const topics: Topic[] = [
		{
			id: "t_due_cons",
			title: "Due Consolidated Topic",
			canonical_key: "due-consolidated",
			summary: "",
			document_id: "d1",
			section_ref: null,
			status: "consolidated",
			created_at: "2026-11-01T00:00:00Z",
		},
		{
			id: "t_cooldown",
			title: "Cooldown Topic",
			canonical_key: "cooldown-topic",
			summary: "",
			document_id: "d1",
			section_ref: null,
			status: "in_progress",
			created_at: "2026-11-01T00:00:00Z",
		},
		{
			id: "t_untried",
			title: "Untried Topic",
			canonical_key: "untried-topic",
			summary: "",
			document_id: "d1",
			section_ref: null,
			status: "not_started",
			created_at: "2026-11-01T00:00:00Z",
		},
	];
	const domains: TopicDomain[] = topics.map((t) => ({
		topic_id: t.id,
		domain_area: "operating_systems",
		weight: 1,
	}));

	const dueSchedule = rate(createSchedule(tDue), 4, tDue); // due in ~few days after Nov 20 -> overdue on Dec 6
	const futureSchedule = rate(createSchedule(tFuture), 4, tFuture); // due days after Dec 6 -> not due

	const consolidatedMastery = {
		...computeTopicMastery("t_due_cons", []),
		overall_score: 0.85,
		attempt_count: 4,
		distinct_days: 3,
		derived_status: "consolidated" as const,
	};
	const cooldownMastery = {
		...computeTopicMastery("t_cooldown", []),
		overall_score: 0.5,
		attempt_count: 1,
		distinct_days: 1,
		derived_status: "in_progress" as const,
	};

	const masteryByTopic = new Map([
		["t_due_cons", consolidatedMastery],
		["t_cooldown", cooldownMastery],
		["t_untried", computeTopicMastery("t_untried", [])],
	]);
	const scheduleByTopic = new Map<string, FsrsSchedule>([
		["t_due_cons", dueSchedule],
		["t_cooldown", futureSchedule],
	]);

	const radar = computeSkillRadar(DEFAULT_CAREER_GOALS, topics, domains, masteryByTopic);
	const { recommendations } = recommendNextTopics({
		topics,
		topicDomains: domains,
		relations: [],
		masteryByTopic,
		scheduleByTopic,
		radar,
		now,
	});

	assert.equal(recommendations[0]!.topic.id, "t_due_cons");
	assert.equal(recommendations[0]!.fsrs?.is_due, true);
	assert.ok(recommendations[0]!.reasons.some((r) => /FSRS review/i.test(r)));

	const cooldownRec = recommendations.find((r) => r.topic.id === "t_cooldown")!;
	const untriedRec = recommendations.find((r) => r.topic.id === "t_untried")!;
	assert.equal(cooldownRec.fsrs?.is_due, false);
	assert.ok(cooldownRec.reasons.some((r) => /Consolidating/i.test(r)));
	assert.ok(untriedRec.priority_score > cooldownRec.priority_score);

	const dueOnly = recommendNextTopics({
		topics,
		topicDomains: domains,
		relations: [],
		masteryByTopic,
		scheduleByTopic,
		radar,
		now,
		onlyDue: true,
	});
	assert.equal(dueOnly.recommendations.length, 1);
	assert.equal(dueOnly.recommendations[0]!.topic.id, "t_due_cons");
});

test("findCrossBookCandidates ranks exact and partial concept overlaps across two books", () => {
	const topicsA = [
		{ id: "a_root", title: "OSTEP", canonical_key: "ostep" },
		{ id: "a_vm", title: "Virtual Memory", canonical_key: "virtual-memory" },
		{ id: "a_pt", title: "Page Tables", canonical_key: "page-tables" },
		{ id: "a_tlb", title: "Paging and TLB", canonical_key: "paging-and-tlb" },
		{ id: "a_sched", title: "CPU Scheduling", canonical_key: "cpu-scheduling" },
	];
	const topicsB = [
		{ id: "b_root", title: "CSAPP", canonical_key: "csapp" },
		{ id: "b_vm", title: "Virtual Memory", canonical_key: "virtual-memory" },
		{ id: "b_mlpt", title: "Multi-Level Page Tables", canonical_key: "multi-level-page-tables" },
		{ id: "b_tlb", title: "TLB Address Translation", canonical_key: "tlb-address-translation" },
		{ id: "b_net", title: "Network Sockets", canonical_key: "network-sockets" },
	];

	const candidates = findCrossBookCandidates(topicsA, topicsB, {
		excludeTopicIds: new Set(["a_root", "b_root"]),
	});

	const exactVm = candidates.find(
		(c) => c.source_topic_id === "a_vm" && c.target_topic_id === "b_vm",
	);
	assert.ok(exactVm);
	assert.ok(exactVm.confidence >= 0.9);
	assert.equal(exactVm.relation_type, "related_to");

	const ptMatch = candidates.find(
		(c) => c.source_topic_id === "a_pt" && c.target_topic_id === "b_mlpt",
	);
	assert.ok(ptMatch);
	assert.match(ptMatch.rationale, /page|tables/);

	const tlbMatch = candidates.find(
		(c) => c.source_topic_id === "a_tlb" && c.target_topic_id === "b_tlb",
	);
	assert.ok(tlbMatch);
	assert.match(tlbMatch.rationale, /tlb/);

	assert.equal(
		candidates.some((c) => c.source_topic_id === "a_sched" || c.target_topic_id === "b_net"),
		false,
	);
	assert.equal(
		candidates.some((c) => c.source_topic_id === "a_root" || c.target_topic_id === "b_root"),
		false,
	);
});

test("computeTopicMastery links retention_score to FSRS stability instead of fixed 21-day decay", () => {
	const now = new Date("2026-12-10T12:00:00Z");

	const fragileAttempts: Attempt[] = [
		{
			id: "frag1",
			topic_id: "t_fragile",
			mode_id: "active_recall",
			timestamp: "2026-12-03T12:00:00Z",
			duration_ms: 15_000,
			self_rating: 3,
			ai_outcome: "fail",
			ai_score: 0.3,
			ai_feedback: null,
			prompt_text: null,
			user_response: null,
			notes: null,
		},
	];

	const stableAttempts: Attempt[] = [
		{
			id: "stab1",
			topic_id: "t_stable",
			mode_id: "active_recall",
			timestamp: "2026-11-15T12:00:00Z",
			duration_ms: 15_000,
			self_rating: 4,
			ai_outcome: "success",
			ai_score: 0.9,
			ai_feedback: null,
			prompt_text: null,
			user_response: null,
			notes: null,
		},
		{
			id: "stab2",
			topic_id: "t_stable",
			mode_id: "self_explanation",
			timestamp: "2026-11-24T12:00:00Z",
			duration_ms: 15_000,
			self_rating: 4,
			ai_outcome: "success",
			ai_score: 0.9,
			ai_feedback: null,
			prompt_text: null,
			user_response: null,
			notes: null,
		},
		{
			id: "stab3",
			topic_id: "t_stable",
			mode_id: "practical_transfer",
			timestamp: "2026-12-03T12:00:00Z",
			duration_ms: 15_000,
			self_rating: 4,
			ai_outcome: "success",
			ai_score: 0.9,
			ai_feedback: null,
			prompt_text: null,
			user_response: null,
			notes: null,
		},
	];

	const mFragile = computeTopicMastery("t_fragile", fragileAttempts, now);
	const mStable = computeTopicMastery("t_stable", stableAttempts, now);
	assert.ok(mStable.retention_score > mFragile.retention_score + 0.3);

	const sched = replayScheduleFromAttempts(stableAttempts)!;
	const summary = summarizeFsrsSchedule(sched, now);
	assert.ok(typeof summary.retrievability === "number");
	assert.ok(summary.retrievability >= 0 && summary.retrievability <= 1);
});

test("recommendStudyMode adapts across untried, overconfident/failed, comprehension-only, transfer-only, and FSRS due states", () => {
	const mkMastery = (overrides: Partial<ReturnType<typeof computeTopicMastery>> = {}) => ({
		...computeTopicMastery("t_mode", []),
		...overrides,
	});
	const mkAtt = (
		id: string,
		mode_id: Attempt["mode_id"],
		ai_outcome: Attempt["ai_outcome"],
		self_rating: Attempt["self_rating"] = 3,
	): Attempt => ({
		id,
		topic_id: "t_mode",
		mode_id,
		timestamp: "2026-12-06T12:00:00Z",
		duration_ms: 10_000,
		self_rating,
		ai_outcome,
		ai_score: ai_outcome === "success" ? 0.9 : ai_outcome === "partial" ? 0.5 : 0.2,
		ai_feedback: null,
		prompt_text: null,
		user_response: null,
		notes: null,
	});

	assert.equal(
		recommendStudyMode({ mastery: mkMastery({ attempt_count: 0 }), attempts: [], neighborCount: 0 }).mode_id,
		"active_recall",
	);

	assert.equal(
		recommendStudyMode({
			mastery: mkMastery({ attempt_count: 1, calibration_gap: 0.45 }),
			attempts: [mkAtt("a1", "active_recall", "partial", 4)],
			neighborCount: 2,
		}).mode_id,
		"self_explanation",
	);

	assert.equal(
		recommendStudyMode({
			mastery: mkMastery({ attempt_count: 1, calibration_gap: 0.1 }),
			attempts: [mkAtt("a1", "self_explanation", "fail", 1)],
			neighborCount: 2,
		}).mode_id,
		"active_recall",
	);

	assert.equal(
		recommendStudyMode({
			mastery: mkMastery({ attempt_count: 1, comprehension_score: 0.85, transfer_score: 0 }),
			attempts: [mkAtt("a1", "active_recall", "success", 3)],
			neighborCount: 2,
		}).mode_id,
		"interleaving",
	);

	assert.equal(
		recommendStudyMode({
			mastery: mkMastery({ attempt_count: 1, comprehension_score: 0.85, transfer_score: 0 }),
			attempts: [mkAtt("a1", "active_recall", "success", 3)],
			neighborCount: 0,
		}).mode_id,
		"practical_transfer",
	);

	assert.equal(
		recommendStudyMode({
			mastery: mkMastery({ attempt_count: 1, transfer_score: 0.85, comprehension_score: 0 }),
			attempts: [mkAtt("a1", "practical_transfer", "success", 3)],
			neighborCount: 0,
		}).mode_id,
		"self_explanation",
	);

	const dueHigh = recommendStudyMode({
		mastery: mkMastery({
			attempt_count: 3,
			comprehension_score: 0.85,
			transfer_score: 0.8,
			overall_score: 0.82,
		}),
		attempts: [
			mkAtt("a1", "active_recall", "success", 4),
			mkAtt("a2", "practical_transfer", "success", 4),
			mkAtt("a3", "active_recall", "success", 4),
		],
		neighborCount: 2,
		fsrs: {
			state: 2,
			due_at: "2026-12-06T00:00:00Z",
			is_due: true,
			overdue_days: 1,
			scheduled_days: 5,
			reps: 3,
			lapses: 0,
			stability: 5,
			difficulty: 4,
			retrievability: 0.85,
		},
	});
	assert.notEqual(dueHigh.mode_id, "active_recall");

	// recommendNextTopics should populate recommended_mode and recommended_mode_reason
	const radar = computeSkillRadar(
		DEFAULT_CAREER_GOALS,
		[{ id: "t_mode", title: "Page Tables", canonical_key: "page-tables", summary: "", document_id: null, section_ref: null, status: "not_started", created_at: "2026-12-06T00:00:00Z" }],
		[{ topic_id: "t_mode", domain_area: "operating_systems", weight: 1 }],
		new Map(),
	);
	const recRes = recommendNextTopics({
		topics: [{ id: "t_mode", title: "Page Tables", canonical_key: "page-tables", summary: "", document_id: null, section_ref: null, status: "not_started", created_at: "2026-12-06T00:00:00Z" }],
		topicDomains: [{ topic_id: "t_mode", domain_area: "operating_systems", weight: 1 }],
		relations: [],
		masteryByTopic: new Map(),
		radar,
	});
	assert.equal(recRes.recommendations[0]!.recommended_mode, "active_recall");
	assert.ok(recRes.recommendations[0]!.recommended_mode_reason.length > 0);
});

test("computeTopicMastery prefers confidence_pre over post-feedback self_rating for calibration_gap", () => {
	const now = new Date("2026-12-06T12:00:00Z");
	const att: Attempt = {
		id: "conf_1",
		topic_id: "t_conf",
		mode_id: "active_recall",
		timestamp: "2026-12-06T11:00:00Z",
		duration_ms: 12_000,
		confidence_pre: 4,
		self_rating: 1,
		ai_outcome: "fail",
		ai_score: 0.2,
		ai_feedback: "Overconfident before feedback, honest FSRS rating after.",
		prompt_text: null,
		user_response: null,
		notes: null,
	};
	const mPre = computeTopicMastery("t_conf", [att], now);
	assert.equal(mPre.calibration_gap, 0.8);

	const mFallback = computeTopicMastery(
		"t_conf",
		[{ ...att, id: "conf_2", confidence_pre: null }],
		now,
	);
	assert.equal(mFallback.calibration_gap, -0.2);
});

test("collectPrerequisiteAncestors returns strict ancestors in foundational-first topological order", () => {
	const edges = [
		{ source_topic_id: "A", target_topic_id: "B", relation_type: "prerequisite_of" as const, status: "approved" as const },
		{ source_topic_id: "B", target_topic_id: "C", relation_type: "prerequisite_of" as const, status: "approved" as const },
		{ source_topic_id: "C", target_topic_id: "Target", relation_type: "prerequisite_of" as const, status: "approved" as const },
		{ source_topic_id: "X", target_topic_id: "Y", relation_type: "prerequisite_of" as const, status: "approved" as const },
		{ source_topic_id: "Z", target_topic_id: "Target", relation_type: "prerequisite_of" as const, status: "rejected" as const },
	];
	assert.deepEqual(collectPrerequisiteAncestors("Target", edges), ["A", "B", "C"]);
	assert.deepEqual(collectPrerequisiteAncestors("A", edges), []);
});

test("wouldCreateRelationCycle guards part_of cycles and findCrossBookCandidates prevents Hit/Miss false positives", () => {
	const partOfEdges = [
		{ source_topic_id: "A", target_topic_id: "B", relation_type: "part_of" as const, status: "approved" as const },
	];
	assert.equal(wouldCreateRelationCycle(partOfEdges, "B", "A", "part_of"), true);
	assert.equal(wouldCreateRelationCycle(partOfEdges, "C", "A", "part_of"), false);

	const ostep = [
		{ id: "o_miss", title: "Handling TLB Misses", canonical_key: "handling-tlb-misses" },
	];
	const csapp = [
		{ id: "c_hit", title: "TLB Hit Handling", canonical_key: "tlb-hit-handling" },
		{ id: "c_miss", title: "TLB Miss Handling", canonical_key: "tlb-miss-handling" },
	];
	const cands = findCrossBookCandidates(ostep, csapp);
	assert.equal(
		cands.some((c) => c.source_topic_id === "o_miss" && c.target_topic_id === "c_miss"),
		true,
	);
	assert.equal(
		cands.some((c) => c.source_topic_id === "o_miss" && c.target_topic_id === "c_hit"),
		false,
	);
});

test("recommendNextTopics deprioritizes structural part_of container nodes below atomic child topics", () => {
	const topics: Topic[] = [
		{ id: "sec_root", title: "Ch 19 - TLBs", canonical_key: "ch-19-tlbs", summary: "Chapter container", document_id: "d1", section_ref: "Ch 19", status: "not_started", created_at: "2026-12-06T00:00:00Z" },
		{ id: "child_hit", title: "TLB Hit", canonical_key: "tlb-hit", summary: "Fast hit path", document_id: "d1", section_ref: "Ch 19", status: "not_started", created_at: "2026-12-06T00:00:01Z" },
	];
	const topicDomains: TopicDomain[] = [
		{ topic_id: "sec_root", domain_area: "operating_systems", weight: 1 },
		{ topic_id: "child_hit", domain_area: "operating_systems", weight: 1 },
	];
	const relations: TopicRelation[] = [
		{
			id: "r_part",
			source_topic_id: "child_hit",
			target_topic_id: "sec_root",
			relation_type: "part_of",
			status: "approved",
			confidence: 1,
			evidence_chunk_id: null,
			rationale: null,
			created_at: "2026-12-06T00:00:00Z",
		},
	];
	const radar = computeSkillRadar(DEFAULT_CAREER_GOALS, topics, topicDomains, new Map());
	const res = recommendNextTopics({ topics, topicDomains, relations, masteryByTopic: new Map(), radar });
	assert.equal(res.recommendations[0]!.topic.id, "child_hit");
	assert.equal(res.recommendations[1]!.topic.id, "sec_root");
	assert.ok(res.recommendations[1]!.reasons.some((r) => /container/i.test(r)));
});

test("slow/hesitant recall latency triggers fluency flag, roadmap priority boost, fluency study mode, and doc filter", () => {
	const now = new Date("2026-12-07T12:00:00Z");

	const fastAttempts: Attempt[] = [
		{
			id: "fast1",
			topic_id: "t_fast",
			mode_id: "self_explanation",
			timestamp: "2026-12-06T12:00:00Z",
			duration_ms: 10_000,
			self_rating: 3,
			ai_outcome: "success",
			ai_score: 0.85,
			ai_feedback: null,
			prompt_text: null,
			user_response: null,
			notes: null,
		},
		{
			id: "fast2",
			topic_id: "t_fast",
			mode_id: "practical_transfer",
			timestamp: "2026-12-07T10:00:00Z",
			duration_ms: 9_000,
			self_rating: 3,
			ai_outcome: "success",
			ai_score: 0.85,
			ai_feedback: null,
			prompt_text: null,
			user_response: null,
			notes: null,
		},
	];

	const slowAvgAttempts: Attempt[] = [
		{
			...fastAttempts[0]!,
			id: "slow1",
			topic_id: "t_slow",
			duration_ms: 36_000,
		},
		{
			...fastAttempts[1]!,
			id: "slow2",
			topic_id: "t_slow",
			duration_ms: 38_000,
		},
	];

	const worseningTrendAttempts: Attempt[] = [
		{
			...fastAttempts[0]!,
			id: "trend1",
			topic_id: "t_trend",
			duration_ms: 10_000,
		},
		{
			...fastAttempts[1]!,
			id: "trend2",
			topic_id: "t_trend",
			duration_ms: 15_000, // +50% slower
		},
	];

	const mFast = computeTopicMastery("t_fast", fastAttempts, now);
	const mSlow = computeTopicMastery("t_slow", slowAvgAttempts, now);
	const mTrend = computeTopicMastery("t_trend", worseningTrendAttempts, now);

	assert.equal(mFast.is_slow_fluency, false);
	assert.equal(mSlow.is_slow_fluency, true);
	assert.equal(mTrend.is_slow_fluency, true);

	// recommendStudyMode detects solid accuracy + hesitant recall -> fluency mode
	const modeSlow = recommendStudyMode({
		mastery: mSlow,
		attempts: slowAvgAttempts,
		neighborCount: 0,
	});
	assert.equal(modeSlow.mode_id, "active_recall");
	assert.match(modeSlow.reason, /slow|hesitant|fluency/i);

	const modeSlowAfterActive = recommendStudyMode({
		mastery: mSlow,
		attempts: [
			{ ...slowAvgAttempts[0]!, mode_id: "practical_transfer" },
			{ ...slowAvgAttempts[1]!, mode_id: "active_recall" },
		],
		neighborCount: 0,
	});
	assert.equal(modeSlowAfterActive.mode_id, "practical_transfer");
	assert.match(modeSlowAfterActive.reason, /fluency/i);

	// recommendNextTopics gives +12 boost & fluency reason, attaches document_title, and filters by documentFilter
	const topics: Topic[] = [
		{ id: "t_fast", title: "Fast Topic", canonical_key: "fast-topic", summary: "", document_id: "doc_a", section_ref: null, status: "in_progress", created_at: "2026-12-06T00:00:00Z" },
		{ id: "t_slow", title: "Slow Topic", canonical_key: "slow-topic", summary: "", document_id: "doc_b", section_ref: null, status: "in_progress", created_at: "2026-12-06T00:00:00Z" },
	];
	const topicDomains: TopicDomain[] = [
		{ topic_id: "t_fast", domain_area: "operating_systems", weight: 1 },
		{ topic_id: "t_slow", domain_area: "operating_systems", weight: 1 },
	];
	const masteryByTopic = new Map([
		["t_fast", mFast],
		["t_slow", mSlow],
	]);
	const attemptsByTopic = new Map([
		["t_fast", fastAttempts],
		["t_slow", slowAvgAttempts],
	]);
	const radar = computeSkillRadar(DEFAULT_CAREER_GOALS, topics, topicDomains, masteryByTopic);
	const docTitles = new Map([
		["doc_a", "OSTEP Book"],
		["doc_b", "CSAPP Book"],
	]);

	const res = recommendNextTopics({
		topics,
		topicDomains,
		relations: [],
		masteryByTopic,
		attemptsByTopic,
		radar,
		documentTitleById: docTitles,
		now,
	});

	const slowRec = res.recommendations.find((r) => r.topic.id === "t_slow")!;
	const fastRec = res.recommendations.find((r) => r.topic.id === "t_fast")!;
	assert.equal(res.recommendations[0]!.topic.id, "t_slow");
	assert.ok(slowRec.priority_score >= fastRec.priority_score + 8);
	assert.ok(slowRec.reasons.some((r) => /Slow\/hesitant recall/i.test(r)));
	assert.equal(slowRec.document_title, "CSAPP Book");
	assert.equal(fastRec.document_title, "OSTEP Book");

	const filtered = recommendNextTopics({
		topics,
		topicDomains,
		relations: [],
		masteryByTopic,
		attemptsByTopic,
		radar,
		documentFilter: "doc_b",
		documentTitleById: docTitles,
		now,
	});
	assert.equal(filtered.recommendations.length, 1);
	assert.equal(filtered.recommendations[0]!.topic.id, "t_slow");
});
