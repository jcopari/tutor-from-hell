import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	canonicalizeKey,
	findCrossBookCandidates,
	isFrontMatterSection,
	normalizeTopicTitle,
	type ExtractedDocumentBundle,
	type RelationStatus,
	type RelationType,
	type Topic,
	type TopicRelation,
} from "../core/index.ts";
import type { LlmProvider } from "../llm/index.ts";
import type { TutorStore } from "../store/sqlite.ts";
import {
	buildChunkExtractionMessages,
	buildCrossBookLinkMessages,
	type ExtractionDigestItem,
} from "./prompts.ts";

const execFileAsync = promisify(execFile);

const VALID_RELATION_TYPES = new Set<RelationType>([
	"part_of",
	"prerequisite_of",
	"related_to",
	"contrasts_with",
	"deepens",
]);

function normalizeRelationType(raw: string): RelationType {
	const cleaned = raw.trim().toLowerCase() as RelationType;
	return VALID_RELATION_TYPES.has(cleaned) ? cleaned : "related_to";
}

export function resolveExtractorDir(): string {
	const currentDir = path.dirname(fileURLToPath(import.meta.url));
	return path.resolve(currentDir, "../../extractor");
}

export interface RunExtractorOptions {
	domainArea: string;
	title?: string;
	pages?: string;
	maxChars?: number;
	extractorDir?: string;
}

export async function runPythonExtractor(
	filePath: string,
	options: RunExtractorOptions,
): Promise<ExtractedDocumentBundle> {
	const extractorDir = options.extractorDir || resolveExtractorDir();
	const absFile = path.resolve(filePath);
	const args = [
		"run",
		"--project",
		extractorDir,
		"tfh-extract",
		absFile,
		"--domain",
		options.domainArea,
	];
	if (options.title) {
		args.push("--title", options.title);
	}
	if (options.pages) {
		args.push("--pages", options.pages);
	}
	if (options.maxChars) {
		args.push("--max-chars", String(options.maxChars));
	}

	const uvBin = process.env.UV_BIN || "uv";
	const { stdout } = await execFileAsync(uvBin, args, {
		maxBuffer: 32 * 1024 * 1024,
	});
	const parsed = JSON.parse(stdout) as ExtractedDocumentBundle;
	if (!parsed || parsed.schema_version !== 1 || !parsed.document || !Array.isArray(parsed.chunks)) {
		throw new Error("Python extractor returned an invalid bundle schema.");
	}
	return parsed;
}

export interface IngestReport {
	document_id: string;
	title: string;
	chunks_count: number;
	chunks_skipped_front_matter: number;
	chunks_skipped_resumed: number;
	skeleton_topics: number;
	topics_created: number;
	topics_merged: number;
	relations_created: number;
	cycles_rejected: number;
	warnings: string[];
}

interface LlmExtractedTopic {
	title: string;
	canonical_key?: string;
	summary?: string;
	domains?: string[];
}

interface LlmExtractedRelation {
	source_key: string;
	target_key: string;
	relation_type: string;
	confidence?: number;
	rationale?: string;
}

interface LlmChunkExtractionPayload {
	topics?: LlmExtractedTopic[];
	relations?: LlmExtractedRelation[];
}

export interface IngestProgressEvent {
	index: number;
	total: number;
	chunk_id: string;
	section_ref: string;
	page_start: number;
	page_end: number;
}

export interface BuildGraphOptions {
	useLlm?: boolean;
	maxChunksForLlm?: number;
	skipFrontMatter?: boolean;
	resume?: boolean;
	onProgress?: (event: IngestProgressEvent) => void;
}

/**
 * Two-pass document ingestion:
 * Pass 1 builds a deterministic TOC/section skeleton from extracted chunks.
 * Pass 2 optionally walks chunks serially with digest-aware LLM extraction.
 */
