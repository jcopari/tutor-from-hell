import { computeRetrievability, replayScheduleFromAttempts } from "./fsrs.ts";
import type { Attempt, SelfRating, TopicMastery, TopicStatus } from "./types.ts";

export const SLOW_FLUENCY_AVG_MS = 30_000;
export const SLOW_FLUENCY_TREND_PCT = 25;

/**
 * Determine whether a practiced topic shows slow or worsening recall fluency.
 */
export function isSlowFluency(
	mastery: Pick<TopicMastery, "attempt_count" | "avg_duration_ms" | "duration_trend_pct" | "is_slow_fluency">,
): boolean {
	if (mastery.attempt_count === 0) return false;
	if (typeof mastery.is_slow_fluency === "boolean") {
		return mastery.is_slow_fluency;
	}
	return (
		(mastery.avg_duration_ms !== null && mastery.avg_duration_ms >= SLOW_FLUENCY_AVG_MS) ||
		(mastery.duration_trend_pct !== null && mastery.duration_trend_pct >= SLOW_FLUENCY_TREND_PCT)
	);
}

/**
 * Normalize Anki-style 1..4 self-rating to [0, 1].
 */
export function normalizeSelfRating(rating: SelfRating): number {
	return (rating - 1) / 3;
}

/**
 * Effective factual score of one attempt.
 * Prefers AI rubric score when available; blends gently if both are needed, or falls back to self-rating.
 */
export function attemptScore(attempt: Attempt): number {
	const selfScore = normalizeSelfRating(attempt.self_rating);
	if (attempt.ai_score !== null && Number.isFinite(attempt.ai_score)) {
		const clampedAi = Math.max(0, Math.min(1, attempt.ai_score));
		// AI rubric carries primary objective weight; self-rating adds difficulty/fluency nuance.
		return clamp01(clampedAi * 0.75 + selfScore * 0.25);
	}
	return selfScore;
}

function clamp01(value: number): number {
	return Math.max(0, Math.min(1, value));
}

function recencyWeightedMean(attempts: ReadonlyArray<Attempt>): number {
	if (attempts.length === 0) {
		return 0;
	}
	// Sorted oldest -> newest so newer attempts receive higher exponential weight.
	let weightedSum = 0;
	let weightTotal = 0;
	for (let i = 0; i < attempts.length; i++) {
		const weight = Math.pow(1.35, i);
		weightedSum += attemptScore(attempts[i]!) * weight;
		weightTotal += weight;
	}
	return weightTotal > 0 ? clamp01(weightedSum / weightTotal) : 0;
}

/**
 * Derive 3-dimensional mastery, fluency trends, and metacognitive calibration from attempt history.
 */
