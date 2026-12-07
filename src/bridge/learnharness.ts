import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { canonicalizeKey, computeTopicMastery, type Topic } from "../core/index.ts";
import type { TutorStore } from "../store/sqlite.ts";

interface LhGraphNodeLine {
	id?: string;
	name?: string;
	statement?: string;
	aliases?: string[];
	createdAt?: string;
}

interface LhGraphChainLine {
	id?: string;
	premises?: string[];
	conclusion?: string;
	createdAt?: string;
}

export interface ExportResult {
	files: string[];
	topics_exported: number;
}

/**
 * Export structured study notes in Markdown for import into LearnHarness (POST /api/graph/import or Flashcards).
 */
export function exportForLearnHarness(
	store: TutorStore,
	outDir: string,
	docId?: string,
): ExportResult {
	const resolvedOut = path.resolve(outDir);
	mkdirSync(resolvedOut, { recursive: true });

	const docs = docId
		? [store.getDocument(docId)].filter((d): d is NonNullable<typeof d> => d !== null)
		: store.listDocuments();

	if (docId && docs.length === 0) {
		throw new Error(`Document not found: ${docId}`);
	}

	const allAttempts = store.listAttempts();
	const allRelations = store.listRelations({ status: "approved" });
	const topicsById = new Map(store.listTopics().map((t) => [t.id, t]));

	const files: string[] = [];
	let topicsExported = 0;

	const renderTopicsMarkdown = (title: string, domainArea: string, topics: Topic[]): string => {
		const lines: string[] = [
			`# ${title}`,
			"",
			`- Domain: \`${domainArea}\``,
			`- Exported at: ${new Date().toISOString()}`,
			"",
		];

		for (const topic of topics) {
			topicsExported++;
			const mastery = computeTopicMastery(topic.id, allAttempts);
			const chunks = store.getChunksForTopic(topic.id);
			const prereqs = allRelations
				.filter((r) => r.relation_type === "prerequisite_of" && r.target_topic_id === topic.id)
				.map((r) => topicsById.get(r.source_topic_id)?.title)
				.filter((t): t is string => Boolean(t));
			const related = allRelations
				.filter(
					(r) =>
						r.relation_type !== "prerequisite_of" &&
						r.relation_type !== "part_of" &&
						(r.source_topic_id === topic.id || r.target_topic_id === topic.id),
				)
				.map((r) => {
					const otherId = r.source_topic_id === topic.id ? r.target_topic_id : r.source_topic_id;
					const other = topicsById.get(otherId);
					return other ? `${r.relation_type}: ${other.title}` : null;
				})
				.filter((s): s is string => Boolean(s));

			lines.push(`## ${topic.title}`);
			lines.push("");
			lines.push(`- Canonical key: \`${topic.canonical_key}\``);
			lines.push(
				`- Mastery: ${Math.round(mastery.overall_score * 100)}% (comprehension ${Math.round(mastery.comprehension_score * 100)}%, retention ${Math.round(mastery.retention_score * 100)}%, transfer ${Math.round(mastery.transfer_score * 100)}%)`,
			);
			if (topic.summary) {
				lines.push(`- Summary: ${topic.summary}`);
			}
			if (prereqs.length > 0) {
				lines.push(`- Prerequisites: ${prereqs.join(", ")}`);
			}
			if (related.length > 0) {
				lines.push(`- Connections: ${related.join("; ")}`);
			}
			if (chunks.length > 0) {
				const cites = chunks
					.slice(0, 3)
					.map((c) => `${c.section_ref} (pp. ${c.page_start}-${c.page_end})`)
					.join("; ");
				lines.push(`- Source evidence: ${cites}`);
			}
			lines.push("");
		}
		return lines.join("\n");
	};

	for (const doc of docs) {
		const topics = store.listTopics({ documentId: doc.id });
		if (topics.length === 0) continue;
		const slug = canonicalizeKey(doc.title);
		const filePath = path.join(resolvedOut, `${slug}-${doc.id}.md`);
		writeFileSync(filePath, renderTopicsMarkdown(doc.title, doc.domain_area, topics), "utf-8");
		files.push(filePath);
	}

	if (!docId) {
		const orphanTopics = store.listTopics().filter((t) => t.document_id === null);
		if (orphanTopics.length > 0) {
			const filePath = path.join(resolvedOut, "standalone-topics.md");
			writeFileSync(filePath, renderTopicsMarkdown("Standalone Topics", "general", orphanTopics), "utf-8");
			files.push(filePath);
		}
	}

	return { files, topics_exported: topicsExported };
}

