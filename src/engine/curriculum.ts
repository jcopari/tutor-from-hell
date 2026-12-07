import { canonicalizeKey, normalizeTopicTitle, type Topic } from "../core/index.ts";
import type { LlmProvider } from "../llm/index.ts";
import type { TutorStore } from "../store/sqlite.ts";
import { buildGoalCurriculumMessages } from "./prompts.ts";

export interface GoalCurriculumOptions {
	objective: string;
	domainArea?: string;
	targetLevel?: number;
	weight?: number;
	maxTopics?: number;
}

export interface GoalCurriculumReport {
	domain_area: string;
	domain_label: string;
	summary: string;
	topics_created: number;
	topics_reused: number;
	relations_created: number;
	cycles_rejected: number;
	topics: Topic[];
	recommended_resources: string[];
}

interface RawCurriculumPayload {
	domain_area?: string;
	domain_label?: string;
	summary?: string;
	topics?: Array<{
		title?: string;
		canonical_key?: string;
		summary?: string;
		recommended_resources?: string[];
	}>;
	prerequisites?: Array<{
		source_key?: string;
		target_key?: string;
		rationale?: string;
	}>;
}

function toSnakeDomain(raw: string): string {
	const snake = canonicalizeKey(raw).replace(/-/g, "_");
	return snake || "general_study";
}

/**
 * Generate a domain CareerGoal, foundational-to-advanced DAG topics, and prerequisite links
 * directly from any natural-language learning objective.
 */
export async function generateGoalCurriculum(
	store: TutorStore,
	llm: LlmProvider,
	opts: GoalCurriculumOptions,
): Promise<GoalCurriculumReport> {
	const objective = opts.objective.trim();
	if (!objective) {
		throw new Error("Objective cannot be empty.");
	}

	const maxTopics = opts.maxTopics && opts.maxTopics > 0 ? Math.min(20, opts.maxTopics) : 8;
	const existingTopics = store.listTopics();
	const existingByKey = new Map<string, Topic>();
	for (const t of existingTopics) {
		if (!existingByKey.has(t.canonical_key) || t.document_id === null) {
			existingByKey.set(t.canonical_key, t);
		}
	}

	const raw = await llm.chatJson<RawCurriculumPayload>(
		buildGoalCurriculumMessages({
			objective,
			domainArea: opts.domainArea,
			maxTopics,
			existingTopics,
		}),
	);

	const domainArea = toSnakeDomain(opts.domainArea || raw.domain_area || objective);
	const domainLabel = (raw.domain_label || "").trim() || opts.domainArea || objective;
	const targetLevel =
		opts.targetLevel !== undefined && Number.isFinite(opts.targetLevel)
			? Math.max(0, Math.min(1, opts.targetLevel))
			: 0.85;
	const weight =
		opts.weight !== undefined && Number.isFinite(opts.weight) && opts.weight > 0 ? opts.weight : 1.0;

	store.upsertCareerGoal({
		domain_area: domainArea,
		label: domainLabel,
		target_level: targetLevel,
		weight,
	});

	let topicsCreated = 0;
	let topicsReused = 0;
	const createdOrReused: Topic[] = [];
	const topicIdByKey = new Map<string, string>();
	const resourceSet = new Set<string>();

	for (const item of (raw.topics ?? []).slice(0, maxTopics)) {
		if (!item || typeof item.title !== "string" || !item.title.trim()) continue;
		const normalizedTitle = normalizeTopicTitle(item.title);
		const key = canonicalizeKey(
			typeof item.canonical_key === "string" && item.canonical_key.trim()
				? item.canonical_key
				: normalizedTitle,
		);

		const existing = existingByKey.get(key);
		let topic: Topic;
		if (existing) {
			topic = existing;
			topicsReused++;
		} else {
			topic = store.upsertTopic({
				title: normalizedTitle,
				canonical_key: key,
				summary: typeof item.summary === "string" ? item.summary.trim() : "",
				document_id: null,
				section_ref: `goal:${domainArea}`,
			});
			existingByKey.set(key, topic);
			topicsCreated++;
		}

		store.addTopicDomain(topic.id, domainArea, 1.0);
		topicIdByKey.set(key, topic.id);
		if (!createdOrReused.some((t) => t.id === topic.id)) {
			createdOrReused.push(topic);
		}

		if (Array.isArray(item.recommended_resources)) {
			for (const res of item.recommended_resources) {
				if (typeof res === "string" && res.trim()) {
					resourceSet.add(res.trim());
				}
			}
		}
	}

	let relationsCreated = 0;
	let cyclesRejected = 0;
	for (const edge of raw.prerequisites ?? []) {
		if (
			!edge ||
			typeof edge.source_key !== "string" ||
			typeof edge.target_key !== "string" ||
			!edge.source_key.trim() ||
			!edge.target_key.trim()
		) {
			continue;
		}
		const srcKey = canonicalizeKey(edge.source_key);
		const tgtKey = canonicalizeKey(edge.target_key);
		const srcId = topicIdByKey.get(srcKey) ?? existingByKey.get(srcKey)?.id;
		const tgtId = topicIdByKey.get(tgtKey) ?? existingByKey.get(tgtKey)?.id;
		if (!srcId || !tgtId || srcId === tgtId) continue;

		try {
			store.addRelation({
				source_topic_id: srcId,
				target_topic_id: tgtId,
				relation_type: "prerequisite_of",
				status: "approved",
				confidence: 0.85,
				rationale: typeof edge.rationale === "string" ? edge.rationale.trim() : null,
			});
			relationsCreated++;
		} catch (err) {
			if (err instanceof Error && err.message.includes("Cycle rejected")) {
				cyclesRejected++;
			} else {
				throw err;
			}
		}
	}

	return {
		domain_area: domainArea,
		domain_label: domainLabel,
		summary: typeof raw.summary === "string" ? raw.summary.trim() : "",
		topics_created: topicsCreated,
		topics_reused: topicsReused,
		relations_created: relationsCreated,
		cycles_rejected: cyclesRejected,
		topics: createdOrReused,
		recommended_resources: [...resourceSet],
	};
}
