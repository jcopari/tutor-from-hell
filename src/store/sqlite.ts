import { mkdirSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
	canonicalizeKey,
	computeTopicMastery,
	DEFAULT_CAREER_GOALS,
	DEFAULT_STUDY_MODES,
	replayScheduleFromAttempts,
	wouldCreateRelationCycle,
	type AiOutcome,
	type Attempt,
	type CareerGoal,
	type Chunk,
	type DocumentSource,
	type ExtractedDocumentBundle,
	type FsrsSchedule,
	type ModeStatsEntry,
	type RelationStatus,
	type RelationType,
	type SelfRating,
	type StudyMode,
	type StudyModeId,
	type Topic,
	type TopicChunk,
	type TopicDomain,
	type TopicMastery,
	type TopicRelation,
	type TopicStatus,
} from "../core/index.ts";

export function defaultDbPath(): string {
	return process.env.TFH_DB_PATH || path.join(process.cwd(), ".tfh", "tutor.db");
}

type SqlRow = Record<string, unknown>;

function asString(v: unknown): string {
	return typeof v === "string" ? v : String(v ?? "");
}

function asNullableString(v: unknown): string | null {
	return typeof v === "string" ? v : null;
}

function asNumber(v: unknown): number {
	return typeof v === "number" ? v : Number(v ?? 0);
}

