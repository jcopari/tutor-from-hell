import {
	collectPrerequisiteAncestors,
	type AiOutcome,
	type Topic,
	type TopicMastery,
} from "../core/index.ts";
import type { LlmProvider } from "../llm/index.ts";
import type { TutorStore } from "../store/sqlite.ts";
import { buildProbeQuestionMessages } from "./prompts.ts";
import type { StudyChallenge } from "./study.ts";

export interface ProbePlanStep {
	topic: Topic;
	mastery: TopicMastery;
	depth_from_target: number;
	needs_probe: boolean;
	reason: string;
}

export interface ProbePlan {
	target_topic: Topic;
	ancestors_total: number;
	steps: ProbePlanStep[];
}

export interface ProbeDiagnosis {
	status: "gap_found" | "ready";
	recommended_start_topic: Topic;
	failed_step_topic?: Topic;
	summary: string;
}

interface RawProbeChallengePayload {
	prompt?: string;
	expected_points?: string[];
}

/**
 * Build a foundational-first diagnostic plan over `prerequisite_of` ancestors of `targetTopicId`.
 */
export function buildProbePlan(
	store: TutorStore,
	targetTopicId: string,
	opts: { includeConsolidated?: boolean; maxSteps?: number; now?: Date } = {},
): ProbePlan {
	const targetTopic = store.getTopic(targetTopicId);
	if (!targetTopic) {
		throw new Error(`Topic not found: ${targetTopicId}`);
	}

	const now = opts.now ?? new Date();
	const allRelations = store.listRelations({ relationType: "prerequisite_of", status: "approved" });
	const orderedAncestors = collectPrerequisiteAncestors(targetTopicId, allRelations);
	const masteryByTopic = store.getAllMastery(now);

	// Shortest distance from targetTopicId along reversed prerequisite edges.
	const reverseAdj = new Map<string, string[]>();
	for (const rel of allRelations) {
		const list = reverseAdj.get(rel.target_topic_id);
		if (list) list.push(rel.source_topic_id);
		else reverseAdj.set(rel.target_topic_id, [rel.source_topic_id]);
	}
	const depthMap = new Map<string, number>();
	const bfsQueue: Array<{ id: string; depth: number }> = (reverseAdj.get(targetTopicId) ?? []).map((id) => ({
		id,
		depth: 1,
	}));
	while (bfsQueue.length > 0) {
		const { id, depth } = bfsQueue.shift()!;
		if (depthMap.has(id)) continue;
		depthMap.set(id, depth);
		for (const parent of reverseAdj.get(id) ?? []) {
			if (!depthMap.has(parent) && parent !== targetTopicId) {
				bfsQueue.push({ id: parent, depth: depth + 1 });
			}
		}
	}

	const steps: ProbePlanStep[] = [];
	for (const ancId of orderedAncestors) {
		const topic = store.getTopic(ancId);
		if (!topic) continue;
		const mastery = masteryByTopic.get(ancId)!;
		const isConsolidated = mastery.derived_status === "consolidated";
		if (!opts.includeConsolidated && isConsolidated) {
			continue;
		}
		const reason = isConsolidated
			? "Consolidated prerequisite (included via --all)"
			: mastery.attempt_count === 0
				? "Unpracticed prerequisite"
				: `Prerequisite mastery at ${Math.round(mastery.overall_score * 100)}%`;

		steps.push({
			topic,
			mastery,
			depth_from_target: depthMap.get(ancId) ?? 1,
			needs_probe: true,
			reason,
		});
	}

	const maxSteps = opts.maxSteps && opts.maxSteps > 0 ? opts.maxSteps : 5;
	return {
		target_topic: targetTopic,
		ancestors_total: orderedAncestors.length,
		steps: steps.slice(0, maxSteps),
	};
}

/**
 * Generate one concise diagnostic question checking readiness on `stepTopicId` toward `targetTopic`.
 */
export async function generateProbeChallenge(
	store: TutorStore,
	llm: LlmProvider,
	stepTopicId: string,
	targetTopic: Topic,
): Promise<StudyChallenge> {
	const stepTopic = store.getTopic(stepTopicId);
	if (!stepTopic) {
		throw new Error(`Topic not found: ${stepTopicId}`);
	}
	const chunks = store.getChunksForTopic(stepTopicId);
	const raw = await llm.chatJson<RawProbeChallengePayload>(
		buildProbeQuestionMessages({ stepTopic, targetTopic, chunks }),
	);
	const prompt = (raw.prompt || "").trim();
	if (!prompt) {
		throw new Error("LLM returned an empty probe question prompt.");
	}
	return {
		topic: stepTopic,
		mode_id: "active_recall",
		prompt,
		expected_points: Array.isArray(raw.expected_points) ? raw.expected_points : [],
		context_refs: chunks.map((c) => ({
			chunk_id: c.id,
			section_ref: c.section_ref,
			page_start: c.page_start,
			page_end: c.page_end,
		})),
	};
}

/**
 * Pinpoint the first foundational prerequisite where understanding breaks down, or confirm readiness.
 */
export function diagnoseProbeOutcome(
	stepsEvaluated: ReadonlyArray<{ topic: Topic; ai_outcome: AiOutcome; ai_score: number }>,
	targetTopic: Topic,
): ProbeDiagnosis {
	for (const step of stepsEvaluated) {
		if (step.ai_outcome === "fail" || step.ai_score < 0.6) {
			return {
				status: "gap_found",
				recommended_start_topic: step.topic,
				failed_step_topic: step.topic,
				summary: `Diagnostic gap detected at '${step.topic.title}' (score=${Math.round(step.ai_score * 100)}%).`,
			};
		}
	}
	return {
		status: "ready",
		recommended_start_topic: targetTopic,
		summary: `All ${stepsEvaluated.length} probed prerequisite(s) cleared for '${targetTopic.title}'.`,
	};
}
