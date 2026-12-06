import {
	computeSkillRadar,
	recommendNextTopics,
	type StudyDiagnostics,
} from "../core/index.ts";
import type { TutorStore } from "../store/sqlite.ts";

export function getDiagnosticsReport(
	store: TutorStore,
	options: { domainFilter?: string; roadmapLimit?: number; now?: Date } = {},
): StudyDiagnostics {
	const topics = store.listTopics();
	const topicDomains = store.listTopicDomains();
	const relations = store.listRelations();
	const goals = store.listCareerGoals();
	const attempts = store.listAttempts();
	const masteryByTopic = store.getAllMastery(options.now);

	const radar = computeSkillRadar(goals, topics, topicDomains, masteryByTopic);
	const { recommendations, bottlenecks } = recommendNextTopics({
		topics,
		topicDomains,
		relations,
		masteryByTopic,
		radar,
		domainFilter: options.domainFilter,
		limit: options.roadmapLimit ?? 5,
	});

	const overconfidentTopics: Array<{ topic_id: string; title: string; calibration_gap: number }> = [];
	const slowTopics: Array<{ topic_id: string; title: string; avg_duration_ms: number }> = [];

	for (const topic of topics) {
		const m = masteryByTopic.get(topic.id);
		if (!m || m.attempt_count === 0) continue;
		if (m.calibration_gap !== null && m.calibration_gap > 0.2) {
			overconfidentTopics.push({
				topic_id: topic.id,
				title: topic.title,
				calibration_gap: m.calibration_gap,
			});
		}
		if (m.avg_duration_ms !== null && m.avg_duration_ms >= 30_000) {
			slowTopics.push({
				topic_id: topic.id,
				title: topic.title,
				avg_duration_ms: m.avg_duration_ms,
			});
		}
	}

	overconfidentTopics.sort((a, b) => b.calibration_gap - a.calibration_gap);
	slowTopics.sort((a, b) => b.avg_duration_ms - a.avg_duration_ms);

	return {
		radar,
		recommendations,
		bottlenecks,
		mode_stats: store.getModeStats(),
		overconfident_topics: overconfidentTopics,
		slow_topics: slowTopics,
		total_topics: topics.length,
		total_attempts: attempts.length,
	};
}