export interface ImportLearnHarnessResult {
	nodes_imported: number;
	nodes_merged: number;
	relations_imported: number;
	cycles_rejected: number;
}

/**
 * Read-only import of LearnHarness graph/nodes.jsonl and graph/chains.jsonl into SQLite.
 * Strictly never modifies files inside lhDataDir.
 */
export function importLearnHarnessGraph(
	store: TutorStore,
	lhDataDir: string,
	domainArea: string,
): ImportLearnHarnessResult {
	const resolvedDir = path.resolve(lhDataDir);
	const nodesPath = path.join(resolvedDir, "graph", "nodes.jsonl");
	const chainsPath = path.join(resolvedDir, "graph", "chains.jsonl");

	if (!existsSync(nodesPath)) {
		throw new Error(`LearnHarness nodes ledger not found at: ${nodesPath}`);
	}

	// Merge link-appends by node id (first line defines primary name/statement/createdAt, accumulating aliases across lines).
	const mergedNodes = new Map<
		string,
		{ id: string; name: string; statement: string; aliases: Set<string>; createdAt: string }
	>();
	for (const rawLine of readFileSync(nodesPath, "utf-8").split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		try {
			const parsed = JSON.parse(line) as LhGraphNodeLine;
			if (!parsed.id || !parsed.name) continue;
			const existingNode = mergedNodes.get(parsed.id);
			if (!existingNode) {
				const aliasSet = new Set<string>();
				for (const a of Array.isArray(parsed.aliases) ? parsed.aliases : []) {
					if (typeof a === "string" && a.trim()) aliasSet.add(a.trim());
				}
				mergedNodes.set(parsed.id, {
					id: parsed.id,
					name: parsed.name,
					statement: parsed.statement ?? "",
					aliases: aliasSet,
					createdAt: parsed.createdAt ?? new Date().toISOString(),
				});
			} else {
				if (parsed.name.trim() && parsed.name !== existingNode.name) {
					existingNode.aliases.add(parsed.name.trim());
				}
				if (parsed.statement && parsed.statement.length > existingNode.statement.length) {
					existingNode.statement = parsed.statement;
				}
				for (const a of Array.isArray(parsed.aliases) ? parsed.aliases : []) {
					if (typeof a === "string" && a.trim()) existingNode.aliases.add(a.trim());
				}
			}
		} catch {
			// Skip corrupt JSONL lines defensively, matching LearnHarness store semantics.
		}
	}

	const existingByKey = new Map<string, Topic>();
	for (const t of store.listTopics()) {
		if (!existingByKey.has(t.canonical_key)) {
			existingByKey.set(t.canonical_key, t);
		}
	}

	const lhIdToTopicId = new Map<string, string>();
	let nodesImported = 0;
	let nodesMerged = 0;

	for (const node of mergedNodes.values()) {
		const candidateKeys = [
			canonicalizeKey(node.name),
			...[...node.aliases].map((a) => canonicalizeKey(a)),
		].filter(Boolean);
		const matchedTopic = candidateKeys.map((k) => existingByKey.get(k)).find((t) => Boolean(t));

		if (matchedTopic) {
			const merged = store.upsertTopic({
				id: matchedTopic.id,
				title: matchedTopic.title,
				canonical_key: matchedTopic.canonical_key,
				summary:
					node.statement.length > matchedTopic.summary.length ? node.statement : matchedTopic.summary,
				document_id: matchedTopic.document_id,
				section_ref: matchedTopic.section_ref,
			});
			store.addTopicDomain(merged.id, domainArea, 1.0);
			existingByKey.set(merged.canonical_key, merged);
			lhIdToTopicId.set(node.id, merged.id);
			nodesMerged++;
			continue;
		}

		const topicId = `lh_${node.id}`;
		const topic = store.upsertTopic({
			id: topicId,
			title: node.name,
			canonical_key: canonicalizeKey(node.name),
			summary: node.statement,
			document_id: null,
			section_ref: "learnharness-import",
			created_at: node.createdAt,
		});
		store.addTopicDomain(topic.id, domainArea, 1.0);
		existingByKey.set(topic.canonical_key, topic);
		lhIdToTopicId.set(node.id, topic.id);
		nodesImported++;
	}

	let relationsImported = 0;
	let cyclesRejected = 0;

	if (existsSync(chainsPath)) {
		for (const rawLine of readFileSync(chainsPath, "utf-8").split(/\r?\n/)) {
			const line = rawLine.trim();
			if (!line) continue;
			try {
				const chain = JSON.parse(line) as LhGraphChainLine;
				if (!chain.conclusion || !Array.isArray(chain.premises)) continue;
				const targetId = lhIdToTopicId.get(chain.conclusion);
				if (!targetId) continue;
				for (const premiseLhId of chain.premises) {
					const sourceId = lhIdToTopicId.get(premiseLhId);
					if (!sourceId || sourceId === targetId) continue;
					try {
						store.addRelation({
							source_topic_id: sourceId,
							target_topic_id: targetId,
							relation_type: "prerequisite_of",
							status: "approved",
							confidence: 0.85,
							rationale: `Imported from LearnHarness reasoning chain ${chain.id ?? ""}`.trim(),
						});
						relationsImported++;
					} catch (err) {
						if (err instanceof Error && err.message.includes("Cycle rejected")) {
							cyclesRejected++;
						} else {
							throw err;
						}
					}
				}
			} catch {
				// Skip corrupt JSONL line.
			}
		}
	}

	return {
		nodes_imported: nodesImported,
		nodes_merged: nodesMerged,
		relations_imported: relationsImported,
		cycles_rejected: cyclesRejected,
	};
}

