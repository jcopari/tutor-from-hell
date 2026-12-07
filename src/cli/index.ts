#!/usr/bin/env node
import { stdin, stdout } from "node:process";
import { parseArgs } from "node:util";
import { exportForLearnHarness, importLearnHarnessGraph } from "../bridge/learnharness.ts";
import { createLineReader, openExternalEditor, readMultilineAnswer } from "./input.ts";
import {
	computeTopicMastery,
	countStudyNeighbors,
	createSchedule,
	DEFAULT_STUDY_MODES,
	formatInterval,
	preview,
	recommendStudyMode,
	summarizeFsrsSchedule,
	type RelationStatus,
	type RelationType,
	type SelfRating,
	type StudyModeId,
} from "../core/index.ts";
import {
	buildProbePlan,
	commitStudyAttempt,
	diagnoseProbeOutcome,
	evaluateStudyAnswer,
	generateGoalCurriculum,
	generateProbeChallenge,
	generateStudyChallenge,
	getDiagnosticsReport,
	ingestBundleIntoStore,
	listEnrichedRelations,
	runPythonExtractor,
	suggestCrossBookLinks,
	suggestCrossBookLinksDeterministic,
} from "../engine/index.ts";
import { createProviderFromEnv } from "../llm/index.ts";
import { defaultDbPath, TutorStore } from "../store/sqlite.ts";
import { createWebServer } from "../web/index.ts";

function printHelp(): void {
	console.log(`tutor-from-hell (tfh) — Unix Study & Knowledge Graph Engine

Usage:
  tfh init
  tfh health [--provider ollama|openai-compat] [--model <name>]
  tfh serve [--port <n>] [--host <addr>]
  tfh ingest <file> --domain <area> [--title <title>] [--pages <a-b>] [--skip-front-matter] [--resume] [--no-llm] [--max-chars <n>] [--max-chunks <n>] [--model <name>] [--no-think] [--json]
  tfh graph show [--doc <id>] [--cross-book] [--json]
  tfh graph link <docA> <docB> [--no-llm] [--model <name>] [--no-think] [--json]
  tfh graph add-link <source-topic> <target-topic> --type <relation_type> [--rationale <text>] [--status approved|suggested] [--confidence <0..1>] [--json]
  tfh graph review-links [--doc <id>] [--cross-book] [--status suggested|approved|rejected|all] [--json]
  tfh graph approve-link [<relation-id>...] [--all]
  tfh graph reject-link [<relation-id>...] [--all]
  tfh goals list [--json]
  tfh goals set <domain> <target_0_to_1> [weight] [label]
  tfh goals plan <objective> [--domain <area>] [--target <0..1>] [--weight <n>] [--max-topics <n>] [--model <name>] [--no-think] [--json]
  tfh roadmap [--domain <area>] [--doc <id>] [--due] [--limit <n>] [--json]
  tfh study [<topic-id>] [--mode auto|active_recall|self_explanation|interleaving|practical_transfer] [--blind] [--editor] [--delimiter <token>] [--model <name>] [--no-think]
  tfh probe <topic-id> [--plan] [--all] [--max-steps <n>] [--model <name>] [--no-think] [--json]
  tfh stats [--topic <id>] [--json]
  tfh export-learnharness --out <dir> [--doc <id>] [--json]
  tfh import-learnharness <lh-data-dir> --domain <area> [--json]
`);
}

function renderBar(value: number, target: number, width: number = 20): string {
	const clamped = Math.max(0, Math.min(1, value));
	const filled = Math.round(clamped * width);
	const targetPos = Math.min(width - 1, Math.max(0, Math.round(target * width)));
	let bar = "";
	for (let i = 0; i < width; i++) {
		if (i < filled) bar += "#";
		else if (i === targetPos) bar += "|";
		else bar += ".";
	}
	return `[${bar}]`;
}

const VALID_REL_TYPES = new Set<RelationType>([
	"part_of",
	"prerequisite_of",
	"related_to",
	"contrasts_with",
	"deepens",
]);

