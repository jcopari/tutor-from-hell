import { computeRetrievability, isDue, type FsrsSchedule } from "./fsrs.ts";
import { computeDownstreamDependents, topologicalSortTopics } from "./graph.ts";
import { isSlowFluency } from "./mastery.ts";
import type {
	Attempt,
	BottleneckReport,
	CareerGoal,
	DomainRadarEntry,
	RoadmapRecommendation,
	StudyModeId,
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

export interface RecommendedModeResult {
	mode_id: StudyModeId;
	reason: string;
}

/**
 * Count distinct semantic study neighbors (approved non-`part_of` edges) per topic.
 */
export function countStudyNeighbors(relations: ReadonlyArray<TopicRelation>): Map<string, number> {
	const neighbors = new Map<string, Set<string>>();
	const addEdge = (a: string, b: string) => {
		let set = neighbors.get(a);
		if (!set) {
			set = new Set();
			neighbors.set(a, set);
		}
		set.add(b);
	};
	for (const rel of relations) {
		if (rel.status !== "approved" || rel.relation_type === "part_of") continue;
		if (rel.source_topic_id === rel.target_topic_id) continue;
		addEdge(rel.source_topic_id, rel.target_topic_id);
		addEdge(rel.target_topic_id, rel.source_topic_id);
	}
	const counts = new Map<string, number>();
	for (const [id, set] of neighbors) {
		counts.set(id, set.size);
	}
	return counts;
}

/**
 * Adaptively choose the most informative study mode for a topic given mastery balance,
 * calibration gap, recent failure, graph neighbors, and FSRS due status.
 */
export function recommendStudyMode(input: {
	mastery: TopicMastery;
	attempts: ReadonlyArray<Attempt>;
	neighborCount: number;
	fsrs?: TopicFsrsSummary | null;
}): RecommendedModeResult {
	if (input.mastery.attempt_count === 0) {
		return {
			mode_id: "active_recall",
			reason: "First practice: establish baseline retrieval from memory.",
		};
	}

	const sorted = [...input.attempts].sort(
		(a, b) => a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id),
	);
	const lastAttempt = sorted[sorted.length - 1];
	const counts: Record<StudyModeId, number> = {
		active_recall: 0,
		self_explanation: 0,
		interleaving: 0,
		practical_transfer: 0,
	};
	for (const att of sorted) {
		counts[att.mode_id] = (counts[att.mode_id] ?? 0) + 1;
	}

	const lastFailed = Boolean(
		lastAttempt && (lastAttempt.ai_outcome === "fail" || lastAttempt.self_rating === 1),
	);
	const overconfident = (input.mastery.calibration_gap ?? 0) > 0.2;
	if (lastFailed || overconfident) {
		if (lastFailed && lastAttempt?.mode_id === "self_explanation") {
			return {
				mode_id: "active_recall",
				reason: "Drill core mechanisms and invariants after self-explanation miss.",
			};
		}
		return {
			mode_id: "self_explanation",
			reason: "Rebuild causal mental model after recent miss or overconfidence.",
		};
	}

	const hasComp = counts.active_recall + counts.self_explanation > 0;
	const hasTransfer = counts.interleaving + counts.practical_transfer > 0;

	if (
		hasComp &&
		input.mastery.comprehension_score >= 0.65 &&
		(!hasTransfer || input.mastery.transfer_score < 0.65)
	) {
		if (input.neighborCount > 0 && counts.interleaving <= counts.practical_transfer) {
			return {
				mode_id: "interleaving",
				reason: "Comprehension is solid; interleave with related graph neighbors to unlock full mastery.",
			};
		}
		return {
			mode_id: "practical_transfer",
			reason: "Comprehension is solid; apply the concept to a concrete scenario to unlock full mastery.",
		};
	}

	if (
		hasTransfer &&
		input.mastery.transfer_score >= 0.65 &&
		(!hasComp || input.mastery.comprehension_score < 0.65)
	) {
		if (counts.self_explanation <= counts.active_recall) {
			return {
				mode_id: "self_explanation",
				reason: "Transfer is strong; deepen first-principles explanation.",
			};
		}
		return {
			mode_id: "active_recall",
			reason: "Transfer is strong; reinforce direct memory retrieval.",
		};
	}

	if (isSlowFluency(input.mastery) && input.mastery.overall_score >= 0.65) {
		if (lastAttempt?.mode_id === "active_recall") {
			return {
				mode_id: "practical_transfer",
				reason: "Accuracy is solid but recall is slow/hesitant: drill rapid application for fluency.",
			};
		}
		return {
			mode_id: "active_recall",
			reason: "Accuracy is solid but recall is slow/hesitant: drill crisp retrieval for fluency.",
		};
	}

	if (input.fsrs?.is_due && input.mastery.overall_score >= 0.7) {
		const candidates: StudyModeId[] =
			input.neighborCount > 0
				? ["practical_transfer", "interleaving", "self_explanation", "active_recall"]
				: ["practical_transfer", "self_explanation", "active_recall"];
		candidates.sort((a, b) => {
			const diff = counts[a] - counts[b];
			if (diff !== 0) return diff;
			if (a === lastAttempt?.mode_id) return 1;
			if (b === lastAttempt?.mode_id) return -1;
			return 0;
		});
		return {
			mode_id: candidates[0]!,
			reason: "FSRS review due: rotating study mode for desirable difficulty.",
		};
	}

	if (lastAttempt?.mode_id === "active_recall") {
		return {
			mode_id: "self_explanation",
			reason: "Strengthen understanding by explaining why the mechanism works.",
		};
	}
	return {
		mode_id: "active_recall",
		reason: "Reinforce core retrieval before advancing to transfer.",
	};
}