export async function ingestBundleIntoStore(
	store: TutorStore,
	bundle: ExtractedDocumentBundle,
	llm?: LlmProvider,
	options: BuildGraphOptions = {},
): Promise<IngestReport> {
	const doc = store.upsertDocumentBundle(bundle);
	const chunks = store.getChunksByDocument(doc.id);

	// Pass 1: Deterministic skeleton from document + section hierarchy.
	const rootTopic = store.upsertTopic({
		title: doc.title,
		canonical_key: canonicalizeKey(doc.title),
		summary: `Root knowledge map for ${doc.title} (${doc.domain_area}).`,
		document_id: doc.id,
		section_ref: doc.title,
	});
	store.addTopicDomain(rootTopic.id, doc.domain_area, 1.0);

	const sectionTopicByRef = new Map<string, Topic>();
	let skeletonCount = 1;
	let relationsCreated = 0;
	let cyclesRejected = 0;

	for (const chunk of chunks) {
		const ref = chunk.section_ref || doc.title;
		let secTopic = sectionTopicByRef.get(ref);
		if (!secTopic) {
			const leafTitle =
				chunk.heading_path.length > 0
					? chunk.heading_path[chunk.heading_path.length - 1]!
					: ref;
			if (canonicalizeKey(leafTitle) === rootTopic.canonical_key) {
				secTopic = rootTopic;
			} else {
				secTopic = store.upsertTopic({
					title: leafTitle,
					canonical_key: canonicalizeKey(leafTitle),
					summary: `Section: ${ref} (pp. ${chunk.page_start}-${chunk.page_end}).`,
					document_id: doc.id,
					section_ref: ref,
				});
				store.addTopicDomain(secTopic.id, doc.domain_area, 1.0);
				store.addRelation({
					source_topic_id: secTopic.id,
					target_topic_id: rootTopic.id,
					relation_type: "part_of",
					status: "approved",
					confidence: 1.0,
					evidence_chunk_id: chunk.id,
					rationale: "Structural section hierarchy from document TOC.",
				});
				skeletonCount++;
				relationsCreated++;
			}
			sectionTopicByRef.set(ref, secTopic);
		}
		store.linkTopicChunk(secTopic.id, chunk.id, 0.9);
	}

	let topicsCreated = 0;
	let topicsMerged = 0;
	let chunksSkippedFrontMatter = 0;
	let chunksSkippedResumed = 0;

	if (options.useLlm !== false && llm) {
		const digestMap = new Map<string, ExtractionDigestItem>();
		for (const t of store.listTopics({ documentId: doc.id })) {
			digestMap.set(t.canonical_key, {
				id: t.id,
				canonical_key: t.canonical_key,
				title: t.title,
			});
		}

		const nonFrontMatter = options.skipFrontMatter
			? chunks.filter((c) => {
					if (isFrontMatterSection(c.section_ref)) {
						chunksSkippedFrontMatter++;
						return false;
					}
					return true;
				})
			: chunks;

		const processedIds = options.resume ? store.getProcessedChunkIds(doc.id) : new Set<string>();
		const candidates = options.resume
			? nonFrontMatter.filter((c) => {
					if (processedIds.has(c.id)) {
						chunksSkippedResumed++;
						return false;
					}
					return true;
				})
			: nonFrontMatter;

		const chunkSlice =
			options.maxChunksForLlm && options.maxChunksForLlm > 0
				? candidates.slice(0, options.maxChunksForLlm)
				: candidates;

		for (let i = 0; i < chunkSlice.length; i++) {
			const chunk = chunkSlice[i]!;
			options.onProgress?.({
				index: i + 1,
				total: chunkSlice.length,
				chunk_id: chunk.id,
				section_ref: chunk.section_ref,
				page_start: chunk.page_start,
				page_end: chunk.page_end,
			});
			const extracted = await llm.chatJson<LlmChunkExtractionPayload>(
				buildChunkExtractionMessages({
					documentTitle: doc.title,
					domainArea: doc.domain_area,
					chunk,
					digest: [...digestMap.values()],
				}),
				{
					validateJson: (parsed) =>
						typeof parsed === "object" &&
						parsed !== null &&
						(Array.isArray((parsed as LlmChunkExtractionPayload).topics) ||
							Array.isArray((parsed as LlmChunkExtractionPayload).relations))
							? null
							: 'Expected JSON object with "topics" and/or "relations" arrays.',
				},
			);

			const sectionTopic = sectionTopicByRef.get(chunk.section_ref || doc.title) ?? rootTopic;
			const localKeyToId = new Map<string, string>();
			const validRawTopics = (Array.isArray(extracted.topics) ? extracted.topics : [])
				.filter((t): t is LlmExtractedTopic => Boolean(t && typeof t.title === "string" && t.title.trim()))
				.slice(0, 4);

			for (const rawTopic of validRawTopics) {
				const normalizedTitle = normalizeTopicTitle(rawTopic.title);
				const rawKey =
					typeof rawTopic.canonical_key === "string" && rawTopic.canonical_key.trim()
						? rawTopic.canonical_key
						: normalizedTitle;
				const key = canonicalizeKey(rawKey);
				const existed = store.findTopicByCanonicalKey(doc.id, key);
				const topic = store.upsertTopic({
					title: normalizedTitle,
					canonical_key: key,
					summary: typeof rawTopic.summary === "string" ? rawTopic.summary.trim() : "",
					document_id: doc.id,
					section_ref: chunk.section_ref,
				});

				if (existed) {
					topicsMerged++;
				} else {
					topicsCreated++;
				}

				digestMap.set(topic.canonical_key, {
					id: topic.id,
					canonical_key: topic.canonical_key,
					title: topic.title,
				});
				localKeyToId.set(key, topic.id);

				store.linkTopicChunk(topic.id, chunk.id, 1.0);
				store.addTopicDomain(topic.id, doc.domain_area, 1.0);
				if (Array.isArray(rawTopic.domains)) {
					for (const extraDomain of rawTopic.domains) {
						if (typeof extraDomain !== "string") continue;
						const cleanDomain = extraDomain.trim().toLowerCase();
						if (cleanDomain && cleanDomain !== doc.domain_area) {
							store.addTopicDomain(topic.id, cleanDomain, 0.7);
						}
					}
				}

				if (topic.id !== sectionTopic.id && topic.id !== rootTopic.id) {
					try {
						store.addRelation({
							source_topic_id: topic.id,
							target_topic_id: sectionTopic.id,
							relation_type: "part_of",
							status: "approved",
							confidence: 1.0,
							evidence_chunk_id: chunk.id,
							rationale: `Extracted from ${chunk.section_ref}`,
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
			}

			for (const rel of Array.isArray(extracted.relations) ? extracted.relations : []) {
				if (
					!rel ||
					typeof rel.source_key !== "string" ||
					typeof rel.target_key !== "string" ||
					!rel.source_key.trim() ||
					!rel.target_key.trim()
				) {
					continue;
				}
				const sourceKey = canonicalizeKey(rel.source_key);
				const targetKey = canonicalizeKey(rel.target_key);
				const sourceId =
					localKeyToId.get(sourceKey) ??
					digestMap.get(sourceKey)?.id ??
					store.findTopicByCanonicalKey(doc.id, sourceKey)?.id;
				const targetId =
					localKeyToId.get(targetKey) ??
					digestMap.get(targetKey)?.id ??
					store.findTopicByCanonicalKey(doc.id, targetKey)?.id;

				if (!sourceId || !targetId || sourceId === targetId) {
					continue;
				}
				const relType =
					typeof rel.relation_type === "string"
						? normalizeRelationType(rel.relation_type)
						: "related_to";
				if (relType === "part_of" && sourceId === rootTopic.id) {
					continue;
				}
				try {
					store.addRelation({
						source_topic_id: sourceId,
						target_topic_id: targetId,
						relation_type: relType,
						status: "approved",
						confidence: Math.max(0, Math.min(1, rel.confidence ?? 0.8)),
						evidence_chunk_id: chunk.id,
						rationale: rel.rationale ?? null,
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
			store.markChunkLlmProcessed(chunk.id);
		}
	}

	return {
		document_id: doc.id,
		title: doc.title,
		chunks_count: chunks.length,
		chunks_skipped_front_matter: chunksSkippedFrontMatter,
		chunks_skipped_resumed: chunksSkippedResumed,
		skeleton_topics: skeletonCount,
		topics_created: topicsCreated,
		topics_merged: topicsMerged,
		relations_created: relationsCreated,
		cycles_rejected: cyclesRejected,
		warnings: doc.warnings,
	};
}

interface CrossBookLinksPayload {
	links?: Array<{
		source_topic_id: string;
		target_topic_id: string;
		relation_type: string;
		confidence?: number;
		rationale?: string;
	}>;
}

/**
 * Propose inter-book links between two ingested documents; persisted as `suggested` for human review.
 */
export async function suggestCrossBookLinks(
	store: TutorStore,
	llm: LlmProvider,
	docAId: string,
	docBId: string,
): Promise<{
	suggested_count: number;
	skipped_cycles: number;
	skipped_intrabook: number;
	skipped_unknown: number;
}> {
	const docA = store.getDocument(docAId);
	const docB = store.getDocument(docBId);
	if (!docA || !docB) {
		throw new Error(`Document not found: ${!docA ? docAId : docBId}`);
	}

	const rootKeyA = canonicalizeKey(docA.title);
	const rootKeyB = canonicalizeKey(docB.title);
	const allA = store.listTopics({ documentId: docAId });
	const allB = store.listTopics({ documentId: docBId });
	const topicsA = allA.filter((t) => t.canonical_key !== rootKeyA);
	const topicsB = allB.filter((t) => t.canonical_key !== rootKeyB);

	const idsA = new Set(allA.map((t) => t.id));
	const idsB = new Set(allB.map((t) => t.id));
	const keyToIdA = new Map(allA.map((t) => [t.canonical_key, t.id]));
	const keyToIdB = new Map(allB.map((t) => [t.canonical_key, t.id]));

	const resolveRef = (raw: unknown): string | null => {
		if (typeof raw !== "string") return null;
		const cleaned = raw.trim().replace(/^\[+|\]+$/g, "");
		if (!cleaned) return null;
		if (idsA.has(cleaned) || idsB.has(cleaned)) return cleaned;
		const normKey = canonicalizeKey(cleaned);
		return keyToIdA.get(normKey) ?? keyToIdB.get(normKey) ?? null;
	};

	const payload = await llm.chatJson<CrossBookLinksPayload>(
		buildCrossBookLinkMessages({
			docATitle: docA.title,
			topicsA,
			docBTitle: docB.title,
			topicsB,
		}),
		{
			validateJson: (parsed) =>
				typeof parsed === "object" &&
				parsed !== null &&
				Array.isArray((parsed as CrossBookLinksPayload).links)
					? null
					: 'Expected JSON object containing a "links" array.',
		},
	);

	let suggestedCount = 0;
	let skippedCycles = 0;
	let skippedIntrabook = 0;
	let skippedUnknown = 0;

	for (const link of payload.links ?? []) {
		const src = resolveRef(link?.source_topic_id);
		const tgt = resolveRef(link?.target_topic_id);
		if (!src || !tgt) {
			skippedUnknown++;
			continue;
		}
		if (src === tgt) {
			continue;
		}
		const isCrossBook = (idsA.has(src) && idsB.has(tgt)) || (idsB.has(src) && idsA.has(tgt));
		if (!isCrossBook) {
			skippedIntrabook++;
			continue;
		}
		const relType =
			typeof link.relation_type === "string"
				? normalizeRelationType(link.relation_type)
				: "related_to";
		try {
			store.addRelation({
				source_topic_id: src,
				target_topic_id: tgt,
				relation_type: relType,
				status: "suggested",
				confidence: Math.max(0, Math.min(1, link.confidence ?? 0.75)),
				rationale: link.rationale ?? null,
			});
			suggestedCount++;
		} catch (err) {
			if (err instanceof Error && err.message.includes("Cycle rejected")) {
				skippedCycles++;
			} else {
				throw err;
			}
		}
	}

	return {
		suggested_count: suggestedCount,
		skipped_cycles: skippedCycles,
		skipped_intrabook: skippedIntrabook,
		skipped_unknown: skippedUnknown,
	};
}

/**
 * Deterministic cross-book link suggestion using canonical-key and token overlap without LLM calls.
 */
export function suggestCrossBookLinksDeterministic(
	store: TutorStore,
	docAId: string,
	docBId: string,
	opts: { minScore?: number; maxLinks?: number } = {},
): { suggested_count: number; candidates_evaluated: number } {
	const docA = store.getDocument(docAId);
	const docB = store.getDocument(docBId);
	if (!docA || !docB) {
		throw new Error(`Document not found: ${!docA ? docAId : docBId}`);
	}

	const topicsA = store.listTopics({ documentId: docAId });
	const topicsB = store.listTopics({ documentId: docBId });
	const rootKeyA = canonicalizeKey(docA.title);
	const rootKeyB = canonicalizeKey(docB.title);
	const excludeTopicIds = new Set<string>();
	for (const t of topicsA) {
		if (t.canonical_key === rootKeyA) excludeTopicIds.add(t.id);
	}
	for (const t of topicsB) {
		if (t.canonical_key === rootKeyB) excludeTopicIds.add(t.id);
	}

	const candidates = findCrossBookCandidates(topicsA, topicsB, {
		...opts,
		excludeTopicIds,
	});

	let suggestedCount = 0;
	for (const cand of candidates) {
		store.addRelation({
			source_topic_id: cand.source_topic_id,
			target_topic_id: cand.target_topic_id,
			relation_type: cand.relation_type,
			status: "suggested",
			confidence: cand.confidence,
			rationale: cand.rationale,
		});
		suggestedCount++;
	}

	return {
		suggested_count: suggestedCount,
		candidates_evaluated: candidates.length,
	};
}

export interface EnrichedRelation extends TopicRelation {
	source_title: string;
	source_document_id: string | null;
	source_document_title: string | null;
	target_title: string;
	target_document_id: string | null;
	target_document_title: string | null;
	is_cross_book: boolean;
}

export function listEnrichedRelations(
	store: TutorStore,
	opts: { status?: RelationStatus | "all"; docId?: string; crossBookOnly?: boolean } = {},
): EnrichedRelation[] {
	const status = opts.status ?? "suggested";
	const relations =
		status === "all" ? store.listRelations() : store.listRelations({ status });
	const docsById = new Map(store.listDocuments().map((d) => [d.id, d.title]));
	const topicsById = new Map(store.listTopics().map((t) => [t.id, t]));

	return relations
		.map((r) => {
			const src = topicsById.get(r.source_topic_id);
			const tgt = topicsById.get(r.target_topic_id);
			const srcDocId = src?.document_id ?? null;
			const tgtDocId = tgt?.document_id ?? null;
			return {
				...r,
				source_title: src?.title ?? r.source_topic_id,
				source_document_id: srcDocId,
				source_document_title: srcDocId ? (docsById.get(srcDocId) ?? null) : null,
				target_title: tgt?.title ?? r.target_topic_id,
				target_document_id: tgtDocId,
				target_document_title: tgtDocId ? (docsById.get(tgtDocId) ?? null) : null,
				is_cross_book: Boolean(srcDocId && tgtDocId && srcDocId !== tgtDocId),
			};
		})
		.filter((item) => {
			if (
				opts.docId &&
				item.source_document_id !== opts.docId &&
				item.target_document_id !== opts.docId
			) {
				return false;
			}
			if (opts.crossBookOnly && !item.is_cross_book) {
				return false;
			}
			return true;
		});
}
