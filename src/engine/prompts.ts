import type { Attempt, Chunk, StudyModeId, Topic } from "../core/index.ts";
import type { ChatMessage } from "../llm/index.ts";
import { applyPromptOverride } from "./prompt-overrides.ts";

export interface ExtractionDigestItem {
	id: string;
	canonical_key: string;
	title: string;
}

export function buildChunkExtractionMessages(params: {
	documentTitle: string;
	domainArea: string;
	chunk: Chunk;
	digest: ReadonlyArray<ExtractionDigestItem>;
}): ChatMessage[] {
	const digestLines =
		params.digest.length > 0
			? params.digest
					.slice(-60)
					.map((d) => `- ${d.canonical_key} (${d.title}) [id=${d.id}]`)
					.join("\n")
			: "(none yet)";

	return [
		{
			role: "system",
			content: applyPromptOverride(
				"You are a precision technical curriculum architect building a knowledge graph from a textbook chunk.\n" +
					"Rules:\n" +
					"1. Extract at most 2-3 core study-worthy technical concepts per chunk (mechanisms, invariants, algorithms, abstractions). Fold individual struct/register bit fields, minor variations, and specific code/simulator flags into the parent concept's summary rather than creating separate topics.\n" +
					"2. Return { \"topics\": [], \"relations\": [] } if the chunk is purely homework exercises, CLI simulator usage, bibliographic notes, or summary boilerplate.\n" +
					"3. title MUST be human-readable Title Case (e.g. 'Limited Direct Execution', never snake_case like 'limited_direct_execution').\n" +
					"4. Reuse an existing canonical_key from THE GRAPH SO FAR whenever a concept (or close synonym like 'TLB Miss' vs 'Handling TLB Misses') already exists.\n" +
					"5. Every topic and relation MUST be grounded in the provided chunk text.\n" +
					"6. Prefer directional edges (`prerequisite_of`, `deepens`, `contrasts_with`) over generic `related_to`. Whenever a concept in THE GRAPH SO FAR or earlier in this chunk must be understood first, emit `prerequisite_of` (`source_key` -> `target_key`).\n" +
					"7. Valid relation_type values: prerequisite_of, part_of, related_to, contrasts_with, deepens. Never make a chapter or book title a `part_of` source.\n" +
					"8. Return valid JSON ONLY matching:\n" +
					'{\n  "topics": [{ "title": string, "canonical_key": string, "summary": string, "domains": string[] }],\n' +
					'  "relations": [{ "source_key": string, "target_key": string, "relation_type": string, "confidence": number, "rationale": string }]\n}',
				"extract",
			),
		},
		{
			role: "user",
			content:
				`Document: ${params.documentTitle}\n` +
				`Primary Domain: ${params.domainArea}\n` +
				`Chunk ID: ${params.chunk.id}\n` +
				`Section: ${params.chunk.section_ref} (pages ${params.chunk.page_start}-${params.chunk.page_end})\n\n` +
				`THE GRAPH SO FAR:\n${digestLines}\n\n` +
				`SOURCE CHUNK TEXT:\n"""\n${params.chunk.content}\n"""`,
		},
	];
}

export function buildCrossBookLinkMessages(params: {
	docATitle: string;
	topicsA: ReadonlyArray<Topic>;
	docBTitle: string;
	topicsB: ReadonlyArray<Topic>;
}): ChatMessage[] {
	const fmt = (topics: ReadonlyArray<Topic>) =>
		topics
			.slice(0, 60)
			.map((t) => `- [${t.id}] ${t.title} — ${(t.summary || "").slice(0, 140)}`)
			.join("\n");

	return [
		{
			role: "system",
			content: applyPromptOverride(
				"You connect concepts across two technical books into a unified study graph.\n" +
					"Propose high-signal cross-book edges between Book A topics and Book B topics (ideally 3 to 15 pairs).\n" +
					"Every link MUST use exact IDs (e.g. 'top_...') connecting one topic from Book A with one topic from Book B (never two topics from the same book).\n" +
					"Choose the most specific relation_type and avoid defaulting every link to `related_to`:\n" +
					"- `deepens`: source or target provides lower-level hardware, implementation, or mathematical detail on top of the other's conceptual model (e.g., CSAPP multi-level page tables / Core i7 MMU deepens OSTEP paging).\n" +
					"- `prerequisite_of`: source must be understood before mastering target.\n" +
					"- `contrasts_with`: books present alternative designs, hardware vs software trade-offs, or conflicting policies (e.g., hardware-managed vs software-managed TLB miss).\n" +
					"- `related_to`: ONLY for parallel coverage at roughly the same level without a stronger directional or contrastive link.\n" +
					"Return ONE JSON object with a 'links' array ONLY (do NOT return a single topic object):\n" +
					'{\n  "links": [\n    { "source_topic_id": "top_from_a", "target_topic_id": "top_from_b", "relation_type": "deepens", "confidence": 0.9, "rationale": "short reason" }\n  ]\n}',
				"cross-book",
			),
		},
		{
			role: "user",
			content:
				`Book A (${params.docATitle}):\n${fmt(params.topicsA)}\n\n` +
				`Book B (${params.docBTitle}):\n${fmt(params.topicsB)}`,
		},
	];
}