export function computeTopicMastery(
	topicId: string,
	attempts: ReadonlyArray<Attempt>,
	now: Date = new Date(),
): TopicMastery {
	const sorted = [...attempts]
		.filter((a) => a.topic_id === topicId)
		.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

	if (sorted.length === 0) {
		return {
			topic_id: topicId,
			comprehension_score: 0,
			retention_score: 0,
			transfer_score: 0,
			overall_score: 0,
			attempt_count: 0,
			distinct_days: 0,
			avg_duration_ms: null,
			duration_trend_pct: null,
			calibration_gap: null,
			is_slow_fluency: false,
			last_attempt_at: null,
			derived_status: "not_started",
		};
	}

	const comprehensionAttempts = sorted.filter(
		(a) => a.mode_id === "self_explanation" || a.mode_id === "active_recall",
	);
	const transferAttempts = sorted.filter(
		(a) => a.mode_id === "practical_transfer" || a.mode_id === "interleaving",
	);

	const comprehensionScore = recencyWeightedMean(comprehensionAttempts);
	const transferScore = recencyWeightedMean(transferAttempts);

	const distinctDaysSet = new Set(sorted.map((a) => a.timestamp.slice(0, 10)));
	const distinctDays = distinctDaysSet.size;
	const lastAttempt = sorted[sorted.length - 1]!;
	const lastTimeMs = Date.parse(lastAttempt.timestamp);
	const elapsedDays = Number.isFinite(lastTimeMs)
		? Math.max(0, (now.getTime() - lastTimeMs) / (1000 * 60 * 60 * 24))
		: 0;

	// Retention rewards multi-day spaced consolidation and decays according to FSRS-6 retrievability.
	const baseAccuracy = recencyWeightedMean(sorted);
	const spacingFactor = Math.min(1, 0.45 + 0.275 * (distinctDays - 1));
	const schedule = replayScheduleFromAttempts(sorted);
	const decayFactor =
		schedule && schedule.stability > 0
			? computeRetrievability(schedule, now.getTime())
			: Math.exp(-elapsedDays / 21);
	const retentionScore = clamp01(baseAccuracy * spacingFactor * decayFactor);

	// Overall score: only hits >= 0.75 when comprehension, retention, and/or transfer are genuinely exercised.
	const practicedDimensions: number[] = [];
	if (comprehensionAttempts.length > 0) practicedDimensions.push(comprehensionScore);
	if (transferAttempts.length > 0) practicedDimensions.push(transferScore);
	practicedDimensions.push(retentionScore);

	const rawBlend =
		comprehensionAttempts.length > 0 && transferAttempts.length > 0
			? comprehensionScore * 0.35 + retentionScore * 0.3 + transferScore * 0.35
			: practicedDimensions.reduce((sum, val) => sum + val, 0) / practicedDimensions.length;

	// Cap single-mode practice at 0.72 so passive/single-angle drill never falsely marks full mastery.
	const singleModeCap =
		comprehensionAttempts.length === 0 || transferAttempts.length === 0 ? 0.72 : 1.0;
	const overallScore = clamp01(Math.min(rawBlend, singleModeCap));

	// Duration & fluency trend.
	const durations = sorted.map((a) => a.duration_ms).filter((d) => Number.isFinite(d) && d > 0);
	const avgDurationMs =
		durations.length > 0
			? Math.round(durations.reduce((acc, d) => acc + d, 0) / durations.length)
			: null;

	let durationTrendPct: number | null = null;
	if (durations.length >= 2) {
		const mid = Math.floor(durations.length / 2);
		const older = durations.slice(0, mid);
		const recent = durations.slice(mid);
		const olderAvg = older.reduce((a, b) => a + b, 0) / older.length;
		const recentAvg = recent.reduce((a, b) => a + b, 0) / recent.length;
		if (olderAvg > 0) {
			durationTrendPct = Math.round(((recentAvg - olderAvg) / olderAvg) * 100);
		}
	}

	// Metacognitive calibration: positive gap = learner rated higher than AI rubric scored.
	const calibrated = sorted.filter((a) => a.ai_score !== null && Number.isFinite(a.ai_score));
	const calibrationGap =
		calibrated.length > 0
			? Number(
					(
						calibrated.reduce((sum, a) => {
							const ratingForCalibration =
								a.confidence_pre !== undefined && a.confidence_pre !== null
									? a.confidence_pre
									: a.self_rating;
							return (
								sum +
								(normalizeSelfRating(ratingForCalibration) -
									Math.max(0, Math.min(1, a.ai_score!)))
							);
						}, 0) / calibrated.length
					).toFixed(3),
				)
			: null;

	const slowFluencyFlag =
		(avgDurationMs !== null && avgDurationMs >= SLOW_FLUENCY_AVG_MS) ||
		(durationTrendPct !== null && durationTrendPct >= SLOW_FLUENCY_TREND_PCT);

	const practicedModes = new Set(sorted.map((a) => a.mode_id));
	let derivedStatus: TopicStatus = "in_progress";
	if (
		sorted.length >= 3 &&
		overallScore >= 0.75 &&
		distinctDays >= 2 &&
		practicedModes.size >= 2
	) {
		derivedStatus = "consolidated";
	}

	return {
		topic_id: topicId,
		comprehension_score: Number(comprehensionScore.toFixed(3)),
		retention_score: Number(retentionScore.toFixed(3)),
		transfer_score: Number(transferScore.toFixed(3)),
		overall_score: Number(overallScore.toFixed(3)),
		attempt_count: sorted.length,
		distinct_days: distinctDays,
		avg_duration_ms: avgDurationMs,
		duration_trend_pct: durationTrendPct,
		calibration_gap: calibrationGap,
		is_slow_fluency: slowFluencyFlag,
		last_attempt_at: lastAttempt.timestamp,
		derived_status: derivedStatus,
	};
}
