import { parseArgs } from "node:util";
import type { RelationStatus, RelationType } from "../core/index.ts";
import {
	listEnrichedRelations,
	suggestCrossBookLinks,
	suggestCrossBookLinksDeterministic,
} from "../engine/index.ts";
import { createProviderFromEnv } from "../llm/index.ts";
import type { TutorStore } from "../store/sqlite.ts";

const VALID_REL_TYPES = new Set<RelationType>([
	"part_of",
	"prerequisite_of",
	"related_to",
	"contrasts_with",
	"deepens",
]);

export async function handleGraphCommand(store: TutorStore, rest: string[]): Promise<void> {
	const sub = rest[0];
	const subRest = rest.slice(1);

	if (sub === "show") {
		const { values } = parseArgs({
			args: subRest,
			options: {
				doc: { type: "string" },
				"cross-book": { type: "boolean" },
				json: { type: "boolean" },
			},
		});
		const docs = store.listDocuments();
		const topics = store.listTopics(values.doc ? { documentId: values.doc } : undefined);
		const topicIds = new Set(topics.map((t) => t.id));
		const allTopics = store.listTopics();
		const docByTopicId = new Map(allTopics.map((t) => [t.id, t.document_id]));
		let relations = store
			.listRelations()
			.filter((r) => topicIds.has(r.source_topic_id) || topicIds.has(r.target_topic_id));
		if (values["cross-book"]) {
			relations = relations.filter((r) => {
				const srcDoc = docByTopicId.get(r.source_topic_id);
				const tgtDoc = docByTopicId.get(r.target_topic_id);
				return Boolean(srcDoc && tgtDoc && srcDoc !== tgtDoc);
			});
		}
		if (values.json) {
			console.log(JSON.stringify({ documents: docs, topics, relations }, null, 2));
		} else {
			console.log(`Documents (${docs.length}):`);
			for (const d of docs) {
				console.log(`  - ${d.id}: ${d.title} [${d.domain_area}] (${d.total_pages}p)`);
			}
			console.log(`\nTopics (${topics.length}):`);
			for (const t of topics) {
				const linkedChunks = store.getChunksForTopic(t.id);
				let evidenceTag = "";
				if (linkedChunks.length > 0) {
					const minPage = Math.min(...linkedChunks.map((c) => c.page_start));
					const maxPage = Math.max(...linkedChunks.map((c) => c.page_end));
					const sec = t.section_ref || linkedChunks[0]!.section_ref;
					evidenceTag = ` — ${sec} (pp. ${minPage}-${maxPage})`;
				} else if (t.section_ref) {
					evidenceTag = ` — ${t.section_ref}`;
				}
				console.log(`  - ${t.id} | ${t.title} [${t.status}]${evidenceTag}`);
			}
			console.log(`\nRelations (${relations.length}):`);
			const byId = new Map(allTopics.map((t) => [t.id, t.title]));
			for (const r of relations) {
				const evChunk = r.evidence_chunk_id ? store.getChunk(r.evidence_chunk_id) : null;
				const evLabel = evChunk ? ` [evidence: pp. ${evChunk.page_start}-${evChunk.page_end}]` : "";
				console.log(
					`  - ${r.id} (${r.status}): ${byId.get(r.source_topic_id) ?? r.source_topic_id} --[${r.relation_type}]--> ${byId.get(r.target_topic_id) ?? r.target_topic_id}${evLabel}`,
				);
			}
		}
		return;
	}

	if (sub === "link") {
		const { values, positionals } = parseArgs({
			args: subRest,
			allowPositionals: true,
			options: {
				provider: { type: "string" },
				model: { type: "string" },
				"no-think": { type: "boolean" },
				"no-llm": { type: "boolean" },
				json: { type: "boolean" },
			},
		});
		if (positionals.length < 2) {
			throw new Error("Usage: tfh graph link <docA> <docB>");
		}
		if (values["no-llm"]) {
			const result = suggestCrossBookLinksDeterministic(store, positionals[0]!, positionals[1]!);
			console.log(
				values.json
					? JSON.stringify(result, null, 2)
					: `Suggested ${result.suggested_count} deterministic cross-book link(s). Run 'tfh graph review-links --cross-book'.`,
			);
			return;
		}
		const llm = createProviderFromEnv({
			provider: values.provider,
			model: values.model,
			think: values["no-think"] ? false : undefined,
		});
		const result = await suggestCrossBookLinks(store, llm, positionals[0]!, positionals[1]!);
		console.log(
			values.json
				? JSON.stringify(result, null, 2)
				: `Suggested ${result.suggested_count} cross-book link(s) (skipped ${result.skipped_cycles} cycles, ${result.skipped_intrabook} intra-book). Run 'tfh graph review-links'.`,
		);
		return;
	}

	if (sub === "add-link") {
		const { values, positionals } = parseArgs({
			args: subRest,
			allowPositionals: true,
			options: {
				type: { type: "string" },
				rationale: { type: "string" },
				status: { type: "string" },
				confidence: { type: "string" },
				json: { type: "boolean" },
			},
		});
		const [srcId, tgtId] = positionals;
		if (!srcId || !tgtId || !values.type) {
			throw new Error(
				"Usage: tfh graph add-link <source-topic> <target-topic> --type <relation_type> [--rationale <text>]",
			);
		}
		const srcTopic = store.getTopic(srcId);
		const tgtTopic = store.getTopic(tgtId);
		if (!srcTopic || !tgtTopic) {
			throw new Error(`Topic not found: ${!srcTopic ? srcId : tgtId}`);
		}
		const relType = values.type.trim().toLowerCase() as RelationType;
		if (!VALID_REL_TYPES.has(relType)) {
			throw new Error(
				`Invalid relation type '${values.type}'. Choose: ${[...VALID_REL_TYPES].join(", ")}`,
			);
		}
		const statusRaw = (values.status || "approved").trim().toLowerCase() as RelationStatus;
		if (statusRaw !== "approved" && statusRaw !== "suggested") {
			throw new Error(`Invalid status '${values.status}'. Choose: approved, suggested`);
		}
		const confidence = values.confidence !== undefined ? Number(values.confidence) : 1.0;
		const created = store.addRelation({
			source_topic_id: srcId,
			target_topic_id: tgtId,
			relation_type: relType,
			status: statusRaw,
			confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 1.0,
			rationale: values.rationale ?? null,
		});
		console.log(
			values.json
				? JSON.stringify(created, null, 2)
				: `Added ${created.id} (${created.status}): ${srcTopic.title} --[${created.relation_type}]--> ${tgtTopic.title}`,
		);
		return;
	}

	if (sub === "review-links") {
		const { values } = parseArgs({
			args: subRest,
			options: {
				doc: { type: "string" },
				"cross-book": { type: "boolean" },
				status: { type: "string" },
				json: { type: "boolean" },
			},
		});
		const statusOpt = (values.status || "suggested") as RelationStatus | "all";
		const enriched = listEnrichedRelations(store, {
			status: statusOpt,
			docId: values.doc,
			crossBookOnly: Boolean(values["cross-book"]),
		});

		if (values.json) {
			console.log(JSON.stringify(enriched, null, 2));
		} else if (enriched.length === 0) {
			console.log("No pending suggested links.");
		} else {
			for (const r of enriched) {
				const srcLabel = r.source_document_title
					? `[${r.source_document_title}] ${r.source_title}`
					: r.source_title;
				const tgtLabel = r.target_document_title
					? `[${r.target_document_title}] ${r.target_title}`
					: r.target_title;
				console.log(`${r.id}: ${srcLabel} --[${r.relation_type}]--> ${tgtLabel} (conf=${r.confidence})`);
				if (r.rationale) console.log(`  Rationale: ${r.rationale}`);
			}
		}
		return;
	}

	if (sub === "approve-link" || sub === "reject-link") {
		const { values, positionals } = parseArgs({
			args: subRest,
			allowPositionals: true,
			options: {
				all: { type: "boolean" },
			},
		});
		const status: RelationStatus = sub === "approve-link" ? "approved" : "rejected";
		if (values.all) {
			const pending = store.listRelations({ status: "suggested" });
			let updatedCount = 0;
			let skippedCycles = 0;
			for (const rel of pending) {
				try {
					store.updateRelationStatus(rel.id, status);
					updatedCount++;
				} catch (err) {
					if (err instanceof Error && err.message.includes("creates a cycle")) {
						skippedCycles++;
					} else {
						throw err;
					}
				}
			}
			const verb = status === "approved" ? "Approved" : "Rejected";
			console.log(
				`${verb} ${updatedCount} link(s)${skippedCycles > 0 ? ` (skipped ${skippedCycles} cycle(s))` : ""}.`,
			);
			return;
		}
		if (positionals.length === 0) {
			throw new Error(`Usage: tfh graph ${sub} [<relation-id>...] [--all]`);
		}
		for (const relId of positionals) {
			const updated = store.updateRelationStatus(relId, status);
			console.log(`Updated ${updated.id} -> ${updated.status}`);
		}
		return;
	}

	throw new Error(`Unknown graph subcommand: ${sub ?? "(none)"}`);
}