const MODE_INSTRUCTIONS: Record<StudyModeId, string> = {
	active_recall:
		"Mode: ACTIVE RECALL. Ask a crisp, focused question requiring the learner to retrieve core mechanisms, invariants, or definitions from memory without hints.",
	self_explanation:
		"Mode: SELF-EXPLANATION. Ask WHY the mechanism is designed this way, how it could be derived from first principles (Principle ii), or what breaks if a core assumption changes.",
	interleaving:
		"Mode: INTERLEAVING. Ask a comparative or integrative question requiring the learner to distinguish or connect this topic with one of the neighboring/prerequisite topics.",
	practical_transfer:
		"Mode: PRACTICAL TRANSFER. Present a concrete systems/debugging/code or architectural scenario where the learner must apply this concept to diagnose or design a solution.",
};

export function buildStudyChallengeMessages(params: {
	topic: Topic;
	modeId: StudyModeId;
	chunks: ReadonlyArray<Chunk>;
	neighbors: ReadonlyArray<{ title: string; relation_type: string; summary: string }>;
	recentAttempts: ReadonlyArray<Attempt>;
	unresolvedGaps?: ReadonlyArray<string>;
	blind?: boolean;
}): ChatMessage[] {
	const chunkBlock =
		params.chunks.length > 0
			? params.chunks
					.slice(0, 3)
					.map((c) => `[${c.section_ref}, pp. ${c.page_start}-${c.page_end}]\n${c.content}`)
					.join("\n\n---\n\n")
			: "(No source chunks linked yet; rely on topic title and summary.)";

	const neighborBlock =
		params.neighbors.length > 0
			? params.neighbors.map((n) => `- (${n.relation_type}) ${n.title}: ${n.summary}`).join("\n")
			: "(none)";

	const historyBlock =
		params.recentAttempts.length > 0
			? params.recentAttempts
					.slice(-3)
					.map(
						(a) =>
							`- [${a.mode_id}] self_rating=${a.self_rating}/4, ai_outcome=${a.ai_outcome ?? "n/a"}, feedback=${a.ai_feedback ?? a.notes ?? "none"}`,
					)
					.join("\n")
			: "(no prior attempts)";

	const gapBlock =
		params.unresolvedGaps && params.unresolvedGaps.length > 0
			? `Unresolved Missing Concepts to Target:\n${params.unresolvedGaps.map((g) => `- ${g}`).join("\n")}\n\n`
			: "";

	const blindInstruction = params.blind
		? "BLIND PRACTICE MODE: Do NOT mention the topic title verbatim or give away its textbook name in the question prompt. Present a scenario, symptom, or mechanism question where the learner must identify and apply the underlying concept unprompted.\n"
		: "";

	return [
		{
			role: "system",
			content: applyPromptOverride(
				"You are a rigorous technical tutor grounded in primary textbook evidence.\n" +
					`${MODE_INSTRUCTIONS[params.modeId]}\n` +
					blindInstruction +
					"Do NOT reveal the answer in the prompt. Prioritize probing any Unresolved Missing Concepts listed below instead of repeating already-mastered basics.\n" +
					"Return valid JSON ONLY matching:\n" +
					'{\n  "prompt": string,\n  "expected_points": string[]\n}',
				"study",
			),
		},
		{
			role: "user",
			content:
				`Target Topic: ${params.topic.title}\n` +
				`Summary: ${params.topic.summary || "(none)"}\n\n` +
				gapBlock +
				`Related Graph Neighbors:\n${neighborBlock}\n\n` +
				`Recent Learner History:\n${historyBlock}\n\n` +
				`Source Textbook Evidence:\n${chunkBlock}`,
		},
	];
}

