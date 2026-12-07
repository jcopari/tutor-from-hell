/**
 * Pure domain contracts for tutor-from-hell.
 * Uses erasable TypeScript syntax only (Node native strip-types compatible).
 */

export type TopicStatus = "not_started" | "in_progress" | "consolidated";

export type RelationType =
	| "part_of"
	| "prerequisite_of"
	| "related_to"
	| "contrasts_with"
	| "deepens";

export type RelationStatus = "approved" | "suggested" | "rejected";

export type StudyModeId =
	| "active_recall"
	| "self_explanation"
	| "interleaving"
	| "practical_transfer";

/** 1=again, 2=hard, 3=good, 4=easy (FSRS-6 compatible self-rating scale). */
export type SelfRating = 1 | 2 | 3 | 4;

export type AiOutcome = "success" | "partial" | "fail";

export interface DocumentSource {
	id: string;
	title: string;
	file_path: string;
	checksum: string;
	domain_area: string;
	total_pages: number;
	extracted_at: string;
	warnings: string[];
}

export interface TocEntry {
	level: number;
	title: string;
	page: number;
}

export interface Chunk {
	id: string;
	document_id: string;
	chunk_index: number;
	section_ref: string;
	heading_path: string[];
	page_start: number;
	page_end: number;
	content: string;
	char_count: number;
	token_estimate: number;
}

export interface ExtractedDocumentBundle {
	schema_version: number;
	document: DocumentSource;
	toc: TocEntry[];
	chunks: Array<Omit<Chunk, "document_id">>;
}

export interface Topic {
	id: string;
	title: string;
	canonical_key: string;
	summary: string;
	document_id: string | null;
	section_ref: string | null;
	status: TopicStatus;
	created_at: string;
}

export interface TopicDomain {
	topic_id: string;
	domain_area: string;
	weight: number;
}

export interface TopicChunk {
	topic_id: string;
	chunk_id: string;
	relevance: number;
}

export interface TopicRelation {
	id: string;
	source_topic_id: string;
	target_topic_id: string;
	relation_type: RelationType;
	status: RelationStatus;
	confidence: number;
	evidence_chunk_id: string | null;
	rationale: string | null;
	created_at: string;
}

export interface CareerGoal {
	domain_area: string;
	label: string;
	target_level: number;
	weight: number;
}

export interface StudyMode {
	id: StudyModeId;
	name: string;
	prompt_goal: string;
}

export interface Attempt {
	id: string;
	topic_id: string;
	mode_id: StudyModeId;
	timestamp: string;
	duration_ms: number;
	confidence_pre?: SelfRating | null;
	self_rating: SelfRating;
	ai_outcome: AiOutcome | null;
	ai_score: number | null;
	ai_feedback: string | null;
	missing_concepts?: string[];
	prompt_text: string | null;
	user_response: string | null;
	notes: string | null;
}

export interface TopicMastery {
	topic_id: string;
	comprehension_score: number;
	retention_score: number;
	transfer_score: number;
	overall_score: number;
	attempt_count: number;
	distinct_days: number;
	avg_duration_ms: number | null;
	duration_trend_pct: number | null;
	calibration_gap: number | null;
	is_slow_fluency?: boolean;
	last_attempt_at: string | null;
	derived_status: TopicStatus;
}

export interface DomainRadarEntry {
	domain_area: string;
	label: string;
	current_score: number;
	target_level: number;
	gap: number;
	weight: number;
	topic_count: number;
	practiced_count: number;
	weakest_topic_ids: string[];
}

export interface TopicFsrsSummary {
	state: 0 | 1 | 2 | 3;
	due_at: string;
	is_due: boolean;
	overdue_days: number;
	scheduled_days: number;
	reps: number;
	lapses: number;
	stability: number;
	difficulty: number;
	retrievability: number;
}

export interface RoadmapRecommendation {
	topic: Topic;
	document_title?: string | null;
	mastery: TopicMastery;
	fsrs: TopicFsrsSummary | null;
	recommended_mode: StudyModeId;
	recommended_mode_reason: string;
	priority_score: number;
	unlocked: boolean;
	blocking_prerequisites: string[];
	downstream_count: number;
	domains: string[];
	reasons: string[];
}

export interface DueReviewEntry {
	topic_id: string;
	title: string;
	fsrs: TopicFsrsSummary;
	domains: string[];
}

export interface BottleneckReport {
	topic_id: string;
	title: string;
	overall_score: number;
	downstream_count: number;
	blocked_topic_ids: string[];
}

export interface ModeStatsEntry {
	mode_id: StudyModeId;
	attempt_count: number;
	fail_count: number;
	partial_count: number;
	success_count: number;
	fail_rate: number;
	avg_duration_ms: number | null;
}

export interface StudyDiagnostics {
	radar: DomainRadarEntry[];
	recommendations: RoadmapRecommendation[];
	due_reviews: DueReviewEntry[];
	due_count: number;
	bottlenecks: BottleneckReport[];
	mode_stats: ModeStatsEntry[];
	overconfident_topics: Array<{ topic_id: string; title: string; calibration_gap: number }>;
	slow_topics: Array<{ topic_id: string; title: string; avg_duration_ms: number }>;
	total_topics: number;
	total_attempts: number;
}

export const DEFAULT_STUDY_MODES: readonly StudyMode[] = [
	{
		id: "active_recall",
		name: "Active Recall",
		prompt_goal:
			"Retrieve core mechanisms, definitions, and invariants strictly from memory before seeing reference material.",
	},
	{
		id: "self_explanation",
		name: "Self-Explanation",
		prompt_goal:
			"Explain why the mechanism works, how it could be derived from first principles, and what breaks if an assumption changes.",
	},
	{
		id: "interleaving",
		name: "Interleaving",
		prompt_goal:
			"Compare, contrast, or combine this concept with related or prerequisite topics to sharpen pattern discrimination.",
	},
	{
		id: "practical_transfer",
		name: "Practical Transfer",
		prompt_goal:
			"Apply the concept to a concrete systems problem, code snippet, debugging trace, or architecture trade-off.",
	},
] as const;

export const DEFAULT_CAREER_GOALS: readonly CareerGoal[] = [
	{
		domain_area: "operating_systems",
		label: "Operating Systems",
		target_level: 0.85,
		weight: 1.0,
	},
	{
		domain_area: "computer_architecture",
		label: "Computer Architecture",
		target_level: 0.8,
		weight: 0.9,
	},
	{
		domain_area: "networking",
		label: "Networking",
		target_level: 0.8,
		weight: 0.9,
	},
	{
		domain_area: "algorithms_ds",
		label: "Algorithms & Data Structures",
		target_level: 0.85,
		weight: 1.0,
	},
	{
		domain_area: "databases",
		label: "Databases & Storage",
		target_level: 0.75,
		weight: 0.85,
	},
	{
		domain_area: "languages_tooling",
		label: "Languages & Tooling",
		target_level: 0.85,
		weight: 0.95,
	},
] as const;
