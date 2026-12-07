#!/usr/bin/env node
import { parseArgs } from "node:util";
import {
	exportFlashcards,
	exportForLearnHarness,
	importLearnHarnessGraph,
} from "../bridge/learnharness.ts";
import { handleGraphCommand } from "./graph-cmd.ts";
import { handleProbeCommand, handleStudyCommand } from "./study-cmd.ts";
import { handleTeachCommand } from "./teach-cmd.ts";
import {
	generateGoalCurriculum,
	getDiagnosticsReport,
	ingestBundleIntoStore,
	listPromptOverrides,
	runPythonExtractor,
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
  tfh study [<topic-id>] [--mode auto|active_recall|self_explanation|interleaving|practical_transfer] [--blind] [--code] [--lang js|py|c] [--editor] [--delimiter <token>] [--model <name>] [--no-think]
  tfh teach [<topic-id>] [--steps <n>] [--plan] [--model <name>] [--no-think] [--json]
  tfh probe <topic-id> [--plan] [--all] [--max-steps <n>] [--model <name>] [--no-think] [--json]
  tfh stats [--topic <id>] [--json]
  tfh prompts list [--dir <path>] [--json]
  tfh export-flashcards --out <file> [--format anki-tsv|json] [--doc <id>] [--weak-only] [--json]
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
			await handleGraphCommand(store, rest);
			return;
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
			await handleStudyCommand(store, rest);
			return;
		}

		if (cmd === "teach") {
			await handleTeachCommand(store, rest);
			return;
		}

		if (cmd === "probe") {
			await handleProbeCommand(store, rest);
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

		if (cmd === "prompts") {
			const sub = rest[0];
			const subRest = rest.slice(1);
			if (sub === "list") {
				const { values } = parseArgs({
					args: subRest,
					options: {
						dir: { type: "string" },
						json: { type: "boolean" },
					},
				});
				const status = listPromptOverrides(values.dir);
				if (values.json) {
					console.log(JSON.stringify(status, null, 2));
				} else {
					console.log(`Prompt overrides directory: ${status.dir}`);
					console.log(`  shared.md: ${status.shared_active ? "ACTIVE" : "(not set)"}`);
					for (const r of status.roles) {
						console.log(`  ${r.file.padEnd(14)} ${r.active ? `ACTIVE (${r.bytes} bytes)` : "(default)"}`);
					}
				}
				return;
			}
			throw new Error(`Unknown prompts subcommand: ${sub ?? "(none)"}`);
		}

		if (cmd === "export-flashcards") {
			const { values } = parseArgs({
				args: rest,
				options: {
					out: { type: "string" },
					format: { type: "string" },
					doc: { type: "string" },
					"weak-only": { type: "boolean" },
					json: { type: "boolean" },
				},
			});
			if (!values.out) {
				throw new Error(
					"Usage: tfh export-flashcards --out <file> [--format anki-tsv|json] [--doc <id>] [--weak-only]",
				);
			}
			const format = (values.format || "anki-tsv") as "anki-tsv" | "json";
			if (format !== "anki-tsv" && format !== "json") {
				throw new Error(`Invalid format '${values.format}'. Choose: anki-tsv, json`);
			}
			const res = exportFlashcards(store, values.out, {
				format,
				docId: values.doc,
				onlyWeak: Boolean(values["weak-only"]),
			});
			console.log(
				values.json
					? JSON.stringify(res, null, 2)
					: `Exported ${res.cards_exported} flashcard(s) (${res.format}) to ${res.out_path}`,
			);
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
					: `Imported ${res.nodes_imported} node(s) (merged ${res.nodes_merged}) and ${res.relations_imported} relation(s) (cycles rejected: ${res.cycles_rejected}).`,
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