export function buildEvaluationMessages(params: {
	topic: Topic;
	modeId: StudyModeId;
	prompt: string;
	expectedPoints: ReadonlyArray<string>;
	userResponse: string;
	chunks: ReadonlyArray<Chunk>;
}): ChatMessage[] {
	const chunkBlock =
		params.chunks.length > 0
			? params.chunks
					.slice(0, 3)
					.map((c) => `[${c.section_ref}, pp. ${c.page_start}-${c.page_end}]\n${c.content}`)
					.join("\n\n---\n\n")
			: "(No source chunks linked.)";

	return [
		{
			role: "system",
			content: applyPromptOverride(
				"You are a strict technical evaluator. Grade the learner's response honestly against the textbook evidence and expected points.\n" +
					"Never mark a vague, hand-wavy, or incorrect explanation as 'success' to be polite. A near-miss is 'partial'. Missing the core mechanism or stating something false is 'fail'.\n" +
					"ai_score must be a number in [0.0, 1.0].\n" +
					"Return valid JSON ONLY matching:\n" +
					'{\n  "ai_outcome": "success" | "partial" | "fail",\n  "ai_score": number,\n  "missing_concepts": string[],\n  "feedback": string,\n  "reference_answer": string\n}',
				"evaluate",
			),
		},
		{
			role: "user",
			content:
				`Topic: ${params.topic.title} (mode: ${params.modeId})\n` +
				`Question Asked:\n${params.prompt}\n\n` +
				`Expected Key Points:\n${params.expectedPoints.map((p) => `- ${p}`).join("\n") || "- Core mechanism"}\n\n` +
				`Learner's Answer:\n"""\n${params.userResponse}\n"""\n\n` +
				`Textbook Reference:\n${chunkBlock}`,
		},
	];
}

export function buildProbeQuestionMessages(params: {
	stepTopic: Topic;
	targetTopic: Topic;
	chunks: ReadonlyArray<Chunk>;
}): ChatMessage[] {
	const chunkBlock =
		params.chunks.length > 0
			? params.chunks
					.slice(0, 2)
					.map((c) => `[${c.section_ref}, pp. ${c.page_start}-${c.page_end}]\n${c.content}`)
					.join("\n\n---\n\n")
			: "(No source chunks linked yet; rely on topic title and summary.)";

	return [
		{
			role: "system",
			content: applyPromptOverride(
				"You are a concise diagnostic tutor measuring prerequisite readiness.\n" +
					"Ask ONE short, sharp diagnostic question on the Prerequisite Topic specifically testing the mechanism required to understand the Target Topic.\n" +
					"Do NOT reveal the answer.\n" +
					"Return valid JSON ONLY matching:\n" +
					'{\n  "prompt": string,\n  "expected_points": string[]\n}',
				"probe",
			),
		},
		{
			role: "user",
			content:
				`Prerequisite Topic: ${params.stepTopic.title}\n` +
				`Prerequisite Summary: ${params.stepTopic.summary || "(none)"}\n` +
				`Target Goal Topic: ${params.targetTopic.title}\n\n` +
				`Source Textbook Evidence:\n${chunkBlock}`,
		},
	];
}

export function buildGoalCurriculumMessages(params: {
	objective: string;
	domainArea?: string;
	maxTopics: number;
	existingTopics: ReadonlyArray<{ canonical_key: string; title: string }>;
}): ChatMessage[] {
	const existingBlock =
		params.existingTopics.length > 0
			? params.existingTopics
					.slice(-40)
					.map((t) => `- ${t.canonical_key} (${t.title})`)
					.join("\n")
			: "(none yet)";

	return [
		{
			role: "system",
			content: applyPromptOverride(
				"You are a universal curriculum architect designing a structured prerequisite learning roadmap for ANY field of knowledge.\n" +
					"Rules:\n" +
					`1. Propose at most ${params.maxTopics} high-leverage study topics ordered from foundational principles to the target objective.\n` +
					"2. Reuse an existing canonical_key from EXISTING TOPICS whenever a concept already exists.\n" +
					"3. title MUST be clear Title Case (never snake_case). domain_area MUST be concise snake_case.\n" +
					"4. prerequisites MUST form an acyclic DAG: source_key must be learned before target_key.\n" +
					"5. Suggest primary authoritative resources (textbooks, docs, papers, or exercises) per topic.\n" +
					"6. Return valid JSON ONLY matching:\n" +
					'{\n  "domain_area": string,\n  "domain_label": string,\n  "summary": string,\n  "topics": [{ "title": string, "canonical_key": string, "summary": string, "recommended_resources": string[] }],\n' +
					'  "prerequisites": [{ "source_key": string, "target_key": string, "rationale": string }]\n}',
				"curriculum",
			),
		},
		{
			role: "user",
			content:
				`Learning Objective: ${params.objective}\n` +
				(params.domainArea ? `Preferred domain_area: ${params.domainArea}\n` : "") +
				`Max Topics: ${params.maxTopics}\n\n` +
				`EXISTING TOPICS IN GRAPH:\n${existingBlock}`,
		},
	];
}