export interface FlashcardItem {
	topic_id: string;
	front: string;
	back: string;
	tags: string;
}

export interface ExportFlashcardsResult {
	out_path: string;
	format: "anki-tsv" | "json";
	cards_exported: number;
}

function sanitizeTsvCell(raw: string): string {
	return raw.replace(/\t+/g, " ").replace(/\r?\n/g, "<br>").trim();
}

/**
 * Export study flashcards in Anki TSV (front, back, tags) or JSON format,
 * targeting unresolved missing_concepts and textbook page provenance.
 */
export function exportFlashcards(
	store: TutorStore,
	outPath: string,
	opts: { format?: "anki-tsv" | "json"; docId?: string; onlyWeak?: boolean } = {},
): ExportFlashcardsResult {
	const format = opts.format ?? "anki-tsv";
	if (opts.docId && !store.getDocument(opts.docId)) {
		throw new Error(`Document not found: ${opts.docId}`);
	}

	const resolvedOut = path.resolve(outPath);
	mkdirSync(path.dirname(resolvedOut), { recursive: true });

	const allTopics = store.listTopics(opts.docId ? { documentId: opts.docId } : undefined);
	const allAttempts = store.listAttempts();
	const allRelations = store.listRelations({ status: "approved" });
	const allDomains = store.listTopicDomains();
	const docsById = new Map(store.listDocuments().map((d) => [d.id, d]));
	const topicsById = new Map(store.listTopics().map((t) => [t.id, t]));

	const containerIds = new Set<string>();
	for (const rel of allRelations) {
		if (rel.relation_type === "part_of" && rel.source_topic_id !== rel.target_topic_id) {
			containerIds.add(rel.target_topic_id);
		}
	}
	const downstreamCount = new Map<string, number>();
	for (const rel of allRelations) {
		if (rel.relation_type === "prerequisite_of") {
			downstreamCount.set(rel.source_topic_id, (downstreamCount.get(rel.source_topic_id) ?? 0) + 1);
		}
	}

	const cards: FlashcardItem[] = [];
	for (const topic of allTopics) {
		const isPureContainer = containerIds.has(topic.id) && (downstreamCount.get(topic.id) ?? 0) === 0;
		if (isPureContainer) continue;

		const topicAttempts = allAttempts.filter((a) => a.topic_id === topic.id);
		const mastery = computeTopicMastery(topic.id, topicAttempts);

		const sortedAttempts = [...topicAttempts].sort(
			(a, b) => a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id),
		);
		const activeGaps = new Map<string, string>();
		for (const att of sortedAttempts) {
			const gaps = (att.missing_concepts ?? []).map((s) => s.trim()).filter(Boolean);
			if (gaps.length === 0 && att.ai_outcome === "success" && (att.ai_score ?? 0) >= 0.85) {
				activeGaps.clear();
				continue;
			}
			for (const g of gaps) {
				activeGaps.set(g.toLowerCase(), g);
			}
		}
		const unresolvedGaps = [...activeGaps.values()];

		if (opts.onlyWeak) {
			const isWeak =
				mastery.attempt_count === 0 ||
				mastery.overall_score < 0.7 ||
				unresolvedGaps.length > 0;
			if (!isWeak) continue;
		}

		const doc = topic.document_id ? docsById.get(topic.document_id) : undefined;
		const chunks = store.getChunksForTopic(topic.id);
		const prereqs = allRelations
			.filter((r) => r.relation_type === "prerequisite_of" && r.target_topic_id === topic.id)
			.map((r) => topicsById.get(r.source_topic_id)?.title)
			.filter((t): t is string => Boolean(t));

		const frontParts: string[] = [`Explain ${topic.title}: core mechanism and invariants.`];
		if (doc) {
			frontParts[0] = `[${doc.title}] ${frontParts[0]}`;
		}
		if (unresolvedGaps.length > 0) {
			frontParts.push(`Target missing points: ${unresolvedGaps.join("; ")}`);
		}

		const backParts: string[] = [
			topic.summary || `${topic.title} (review textbook section for details).`,
		];
		if (prereqs.length > 0) {
			backParts.push(`Prerequisites: ${prereqs.join(", ")}`);
		}
		if (chunks.length > 0) {
			const cites = chunks
				.slice(0, 2)
				.map((c) => `${c.section_ref} (pp. ${c.page_start}-${c.page_end})`)
				.join("; ");
			backParts.push(`Source: ${cites}`);
		} else if (topic.section_ref) {
			backParts.push(`Section: ${topic.section_ref}`);
		}

		const topicDomains = allDomains
			.filter((td) => td.topic_id === topic.id)
			.map((td) => td.domain_area.replace(/\s+/g, "_"));
		const tagList = ["tfh", ...topicDomains];
		if (doc) {
			tagList.push(canonicalizeKey(doc.title).replace(/-/g, "_"));
		}

		cards.push({
			topic_id: topic.id,
			front: frontParts.join("\n"),
			back: backParts.join("\n"),
			tags: [...new Set(tagList)].join(" "),
		});
	}

	if (format === "json") {
		writeFileSync(resolvedOut, JSON.stringify(cards, null, 2), "utf-8");
	} else {
		const tsvBody = cards
			.map((c) => `${sanitizeTsvCell(c.front)}\t${sanitizeTsvCell(c.back)}\t${sanitizeTsvCell(c.tags)}`)
			.join("\n");
		writeFileSync(resolvedOut, tsvBody ? `${tsvBody}\n` : "", "utf-8");
	}

	return {
		out_path: resolvedOut,
		format,
		cards_exported: cards.length,
	};
}
