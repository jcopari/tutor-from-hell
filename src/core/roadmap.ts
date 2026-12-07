import { computeRetrievability, isDue, type FsrsSchedule } from "./fsrs.ts";
import { computeDownstreamDependents, topologicalSortTopics } from "./graph.ts";
import type {
	BottleneckReport,
	CareerGoal,
	DomainRadarEntry,
	RoadmapRecommendation,
	Topic,
	TopicDomain,
	TopicFsrsSummary,
	TopicMastery,
	TopicRelation,
} from "./types.ts";

export function summarizeFsrsSchedule(
	schedule: FsrsSchedule,
	now: Date = new Date(),
): TopicFsrsSummary {
	const nowMs = now.getTime();
	const dueBool = isDue(schedule, nowMs);
	const overdueDays = dueBool
		? Math.max(0, Number(((nowMs - schedule.due) / 86_400_000).toFixed(2)))
		: 0;
	return {
		state: schedule.state,
		due_at: new Date(schedule.due).toISOString(),
		is_due: dueBool,
		overdue_days: overdueDays,
		scheduled_days: schedule.scheduled_days,
		reps: schedule.reps,
		lapses: schedule.lapses,
		stability: schedule.stability,
		difficulty: schedule.difficulty,
		retrievability: Number(computeRetrievability(schedule, nowMs).toFixed(3)),
	};
}

/**
 * Compute the macro career Skill Radar comparing current topic mastery against career targets.
 */
export function computeSkillRadar(
	goals: ReadonlyArray<CareerGoal>,
	topics: ReadonlyArray<Topic>,
	topicDomains: ReadonlyArray<TopicDomain>,
	masteryByTopic: ReadonlyMap<string, TopicMastery>,
): DomainRadarEntry[] {
	const topicSet = new Set(topics.map((t) => t.id));
	const domainTopics = new Map<string, Array<{ topicId: string; weight: number }>>();

	for (const td of topicDomains) {
		if (!topicSet.has(td.topic_id)) {
			continue;
		}
		const list = domainTopics.get(td.domain_area);
		if (list) {
			list.push({ topicId: td.topic_id, weight: td.weight });
		} else {
			domainTopics.set(td.domain_area, [{ topicId: td.topic_id, weight: td.weight }]);
		}
	}

	return goals.map((goal) => {
		const entries = domainTopics.get(goal.domain_area) ?? [];
		if (entries.length === 0) {
			return {
				domain_area: goal.domain_area,
				label: goal.label,
				current_score: 0,
				target_level: goal.target_level,
				gap: goal.target_level,
				weight: goal.weight,
				topic_count: 0,
				practiced_count: 0,
				weakest_topic_ids: [],
			};
		}

		let weightedScore = 0;
		let totalWeight = 0;
		let practicedCount = 0;
		const scoredTopics: Array<{ topicId: string; score: number }> = [];

		for (const entry of entries) {
			const mastery = masteryByTopic.get(entry.topicId);
			const score = mastery?.overall_score ?? 0;
			if ((mastery?.attempt_count ?? 0) > 0) {
				practicedCount++;
			}
			const w = entry.weight > 0 ? entry.weight : 1;
			weightedScore += score * w;
			totalWeight += w;
			scoredTopics.push({ topicId: entry.topicId, score });
		}

		const currentScore = totalWeight > 0 ? Number((weightedScore / totalWeight).toFixed(3)) : 0;
		const gap = Number(Math.max(0, goal.target_level - currentScore).toFixed(3));
		scoredTopics.sort((a, b) => a.score - b.score || a.topicId.localeCompare(b.topicId));

		return {
			domain_area: goal.domain_area,
			label: goal.label,
			current_score: currentScore,
			target_level: goal.target_level,
			gap,
			weight: goal.weight,
			topic_count: entries.length,
			practiced_count: practicedCount,
			weakest_topic_ids: scoredTopics.slice(0, 3).map((t) => t.topicId),
		};
	});
}