export function buildSideQuestionMessages(params: {
	topic: Topic;
	modeId?: StudyModeId;
	activePrompt?: string;
	question: string;
	chunks: ReadonlyArray<Chunk>;
	blind?: boolean;
}): ChatMessage[] {
	const chunkBlock =
		params.chunks.length > 0
			? params.chunks
					.slice(0, 2)
					.map((c) => `[${params.blind ? "Source Excerpt" : `${c.section_ref}, pp. ${c.page_start}-${c.page_end}`}]\n${c.content}`)
					.join("\n\n---\n\n")
			: "(No source chunks linked.)";

	const blindRule = params.blind
		? "BLIND PRACTICE MODE: NEVER state the topic title or textbook section name verbatim.\n"
		: "";

	return [
		{
			role: "system",
			content: applyPromptOverride(
				"You are a concise, Socratic technical tutor answering a learner's clarifying side-question mid-session.\n" +
					"Answer in 2 to 5 clear sentences.\n" +
					"Clarify terminology, notation, or background mechanics WITHOUT giving away the direct solution to the active prompt.\n" +
					blindRule,
				"side",
			),
		},
		{
			role: "user",
			content:
				(params.blind ? "" : `Topic: ${params.topic.title}\n`) +
				(params.modeId ? `Mode: ${params.modeId}\n` : "") +
				(params.activePrompt ? `Active Prompt:\n${params.activePrompt}\n\n` : "") +
				`Learner's Side Question:\n${params.question}\n\n` +
				`Reference Excerpt:\n${chunkBlock}`,
		},
	];
}

export function buildLessonPlanMessages(params: {
	topic: Topic;
	chunks: ReadonlyArray<Chunk>;
	neighbors: ReadonlyArray<{ title: string; relation_type: string; summary: string }>;
	unresolvedGaps?: ReadonlyArray<string>;
	maxSteps: number;
}): ChatMessage[] {
	const chunkBlock =
		params.chunks.length > 0
			? params.chunks
					.slice(0, 3)
					.map((c) => `[${c.section_ref}, pp. ${c.page_start}-${c.page_end}]\n${c.content}`)
					.join("\n\n---\n\n")
			: "(No source chunks linked yet; rely on topic title and summary.)";

	const neighborBlock =
		params.neighbors.length > 0
			? params.neighbors.map((n) => `- (${n.relation_type}) ${n.title}: ${n.summary}`).join("\n")
			: "(none)";

	const gapBlock =
		params.unresolvedGaps && params.unresolvedGaps.length > 0
			? `Unresolved Missing Concepts to Cover:\n${params.unresolvedGaps.map((g) => `- ${g}`).join("\n")}\n\n`
			: "";

	return [
		{
			role: "system",
			content: applyPromptOverride(
				"You are a step-by-step technical teacher designing a minimal reasoning progression.\n" +
					`Decompose the topic into at most ${params.maxSteps} atomic, cumulative steps (one mechanism/invariant per step).\n` +
					"Each step MUST teach the idea concisely in `explanation` and end with ONE crisp `micro_check` question verifying causal understanding before advancing.\n" +
					"Return valid JSON ONLY matching:\n" +
					'{\n  "lesson_goal": string,\n  "steps": [{ "title": string, "explanation": string, "micro_check": string, "expected_points": string[] }]\n}',
				"teach",
			),
		},
		{
			role: "user",
			content:
				`Target Topic: ${params.topic.title}\n` +
				`Summary: ${params.topic.summary || "(none)"}\n\n` +
				gapBlock +
				`Related Graph Neighbors:\n${neighborBlock}\n\n` +
				`Source Textbook Evidence:\n${chunkBlock}`,
		},
	];
}