export interface RecommendNextInput {
	topics: ReadonlyArray<Topic>;
	topicDomains: ReadonlyArray<TopicDomain>;
	relations: ReadonlyArray<TopicRelation>;
	masteryByTopic: ReadonlyMap<string, TopicMastery>;
	scheduleByTopic?: ReadonlyMap<string, FsrsSchedule>;
	attemptsByTopic?: ReadonlyMap<string, ReadonlyArray<Attempt>>;
	radar: ReadonlyArray<DomainRadarEntry>;
	domainFilter?: string;
	documentFilter?: string;
	documentTitleById?: ReadonlyMap<string, string>;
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
	const neighborCountByTopic = countStudyNeighbors(input.relations);
	const containerTopicIds = new Set<string>();
	for (const rel of input.relations) {
		if (rel.relation_type === "part_of" && rel.status === "approved" && rel.source_topic_id !== rel.target_topic_id) {
			containerTopicIds.add(rel.target_topic_id);
		}
	}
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
		if (input.documentFilter && topic.document_id !== input.documentFilter) {
			continue;
		}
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
		const slowFluency = isSlowFluency(mastery);
		if (slowFluency) {
			const parts: string[] = [];
			if (mastery.avg_duration_ms !== null && mastery.avg_duration_ms >= 30_000) {
				parts.push(`${Math.round(mastery.avg_duration_ms / 1000)}s avg`);
			}
			if (mastery.duration_trend_pct !== null && mastery.duration_trend_pct >= 25) {
				parts.push(`+${mastery.duration_trend_pct}% slower`);
			}
			const detail = parts.join(", ") || "latency spike";
			reasons.push(`Slow/hesitant recall (${detail}) — practice fluency`);
		}
		const isPureContainer = containerTopicIds.has(topic.id) && downstreamCount === 0;
		if (isPureContainer) {
			reasons.push("Structural section container (prefer practicing its subtopics first)");
		}

		// Unlocked topics and weak root prerequisites outrank blocked topics.
		const gatePenalty = unlocked ? 0 : -100;
		const containerPenalty = isPureContainer ? -15 : 0;
		const fluencyBoost = slowFluency ? 12 : 0;
		const fsrsAdjustment = fsrs?.is_due
			? 40 + Math.min(30, fsrs.overdue_days * 5)
			: fsrs && fsrs.state === 2
				? -25
				: 0;
		const priorityScore = Number(
			(
				gatePenalty +
				containerPenalty +
				fluencyBoost +
				fsrsAdjustment +
				downstreamCount * 25 +
				(1 - mastery.overall_score) * 30 +
				overconfidence * 15 +
				maxDomainGap * 20 +
				topoBonus
			).toFixed(2),
		);

		const modeRec = recommendStudyMode({
			mastery,
			attempts: input.attemptsByTopic?.get(topic.id) ?? [],
			neighborCount: neighborCountByTopic.get(topic.id) ?? 0,
			fsrs,
		});

		candidates.push({
			topic,
			document_title: topic.document_id
				? (input.documentTitleById?.get(topic.document_id) ?? null)
				: null,
			mastery,
			fsrs,
			recommended_mode: modeRec.mode_id,
			recommended_mode_reason: modeRec.reason,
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