export interface RecommendNextInput {
	topics: ReadonlyArray<Topic>;
	topicDomains: ReadonlyArray<TopicDomain>;
	relations: ReadonlyArray<TopicRelation>;
	masteryByTopic: ReadonlyMap<string, TopicMastery>;
	scheduleByTopic?: ReadonlyMap<string, FsrsSchedule>;
	radar: ReadonlyArray<DomainRadarEntry>;
	domainFilter?: string;
	limit?: number;
	now?: Date;
	onlyDue?: boolean;
}

const PREREQ_READY_THRESHOLD = 0.6;
const BOTTLENECK_THRESHOLD = 0.65;

/**
 * Recommend next study topics using topological prerequisite order + gap/bottleneck prioritization.
 */
export function recommendNextTopics(input: RecommendNextInput): {
	recommendations: RoadmapRecommendation[];
	bottlenecks: BottleneckReport[];
} {
	const limit = input.limit ?? 5;
	const topicMap = new Map(input.topics.map((t) => [t.id, t]));
	const domainsByTopic = new Map<string, string[]>();
	for (const td of input.topicDomains) {
		const list = domainsByTopic.get(td.topic_id);
		if (list) {
			if (!list.includes(td.domain_area)) list.push(td.domain_area);
		} else {
			domainsByTopic.set(td.topic_id, [td.domain_area]);
		}
	}

	const radarGapByDomain = new Map(input.radar.map((r) => [r.domain_area, r.gap * r.weight]));
	const approvedPrereqs = input.relations.filter(
		(r) => r.relation_type === "prerequisite_of" && r.status === "approved",
	);

	// Prerequisites of each topic: source_topic_id is prerequisite of target_topic_id.
	const prereqsOf = new Map<string, string[]>();
	for (const rel of approvedPrereqs) {
		if (!topicMap.has(rel.source_topic_id) || !topicMap.has(rel.target_topic_id)) {
			continue;
		}
		const list = prereqsOf.get(rel.target_topic_id);
		if (list) {
			if (!list.includes(rel.source_topic_id)) list.push(rel.source_topic_id);
		} else {
			prereqsOf.set(rel.target_topic_id, [rel.source_topic_id]);
		}
	}

	const downstreamMap = computeDownstreamDependents(approvedPrereqs);
	const topoOrder = topologicalSortTopics(
		input.topics.map((t) => t.id),
		approvedPrereqs,
	);
	const topoRank = new Map(topoOrder.map((id, idx) => [id, idx]));

	const emptyMastery = (topicId: string): TopicMastery => ({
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
		last_attempt_at: null,
		derived_status: "not_started",
	});

	// Identify bottlenecks: prerequisites blocking downstream topics with weak mastery.
	const bottlenecks: BottleneckReport[] = [];
	for (const [topicId, dependents] of downstreamMap) {
		const topic = topicMap.get(topicId);
		if (!topic || dependents.size === 0) continue;
		const mastery = input.masteryByTopic.get(topicId) ?? emptyMastery(topicId);
		if (mastery.overall_score < BOTTLENECK_THRESHOLD) {
			bottlenecks.push({
				topic_id: topicId,
				title: topic.title,
				overall_score: mastery.overall_score,
				downstream_count: dependents.size,
				blocked_topic_ids: [...dependents].sort(),
			});
		}
	}
	bottlenecks.sort(
		(a, b) =>
			b.downstream_count - a.downstream_count ||
			a.overall_score - b.overall_score ||
			a.topic_id.localeCompare(b.topic_id),
	);

	const candidates: RoadmapRecommendation[] = [];
	const totalTopics = Math.max(1, input.topics.length);
	const now = input.now ?? new Date();

	for (const topic of input.topics) {
		const domains = domainsByTopic.get(topic.id) ?? [];
		if (input.domainFilter && !domains.includes(input.domainFilter)) {
			continue;
		}

		const mastery = input.masteryByTopic.get(topic.id) ?? emptyMastery(topic.id);
		const schedule = input.scheduleByTopic?.get(topic.id);
		const fsrs = schedule ? summarizeFsrsSchedule(schedule, now) : null;

		if (input.onlyDue && !fsrs?.is_due) {
			continue;
		}
		if (mastery.derived_status === "consolidated" && !fsrs?.is_due) {
			continue;
		}

		const prereqs = prereqsOf.get(topic.id) ?? [];
		const blocking: string[] = [];
		for (const prereqId of prereqs) {
			const pm = input.masteryByTopic.get(prereqId) ?? emptyMastery(prereqId);
			if (pm.overall_score < PREREQ_READY_THRESHOLD && pm.derived_status !== "consolidated") {
				blocking.push(prereqId);
			}
		}

		const unlocked = blocking.length === 0;
		const downstreamCount = downstreamMap.get(topic.id)?.size ?? 0;
		const maxDomainGap =
			domains.length > 0 ? Math.max(...domains.map((d) => radarGapByDomain.get(d) ?? 0.5)) : 0.5;
		const overconfidence = Math.max(0, mastery.calibration_gap ?? 0);
		const rank = topoRank.get(topic.id) ?? totalTopics;
		const topoBonus = ((totalTopics - rank) / totalTopics) * 8;

		const reasons: string[] = [];
		if (unlocked) {
			reasons.push(prereqs.length === 0 ? "Root foundation topic (no pending prerequisites)" : "All prerequisites satisfied");
		} else {
			reasons.push(`Blocked by ${blocking.length} prerequisite(s): ${blocking.join(", ")}`);
		}

		if (fsrs?.is_due) {
			reasons.push(
				`FSRS review due (${fsrs.overdue_days > 0 ? `${fsrs.overdue_days}d overdue` : "due now"})`,
			);
		} else if (fsrs && fsrs.state === 2) {
			reasons.push(`Consolidating (next FSRS review ${fsrs.due_at.slice(0, 10)})`);
		}

		if (downstreamCount > 0 && mastery.overall_score < BOTTLENECK_THRESHOLD) {
			reasons.push(`Prerequisite bottleneck: unlocks ${downstreamCount} downstream topic(s)`);
		}
		if (mastery.attempt_count === 0) {
			reasons.push("Not practiced yet");
		} else if (mastery.overall_score < 0.6) {
			reasons.push(`Low mastery score (${Math.round(mastery.overall_score * 100)}%)`);
		}
		if (overconfidence > 0.2) {
			reasons.push(`Calibration alert: self-rating exceeds AI rubric (+${Math.round(overconfidence * 100)}%)`);
		}
		if (maxDomainGap > 0.2) {
			reasons.push("High career radar gap in target domain");
		}

		// Unlocked topics and weak root prerequisites outrank blocked topics.
		const gatePenalty = unlocked ? 0 : -100;
		const fsrsAdjustment = fsrs?.is_due
			? 40 + Math.min(30, fsrs.overdue_days * 5)
			: fsrs && fsrs.state === 2
				? -25
				: 0;
		const priorityScore = Number(
			(
				gatePenalty +
				fsrsAdjustment +
				downstreamCount * 25 +
				(1 - mastery.overall_score) * 30 +
				overconfidence * 15 +
				maxDomainGap * 20 +
				topoBonus
			).toFixed(2),
		);

		candidates.push({
			topic,
			mastery,
			fsrs,
			priority_score: priorityScore,
			unlocked,
			blocking_prerequisites: blocking,
			downstream_count: downstreamCount,
			domains,
			reasons,
		});
	}

	candidates.sort(
		(a, b) =>
			b.priority_score - a.priority_score ||
			(topoRank.get(a.topic.id) ?? 0) - (topoRank.get(b.topic.id) ?? 0),
	);

	return {
		recommendations: candidates.slice(0, limit),
		bottlenecks,
	};
}
