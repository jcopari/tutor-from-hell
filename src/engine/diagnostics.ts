import {
	computeDownstreamDependents,
	computeSkillRadar,
	recommendNextTopics,
	summarizeFsrsSchedule,
	type Attempt,
	type DocumentSource,
	type DueReviewEntry,
	type StudyDiagnostics,
	type Topic,
	type TopicFsrsSummary,
	type TopicMastery,
	type TopicRelation,
} from "../core/index.ts";
import type { TutorStore } from "../store/sqlite.ts";

export interface GraphViewNode extends Topic {
	domains: string[];
	mastery: TopicMastery;
	fsrs: TopicFsrsSummary | null;
	downstream_count: number;
	is_bottleneck: boolean;
	document_title: string | null;
}

export interface GraphViewResult {
	documents: DocumentSource[];
	nodes: GraphViewNode[];
	edges: TopicRelation[];
}

export function getGraphView(
	store: TutorStore,
	options: { docFilter?: string; domainFilter?: string; now?: Date } = {},
): GraphViewResult {
	const now = options.now ?? new Date();
	const documents = store.listDocuments();
	const docTitleById = new Map(documents.map((d) => [d.id, d.title]));
	const topics = store.listTopics({
		documentId: options.docFilter,
		domainArea: options.domainFilter,
	});
	const topicIdSet = new Set(topics.map((t) => t.id));
	const allDomains = store.listTopicDomains();
	const domainsByTopic = new Map<string, string[]>();
	for (const td of allDomains) {
		const list = domainsByTopic.get(td.topic_id);
		if (list) list.push(td.domain_area);
		else domainsByTopic.set(td.topic_id, [td.domain_area]);
	}

	const masteryByTopic = store.getAllMastery(now);
	const scheduleByTopic = store.getAllSchedules();
	const allRelations = store.listRelations();
	const approvedPrereqs = allRelations.filter(
		(r) => r.relation_type === "prerequisite_of" && r.status === "approved",
	);
	const downstreamMap = computeDownstreamDependents(approvedPrereqs);

	const nodes: GraphViewNode[] = topics.map((topic) => {
		const mastery = masteryByTopic.get(topic.id)!;
		const sched = scheduleByTopic.get(topic.id);
		const fsrs = sched ? summarizeFsrsSchedule(sched, now) : null;
		const downstreamCount = downstreamMap.get(topic.id)?.size ?? 0;
		return {
			...topic,
			domains: domainsByTopic.get(topic.id) ?? [],
			mastery,
			fsrs,
			downstream_count: downstreamCount,
			is_bottleneck: downstreamCount > 0 && mastery.overall_score < 0.65,
			document_title: topic.document_id ? (docTitleById.get(topic.document_id) ?? null) : null,
		};
	});

	const edges = allRelations.filter(
		(r) => topicIdSet.has(r.source_topic_id) && topicIdSet.has(r.target_topic_id),
	);
	return { documents, nodes, edges };
}

export function getDiagnosticsReport(
	store: TutorStore,
	options: {
		domainFilter?: string;
		documentFilter?: string;
		roadmapLimit?: number;
		onlyDue?: boolean;
		now?: Date;
	} = {},
): StudyDiagnostics {
	const now = options.now ?? new Date();
	const topics = store.listTopics();
	const topicDomains = store.listTopicDomains();
	const relations = store.listRelations();
	const goals = store.listCareerGoals();
	const attempts = store.listAttempts();
	const documentTitleById = new Map(store.listDocuments().map((d) => [d.id, d.title]));
	const masteryByTopic = store.getAllMastery(now);
	const scheduleByTopic = store.getAllSchedules();

	const domainsByTopic = new Map<string, string[]>();
	for (const td of topicDomains) {
		const list = domainsByTopic.get(td.topic_id);
		if (list) {
			if (!list.includes(td.domain_area)) list.push(td.domain_area);
		} else {
			domainsByTopic.set(td.topic_id, [td.domain_area]);
		}
	}

	const attemptsByTopic = new Map<string, Attempt[]>();
	for (const att of attempts) {
		const list = attemptsByTopic.get(att.topic_id);
		if (list) list.push(att);
		else attemptsByTopic.set(att.topic_id, [att]);
	}

	const radar = computeSkillRadar(goals, topics, topicDomains, masteryByTopic);
	const { recommendations, bottlenecks } = recommendNextTopics({
		topics,
		topicDomains,
		relations,
		masteryByTopic,
		scheduleByTopic,
		attemptsByTopic,
		radar,
		domainFilter: options.domainFilter,
		documentFilter: options.documentFilter,
		documentTitleById,
		limit: options.roadmapLimit ?? 5,
		now,
		onlyDue: options.onlyDue,
	});

	const dueReviews: DueReviewEntry[] = [];
	const overconfidentTopics: Array<{ topic_id: string; title: string; calibration_gap: number }> = [];
	const slowTopics: Array<{ topic_id: string; title: string; avg_duration_ms: number }> = [];

	for (const topic of topics) {
		const domains = domainsByTopic.get(topic.id) ?? [];
		const sched = scheduleByTopic.get(topic.id);
		if (
			sched &&
			(!options.domainFilter || domains.includes(options.domainFilter)) &&
			(!options.documentFilter || topic.document_id === options.documentFilter)
		) {
			const fsrs = summarizeFsrsSchedule(sched, now);
			if (fsrs.is_due) {
				dueReviews.push({
					topic_id: topic.id,
					title: topic.title,
					fsrs,
					domains,
				});
			}
		}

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

	dueReviews.sort(
		(a, b) =>
			b.fsrs.overdue_days - a.fsrs.overdue_days ||
			a.topic_id.localeCompare(b.topic_id),
	);
	overconfidentTopics.sort((a, b) => b.calibration_gap - a.calibration_gap);
	slowTopics.sort((a, b) => b.avg_duration_ms - a.avg_duration_ms);

	return {
		radar,
		recommendations,
		due_reviews: dueReviews,
		due_count: dueReviews.length,
		bottlenecks,
		mode_stats: store.getModeStats(),
		overconfident_topics: overconfidentTopics,
		slow_topics: slowTopics,
		total_topics: topics.length,
		total_attempts: attempts.length,
	};
}
