import {
	canonicalizeKey,
	type AiOutcome,
	type Attempt,
	type Chunk,
	type SelfRating,
	type StudyModeId,
	type Topic,
	type TopicMastery,
} from "../core/index.ts";
import type { LlmProvider } from "../llm/index.ts";
import type { TutorStore } from "../store/sqlite.ts";
import {
	buildEvaluationMessages,
	buildSideQuestionMessages,
	buildStudyChallengeMessages,
} from "./prompts.ts";

export interface StudyChallenge {
	topic: Topic;
	mode_id: StudyModeId;
	blind?: boolean;
	prompt: string;
	expected_points: string[];
	context_refs: Array<{ chunk_id: string; section_ref: string; page_start: number; page_end: number }>;
}

export interface StudyEvaluation {
	ai_outcome: AiOutcome;
	ai_score: number;
	missing_concepts: string[];
	feedback: string;
	reference_answer: string;
}

interface RawChallengePayload {
	prompt?: string;
	expected_points?: string[];
}

interface RawEvaluationPayload {
	ai_outcome?: string;
	ai_score?: number;
	missing_concepts?: string[];
	feedback?: string;
	reference_answer?: string;
}

function gatherChunksAndNeighbors(store: TutorStore, topicId: string): {
	chunks: Chunk[];
	neighbors: Array<{ title: string; relation_type: string; summary: string }>;
} {
	const chunks = store.getChunksForTopic(topicId);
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
	return { chunks, neighbors };
}

/**
 * Derive unresolved missing concepts across attempt history.
 * A strong success (>= 0.85 with no new missing_concepts) clears older unresolved gaps.
 */
export function extractUnresolvedGaps(
	attempts: ReadonlyArray<Attempt>,
	maxGaps: number = 6,
): string[] {
	const sorted = [...attempts].sort(
		(a, b) => a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id),
	);
	const active = new Map<string, string>();
	for (const att of sorted) {
		const gaps = (att.missing_concepts ?? []).map((s) => s.trim()).filter(Boolean);
		if (gaps.length === 0 && att.ai_outcome === "success" && (att.ai_score ?? 0) >= 0.85) {
			active.clear();
			continue;
		}
		for (const g of gaps) {
			const key = g.toLowerCase();
			active.delete(key);
			active.set(key, g);
		}
	}
	return [...active.values()].slice(-maxGaps);
}

/**
 * Promote textbook chunks whose text or section heading matches unresolved gaps.
 */
export function selectRelevantChunks(
	chunks: ReadonlyArray<Chunk>,
	unresolvedGaps: ReadonlyArray<string>,
	limit: number = 3,
): Chunk[] {
	if (chunks.length <= limit || unresolvedGaps.length === 0) {
		return chunks.slice(0, limit);
	}
	const gapTokens = new Set<string>();
	for (const gap of unresolvedGaps) {
		for (const tok of canonicalizeKey(gap).split("-")) {
			if (tok.length >= 3) gapTokens.add(tok);
		}
	}
	if (gapTokens.size === 0) {
		return chunks.slice(0, limit);
	}

	return chunks
		.map((chunk, idx) => {
			const haystack = `${chunk.section_ref} ${chunk.content}`.toLowerCase();
			let score = 0;
			for (const tok of gapTokens) {
				if (haystack.includes(tok)) score++;
			}
			return { chunk, idx, score };
		})
		.sort((a, b) => b.score - a.score || a.idx - b.idx)
		.slice(0, limit)
		.map((entry) => entry.chunk);
}

export async function generateStudyChallenge(
	store: TutorStore,
	llm: LlmProvider,
	topicId: string,
	modeId: StudyModeId,
	opts: { blind?: boolean } = {},
): Promise<StudyChallenge> {
	const topic = store.getTopic(topicId);
	if (!topic) {
		throw new Error(`Topic not found: ${topicId}`);
	}

	const { chunks, neighbors } = gatherChunksAndNeighbors(store, topicId);
	const recentAttempts = store.listAttempts({ topicId });
	const unresolvedGaps = extractUnresolvedGaps(recentAttempts);
	const prioritizedChunks = selectRelevantChunks(chunks, unresolvedGaps, 3);

	const raw = await llm.chatJson<RawChallengePayload>(
		buildStudyChallengeMessages({
			topic,
			modeId,
			chunks: prioritizedChunks,
			neighbors,
			recentAttempts,
			unresolvedGaps,
			blind: Boolean(opts.blind),
		}),
	);

	const prompt = (raw.prompt || "").trim();
	if (!prompt) {
		throw new Error("LLM returned an empty study challenge prompt.");
	}

	return {
		topic,
		mode_id: modeId,
		blind: Boolean(opts.blind),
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

function normalizeOutcome(raw: string | undefined, score: number): AiOutcome {
	if (raw === "success" || raw === "partial" || raw === "fail") {
		return raw;
	}
	if (score >= 0.75) return "success";
	if (score >= 0.4) return "partial";
	return "fail";
}

export async function evaluateStudyAnswer(
	store: TutorStore,
	llm: LlmProvider,
	challenge: StudyChallenge,
	userResponse: string,
): Promise<StudyEvaluation> {
	const { chunks } = gatherChunksAndNeighbors(store, challenge.topic.id);

	const raw = await llm.chatJson<RawEvaluationPayload>(
		buildEvaluationMessages({
			topic: challenge.topic,
			modeId: challenge.mode_id,
			prompt: challenge.prompt,
			expectedPoints: challenge.expected_points,
			userResponse,
			chunks,
		}),
	);

	const scoreRaw = typeof raw.ai_score === "number" && Number.isFinite(raw.ai_score) ? raw.ai_score : 0;
	const aiScore = Number(Math.max(0, Math.min(1, scoreRaw)).toFixed(3));
	const aiOutcome = normalizeOutcome(raw.ai_outcome, aiScore);

	return {
		ai_outcome: aiOutcome,
		ai_score: aiScore,
		missing_concepts: Array.isArray(raw.missing_concepts) ? raw.missing_concepts : [],
		feedback: (raw.feedback || "No feedback provided.").trim(),
		reference_answer: (raw.reference_answer || "").trim(),
	};
}

export function commitStudyAttempt(
	store: TutorStore,
	input: {
		topic_id: string;
		mode_id: StudyModeId;
		duration_ms: number;
		confidence_pre?: SelfRating | null;
		self_rating: SelfRating;
		ai_outcome?: AiOutcome | null;
		ai_score?: number | null;
		ai_feedback?: string | null;
		missing_concepts?: ReadonlyArray<string>;
		prompt_text?: string | null;
		user_response?: string | null;
		notes?: string | null;
	},
): { attempt: Attempt; mastery: TopicMastery } {
	return store.recordAttempt(input);
}

/**
 * Answer a clarifying mid-session question without mutating study attempt history.
 */
export async function answerSideQuestion(
	store: TutorStore,
	llm: LlmProvider,
	topicId: string,
	question: string,
	opts: { modeId?: StudyModeId; activePrompt?: string; blind?: boolean } = {},
): Promise<string> {
	const cleanQuestion = question.trim();
	if (!cleanQuestion) {
		throw new Error("Question cannot be empty.");
	}
	const topic = store.getTopic(topicId);
	if (!topic) {
		throw new Error(`Topic not found: ${topicId}`);
	}
	const chunks = store.getChunksForTopic(topicId);
	const raw = await llm.chat(
		buildSideQuestionMessages({
			topic,
			modeId: opts.modeId,
			activePrompt: opts.activePrompt,
			question: cleanQuestion,
			chunks,
			blind: Boolean(opts.blind),
		}),
	);
	return raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
}