function asNullableNumber(v: unknown): number | null {
	return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function parseJsonArray<T>(raw: unknown, fallback: T[]): T[] {
	if (typeof raw !== "string" || !raw) return fallback;
	try {
		const parsed: unknown = JSON.parse(raw);
		return Array.isArray(parsed) ? (parsed as T[]) : fallback;
	} catch {
		return fallback;
	}
}

export class TutorStore {
	readonly dbPath: string;
	readonly db: DatabaseSync;

	constructor(dbPath: string = defaultDbPath()) {
		this.dbPath = dbPath;
		if (dbPath !== ":memory:") {
			mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
		}
		this.db = new DatabaseSync(dbPath);
		this.db.exec("PRAGMA foreign_keys = ON;");
		if (dbPath !== ":memory:") {
			this.db.exec("PRAGMA journal_mode = WAL;");
		}
		this.initSchema();
	}

	close(): void {
		this.db.close();
	}

	initSchema(): void {
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS documents (
				id TEXT PRIMARY KEY,
				title TEXT NOT NULL,
				file_path TEXT NOT NULL,
				checksum TEXT NOT NULL,
				domain_area TEXT NOT NULL,
				total_pages INTEGER NOT NULL,
				extracted_at TEXT NOT NULL,
				warnings_json TEXT NOT NULL DEFAULT '[]'
			);

			CREATE TABLE IF NOT EXISTS chunks (
				id TEXT PRIMARY KEY,
				document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
				chunk_index INTEGER NOT NULL,
				section_ref TEXT NOT NULL,
				heading_path_json TEXT NOT NULL DEFAULT '[]',
				page_start INTEGER NOT NULL,
				page_end INTEGER NOT NULL,
				content TEXT NOT NULL,
				char_count INTEGER NOT NULL,
				token_estimate INTEGER NOT NULL,
				llm_processed INTEGER NOT NULL DEFAULT 0
			);
			CREATE INDEX IF NOT EXISTS idx_chunks_doc_idx ON chunks(document_id, chunk_index);

			CREATE TABLE IF NOT EXISTS topics (
				id TEXT PRIMARY KEY,
				title TEXT NOT NULL,
				canonical_key TEXT NOT NULL,
				summary TEXT NOT NULL DEFAULT '',
				document_id TEXT REFERENCES documents(id) ON DELETE SET NULL,
				section_ref TEXT,
				status TEXT NOT NULL DEFAULT 'not_started',
				created_at TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_topics_doc ON topics(document_id);
			CREATE INDEX IF NOT EXISTS idx_topics_canonical ON topics(canonical_key);

			CREATE TABLE IF NOT EXISTS topic_domains (
				topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
				domain_area TEXT NOT NULL,
				weight REAL NOT NULL DEFAULT 1.0,
				PRIMARY KEY (topic_id, domain_area)
			);

			CREATE TABLE IF NOT EXISTS topic_chunks (
				topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
				chunk_id TEXT NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
				relevance REAL NOT NULL DEFAULT 1.0,
				PRIMARY KEY (topic_id, chunk_id)
			);

			CREATE TABLE IF NOT EXISTS topic_relations (
				id TEXT PRIMARY KEY,
				source_topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
				target_topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
				relation_type TEXT NOT NULL,
				status TEXT NOT NULL DEFAULT 'approved',
				confidence REAL NOT NULL DEFAULT 1.0,
				evidence_chunk_id TEXT REFERENCES chunks(id) ON DELETE SET NULL,
				rationale TEXT,
				created_at TEXT NOT NULL,
				UNIQUE (source_topic_id, target_topic_id, relation_type)
			);
			CREATE INDEX IF NOT EXISTS idx_relations_source ON topic_relations(source_topic_id);
			CREATE INDEX IF NOT EXISTS idx_relations_target ON topic_relations(target_topic_id);

			CREATE TABLE IF NOT EXISTS career_goals (
				domain_area TEXT PRIMARY KEY,
				label TEXT NOT NULL,
				target_level REAL NOT NULL,
				weight REAL NOT NULL DEFAULT 1.0
			);

			CREATE TABLE IF NOT EXISTS study_modes (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				prompt_goal TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS attempts (
				id TEXT PRIMARY KEY,
				topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
				mode_id TEXT NOT NULL REFERENCES study_modes(id),
				timestamp TEXT NOT NULL,
				duration_ms INTEGER NOT NULL,
				confidence_pre INTEGER,
				self_rating INTEGER NOT NULL,
				ai_outcome TEXT,
				ai_score REAL,
				ai_feedback TEXT,
				missing_concepts_json TEXT NOT NULL DEFAULT '[]',
				prompt_text TEXT,
				user_response TEXT,
				notes TEXT
			);
			CREATE INDEX IF NOT EXISTS idx_attempts_topic_time ON attempts(topic_id, timestamp);
		`);

		const chunkCols = this.db.prepare("PRAGMA table_info(chunks)").all() as SqlRow[];
		if (!chunkCols.some((c) => asString(c.name) === "llm_processed")) {
			this.db.exec("ALTER TABLE chunks ADD COLUMN llm_processed INTEGER NOT NULL DEFAULT 0;");
		}

		const attemptCols = this.db.prepare("PRAGMA table_info(attempts)").all() as SqlRow[];
		if (!attemptCols.some((c) => asString(c.name) === "missing_concepts_json")) {
			this.db.exec("ALTER TABLE attempts ADD COLUMN missing_concepts_json TEXT NOT NULL DEFAULT '[]';");
		}
		if (!attemptCols.some((c) => asString(c.name) === "confidence_pre")) {
			this.db.exec("ALTER TABLE attempts ADD COLUMN confidence_pre INTEGER;");
		}

		const insertMode = this.db.prepare(
			"INSERT OR IGNORE INTO study_modes (id, name, prompt_goal) VALUES (?, ?, ?)",
		);
		for (const mode of DEFAULT_STUDY_MODES) {
			insertMode.run(mode.id, mode.name, mode.prompt_goal);
		}

		const insertGoal = this.db.prepare(
			"INSERT OR IGNORE INTO career_goals (domain_area, label, target_level, weight) VALUES (?, ?, ?, ?)",
		);
		for (const goal of DEFAULT_CAREER_GOALS) {
			insertGoal.run(goal.domain_area, goal.label, goal.target_level, goal.weight);
		}
	}

	private runInTransaction<T>(fn: () => T): T {
		this.db.exec("BEGIN IMMEDIATE;");
		try {
			const res = fn();
			this.db.exec("COMMIT;");
			return res;
		} catch (err) {
			this.db.exec("ROLLBACK;");
			throw err;
		}
	}

	upsertDocumentBundle(bundle: ExtractedDocumentBundle): DocumentSource {
		const doc = bundle.document;
		return this.runInTransaction(() => {
			this.db
				.prepare(
					`INSERT INTO documents (id, title, file_path, checksum, domain_area, total_pages, extracted_at, warnings_json)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
					 ON CONFLICT(id) DO UPDATE SET
						title = excluded.title,
						file_path = excluded.file_path,
						checksum = excluded.checksum,
						domain_area = excluded.domain_area,
						total_pages = excluded.total_pages,
						extracted_at = excluded.extracted_at,
						warnings_json = excluded.warnings_json`,
				)
				.run(
					doc.id,
					doc.title,
					doc.file_path,
					doc.checksum,
					doc.domain_area,
					doc.total_pages,
					doc.extracted_at,
					JSON.stringify(doc.warnings ?? []),
				);

			const insertChunk = this.db.prepare(
				`INSERT INTO chunks (id, document_id, chunk_index, section_ref, heading_path_json, page_start, page_end, content, char_count, token_estimate)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET
					chunk_index = excluded.chunk_index,
					section_ref = excluded.section_ref,
					heading_path_json = excluded.heading_path_json,
					page_start = excluded.page_start,
					page_end = excluded.page_end,
					content = excluded.content,
					char_count = excluded.char_count,
					token_estimate = excluded.token_estimate,
					llm_processed = CASE WHEN chunks.content = excluded.content THEN chunks.llm_processed ELSE 0 END`,
			);

			for (const chunk of bundle.chunks) {
				insertChunk.run(
					chunk.id,
					doc.id,
					chunk.chunk_index,
					chunk.section_ref,
					JSON.stringify(chunk.heading_path ?? []),
					chunk.page_start,
					chunk.page_end,
					chunk.content,
					chunk.char_count,
					chunk.token_estimate,
				);
			}
			return doc;
		});
	}

	listDocuments(): DocumentSource[] {
		const rows = this.db
			.prepare("SELECT * FROM documents ORDER BY extracted_at DESC, title ASC")
			.all() as SqlRow[];
		return rows.map((row) => this.mapDocument(row));
	}

	getDocument(id: string): DocumentSource | null {
		const row = this.db.prepare("SELECT * FROM documents WHERE id = ?").get(id) as
			| SqlRow
			| undefined;
		return row ? this.mapDocument(row) : null;
	}

	private mapDocument(row: SqlRow): DocumentSource {
		return {
			id: asString(row.id),
			title: asString(row.title),
			file_path: asString(row.file_path),
			checksum: asString(row.checksum),
			domain_area: asString(row.domain_area),
			total_pages: asNumber(row.total_pages),
			extracted_at: asString(row.extracted_at),
			warnings: parseJsonArray<string>(row.warnings_json, []),
		};
	}

	getChunksByDocument(documentId: string): Chunk[] {
		const rows = this.db
			.prepare("SELECT * FROM chunks WHERE document_id = ? ORDER BY chunk_index ASC")
			.all(documentId) as SqlRow[];
		return rows.map((row) => this.mapChunk(row));
	}

	getChunk(chunkId: string): Chunk | null {
		const row = this.db.prepare("SELECT * FROM chunks WHERE id = ?").get(chunkId) as
			| SqlRow
			| undefined;
		return row ? this.mapChunk(row) : null;
	}

	markChunkLlmProcessed(chunkId: string): void {
		this.db.prepare("UPDATE chunks SET llm_processed = 1 WHERE id = ?").run(chunkId);
	}

	getProcessedChunkIds(documentId: string): Set<string> {
		const rows = this.db
			.prepare("SELECT id FROM chunks WHERE document_id = ? AND llm_processed = 1")
			.all(documentId) as SqlRow[];
		return new Set(rows.map((r) => asString(r.id)));
	}

	getChunksForTopic(topicId: string): Chunk[] {
		const rows = this.db
			.prepare(
				`SELECT c.* FROM chunks c
				 INNER JOIN topic_chunks tc ON tc.chunk_id = c.id
				 WHERE tc.topic_id = ?
				 ORDER BY tc.relevance DESC, c.chunk_index ASC`,
			)
			.all(topicId) as SqlRow[];
		return rows.map((row) => this.mapChunk(row));
	}

	private mapChunk(row: SqlRow): Chunk {
		return {
			id: asString(row.id),
			document_id: asString(row.document_id),
			chunk_index: asNumber(row.chunk_index),
			section_ref: asString(row.section_ref),
			heading_path: parseJsonArray<string>(row.heading_path_json, []),
			page_start: asNumber(row.page_start),
			page_end: asNumber(row.page_end),
			content: asString(row.content),
			char_count: asNumber(row.char_count),
			token_estimate: asNumber(row.token_estimate),
		};
	}

	upsertTopic(input: {
		id?: string;
		title: string;
		canonical_key?: string;
		summary?: string;
		document_id?: string | null;
		section_ref?: string | null;
		status?: TopicStatus;
		created_at?: string;
	}): Topic {
		const canonicalKey = canonicalizeKey(input.canonical_key || input.title);
		const docId = input.document_id ?? null;

		const existing = this.findTopicByCanonicalKey(docId, canonicalKey);
		if (existing && !input.id) {
			const updatedSummary =
				input.summary && input.summary.length > existing.summary.length
					? input.summary
					: existing.summary;
			const updatedSection = existing.section_ref ?? input.section_ref ?? null;
			this.db
				.prepare("UPDATE topics SET summary = ?, section_ref = ? WHERE id = ?")
				.run(updatedSummary, updatedSection, existing.id);
			return {
				...existing,
				summary: updatedSummary,
				section_ref: updatedSection,
			};
		}

		const id = input.id || `top_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
		const createdAt = input.created_at || new Date().toISOString();
		const status: TopicStatus = input.status ?? "not_started";
		const summary = input.summary ?? "";
		const sectionRef = input.section_ref ?? null;

		this.db
			.prepare(
				`INSERT INTO topics (id, title, canonical_key, summary, document_id, section_ref, status, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET
					title = excluded.title,
					canonical_key = excluded.canonical_key,
					summary = CASE WHEN length(excluded.summary) > length(topics.summary) THEN excluded.summary ELSE topics.summary END,
					document_id = COALESCE(topics.document_id, excluded.document_id),
					section_ref = COALESCE(topics.section_ref, excluded.section_ref)`,
			)
			.run(id, input.title, canonicalKey, summary, docId, sectionRef, status, createdAt);

		return this.getTopic(id)!;
	}

	findTopicByCanonicalKey(documentId: string | null, canonicalKey: string): Topic | null {
		const key = canonicalizeKey(canonicalKey);
		const row =
			documentId !== null
				? (this.db
						.prepare(
							"SELECT * FROM topics WHERE document_id = ? AND canonical_key = ? LIMIT 1",
						)
						.get(documentId, key) as SqlRow | undefined)
				: (this.db
						.prepare(
							"SELECT * FROM topics WHERE document_id IS NULL AND canonical_key = ? LIMIT 1",
						)
						.get(key) as SqlRow | undefined);
		return row ? this.mapTopic(row) : null;
	}

	getTopic(id: string): Topic | null {
		const row = this.db.prepare("SELECT * FROM topics WHERE id = ?").get(id) as
			| SqlRow
			| undefined;
		return row ? this.mapTopic(row) : null;
	}

	listTopics(filter?: { documentId?: string; domainArea?: string; status?: TopicStatus }): Topic[] {
		const clauses: string[] = [];
		const params: string[] = [];

		let sql = "SELECT DISTINCT t.* FROM topics t";
		if (filter?.domainArea) {
			sql += " INNER JOIN topic_domains td ON td.topic_id = t.id";
			clauses.push("td.domain_area = ?");
			params.push(filter.domainArea);
		}
		if (filter?.documentId) {
			clauses.push("t.document_id = ?");
			params.push(filter.documentId);
		}
		if (filter?.status) {
			clauses.push("t.status = ?");
			params.push(filter.status);
		}

		if (clauses.length > 0) {
			sql += " WHERE " + clauses.join(" AND ");
		}
		sql += " ORDER BY t.created_at ASC, t.title ASC";

		const rows = this.db.prepare(sql).all(...params) as SqlRow[];
		return rows.map((row) => this.mapTopic(row));
	}

	private mapTopic(row: SqlRow): Topic {
		return {
			id: asString(row.id),
			title: asString(row.title),
			canonical_key: asString(row.canonical_key),
			summary: asString(row.summary),
			document_id: asNullableString(row.document_id),
			section_ref: asNullableString(row.section_ref),
			status: asString(row.status) as TopicStatus,
			created_at: asString(row.created_at),
		};
	}

	addTopicDomain(topicId: string, domainArea: string, weight: number = 1.0): void {
		this.db
			.prepare(
				`INSERT INTO topic_domains (topic_id, domain_area, weight)
				 VALUES (?, ?, ?)
				 ON CONFLICT(topic_id, domain_area) DO UPDATE SET weight = excluded.weight`,
			)
			.run(topicId, domainArea, weight);
	}

	listTopicDomains(topicId?: string): TopicDomain[] {
		const rows = topicId
			? (this.db
					.prepare("SELECT * FROM topic_domains WHERE topic_id = ? ORDER BY domain_area ASC")
					.all(topicId) as SqlRow[])
			: (this.db
					.prepare("SELECT * FROM topic_domains ORDER BY topic_id ASC, domain_area ASC")
					.all() as SqlRow[]);
		return rows.map((row) => ({
			topic_id: asString(row.topic_id),
			domain_area: asString(row.domain_area),
			weight: asNumber(row.weight),
		}));
	}

	linkTopicChunk(topicId: string, chunkId: string, relevance: number = 1.0): void {
		this.db
			.prepare(
				`INSERT INTO topic_chunks (topic_id, chunk_id, relevance)
				 VALUES (?, ?, ?)
				 ON CONFLICT(topic_id, chunk_id) DO UPDATE SET
					relevance = MAX(topic_chunks.relevance, excluded.relevance)`,
			)
			.run(topicId, chunkId, relevance);
	}

	listTopicChunks(topicId: string): TopicChunk[] {
		const rows = this.db
			.prepare("SELECT * FROM topic_chunks WHERE topic_id = ? ORDER BY relevance DESC")
			.all(topicId) as SqlRow[];
		return rows.map((row) => ({
			topic_id: asString(row.topic_id),
			chunk_id: asString(row.chunk_id),
			relevance: asNumber(row.relevance),
		}));
	}

	addRelation(input: {
		id?: string;
		source_topic_id: string;
		target_topic_id: string;
		relation_type: RelationType;
		status?: RelationStatus;
		confidence?: number;
		evidence_chunk_id?: string | null;
		rationale?: string | null;
		created_at?: string;
	}): TopicRelation {
		const status: RelationStatus = input.status ?? "approved";
		if (
			(input.relation_type === "prerequisite_of" || input.relation_type === "part_of") &&
			status !== "rejected"
		) {
			const existing = this.listRelations({ relationType: input.relation_type });
			if (
				wouldCreateRelationCycle(
					existing,
					input.source_topic_id,
					input.target_topic_id,
					input.relation_type,
				)
			) {
				throw new Error(
					`Cycle rejected: adding ${input.relation_type} (${input.source_topic_id} -> ${input.target_topic_id}) would create a cycle.`,
				);
			}
		}

		const id = input.id || `rel_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
		const confidence = input.confidence ?? 1.0;
		const evidenceChunkId = input.evidence_chunk_id ?? null;
		const rationale = input.rationale ?? null;
		const createdAt = input.created_at || new Date().toISOString();

		this.db
			.prepare(
				`INSERT INTO topic_relations (
					id, source_topic_id, target_topic_id, relation_type, status, confidence, evidence_chunk_id, rationale, created_at
				 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(source_topic_id, target_topic_id, relation_type) DO UPDATE SET
					confidence = MAX(topic_relations.confidence, excluded.confidence),
					evidence_chunk_id = COALESCE(topic_relations.evidence_chunk_id, excluded.evidence_chunk_id),
					rationale = COALESCE(topic_relations.rationale, excluded.rationale)`,
			)
			.run(
				id,
				input.source_topic_id,
				input.target_topic_id,
				input.relation_type,
				status,
				confidence,
				evidenceChunkId,
				rationale,
				createdAt,
			);

		const row = this.db
			.prepare(
				`SELECT * FROM topic_relations
				 WHERE source_topic_id = ? AND target_topic_id = ? AND relation_type = ?`,
			)
			.get(input.source_topic_id, input.target_topic_id, input.relation_type) as SqlRow;
		return this.mapRelation(row);
	}

	listRelations(filter?: {
		topicId?: string;
		relationType?: RelationType;
		status?: RelationStatus;
	}): TopicRelation[] {
		const clauses: string[] = [];
		const params: string[] = [];

		if (filter?.topicId) {
			clauses.push("(source_topic_id = ? OR target_topic_id = ?)");
			params.push(filter.topicId, filter.topicId);
		}
		if (filter?.relationType) {
			clauses.push("relation_type = ?");
			params.push(filter.relationType);
		}
		if (filter?.status) {
			clauses.push("status = ?");
			params.push(filter.status);
		}

		let sql = "SELECT * FROM topic_relations";
		if (clauses.length > 0) {
			sql += " WHERE " + clauses.join(" AND ");
		}
		sql += " ORDER BY created_at ASC, id ASC";

		const rows = this.db.prepare(sql).all(...params) as SqlRow[];
		return rows.map((row) => this.mapRelation(row));
	}

	updateRelationStatus(relationId: string, status: RelationStatus): TopicRelation {
		const existingRow = this.db
			.prepare("SELECT * FROM topic_relations WHERE id = ?")
			.get(relationId) as SqlRow | undefined;
		if (!existingRow) {
			throw new Error(`Relation not found: ${relationId}`);
		}
		const rel = this.mapRelation(existingRow);

		if (
			(rel.relation_type === "prerequisite_of" || rel.relation_type === "part_of") &&
			status === "approved"
		) {
			const others = this.listRelations({ relationType: rel.relation_type }).filter(
				(r) => r.id !== relationId,
			);
			if (
				wouldCreateRelationCycle(
					others,
					rel.source_topic_id,
					rel.target_topic_id,
					rel.relation_type,
				)
			) {
				throw new Error(
					`Cannot approve relation ${relationId}: ${rel.relation_type} (${rel.source_topic_id} -> ${rel.target_topic_id}) creates a cycle.`,
				);
			}
		}

		this.db.prepare("UPDATE topic_relations SET status = ? WHERE id = ?").run(status, relationId);
		return { ...rel, status };
	}

	private mapRelation(row: SqlRow): TopicRelation {
		return {
			id: asString(row.id),
			source_topic_id: asString(row.source_topic_id),
			target_topic_id: asString(row.target_topic_id),
			relation_type: asString(row.relation_type) as RelationType,
			status: asString(row.status) as RelationStatus,
			confidence: asNumber(row.confidence),
			evidence_chunk_id: asNullableString(row.evidence_chunk_id),
			rationale: asNullableString(row.rationale),
			created_at: asString(row.created_at),
		};
	}

	listCareerGoals(): CareerGoal[] {
		const rows = this.db
			.prepare("SELECT * FROM career_goals ORDER BY weight DESC, domain_area ASC")
			.all() as SqlRow[];
		return rows.map((row) => ({
			domain_area: asString(row.domain_area),
			label: asString(row.label),
			target_level: asNumber(row.target_level),
			weight: asNumber(row.weight),
		}));
	}

	upsertCareerGoal(goal: CareerGoal): CareerGoal {
		if (goal.target_level < 0 || goal.target_level > 1) {
			throw new Error("target_level must be between 0.0 and 1.0");
		}
		this.db
			.prepare(
				`INSERT INTO career_goals (domain_area, label, target_level, weight)
				 VALUES (?, ?, ?, ?)
				 ON CONFLICT(domain_area) DO UPDATE SET
					label = excluded.label,
					target_level = excluded.target_level,
					weight = excluded.weight`,
			)
			.run(goal.domain_area, goal.label, goal.target_level, goal.weight);
		return goal;
	}

	listStudyModes(): StudyMode[] {
		const rows = this.db.prepare("SELECT * FROM study_modes ORDER BY id ASC").all() as SqlRow[];
		return rows.map((row) => ({
			id: asString(row.id) as StudyModeId,
			name: asString(row.name),
			prompt_goal: asString(row.prompt_goal),
		}));
	}

	recordAttempt(input: {
		id?: string;
		topic_id: string;
		mode_id: StudyModeId;
		timestamp?: string;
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
	}): { attempt: Attempt; mastery: TopicMastery } {
		const id = input.id || `att_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
		const timestamp = input.timestamp || new Date().toISOString();
		const missingConcepts = (input.missing_concepts ?? []).map((s) => s.trim()).filter(Boolean);

		return this.runInTransaction(() => {
			this.db
				.prepare(
					`INSERT INTO attempts (
						id, topic_id, mode_id, timestamp, duration_ms, confidence_pre, self_rating,
						ai_outcome, ai_score, ai_feedback, missing_concepts_json, prompt_text, user_response, notes
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					id,
					input.topic_id,
					input.mode_id,
					timestamp,
					Math.max(0, Math.round(input.duration_ms)),
					input.confidence_pre ?? null,
					input.self_rating,
					input.ai_outcome ?? null,
					input.ai_score ?? null,
					input.ai_feedback ?? null,
					JSON.stringify(missingConcepts),
					input.prompt_text ?? null,
					input.user_response ?? null,
					input.notes ?? null,
				);

			const topicAttempts = this.listAttempts({ topicId: input.topic_id });
			const mastery = computeTopicMastery(input.topic_id, topicAttempts);
			this.db
				.prepare("UPDATE topics SET status = ? WHERE id = ?")
				.run(mastery.derived_status, input.topic_id);

			const saved = topicAttempts.find((a) => a.id === id)!;
			return { attempt: saved, mastery };
		});
	}

	listAttempts(filter?: { topicId?: string; modeId?: StudyModeId; limit?: number }): Attempt[] {
		const clauses: string[] = [];
		const params: Array<string | number> = [];

		if (filter?.topicId) {
			clauses.push("topic_id = ?");
			params.push(filter.topicId);
		}
		if (filter?.modeId) {
			clauses.push("mode_id = ?");
			params.push(filter.modeId);
		}

		let sql = "SELECT * FROM attempts";
		if (clauses.length > 0) {
			sql += " WHERE " + clauses.join(" AND ");
		}
		sql += " ORDER BY timestamp ASC, id ASC";
		if (filter?.limit && filter.limit > 0) {
			sql += " LIMIT ?";
			params.push(filter.limit);
		}

		const rows = this.db.prepare(sql).all(...params) as SqlRow[];
		return rows.map((row) => ({
			id: asString(row.id),
			topic_id: asString(row.topic_id),
			mode_id: asString(row.mode_id) as StudyModeId,
			timestamp: asString(row.timestamp),
			duration_ms: asNumber(row.duration_ms),
			confidence_pre: asNullableNumber(row.confidence_pre) as SelfRating | null,
			self_rating: asNumber(row.self_rating) as SelfRating,
			ai_outcome: asNullableString(row.ai_outcome) as AiOutcome | null,
			ai_score: asNullableNumber(row.ai_score),
			ai_feedback: asNullableString(row.ai_feedback),
			missing_concepts: parseJsonArray<string>(row.missing_concepts_json, []),
			prompt_text: asNullableString(row.prompt_text),
			user_response: asNullableString(row.user_response),
			notes: asNullableString(row.notes),
		}));
	}

	getModeStats(): ModeStatsEntry[] {
		const rows = this.db
			.prepare(
				`SELECT
					m.id AS mode_id,
					COUNT(a.id) AS attempt_count,
					SUM(CASE WHEN a.ai_outcome = 'fail' OR (a.ai_outcome IS NULL AND a.self_rating = 1) THEN 1 ELSE 0 END) AS fail_count,
					SUM(CASE WHEN a.ai_outcome = 'partial' OR (a.ai_outcome IS NULL AND a.self_rating = 2) THEN 1 ELSE 0 END) AS partial_count,
					SUM(CASE WHEN a.ai_outcome = 'success' OR (a.ai_outcome IS NULL AND a.self_rating >= 3) THEN 1 ELSE 0 END) AS success_count,
					AVG(CASE WHEN a.duration_ms > 0 THEN a.duration_ms ELSE NULL END) AS avg_duration_ms
				 FROM study_modes m
				 LEFT JOIN attempts a ON a.mode_id = m.id
				 GROUP BY m.id
				 ORDER BY m.id ASC`,
			)
			.all() as SqlRow[];

		return rows.map((row) => {
			const count = asNumber(row.attempt_count);
			const failCount = asNumber(row.fail_count);
			const avgMs = asNullableNumber(row.avg_duration_ms);
			return {
				mode_id: asString(row.mode_id) as StudyModeId,
				attempt_count: count,
				fail_count: failCount,
				partial_count: asNumber(row.partial_count),
				success_count: asNumber(row.success_count),
				fail_rate: count > 0 ? Number((failCount / count).toFixed(3)) : 0,
				avg_duration_ms: avgMs !== null ? Math.round(avgMs) : null,
			};
		});
	}

	getAllMastery(now: Date = new Date()): Map<string, TopicMastery> {
		const topics = this.listTopics();
		const allAttempts = this.listAttempts();
		const grouped = new Map<string, Attempt[]>();
		for (const att of allAttempts) {
			const list = grouped.get(att.topic_id);
			if (list) list.push(att);
			else grouped.set(att.topic_id, [att]);
		}
		const result = new Map<string, TopicMastery>();
		for (const topic of topics) {
			result.set(topic.id, computeTopicMastery(topic.id, grouped.get(topic.id) ?? [], now));
		}
		return result;
	}

	getAllSchedules(): Map<string, FsrsSchedule> {
		const allAttempts = this.listAttempts();
		const grouped = new Map<string, Attempt[]>();
		for (const att of allAttempts) {
			const list = grouped.get(att.topic_id);
			if (list) list.push(att);
			else grouped.set(att.topic_id, [att]);
		}
		const result = new Map<string, FsrsSchedule>();
		for (const [topicId, topicAttempts] of grouped) {
			const sched = replayScheduleFromAttempts(topicAttempts);
			if (sched) {
				result.set(topicId, sched);
			}
		}
		return result;
	}
}
