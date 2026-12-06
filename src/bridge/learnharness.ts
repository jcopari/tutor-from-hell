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

	// Merge link-appends by node id (first line defines name/statement/createdAt).
	const mergedNodes = new Map<string, { id: string; name: string; statement: string; createdAt: string }>();
	for (const rawLine of readFileSync(nodesPath, "utf-8").split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		try {
			const parsed = JSON.parse(line) as LhGraphNodeLine;
			if (!parsed.id || !parsed.name) continue;
			if (!mergedNodes.has(parsed.id)) {
				mergedNodes.set(parsed.id, {
					id: parsed.id,
					name: parsed.name,
					statement: parsed.statement ?? "",
					createdAt: parsed.createdAt ?? new Date().toISOString(),
				});
			}
		} catch {
			// Skip corrupt JSONL lines defensively, matching LearnHarness store semantics.
		}
	}

	const lhIdToTopicId = new Map<string, string>();
	let nodesImported = 0;

	for (const node of mergedNodes.values()) {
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
		relations_imported: relationsImported,
		cycles_rejected: cyclesRejected,
	};
}
