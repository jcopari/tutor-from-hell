import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { TutorStore } from "../src/store/sqlite.ts";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/cli/index.ts");

async function runCli(
	args: string[],
	dbPath: string,
): Promise<{ stdout: string; stderr: string; code: number }> {
	try {
		const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_PATH, ...args], {
			env: { ...process.env, TFH_DB_PATH: dbPath },
		});
		return { stdout, stderr, code: 0 };
	} catch (err) {
		const e = err as { stdout?: string; stderr?: string; code?: number };
		return {
			stdout: e.stdout ?? "",
			stderr: e.stderr ?? "",
			code: typeof e.code === "number" ? e.code : 1,
		};
	}
}

test("CLI integration: init, goals, ingest --no-llm, graph review/approve/reject, roadmap, stats, bridge, and error cases", async () => {
	const tmpDir = mkdtempSync(path.join(os.tmpdir(), "tfh-cli-"));
	const dbPath = path.join(tmpDir, "cli-test.db");
	const mdPath = path.join(tmpDir, "ostep-lde.md");
	const exportDir = path.join(tmpDir, "lh-export");
	const lhDataDir = path.join(tmpDir, "lh-data");

	writeFileSync(
		mdPath,
		"# OSTEP Virtualization\n\n" +
			"## Limited Direct Execution\n\n" +
			"The OS runs programs directly on the CPU in user mode and uses traps to enter kernel mode.\n\n" +
			"## Context Switch\n\n" +
			"The kernel saves registers of the current process and restores registers of the next process.\n",
		"utf-8",
	);

	try {
		// --help & init
		const helpRes = await runCli(["--help"], dbPath);
		assert.equal(helpRes.code, 0);
		assert.match(helpRes.stdout, /Usage:/);
		assert.match(helpRes.stdout, /tfh serve/);
		assert.match(helpRes.stdout, /tfh teach/);
		assert.match(helpRes.stdout, /--code/);
		assert.match(helpRes.stdout, /tfh prompts list/);
		assert.match(helpRes.stdout, /tfh export-flashcards/);
		assert.match(helpRes.stdout, /--no-think/);
		assert.match(helpRes.stdout, /--editor/);
		assert.match(helpRes.stdout, /--delimiter/);
		assert.match(helpRes.stdout, /--blind/);
		assert.match(helpRes.stdout, /--mode auto\|/);
		assert.match(helpRes.stdout, /tfh probe/);
		assert.match(helpRes.stdout, /tfh goals plan/);

		const initRes = await runCli(["init"], dbPath);
		assert.equal(initRes.code, 0);
		assert.match(initRes.stdout, /Seeded 4 study modes and 6 career goals/);

		// goals list & set
		const goalsListRes = await runCli(["goals", "list", "--json"], dbPath);
		assert.equal(goalsListRes.code, 0);
		const defaultGoals = JSON.parse(goalsListRes.stdout) as Array<{ domain_area: string }>;
		assert.equal(defaultGoals.length, 6);

		const goalsSetRes = await runCli(
			["goals", "set", "distributed_systems", "0.9", "1.0", "Distributed Systems"],
			dbPath,
		);
		assert.equal(goalsSetRes.code, 0);
		const updatedGoals = JSON.parse((await runCli(["goals", "list", "--json"], dbPath)).stdout) as Array<{
			domain_area: string;
			target_level: number;
		}>;
		assert.ok(updatedGoals.some((g) => g.domain_area === "distributed_systems" && g.target_level === 0.9));

		// ingest --no-llm --skip-front-matter --json
		const ingestRes = await runCli(
			["ingest", mdPath, "--domain", "operating_systems", "--no-llm", "--skip-front-matter", "--json"],
			dbPath,
		);
		assert.equal(ingestRes.code, 0, ingestRes.stderr);
		const ingestJson = JSON.parse(ingestRes.stdout) as {
			document_id: string;
			chunks_count: number;
			skeleton_topics: number;
			chunks_skipped_front_matter: number;
		};
		assert.ok(ingestJson.document_id.startsWith("doc_"));
		assert.equal(ingestJson.chunks_count, 2);
		assert.equal(ingestJson.skeleton_topics, 3);
		assert.equal(ingestJson.chunks_skipped_front_matter, 0);

		// graph show (--json and text)
		const graphJsonRes = await runCli(["graph", "show", "--doc", ingestJson.document_id, "--json"], dbPath);
		assert.equal(graphJsonRes.code, 0);
		const graphData = JSON.parse(graphJsonRes.stdout) as {
			topics: Array<{ id: string; title: string }>;
			relations: Array<{ id: string }>;
		};
		assert.equal(graphData.topics.length, 3);
		assert.equal(graphData.relations.length, 2);

		const graphTextRes = await runCli(["graph", "show"], dbPath);
		assert.equal(graphTextRes.code, 0);
		assert.match(graphTextRes.stdout, /Limited Direct Execution/);
		assert.match(graphTextRes.stdout, /pp\.\s*3-6/);
		assert.match(graphTextRes.stdout, /\[evidence: pp\. 3-6\]/);

		const resumeIngestRes = await runCli(
			["ingest", mdPath, "--domain", "operating_systems", "--no-llm", "--resume", "--json"],
			dbPath,
		);
		assert.equal(resumeIngestRes.code, 0, resumeIngestRes.stderr);
		const resumeJson = JSON.parse(resumeIngestRes.stdout) as { chunks_skipped_resumed: number };
		assert.equal(resumeJson.chunks_skipped_resumed, 0);

		// Seed two suggested links and exercise review-links / approve-link / reject-link
		const ldeTopic = graphData.topics.find((t) => t.title === "Limited Direct Execution")!;
		const ctxTopic = graphData.topics.find((t) => t.title === "Context Switch")!;
		const store = new TutorStore(dbPath);
		let sug1Id = "";
		let sug2Id = "";
		try {
			const sug1 = store.addRelation({
				source_topic_id: ldeTopic.id,
				target_topic_id: ctxTopic.id,
				relation_type: "prerequisite_of",
				status: "suggested",
				rationale: "LDE precedes context switching",
			});
			const sug2 = store.addRelation({
				source_topic_id: ldeTopic.id,
				target_topic_id: ctxTopic.id,
				relation_type: "contrasts_with",
				status: "suggested",
			});
			sug1Id = sug1.id;
			sug2Id = sug2.id;
			store.recordAttempt({
				topic_id: ldeTopic.id,
				mode_id: "active_recall",
				timestamp: new Date(Date.now() - 10 * 86_400_000).toISOString(),
				duration_ms: 14_000,
				self_rating: 3,
				ai_outcome: "success",
				ai_score: 0.85,
			});
		} finally {
			store.close();
		}

		const reviewRes = await runCli(["graph", "review-links", "--json"], dbPath);
		assert.equal(reviewRes.code, 0);
		const pending = JSON.parse(reviewRes.stdout) as Array<{ id: string }>;
		assert.equal(pending.length, 2);

		const approveRes = await runCli(["graph", "approve-link", sug1Id], dbPath);
		assert.equal(approveRes.code, 0);
		assert.match(approveRes.stdout, /-> approved/);

		const rejectRes = await runCli(["graph", "reject-link", sug2Id], dbPath);
		assert.equal(rejectRes.code, 0);
		assert.match(rejectRes.stdout, /-> rejected/);

		// roadmap (--json and text)
		const roadmapJsonRes = await runCli(["roadmap", "--domain", "operating_systems", "--limit", "3", "--json"], dbPath);
		assert.equal(roadmapJsonRes.code, 0);
		const roadmapData = JSON.parse(roadmapJsonRes.stdout) as {
			recommendations: Array<{ topic: { id: string }; recommended_mode: string; recommended_mode_reason: string }>;
		};
		assert.ok(roadmapData.recommendations.length >= 1);
		assert.ok(
			["active_recall", "self_explanation", "interleaving", "practical_transfer"].includes(
				roadmapData.recommendations[0]!.recommended_mode,
			),
		);
		assert.ok(roadmapData.recommendations[0]!.recommended_mode_reason.length > 0);

		const roadmapTextRes = await runCli(["roadmap"], dbPath);
		assert.equal(roadmapTextRes.code, 0);
		assert.match(roadmapTextRes.stdout, /Recommended study path/);
		assert.match(roadmapTextRes.stdout, /\[OSTEP Virtualization\]/);
		assert.match(roadmapTextRes.stdout, /mode=/);

		const roadmapDocJsonRes = await runCli(["roadmap", "--doc", ingestJson.document_id, "--json"], dbPath);
		assert.equal(roadmapDocJsonRes.code, 0, roadmapDocJsonRes.stderr);
		const roadmapDocData = JSON.parse(roadmapDocJsonRes.stdout) as {
			recommendations: Array<{ topic: { document_id: string | null }; document_title?: string | null }>;
		};
		assert.ok(roadmapDocData.recommendations.length >= 1);
		assert.ok(roadmapDocData.recommendations.every((r) => r.topic.document_id === ingestJson.document_id));
		assert.equal(roadmapDocData.recommendations[0]!.document_title, "OSTEP Virtualization");

		// roadmap --due --json
		const dueRoadmapRes = await runCli(["roadmap", "--due", "--json"], dbPath);
		assert.equal(dueRoadmapRes.code, 0, dueRoadmapRes.stderr);
		const dueRoadmapData = JSON.parse(dueRoadmapRes.stdout) as {
			recommendations: Array<{ topic: { id: string }; fsrs: { is_due: boolean } | null }>;
		};
		assert.equal(dueRoadmapData.recommendations.length, 1);
		assert.equal(dueRoadmapData.recommendations[0]!.topic.id, ldeTopic.id);
		assert.equal(dueRoadmapData.recommendations[0]!.fsrs?.is_due, true);

		// stats (global + --topic, json + text)
		const statsJsonRes = await runCli(["stats", "--json"], dbPath);
		assert.equal(statsJsonRes.code, 0);
		const statsData = JSON.parse(statsJsonRes.stdout) as { total_attempts: number };
		assert.equal(statsData.total_attempts, 1);

		const statsTextRes = await runCli(["stats"], dbPath);
		assert.equal(statsTextRes.code, 0);
		assert.match(statsTextRes.stdout, /Career Skill Radar/);
		assert.match(statsTextRes.stdout, /Due reviews:/);

		const topicStatsJson = await runCli(["stats", "--topic", ldeTopic.id, "--json"], dbPath);
		assert.equal(topicStatsJson.code, 0);
		const topicStatsText = await runCli(["stats", "--topic", ldeTopic.id], dbPath);
		assert.equal(topicStatsText.code, 0);
		assert.match(topicStatsText.stdout, /Limited Direct Execution/);

		// export-learnharness & import-learnharness
		const expRes = await runCli(["export-learnharness", "--out", exportDir, "--json"], dbPath);
		assert.equal(expRes.code, 0);
		const expJson = JSON.parse(expRes.stdout) as { files: string[]; topics_exported: number };
		assert.equal(expJson.topics_exported, 3);

		mkdirSync(path.join(lhDataDir, "graph"), { recursive: true });
		writeFileSync(
			path.join(lhDataDir, "graph", "nodes.jsonl"),
			JSON.stringify({ id: "n_cli1", name: "Page Fault", statement: "Hardware exception on missing PTE." }) + "\n",
			"utf-8",
		);
		const impRes = await runCli(["import-learnharness", lhDataDir, "--domain", "operating_systems", "--json"], dbPath);
		assert.equal(impRes.code, 0);
		const impJson = JSON.parse(impRes.stdout) as { nodes_imported: number };
		assert.equal(impJson.nodes_imported, 1);

		// prompts list & export-flashcards
		const promptsDir = path.join(tmpDir, "prompts");
		mkdirSync(promptsDir, { recursive: true });
		writeFileSync(path.join(promptsDir, "shared.md"), "Custom shared rule", "utf-8");
		const promptsListRes = await runCli(["prompts", "list", "--dir", promptsDir, "--json"], dbPath);
		assert.equal(promptsListRes.code, 0, promptsListRes.stderr);
		const promptsStatus = JSON.parse(promptsListRes.stdout) as { shared_active: boolean };
		assert.equal(promptsStatus.shared_active, true);

		const cardsOutPath = path.join(tmpDir, "anki.tsv");
		const cardsRes = await runCli(
			["export-flashcards", "--out", cardsOutPath, "--format", "anki-tsv", "--weak-only", "--json"],
			dbPath,
		);
		assert.equal(cardsRes.code, 0, cardsRes.stderr);
		const cardsJson = JSON.parse(cardsRes.stdout) as { cards_exported: number; format: string };
		assert.equal(cardsJson.format, "anki-tsv");
		assert.ok(cardsJson.cards_exported >= 1);

		// CLI error handling
		for (const badArgs of [
			["bogus-cmd"],
			["ingest", mdPath],
			["study", "--mode", "invalid_mode"],
			["graph", "unknown-sub"],
			["goals", "unknown-sub"],
			["stats", "--topic", "nonexistent_id"],
		]) {
			const badRes = await runCli(badArgs, dbPath);
			assert.notEqual(badRes.code, 0, `Expected non-zero exit for ${badArgs.join(" ")}`);
			assert.match(badRes.stderr, /Error:/);
		}
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("CLI serve: starts local HTTP visualizer on port 0, serves UI + API, and shuts down cleanly on SIGTERM", async () => {
	const tmpDir = mkdtempSync(path.join(os.tmpdir(), "tfh-serve-"));
	const dbPath = path.join(tmpDir, "serve-test.db");

	const store = new TutorStore(dbPath);
	const topic = store.upsertTopic({ id: "top_srv", title: "Page Faults", summary: "OS page fault trap" });
	store.addTopicDomain(topic.id, "operating_systems", 1.0);
	store.close();

	const child = spawn(process.execPath, [CLI_PATH, "serve", "--port", "0"], {
		env: { ...process.env, TFH_DB_PATH: dbPath },
		stdio: ["ignore", "pipe", "pipe"],
	});

	const rl = createInterface({ input: child.stdout });
	try {
		const url = await new Promise<string>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("Timed out waiting for tfh serve URL")), 5000);
			rl.on("line", (line) => {
				const match = line.match(/https?:\/\/127\.0\.0\.1:\d+/);
				if (match) {
					clearTimeout(timer);
					resolve(match[0]);
				}
			});
			child.once("exit", (code) => {
				clearTimeout(timer);
				reject(new Error(`tfh serve exited prematurely with code ${code}`));
			});
		});

		const htmlResp = await fetch(`${url}/`);
		assert.equal(htmlResp.status, 200);
		const html = await htmlResp.text();
		assert.ok(html.includes('id="radar-svg"'));
		assert.ok(html.includes('id="graph-svg"'));

		const apiResp = await fetch(`${url}/api/overview`);
		assert.equal(apiResp.status, 200);
		const overview = (await apiResp.json()) as { total_topics: number };
		assert.equal(overview.total_topics, 1);

		const exitCode = await new Promise<number | null>((resolve) => {
			child.once("exit", (code) => resolve(code));
			child.kill("SIGTERM");
		});
		assert.equal(exitCode, 0);
	} finally {
		rl.close();
		if (!child.killed) child.kill("SIGKILL");
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("CLI multi-book curation: OSTEP <-> CSAPP ingest, graph link --no-llm, add-link, review-links --cross-book, approve-link --all, and graph show --cross-book", async () => {
	const tmpDir = mkdtempSync(path.join(os.tmpdir(), "tfh-multibook-cli-"));
	const dbPath = path.join(tmpDir, "multibook.db");
	const ostepPath = path.join(tmpDir, "ostep.md");
	const csappPath = path.join(tmpDir, "csapp.md");

	writeFileSync(
		ostepPath,
		"# OSTEP Book\n\n## Virtual Memory\n\nAddress spaces in OS.\n\n## Page Tables\n\nMapping virtual pages.\n",
		"utf-8",
	);
	writeFileSync(
		csappPath,
		"# CSAPP Book\n\n## Virtual Memory\n\nHardware MMU address translation.\n\n## Multi-Level Page Tables\n\nFour-level page table walk on x86-64.\n",
		"utf-8",
	);

	try {
		const ostepIngest = JSON.parse(
			(
				await runCli(
					["ingest", ostepPath, "--domain", "operating_systems", "--title", "OSTEP Book", "--no-llm", "--json"],
					dbPath,
				)
			).stdout,
		) as { document_id: string };
		const csappIngest = JSON.parse(
			(
				await runCli(
					["ingest", csappPath, "--domain", "computer_architecture", "--title", "CSAPP Book", "--no-llm", "--json"],
					dbPath,
				)
			).stdout,
		) as { document_id: string };

		const linkRes = await runCli(
			["graph", "link", ostepIngest.document_id, csappIngest.document_id, "--no-llm", "--json"],
			dbPath,
		);
		assert.equal(linkRes.code, 0, linkRes.stderr);
		const linkJson = JSON.parse(linkRes.stdout) as { suggested_count: number };
		assert.ok(linkJson.suggested_count >= 1);

		const reviewJsonRes = await runCli(["graph", "review-links", "--cross-book", "--json"], dbPath);
		assert.equal(reviewJsonRes.code, 0, reviewJsonRes.stderr);
		const reviewList = JSON.parse(reviewJsonRes.stdout) as Array<{
			id: string;
			is_cross_book: boolean;
			source_document_title: string | null;
			target_document_title: string | null;
		}>;
		assert.ok(reviewList.length >= 1);
		assert.equal(reviewList[0]!.is_cross_book, true);
		assert.ok(reviewList[0]!.source_document_title);
		assert.ok(reviewList[0]!.target_document_title);

		const reviewTextRes = await runCli(["graph", "review-links", "--cross-book"], dbPath);
		assert.equal(reviewTextRes.code, 0);
		assert.match(reviewTextRes.stdout, /\[OSTEP Book\]/);
		assert.match(reviewTextRes.stdout, /\[CSAPP Book\]/);

		const approveAllRes = await runCli(["graph", "approve-link", "--all"], dbPath);
		assert.equal(approveAllRes.code, 0, approveAllRes.stderr);
		assert.match(approveAllRes.stdout, /Approved \d+ link/);

		const pendingAfterRes = await runCli(["graph", "review-links", "--json"], dbPath);
		const pendingAfter = JSON.parse(pendingAfterRes.stdout) as unknown[];
		assert.equal(pendingAfter.length, 0);

		const ostepGraph = JSON.parse(
			(await runCli(["graph", "show", "--doc", ostepIngest.document_id, "--json"], dbPath)).stdout,
		) as { topics: Array<{ id: string; canonical_key: string }> };
		const csappGraph = JSON.parse(
			(await runCli(["graph", "show", "--doc", csappIngest.document_id, "--json"], dbPath)).stdout,
		) as { topics: Array<{ id: string; canonical_key: string }> };

		const ostepPt = ostepGraph.topics.find((t) => t.canonical_key === "page-tables")!;
		const csappMlpt = csappGraph.topics.find((t) => t.canonical_key === "multi-level-page-tables")!;

		const addLinkRes = await runCli(
			[
				"graph",
				"add-link",
				ostepPt.id,
				csappMlpt.id,
				"--type",
				"deepens",
				"--rationale",
				"CSAPP shows hardware PTE bits",
				"--json",
			],
			dbPath,
		);
		assert.equal(addLinkRes.code, 0, addLinkRes.stderr);
		const addedLink = JSON.parse(addLinkRes.stdout) as { status: string; relation_type: string };
		assert.equal(addedLink.status, "approved");
		assert.equal(addedLink.relation_type, "deepens");

		const crossShowRes = await runCli(["graph", "show", "--cross-book", "--json"], dbPath);
		assert.equal(crossShowRes.code, 0, crossShowRes.stderr);
		const crossShow = JSON.parse(crossShowRes.stdout) as {
			topics: Array<{ id: string; document_id: string | null }>;
			relations: Array<{ id: string; source_topic_id: string; target_topic_id: string }>;
		};
		assert.ok(crossShow.relations.length >= 2);
		const docByTopic = new Map(crossShow.topics.map((t) => [t.id, t.document_id]));
		for (const r of crossShow.relations) {
			assert.notEqual(docByTopic.get(r.source_topic_id), docByTopic.get(r.target_topic_id));
		}
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("CLI study: supports multi-line delimiter answers and --editor mode against mock LLM", async () => {
	const tmpDir = mkdtempSync(path.join(os.tmpdir(), "tfh-study-cli-"));
	const dbPath = path.join(tmpDir, "study.db");
	const editorScript = path.join(tmpDir, "mock-editor.mjs");

	writeFileSync(
		editorScript,
		`import { readFileSync, writeFileSync } from "node:fs";
const p = process.argv[2];
const head = readFileSync(p, "utf-8");
writeFileSync(p, head + "\\nEditor line 1\\n\\nEditor line 2\\n", "utf-8");
`,
		"utf-8",
	);

	const store = new TutorStore(dbPath);
	const topic = store.upsertTopic({
		id: "top_study_lde",
		title: "Limited Direct Execution",
		summary: "User/kernel mode transitions via trap table.",
	});
	store.addTopicDomain(topic.id, "operating_systems", 1.0);
	store.close();

	const server = http.createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const c of req) {
			chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
		}
		const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
			messages?: Array<{ role: string; content: string }>;
		};
		const joined = (body.messages ?? []).map((m) => m.content).join("\n");
		const content = joined.includes("Learner's Side Question:")
			? "Hint: think about which table maps trap numbers to kernel handlers during boot."
			: joined.includes("Learner's Answer:")
				? JSON.stringify({
						ai_outcome: "success",
						ai_score: 0.9,
						missing_concepts: [],
						feedback: "Clear explanation.",
						reference_answer: "Boot-time kernel initialization.",
					})
				: joined.includes("Coding Language:")
					? JSON.stringify({
							prompt: "Write a JS helper is_kernel_mode(cpl) returning true when CPL === 0.",
							starter_code: "function is_kernel_mode(cpl) {\n  return false;\n}",
							test_harness: "if (is_kernel_mode(0) !== true || is_kernel_mode(3) !== false) process.exit(1); console.log('TESTS_OK');",
							expected_points: ["CPL 0 check"],
						})
					: JSON.stringify({
							prompt: "Explain LDE trap table.",
							expected_points: ["kernel boot init"],
						});
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ choices: [{ message: { content } }] }));
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const addr = server.address() as { port: number };
	const apiBase = `http://127.0.0.1:${addr.port}/v1`;

	const runStudyWithInput = (args: string[], stdinText: string, extraEnv: Record<string, string> = {}) =>
		new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
			const child = spawn(process.execPath, [CLI_PATH, ...args], {
				env: {
					...process.env,
					TFH_DB_PATH: dbPath,
					TFH_API_BASE: apiBase,
					...extraEnv,
				},
				stdio: ["pipe", "pipe", "pipe"],
			});
			let out = "";
			let err = "";
			child.stdout.on("data", (d) => {
				out += String(d);
			});
			child.stderr.on("data", (d) => {
				err += String(d);
			});
			child.once("exit", (code) => resolve({ code, stdout: out, stderr: err }));
			child.stdin.write(stdinText);
			child.stdin.end();
		});

	try {
		const res1 = await runStudyWithInput(
			["study", topic.id, "--provider", "openai-compat", "--model", "mock-m"],
			"Paragraph one explaining LDE.\n\nParagraph two about trap table.\n.\n4\n3\nGreat session\n",
		);
		assert.equal(res1.code, 0, res1.stderr);
		assert.match(res1.stdout, /Auto-selected mode: active_recall/);
		assert.match(res1.stdout, /AI Outcome: SUCCESS/);
		assert.match(res1.stdout, /Next FSRS review:/);

		const res2 = await runStudyWithInput(
			["study", topic.id, "--editor", "--provider", "openai-compat", "--model", "mock-m"],
			"3\n4\nEditor note\n",
			{ EDITOR: `"${process.execPath}" "${editorScript}"` },
		);
		assert.equal(res2.code, 0, res2.stderr);
		assert.match(res2.stdout, /Auto-selected mode: practical_transfer/);
		assert.match(res2.stdout, /AI Outcome: SUCCESS/);

		const res3 = await runStudyWithInput(
			["study", topic.id, "--blind", "--provider", "openai-compat", "--model", "mock-m"],
			"Trap table answer.\n.\n2\n3\nBlind note\n",
		);
		assert.equal(res3.code, 0, res3.stderr);
		assert.match(res3.stdout, /=== Blind Study Session/);
		const [beforeEval, afterEval] = res3.stdout.split("Evaluating with AI rubric...");
		assert.ok(beforeEval && afterEval);
		assert.equal(beforeEval.includes("Limited Direct Execution"), false);
		assert.match(afterEval, /Revealed topic: Limited Direct Execution/);

		const checkStore = new TutorStore(dbPath);
		try {
			const attempts = checkStore.listAttempts({ topicId: topic.id });
			assert.equal(attempts.length, 3);
			assert.equal(
				attempts[0]!.user_response,
				"Paragraph one explaining LDE.\n\nParagraph two about trap table.",
			);
			assert.equal(attempts[0]!.confidence_pre, 4);
			assert.equal(attempts[1]!.user_response, "Editor line 1\n\nEditor line 2");
			assert.equal(attempts[1]!.confidence_pre, 3);
			assert.equal(attempts[2]!.confidence_pre, 2);

			// Side-chat /ask during tfh study
			const resAsk = await runStudyWithInput(
				["study", topic.id, "--provider", "openai-compat", "--model", "mock-m"],
				"/ask What does kernel boot setup do?\nUser answer about trap table.\n.\n3\n3\nAsked a clarifying question\n",
			);
			assert.equal(resAsk.code, 0, resAsk.stderr);
			assert.match(resAsk.stdout, /\[Tutor side-chat\]/);
			const afterAskAttempts = checkStore.listAttempts({ topicId: topic.id });
			assert.equal(afterAskAttempts.length, 4);
			assert.equal(afterAskAttempts[3]!.user_response, "User answer about trap table.");

			// Executable coding challenge --code --lang js
			const resCode = await runStudyWithInput(
				["study", topic.id, "--code", "--lang", "js", "--provider", "openai-compat", "--model", "mock-m"],
				"function is_kernel_mode(cpl) { return cpl === 0; }\n.\n4\n4\nPassed automated tests\n",
			);
			assert.equal(resCode.code, 0, resCode.stderr);
			assert.match(resCode.stdout, /Automated Tests \(js\): PASSED/);
			assert.match(resCode.stdout, /TESTS_OK/);
			const afterCodeAttempts = checkStore.listAttempts({ topicId: topic.id });
			assert.equal(afterCodeAttempts.length, 5);
			assert.equal(afterCodeAttempts[4]!.mode_id, "practical_transfer");
		} finally {
			checkStore.close();
		}
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("CLI probe: inspects prerequisite plan (--plan) and runs interactive diagnostic probe stopping at first gap", async () => {
	const tmpDir = mkdtempSync(path.join(os.tmpdir(), "tfh-probe-cli-"));
	const dbPath = path.join(tmpDir, "probe.db");

	const store = new TutorStore(dbPath);
	const a = store.upsertTopic({ id: "top_probe_a", title: "CPU Modes", summary: "User vs kernel privilege rings" });
	const b = store.upsertTopic({ id: "top_probe_b", title: "System Calls", summary: "Trap instruction invocation" });
	const target = store.upsertTopic({ id: "top_probe_t", title: "Process Scheduling", summary: "Preemptive scheduling" });
	for (const t of [a, b, target]) store.addTopicDomain(t.id, "operating_systems", 1.0);
	store.addRelation({ source_topic_id: a.id, target_topic_id: b.id, relation_type: "prerequisite_of", status: "approved" });
	store.addRelation({ source_topic_id: b.id, target_topic_id: target.id, relation_type: "prerequisite_of", status: "approved" });
	store.close();

	const planRes = await runCli(["probe", target.id, "--plan", "--json"], dbPath);
	assert.equal(planRes.code, 0, planRes.stderr);
	const planJson = JSON.parse(planRes.stdout) as { steps: Array<{ topic: { id: string } }> };
	assert.deepEqual(
		planJson.steps.map((s) => s.topic.id),
		[a.id, b.id],
	);

	const server = http.createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
		const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
			messages?: Array<{ content: string }>;
		};
		const joined = (body.messages ?? []).map((m) => m.content).join("\n");
		const content = joined.includes("Learner's Answer:")
			? JSON.stringify({
					ai_outcome: "fail",
					ai_score: 0.25,
					missing_concepts: ["Privilege level bit in CPU"],
					feedback: "Missed hardware privilege ring distinction.",
					reference_answer: "CPU tracks current privilege level in hardware.",
				})
			: JSON.stringify({
					prompt: "What prevents user programs from running privileged hardware instructions?",
					expected_points: ["Privilege ring bit"],
				});
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ choices: [{ message: { content } }] }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const addr = server.address() as { port: number };

	try {
		const probeOut = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
			const child = spawn(
				process.execPath,
				[CLI_PATH, "probe", target.id, "--provider", "openai-compat", "--model", "mock-m"],
				{
					env: {
						...process.env,
						TFH_DB_PATH: dbPath,
						TFH_API_BASE: `http://127.0.0.1:${addr.port}/v1`,
					},
					stdio: ["pipe", "pipe", "pipe"],
				},
			);
			let stdout = "";
			let stderr = "";
			child.stdout.on("data", (d) => {
				stdout += String(d);
			});
			child.stderr.on("data", (d) => {
				stderr += String(d);
			});
			child.once("exit", (code) => resolve({ code, stdout, stderr }));
			child.stdin.write("Weak guess.\n.\n3\n");
			child.stdin.end();
		});

		assert.equal(probeOut.code, 0, probeOut.stderr);
		assert.match(probeOut.stdout, /GAP FOUND/);
		assert.match(probeOut.stdout, new RegExp(a.id));

		const checkStore = new TutorStore(dbPath);
		try {
			const attemptsA = checkStore.listAttempts({ topicId: a.id });
			assert.equal(attemptsA.length, 1);
			assert.equal(attemptsA[0]!.confidence_pre, 3);
		} finally {
			checkStore.close();
		}
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("CLI goals plan: generates a domain curriculum DAG from an objective against mock LLM", async () => {
	const tmpDir = mkdtempSync(path.join(os.tmpdir(), "tfh-goals-plan-cli-"));
	const dbPath = path.join(tmpDir, "goals-plan.db");

	const server = http.createServer(async (_req, res) => {
		const content = JSON.stringify({
			domain_area: "quant_finance",
			domain_label: "Quantitative Finance",
			summary: "From linear algebra & stochastic calculus to option pricing.",
			topics: [
				{
					title: "Linear Algebra Foundations",
					canonical_key: "linear-algebra-foundations",
					summary: "Eigenvalues, covariance matrices, and Cholesky decomposition.",
					recommended_resources: ["Strang - Introduction to Linear Algebra"],
				},
				{
					title: "Options Pricing Models",
					canonical_key: "options-pricing-models",
					summary: "Black-Scholes PDE and risk-neutral valuation.",
					recommended_resources: ["Shreve - Stochastic Calculus for Finance II"],
				},
			],
			prerequisites: [
				{
					source_key: "linear-algebra-foundations",
					target_key: "options-pricing-models",
					rationale: "Portfolio variance & correlated Brownian motions depend on linear algebra.",
				},
			],
		});
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ choices: [{ message: { content } }] }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const addr = server.address() as { port: number };

	try {
		const origBase = process.env.TFH_API_BASE;
		process.env.TFH_API_BASE = `http://127.0.0.1:${addr.port}/v1`;
		try {
			const planRes = await runCli(
				[
					"goals",
					"plan",
					"Understand Quantitative Finance",
					"--domain",
					"quant_finance",
					"--provider",
					"openai-compat",
					"--model",
					"mock-m",
					"--json",
				],
				dbPath,
			);
			assert.equal(planRes.code, 0, planRes.stderr);
			const planJson = JSON.parse(planRes.stdout) as {
				domain_area: string;
				topics_created: number;
				relations_created: number;
			};
			assert.equal(planJson.domain_area, "quant_finance");
			assert.equal(planJson.topics_created, 2);
			assert.equal(planJson.relations_created, 1);

			const roadmapRes = await runCli(["roadmap", "--domain", "quant_finance", "--json"], dbPath);
			assert.equal(roadmapRes.code, 0, roadmapRes.stderr);
			const roadmapJson = JSON.parse(roadmapRes.stdout) as {
				recommendations: Array<{ topic: { title: string }; unlocked: boolean }>;
			};
			assert.equal(roadmapJson.recommendations[0]!.topic.title, "Linear Algebra Foundations");
			assert.equal(roadmapJson.recommendations[0]!.unlocked, true);
		} finally {
			if (origBase === undefined) delete process.env.TFH_API_BASE;
			else process.env.TFH_API_BASE = origBase;
		}
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

test("CLI teach: supports --plan --json and interactive step-by-step repair loop against mock LLM", async () => {
	const tmpDir = mkdtempSync(path.join(os.tmpdir(), "tfh-teach-cli-"));
	const dbPath = path.join(tmpDir, "teach.db");

	const store = new TutorStore(dbPath);
	const topic = store.upsertTopic({
		id: "top_cli_teach",
		title: "TLB Reach",
		summary: "Memory coverage = entries * page size.",
	});
	store.addTopicDomain(topic.id, "operating_systems", 1);
	store.close();

	let checkAttempt = 0;
	const server = http.createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
		const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
			messages?: Array<{ content: string }>;
		};
		const joined = (body.messages ?? []).map((m) => m.content).join("\n");
		let content: string;
		if (joined.includes("Learner's Side Question:")) {
			content = "TLB reach is simply num_entries * page_size.";
		} else if (joined.includes("Learner's Answer to Micro-Check:")) {
			checkAttempt++;
			content =
				checkAttempt === 1
					? JSON.stringify({
							understood: false,
							score: 0.3,
							feedback: "Missed page size factor.",
							missing_concepts: ["Page size multiplication"],
							repair_explanation: "Reach equals TLB entries times page size, so huge pages expand reach.",
							follow_up_question: "So why do 2MB huge pages reduce TLB misses?",
						})
					: JSON.stringify({
							understood: true,
							score: 0.9,
							feedback: "Exactly right!",
							missing_concepts: [],
							repair_explanation: "",
							follow_up_question: "",
						});
		} else {
			content = JSON.stringify({
				lesson_goal: "Master TLB Reach.",
				steps: [
					{
						title: "Defining TLB Reach",
						explanation: "TLB Reach = entries * page size.",
						micro_check: "How can we double TLB reach without adding hardware entries?",
						expected_points: ["Double the page size"],
					},
				],
			});
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ choices: [{ message: { content } }] }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const addr = server.address() as { port: number };

	try {
		const origBase = process.env.TFH_API_BASE;
		process.env.TFH_API_BASE = `http://127.0.0.1:${addr.port}/v1`;
		try {
			const planRes = await runCli(
				["teach", topic.id, "--plan", "--provider", "openai-compat", "--model", "mock-m", "--json"],
				dbPath,
			);
			assert.equal(planRes.code, 0, planRes.stderr);
			const planJson = JSON.parse(planRes.stdout) as { steps: Array<{ title: string }> };
			assert.equal(planJson.steps.length, 1);
		} finally {
			if (origBase === undefined) delete process.env.TFH_API_BASE;
			else process.env.TFH_API_BASE = origBase;
		}

		const teachOut = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
			const child = spawn(
				process.execPath,
				[CLI_PATH, "teach", topic.id, "--provider", "openai-compat", "--model", "mock-m"],
				{
					env: {
						...process.env,
						TFH_DB_PATH: dbPath,
						TFH_API_BASE: `http://127.0.0.1:${addr.port}/v1`,
					},
					stdio: ["pipe", "pipe", "pipe"],
				},
			);
			let stdout = "";
			let stderr = "";
			child.stdout.on("data", (d) => {
				stdout += String(d);
			});
			child.stderr.on("data", (d) => {
				stderr += String(d);
			});
			child.once("exit", (code) => resolve({ code, stdout, stderr }));
			child.stdin.write(
				"/ask Reminder on formula?\nAdd cache lines?\n.\nIncrease page size!\n.\n3\nLearned huge pages relation\n",
			);
			child.stdin.end();
		});

		assert.equal(teachOut.code, 0, teachOut.stderr);
		assert.match(teachOut.stdout, /Guided Lesson: TLB Reach/);
		assert.match(teachOut.stdout, /\[Tutor side-chat\]/);
		assert.match(teachOut.stdout, /Repair explanation:/);
		assert.match(teachOut.stdout, /Saved! Topic mastery:/);

		const checkStore = new TutorStore(dbPath);
		try {
			const atts = checkStore.listAttempts({ topicId: topic.id });
			assert.equal(atts.length, 1);
			assert.equal(atts[0]!.mode_id, "self_explanation");
		} finally {
			checkStore.close();
		}
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(tmpDir, { recursive: true, force: true });
	}
});
