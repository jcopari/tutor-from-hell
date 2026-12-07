import type { AiOutcome, Chunk, Topic } from "../core/index.ts";
import type { LlmProvider } from "../llm/index.ts";
import type { TutorStore } from "../store/sqlite.ts";
import { buildLessonPlanMessages, buildTeachCheckMessages } from "./prompts.ts";
import { extractUnresolvedGaps, selectRelevantChunks } from "./study.ts";

export interface TeachStep {
	title: string;
	explanation: string;
	micro_check: string;
	expected_points: string[];
}

export interface LessonPlan {
	topic: Topic;
	lesson_goal: string;
	steps: TeachStep[];
	context_refs: Array<{ chunk_id: string; section_ref: string; page_start: number; page_end: number }>;
}

export interface TeachStepEvaluation {
	understood: boolean;
	score: number;
	feedback: string;
	missing_concepts: string[];
	repair_explanation: string;
	follow_up_question: string;
}

interface RawLessonPlanPayload {
	lesson_goal?: string;
	steps?: Array<{
		title?: string;
		explanation?: string;
		micro_check?: string;
		expected_points?: string[];
	}>;
}

interface RawTeachCheckPayload {
	understood?: boolean;
	score?: number;
	feedback?: string;
	missing_concepts?: string[];
	repair_explanation?: string;
	follow_up_question?: string;
}

export async function planLessonSteps(
	store: TutorStore,
	llm: LlmProvider,
	topicId: string,
	opts: { maxSteps?: number } = {},
): Promise<LessonPlan> {
	const topic = store.getTopic(topicId);
	if (!topic) {
		throw new Error(`Topic not found: ${topicId}`);
	}

	const maxSteps = Math.max(1, Math.min(8, Math.round(opts.maxSteps ?? 4)));
	const chunks = store.getChunksForTopic(topicId);
	const recentAttempts = store.listAttempts({ topicId });
	const unresolvedGaps = extractUnresolvedGaps(recentAttempts);
	const prioritizedChunks = selectRelevantChunks(chunks, unresolvedGaps, 3);

	const rels = store.listRelations({ topicId, status: "approved" });
	const neighbors: Array<{ title: string; relation_type: string; summary: string }> = [];
	for (const rel of rels) {
		const otherId = rel.source_topic_id === topicId ? rel.target_topic_id : rel.source_topic_id;
		const other = store.getTopic(otherId);
		if (other) {
			neighbors.push({
				title: other.title,
				relation_type: rel.relation_type,
				summary: other.summary,
			});
		}
	}

	const raw = await llm.chatJson<RawLessonPlanPayload>(
		buildLessonPlanMessages({
			topic,
			chunks: prioritizedChunks,
			neighbors,
			unresolvedGaps,
			maxSteps,
		}),
		{
			validateJson: (parsed) => {
				const p = parsed as RawLessonPlanPayload | null;
				if (!p || typeof p !== "object" || !Array.isArray(p.steps) || p.steps.length === 0) {
					return 'Expected JSON object with non-empty "steps" array.';
				}
				return null;
			},
		},
	);

	const steps: TeachStep[] = (raw.steps ?? [])
		.filter((s) => s && typeof s.explanation === "string" && typeof s.micro_check === "string")
		.slice(0, maxSteps)
		.map((s, idx) => ({
			title: (s.title || `Step ${idx + 1}`).trim(),
			explanation: s.explanation!.trim(),
			micro_check: s.micro_check!.trim(),
			expected_points: Array.isArray(s.expected_points)
				? s.expected_points.filter((p): p is string => typeof p === "string")
				: [],
		}));

	if (steps.length === 0) {
		throw new Error("LLM returned no valid teaching steps.");
	}

	return {
		topic,
		lesson_goal: (raw.lesson_goal || `Master ${topic.title} step by step`).trim(),
		steps,
		context_refs: prioritizedChunks.map((c: Chunk) => ({
			chunk_id: c.id,
			section_ref: c.section_ref,
			page_start: c.page_start,
			page_end: c.page_end,
		})),
	};
}

export async function evaluateTeachStep(
	store: TutorStore,
	llm: LlmProvider,
	plan: LessonPlan,
	stepIndex: number,
	userResponse: string,
	opts: { attemptInStep?: number } = {},
): Promise<TeachStepEvaluation> {
	const step = plan.steps[stepIndex];
	if (!step) {
		throw new Error(`Invalid teach step index: ${stepIndex}`);
	}
	const chunks = store.getChunksForTopic(plan.topic.id);

	const raw = await llm.chatJson<RawTeachCheckPayload>(
		buildTeachCheckMessages({
			topic: plan.topic,
			stepTitle: step.title,
			explanation: step.explanation,
			microCheck: step.micro_check,
			expectedPoints: step.expected_points,
			userResponse,
			chunks,
			attemptInStep: opts.attemptInStep ?? 1,
		}),
		{
			validateJson: (parsed) =>
				typeof parsed === "object" &&
				parsed !== null &&
				typeof (parsed as RawTeachCheckPayload).understood === "boolean"
					? null
					: 'Expected JSON object with boolean "understood", numeric "score", and "feedback".',
		},
	);

	const scoreRaw = typeof raw.score === "number" && Number.isFinite(raw.score) ? raw.score : 0;
	const score = Number(Math.max(0, Math.min(1, scoreRaw)).toFixed(3));
	const understood = typeof raw.understood === "boolean" ? raw.understood : score >= 0.75;

	return {
		understood,
		score,
		feedback: (raw.feedback || "").trim(),
		missing_concepts: Array.isArray(raw.missing_concepts)
			? raw.missing_concepts.filter((s): s is string => typeof s === "string")
			: [],
		repair_explanation: (raw.repair_explanation || "").trim(),
		follow_up_question: (raw.follow_up_question || "").trim(),
	};
}

export function summarizeTeachSession(
	results: ReadonlyArray<{ score: number; missing_concepts: ReadonlyArray<string> }>,
): {
	ai_outcome: AiOutcome;
	ai_score: number;
	missing_concepts: string[];
} {
	if (results.length === 0) {
		return { ai_outcome: "fail", ai_score: 0, missing_concepts: [] };
	}
	const avgScore = Number(
		(results.reduce((acc, r) => acc + r.score, 0) / results.length).toFixed(3),
	);
	const aiOutcome: AiOutcome =
		avgScore >= 0.75 ? "success" : avgScore >= 0.4 ? "partial" : "fail";
	const seen = new Set<string>();
	const missingConcepts: string[] = [];
	for (const r of results) {
		for (const item of r.missing_concepts) {
			const clean = item.trim();
			if (!clean) continue;
			const key = clean.toLowerCase();
			if (!seen.has(key)) {
				seen.add(key);
				missingConcepts.push(clean);
			}
		}
	}
	return {
		ai_outcome: aiOutcome,
		ai_score: avgScore,
		missing_concepts: missingConcepts,
	};
}