function isValidMode(mode: string): mode is StudyModeId {
	return DEFAULT_STUDY_MODES.some((m) => m.id === mode);
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
		printHelp();
		return;
	}

	const cmd = args[0]!;
	const rest = args.slice(1);

	if (cmd === "init") {
		const store = new TutorStore(defaultDbPath());
		const goals = store.listCareerGoals();
		const modes = store.listStudyModes();
		store.close();
		console.log(`Initialized SQLite database at ${defaultDbPath()}`);
		console.log(`Seeded ${modes.length} study modes and ${goals.length} career goals.`);
		return;
	}

	if (cmd === "health") {
		const { values } = parseArgs({
			args: rest,
			options: {
				provider: { type: "string" },
				model: { type: "string" },
				json: { type: "boolean" },
			},
		});
		const llm = createProviderFromEnv({ provider: values.provider, model: values.model });
		const health = await llm.healthCheck();
		const store = new TutorStore(defaultDbPath());
		const docs = store.listDocuments();
		const topics = store.listTopics();
		store.close();

		const summary = {
			db_path: defaultDbPath(),
			documents: docs.length,
			topics: topics.length,
			llm: health,
		};
		if (values.json) {
			console.log(JSON.stringify(summary, null, 2));
		} else {
			console.log(`DB: ${summary.db_path} (${docs.length} docs, ${topics.length} topics)`);
			console.log(`LLM (${health.provider} / ${health.model}): ${health.ok ? "OK" : "UNREACHABLE"}`);
			if (health.availableModels?.length) {
				console.log(`Available models: ${health.availableModels.join(", ")}`);
			}
			if (health.error) {
				console.log(`Note: ${health.error}`);
			}
		}
		return;
	}

	if (cmd === "serve") {
		const { values } = parseArgs({
			args: rest,
			options: {
				port: { type: "string" },
				host: { type: "string" },
			},
		});
		const port = values.port !== undefined ? Number(values.port) : 4173;
		if (!Number.isInteger(port) || port < 0 || port > 65535) {
			throw new Error(`Invalid port '${values.port}'. Expected integer 0..65535.`);
		}
		const host = values.host || "127.0.0.1";
		const serveStore = new TutorStore(defaultDbPath());
		const web = createWebServer(serveStore);
		const info = await web.start(port, host);
		console.log(`tutor-from-hell visualizer running at ${info.url} (db=${defaultDbPath()})`);
		await new Promise<void>((resolve) => {
			let closing = false;
			const shutdown = () => {
				if (closing) return;
				closing = true;
				web.stop().finally(() => {
					serveStore.close();
					resolve();
				});
			};
			process.once("SIGINT", shutdown);
			process.once("SIGTERM", shutdown);
		});
		return;
	}

	const store = new TutorStore(defaultDbPath());
	try {
		if (cmd === "ingest") {
			const { values, positionals } = parseArgs({
				args: rest,
				allowPositionals: true,
				options: {
					domain: { type: "string" },
					title: { type: "string" },
					pages: { type: "string" },
					"skip-front-matter": { type: "boolean" },
					resume: { type: "boolean" },
					"no-llm": { type: "boolean" },
					"max-chars": { type: "string" },
					"max-chunks": { type: "string" },
					provider: { type: "string" },
					model: { type: "string" },
					"no-think": { type: "boolean" },
					json: { type: "boolean" },
				},
			});
			const filePath = positionals[0];
			if (!filePath || !values.domain) {
				throw new Error("Usage: tfh ingest <file> --domain <area>");
			}
			const maxChars = values["max-chars"] ? Number(values["max-chars"]) : undefined;
			const maxChunksForLlm = values["max-chunks"] ? Number(values["max-chunks"]) : undefined;
			const bundle = await runPythonExtractor(filePath, {
				domainArea: values.domain,
				title: values.title,
				pages: values.pages,
				maxChars,
			});
			const useLlm = !values["no-llm"];
			const llm = useLlm
				? createProviderFromEnv({
						provider: values.provider,
						model: values.model,
						think: values["no-think"] ? false : undefined,
					})
				: undefined;

			const report = await ingestBundleIntoStore(store, bundle, llm, {
				useLlm,
				maxChunksForLlm,
				skipFrontMatter: Boolean(values["skip-front-matter"]),
				resume: Boolean(values.resume),
				onProgress: (ev) => {
					process.stderr.write(
						`[${ev.index}/${ev.total}] ${ev.section_ref} (pp. ${ev.page_start}-${ev.page_end})\n`,
					);
				},
			});
			if (values.json) {
				console.log(JSON.stringify(report, null, 2));
			} else {
				console.log(`Ingested '${report.title}' (${report.document_id})`);
				const resumedNote =
					report.chunks_skipped_resumed > 0 ? `, resumed: ${report.chunks_skipped_resumed}` : "";
				console.log(
					`  Chunks: ${report.chunks_count} (skipped front-matter: ${report.chunks_skipped_front_matter}${resumedNote}) | Skeleton topics: ${report.skeleton_topics} | LLM topics: +${report.topics_created} (merged ${report.topics_merged})`,
				);
				console.log(
					`  Relations created: ${report.relations_created} | Cycles rejected: ${report.cycles_rejected}`,
				);
				for (const w of report.warnings) {
					console.log(`  Warning: ${w}`);
				}
			}
			return;
		}

		if (cmd === "graph") {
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
						const evLabel = evChunk
							? ` [evidence: pp. ${evChunk.page_start}-${evChunk.page_end}]`
							: "";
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
						console.log(
							`${r.id}: ${srcLabel} --[${r.relation_type}]--> ${tgtLabel} (conf=${r.confidence})`,
						);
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

		if (cmd === "goals") {
			const sub = rest[0];
			const subRest = rest.slice(1);
			if (sub === "list") {
				const { values } = parseArgs({ args: subRest, options: { json: { type: "boolean" } } });
				const goals = store.listCareerGoals();
				if (values.json) {
					console.log(JSON.stringify(goals, null, 2));
				} else {
					for (const g of goals) {
						console.log(
							`- ${g.domain_area} (${g.label}): target=${Math.round(g.target_level * 100)}%, weight=${g.weight}`,
						);
					}
				}
				return;
			}
			if (sub === "set") {
				const [domain, targetStr, weightStr, label] = subRest;
				if (!domain || !targetStr) {
					throw new Error("Usage: tfh goals set <domain> <target_0_to_1> [weight] [label]");
				}
				const goal = store.upsertCareerGoal({
					domain_area: domain,
					target_level: Number(targetStr),
					weight: weightStr ? Number(weightStr) : 1.0,
					label: label || domain,
				});
				console.log(`Saved goal ${goal.domain_area}: target=${goal.target_level}, weight=${goal.weight}`);
				return;
			}
			if (sub === "plan") {
				const { values, positionals } = parseArgs({
					args: subRest,
					allowPositionals: true,
					options: {
						domain: { type: "string" },
						target: { type: "string" },
						weight: { type: "string" },
						"max-topics": { type: "string" },
						provider: { type: "string" },
						model: { type: "string" },
						"no-think": { type: "boolean" },
						json: { type: "boolean" },
					},
				});
				const objective = positionals.join(" ").trim();
				if (!objective) {
					throw new Error("Usage: tfh goals plan <objective> [--domain <area>] [--max-topics <n>]");
				}
				const llm = createProviderFromEnv({
					provider: values.provider,
					model: values.model,
					think: values["no-think"] ? false : undefined,
				});
				const report = await generateGoalCurriculum(store, llm, {
					objective,
					domainArea: values.domain,
					targetLevel: values.target ? Number(values.target) : undefined,
					weight: values.weight ? Number(values.weight) : undefined,
					maxTopics: values["max-topics"] ? Number(values["max-topics"]) : undefined,
				});
				if (values.json) {
					console.log(JSON.stringify(report, null, 2));
				} else {
					console.log(`Planned goal curriculum '${report.domain_label}' (${report.domain_area}):`);
					if (report.summary) console.log(`  ${report.summary}`);
					console.log(
						`  Topics: +${report.topics_created} created, ${report.topics_reused} reused | Prerequisites: ${report.relations_created} (cycles rejected: ${report.cycles_rejected})`,
					);
					if (report.recommended_resources.length > 0) {
						console.log("  Suggested resources:");
						for (const res of report.recommended_resources) {
							console.log(`    - ${res}`);
						}
					}
					console.log(`  Next: npm run tfh -- roadmap --domain ${report.domain_area}`);
				}
				return;
			}
			throw new Error(`Unknown goals subcommand: ${sub ?? "(none)"}`);
		}

		if (cmd === "roadmap") {
			const { values } = parseArgs({
				args: rest,
				options: {
					domain: { type: "string" },
					doc: { type: "string" },
					due: { type: "boolean" },
					limit: { type: "string" },
					json: { type: "boolean" },
				},
			});
			const report = getDiagnosticsReport(store, {
				domainFilter: values.domain,
				documentFilter: values.doc,
				onlyDue: Boolean(values.due),
				roadmapLimit: values.limit ? Number(values.limit) : 5,
			});
			if (values.json) {
				console.log(
					JSON.stringify(
						{
							recommendations: report.recommendations,
							bottlenecks: report.bottlenecks,
							due_count: report.due_count,
						},
						null,
						2,
					),
				);
			} else if (report.recommendations.length === 0) {
				console.log(
					values.due
						? "No FSRS reviews due right now."
						: "No pending study recommendations. Ingest a document with `tfh ingest` first.",
				);
			} else {
				console.log(
					values.due
						? "Due FSRS reviews:"
						: "Recommended study path (prerequisites + gaps + FSRS):",
				);
				for (const [idx, rec] of report.recommendations.entries()) {
					const fsrsLabel = rec.fsrs
						? ` | fsrs=${rec.fsrs.is_due ? "DUE" : rec.fsrs.due_at.slice(0, 10)}`
						: "";
					const docTag = rec.document_title ? `[${rec.document_title}] ` : "";
					console.log(
						`${idx + 1}. ${docTag}${rec.topic.title} (${rec.topic.id}) — priority=${rec.priority_score} | mastery=${Math.round(rec.mastery.overall_score * 100)}%${fsrsLabel} | mode=${rec.recommended_mode} | ${rec.unlocked ? "UNLOCKED" : "BLOCKED"}`,
					);
					for (const reason of rec.reasons) {
						console.log(`   - ${reason}`);
					}
				}
			}
			return;
		}

		if (cmd === "study") {
			const { values, positionals } = parseArgs({
				args: rest,
				allowPositionals: true,
				options: {
					mode: { type: "string" },
					provider: { type: "string" },
					model: { type: "string" },
					"no-think": { type: "boolean" },
					blind: { type: "boolean" },
					editor: { type: "boolean" },
					delimiter: { type: "string" },
				},
			});
			const modeRaw = values.mode || "auto";
			if (modeRaw !== "auto" && !isValidMode(modeRaw)) {
				throw new Error(
					`Invalid mode '${modeRaw}'. Choose: auto, ${DEFAULT_STUDY_MODES.map((m) => m.id).join(", ")}`,
				);
			}

			let topicId = positionals[0];
			if (!topicId) {
				const diag = getDiagnosticsReport(store, { roadmapLimit: 1 });
				const top = diag.recommendations[0];
				if (!top) {
					throw new Error("No study topics available. Run `tfh ingest <file> --domain <area>` first.");
				}
				topicId = top.topic.id;
			}

			let selectedMode: StudyModeId;
			if (modeRaw === "auto") {
				const topicAttempts = store.listAttempts({ topicId });
				const mastery = computeTopicMastery(topicId, topicAttempts);
				const sched = store.getAllSchedules().get(topicId);
				const fsrs = sched ? summarizeFsrsSchedule(sched) : null;
				const neighborCount = countStudyNeighbors(store.listRelations({ topicId })).get(topicId) ?? 0;
				const rec = recommendStudyMode({
					mastery,
					attempts: topicAttempts,
					neighborCount,
					fsrs,
				});
				selectedMode = rec.mode_id;
				console.log(`Auto-selected mode: ${rec.mode_id} (${rec.reason})`);
			} else {
				selectedMode = modeRaw;
			}

			const llm = createProviderFromEnv({
				provider: values.provider,
				model: values.model,
				think: values["no-think"] ? false : undefined,
			});
			const blindMode = Boolean(values.blind);
			const challenge = await generateStudyChallenge(store, llm, topicId, selectedMode, {
				blind: blindMode,
			});

			if (blindMode) {
				console.log(`\n=== Blind Study Session [${challenge.mode_id}] ===`);
				console.log("Topic & source hidden until you submit your answer.");
			} else {
				console.log(`\n=== Study Session: ${challenge.topic.title} [${challenge.mode_id}] ===`);
				if (challenge.context_refs.length > 0) {
					const ref = challenge.context_refs[0]!;
					console.log(`Source: ${ref.section_ref} (pp. ${ref.page_start}-${ref.page_end})`);
				}
			}
			console.log(`\n${challenge.prompt}\n`);

			const headerLines = blindMode
				? ["Blind Study Session", ...challenge.prompt.split(/\r?\n/)]
				: [
						`Topic: ${challenge.topic.title} [${challenge.mode_id}]`,
						...challenge.prompt.split(/\r?\n/),
					];
			const reader = createLineReader(stdin, stdout);
			try {
				const startedAt = Date.now();
				const userResponse = values.editor
					? openExternalEditor({ headerLines })
					: await readMultilineAnswer(reader, {
							delimiter: values.delimiter,
							onEdit: () => openExternalEditor({ headerLines }),
						});
				const durationMs = Date.now() - startedAt;

				const confStr =
					(await reader.question(
						"Pre-feedback confidence [1=Guessing, 2=Shaky, 3=Confident, 4=Certain] (Enter to skip): ",
					)) ?? "";
				const parsedConf = Number(confStr.trim());
				const confidencePre: SelfRating | null =
					parsedConf === 1 || parsedConf === 2 || parsedConf === 3 || parsedConf === 4
						? parsedConf
						: null;

				console.log("\nEvaluating with AI rubric...");
				const evaluation = await evaluateStudyAnswer(store, llm, challenge, userResponse);

				if (blindMode) {
					console.log(`\nRevealed topic: ${challenge.topic.title} (${challenge.topic.id})`);
					if (challenge.context_refs.length > 0) {
						const ref = challenge.context_refs[0]!;
						console.log(`Source: ${ref.section_ref} (pp. ${ref.page_start}-${ref.page_end})`);
					}
				}
				console.log(
					`\nAI Outcome: ${evaluation.ai_outcome.toUpperCase()} (score=${Math.round(evaluation.ai_score * 100)}%, time=${(durationMs / 1000).toFixed(1)}s)`,
				);
				console.log(`Feedback: ${evaluation.feedback}`);
				if (evaluation.missing_concepts.length > 0) {
					console.log(`Missing concepts: ${evaluation.missing_concepts.join(", ")}`);
				}
				if (evaluation.reference_answer) {
					console.log(`Reference: ${evaluation.reference_answer}`);
				}

				const nowMs = Date.now();
				const currentSched = store.getAllSchedules().get(challenge.topic.id) ?? createSchedule(nowMs);
				const intervals = preview(currentSched, nowMs);
				if (evaluation.ai_outcome === "fail" || evaluation.ai_outcome === "partial") {
					console.log(
						`Note: AI outcome '${evaluation.ai_outcome}' caps FSRS scheduling at ${evaluation.ai_outcome === "fail" ? "1 (Again)" : "2 (Hard)"} regardless of self-rating.`,
					);
				}
				const ratingStr =
					(await reader.question(
						`\nSelf-rating [1=Again (${formatInterval(intervals[1], nowMs)}), 2=Hard (${formatInterval(intervals[2], nowMs)}), 3=Good (${formatInterval(intervals[3], nowMs)}), 4=Easy (${formatInterval(intervals[4], nowMs)})]: `,
					)) ?? "";
				const parsedRating = Number(ratingStr.trim());
				const selfRating: SelfRating =
					parsedRating === 1 || parsedRating === 2 || parsedRating === 3 || parsedRating === 4
						? parsedRating
						: 2;
				const notes =
					(await reader.question("Optional note on gap/insight (Enter to skip): ")) ?? "";

				const { mastery } = commitStudyAttempt(store, {
					topic_id: challenge.topic.id,
					mode_id: challenge.mode_id,
					duration_ms: durationMs,
					confidence_pre: confidencePre,
					self_rating: selfRating,
					ai_outcome: evaluation.ai_outcome,
					ai_score: evaluation.ai_score,
					ai_feedback: evaluation.feedback,
					missing_concepts: evaluation.missing_concepts,
					prompt_text: challenge.prompt,
					user_response: userResponse,
					notes: notes.trim() || null,
				});

				const updatedSched = store.getAllSchedules().get(challenge.topic.id);
				console.log(
					`\nSaved! Topic mastery: overall=${Math.round(mastery.overall_score * 100)}% (comp=${Math.round(mastery.comprehension_score * 100)}%, ret=${Math.round(mastery.retention_score * 100)}%, trans=${Math.round(mastery.transfer_score * 100)}%) [${mastery.derived_status}]`,
				);
				if (updatedSched) {
					console.log(
						`Next FSRS review: ${new Date(updatedSched.due).toISOString().slice(0, 10)} (${formatInterval(updatedSched)})`,
					);
				}
				if (mastery.calibration_gap !== null && mastery.calibration_gap > 0.2) {
					console.log(
						`Calibration alert: self-rating was +${Math.round(mastery.calibration_gap * 100)}% higher than AI rubric.`,
					);
				}
			} finally {
				reader.close();
			}
			return;
		}

		if (cmd === "probe") {
			const { values, positionals } = parseArgs({
				args: rest,
				allowPositionals: true,
				options: {
					plan: { type: "boolean" },
					all: { type: "boolean" },
					"max-steps": { type: "string" },
					provider: { type: "string" },
					model: { type: "string" },
					"no-think": { type: "boolean" },
					json: { type: "boolean" },
				},
			});
			const topicId = positionals[0];
			if (!topicId) {
				throw new Error("Usage: tfh probe <topic-id> [--plan] [--all] [--max-steps <n>]");
			}
			const maxSteps = values["max-steps"] ? Number(values["max-steps"]) : undefined;
			const plan = buildProbePlan(store, topicId, {
				includeConsolidated: Boolean(values.all),
				maxSteps,
			});

			if (values.plan) {
				if (values.json) {
					console.log(JSON.stringify(plan, null, 2));
				} else if (plan.steps.length === 0) {
					console.log(
						`No pending prerequisites to probe for '${plan.target_topic.title}' (ancestors=${plan.ancestors_total}).`,
					);
				} else {
					console.log(`Diagnostic probe plan for '${plan.target_topic.title}' (${plan.steps.length} step(s)):`);
					for (const [idx, step] of plan.steps.entries()) {
						console.log(
							`${idx + 1}. ${step.topic.title} (${step.topic.id}) [depth=${step.depth_from_target}] — ${step.reason}`,
						);
					}
				}
				return;
			}

			if (plan.steps.length === 0) {
				const diag = diagnoseProbeOutcome([], plan.target_topic);
				console.log(
					values.json
						? JSON.stringify({ ...diag, plan }, null, 2)
						: `Diagnostic result: READY for '${plan.target_topic.title}' (${plan.target_topic.id})! Run: tfh study ${plan.target_topic.id}`,
				);
				return;
			}

			const llm = createProviderFromEnv({
				provider: values.provider,
				model: values.model,
				think: values["no-think"] ? false : undefined,
			});

			const evaluatedSteps: Array<{
				topic: (typeof plan.steps)[number]["topic"];
				ai_outcome: "success" | "partial" | "fail";
				ai_score: number;
			}> = [];
			const reader = createLineReader(stdin, stdout);
			try {
				for (const [idx, step] of plan.steps.entries()) {
					console.log(
						`\n--- Probe ${idx + 1}/${plan.steps.length}: ${step.topic.title} (prerequisite for ${plan.target_topic.title}) ---`,
					);
					const challenge = await generateProbeChallenge(store, llm, step.topic.id, plan.target_topic);
					console.log(`\n${challenge.prompt}\n`);

					const startedAt = Date.now();
					const userResponse = await readMultilineAnswer(reader);
					const durationMs = Date.now() - startedAt;

					const confStr =
						(await reader.question(
							"Pre-feedback confidence [1=Guessing, 2=Shaky, 3=Confident, 4=Certain] (Enter to skip): ",
						)) ?? "";
					const parsedConf = Number(confStr.trim());
					const confidencePre: SelfRating | null =
						parsedConf === 1 || parsedConf === 2 || parsedConf === 3 || parsedConf === 4
							? parsedConf
							: null;

					const evaluation = await evaluateStudyAnswer(store, llm, challenge, userResponse);
					const autoRating: SelfRating =
						evaluation.ai_outcome === "success" ? 3 : evaluation.ai_outcome === "partial" ? 2 : 1;

					commitStudyAttempt(store, {
						topic_id: step.topic.id,
						mode_id: "active_recall",
						duration_ms: durationMs,
						confidence_pre: confidencePre,
						self_rating: autoRating,
						ai_outcome: evaluation.ai_outcome,
						ai_score: evaluation.ai_score,
						ai_feedback: evaluation.feedback,
						missing_concepts: evaluation.missing_concepts,
						prompt_text: challenge.prompt,
						user_response: userResponse,
					});

					console.log(
						`Probe outcome: ${evaluation.ai_outcome.toUpperCase()} (${Math.round(evaluation.ai_score * 100)}%) — ${evaluation.feedback}`,
					);
					evaluatedSteps.push({
						topic: step.topic,
						ai_outcome: evaluation.ai_outcome,
						ai_score: evaluation.ai_score,
					});

					const diag = diagnoseProbeOutcome(evaluatedSteps, plan.target_topic);
					if (diag.status === "gap_found") {
						console.log(
							`\nDiagnostic result: GAP FOUND at '${step.topic.title}' (${step.topic.id}). Study it first: tfh study ${step.topic.id}`,
						);
						return;
					}
				}
			} finally {
				reader.close();
			}

			console.log(
				`\nDiagnostic result: READY for '${plan.target_topic.title}' (${plan.target_topic.id})! Run: tfh study ${plan.target_topic.id}`,
			);
			return;
		}

		if (cmd === "stats") {
			const { values } = parseArgs({
				args: rest,
				options: {
					topic: { type: "string" },
					json: { type: "boolean" },
				},
			});
			if (values.topic) {
				const topic = store.getTopic(values.topic);
				if (!topic) throw new Error(`Topic not found: ${values.topic}`);
				const attempts = store.listAttempts({ topicId: topic.id });
				const mastery = store.getAllMastery().get(topic.id);
				if (values.json) {
					console.log(JSON.stringify({ topic, mastery, attempts }, null, 2));
				} else {
					console.log(`${topic.title} (${topic.id}) — ${mastery?.derived_status ?? topic.status}`);
					console.log(
						`  Overall: ${Math.round((mastery?.overall_score ?? 0) * 100)}% | Comp: ${Math.round((mastery?.comprehension_score ?? 0) * 100)}% | Ret: ${Math.round((mastery?.retention_score ?? 0) * 100)}% | Trans: ${Math.round((mastery?.transfer_score ?? 0) * 100)}%`,
					);
					console.log(
						`  Attempts: ${mastery?.attempt_count ?? 0} | Avg time: ${mastery?.avg_duration_ms ?? 0}ms | Calibration gap: ${mastery?.calibration_gap ?? "n/a"}`,
					);
				}
				return;
			}

			const diag = getDiagnosticsReport(store);
			if (values.json) {
				console.log(JSON.stringify(diag, null, 2));
			} else {
				console.log(`=== Career Skill Radar (${diag.total_topics} topics, ${diag.total_attempts} attempts) ===`);
				for (const r of diag.radar) {
					console.log(
						`  ${r.label.padEnd(28)} ${renderBar(r.current_score, r.target_level)} ${String(Math.round(r.current_score * 100)).padStart(3)}% / ${Math.round(r.target_level * 100)}% (${r.practiced_count}/${r.topic_count} topics)`,
					);
				}
				console.log(`\nDue reviews: ${diag.due_count}`);
				for (const d of diag.due_reviews.slice(0, 5)) {
					console.log(`  - ${d.title} (${d.topic_id}): overdue=${d.fsrs.overdue_days}d`);
				}
				console.log("\n=== Study Modes ===");
				for (const m of diag.mode_stats) {
					console.log(
						`  ${m.mode_id.padEnd(20)} attempts=${m.attempt_count} fail_rate=${Math.round(m.fail_rate * 100)}% avg_ms=${m.avg_duration_ms ?? "-"}`,
					);
				}
				if (diag.bottlenecks.length > 0) {
					console.log("\n=== Prerequisite Bottlenecks ===");
					for (const b of diag.bottlenecks) {
						console.log(
							`  - ${b.title} (${b.topic_id}): mastery=${Math.round(b.overall_score * 100)}%, blocks ${b.downstream_count} downstream topic(s)`,
						);
					}
				}
				if (diag.overconfident_topics.length > 0) {
					console.log("\n=== Calibration Alerts (Overconfidence) ===");
					for (const o of diag.overconfident_topics) {
						console.log(`  - ${o.title}: +${Math.round(o.calibration_gap * 100)}% self-vs-AI gap`);
					}
				}
			}
			return;
		}

		if (cmd === "export-learnharness") {
			const { values } = parseArgs({
				args: rest,
				options: {
					out: { type: "string" },
					doc: { type: "string" },
					json: { type: "boolean" },
				},
			});
			if (!values.out) throw new Error("Usage: tfh export-learnharness --out <dir> [--doc <id>]");
			const res = exportForLearnHarness(store, values.out, values.doc);
			console.log(
				values.json
					? JSON.stringify(res, null, 2)
					: `Exported ${res.topics_exported} topic(s) into ${res.files.length} Markdown file(s).`,
			);
			return;
		}

		if (cmd === "import-learnharness") {
			const { values, positionals } = parseArgs({
				args: rest,
				allowPositionals: true,
				options: {
					domain: { type: "string" },
					json: { type: "boolean" },
				},
			});
			const lhDir = positionals[0];
			if (!lhDir || !values.domain) {
				throw new Error("Usage: tfh import-learnharness <lh-data-dir> --domain <area>");
			}
			const res = importLearnHarnessGraph(store, lhDir, values.domain);
			console.log(
				values.json
					? JSON.stringify(res, null, 2)
					: `Imported ${res.nodes_imported} node(s) and ${res.relations_imported} relation(s) (cycles rejected: ${res.cycles_rejected}).`,
			);
			return;
		}

		throw new Error(`Unknown command '${cmd}'. Run 'tfh --help'.`);
	} finally {
		store.close();
	}
}

main().catch((err) => {
	console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
	process.exit(1);
});