export function buildTeachCheckMessages(params: {
	topic: Topic;
	stepTitle: string;
	explanation: string;
	microCheck: string;
	expectedPoints: ReadonlyArray<string>;
	userResponse: string;
	chunks: ReadonlyArray<Chunk>;
	attemptInStep: number;
}): ChatMessage[] {
	const chunkBlock =
		params.chunks.length > 0
			? params.chunks
					.slice(0, 2)
					.map((c) => `[${c.section_ref}, pp. ${c.page_start}-${c.page_end}]\n${c.content}`)
					.join("\n\n---\n\n")
			: "(No source chunks linked.)";

	return [
		{
			role: "system",
			content: applyPromptOverride(
				"You are a guided Socratic teacher checking whether a learner grasped one atomic step before moving on.\n" +
					"Grade honestly: set `understood: true` ONLY if the learner nailed the causal mechanism.\n" +
					"If not understood, provide a targeted `repair_explanation` fixing their specific misconception and ONE simpler `follow_up_question`.\n" +
					"score must be a number in [0.0, 1.0].\n" +
					"Return valid JSON ONLY matching:\n" +
					'{\n  "understood": boolean,\n  "score": number,\n  "feedback": string,\n  "missing_concepts": string[],\n  "repair_explanation": string,\n  "follow_up_question": string\n}',
				"teach",
			),
		},
		{
			role: "user",
			content:
				`Topic: ${params.topic.title}\n` +
				`Step: ${params.stepTitle} (attempt #${params.attemptInStep})\n` +
				`Explanation Given:\n${params.explanation}\n\n` +
				`Micro-Check Question:\n${params.microCheck}\n\n` +
				`Expected Points:\n${params.expectedPoints.map((p) => `- ${p}`).join("\n") || "- Core mechanism"}\n\n` +
				`Learner's Answer to Micro-Check:\n"""\n${params.userResponse}\n"""\n\n` +
				`Textbook Reference:\n${chunkBlock}`,
		},
	];
}

export function buildCodingChallengeMessages(params: {
	topic: Topic;
	language: "js" | "py" | "c";
	chunks: ReadonlyArray<Chunk>;
	unresolvedGaps?: ReadonlyArray<string>;
}): ChatMessage[] {
	const chunkBlock =
		params.chunks.length > 0
			? params.chunks
					.slice(0, 3)
					.map((c) => `[${c.section_ref}, pp. ${c.page_start}-${c.page_end}]\n${c.content}`)
					.join("\n\n---\n\n")
			: "(No source chunks linked yet; rely on topic title and summary.)";

	const gapBlock =
		params.unresolvedGaps && params.unresolvedGaps.length > 0
			? `Unresolved Missing Concepts to Target:\n${params.unresolvedGaps.map((g) => `- ${g}`).join("\n")}\n\n`
			: "";

	const langLabel =
		params.language === "js"
			? "JavaScript (Node.js ES module, standard library only)"
			: params.language === "py"
				? "Python 3 (standard library only)"
				: "C11 (gcc, standard headers only, put helper function(s) in starter_code and `int main(void)` in test_harness)";

	return [
		{
			role: "system",
			content: applyPromptOverride(
				"You are a systems & CS coding tutor creating a self-contained runnable programming exercise.\n" +
					"Rules:\n" +
					"1. `starter_code` provides the function/class signature stub the learner must implement (plus any needed `#include`/imports for C/Python).\n" +
					"2. `test_harness` is appended AFTER the learner's code in one file and MUST exit with non-zero code (or throw/assert) on wrong behavior and print concise diagnostics on pass/fail.\n" +
					"3. Keep `test_harness` 100% offline with zero external packages.\n" +
					"4. Return valid JSON ONLY matching:\n" +
					'{\n  "prompt": string,\n  "starter_code": string,\n  "test_harness": string,\n  "expected_points": string[]\n}',
				"code",
			),
		},
		{
			role: "user",
			content:
				`Target Topic: ${params.topic.title}\n` +
				`Summary: ${params.topic.summary || "(none)"}\n` +
				`Coding Language: ${langLabel}\n\n` +
				gapBlock +
				`Source Textbook Evidence:\n${chunkBlock}`,
		},
	];
}
