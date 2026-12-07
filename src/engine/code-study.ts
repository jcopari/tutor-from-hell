import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Topic } from "../core/index.ts";
import type { LlmProvider } from "../llm/index.ts";
import type { TutorStore } from "../store/sqlite.ts";
import { buildCodingChallengeMessages } from "./prompts.ts";
import {
	evaluateStudyAnswer,
	extractUnresolvedGaps,
	selectRelevantChunks,
	type StudyChallenge,
	type StudyEvaluation,
} from "./study.ts";

export type CodingLanguage = "js" | "py" | "c";

export interface CodingChallenge {
	topic: Topic;
	language: CodingLanguage;
	prompt: string;
	starter_code: string;
	test_harness: string;
	expected_points: string[];
	context_refs: Array<{ chunk_id: string; section_ref: string; page_start: number; page_end: number }>;
}

export interface CodeExecutionResult {
	language: CodingLanguage;
	passed: boolean;
	exit_code: number | null;
	timed_out: boolean;
	stdout: string;
	stderr: string;
	compile_error?: string;
}

export interface CodingEvaluation extends StudyEvaluation {
	execution: CodeExecutionResult;
}

interface RawCodingChallengePayload {
	prompt?: string;
	starter_code?: string;
	test_harness?: string;
	expected_points?: string[];
}

export async function generateCodingChallenge(
	store: TutorStore,
	llm: LlmProvider,
	topicId: string,
	language: CodingLanguage = "js",
): Promise<CodingChallenge> {
	const topic = store.getTopic(topicId);
	if (!topic) {
		throw new Error(`Topic not found: ${topicId}`);
	}
	const chunks = store.getChunksForTopic(topicId);
	const recentAttempts = store.listAttempts({ topicId });
	const unresolvedGaps = extractUnresolvedGaps(recentAttempts);
	const prioritizedChunks = selectRelevantChunks(chunks, unresolvedGaps, 3);

	const raw = await llm.chatJson<RawCodingChallengePayload>(
		buildCodingChallengeMessages({
			topic,
			language,
			chunks: prioritizedChunks,
			unresolvedGaps,
		}),
		{
			validateJson: (parsed) => {
				const p = parsed as RawCodingChallengePayload | null;
				if (!p || typeof p !== "object" || typeof p.prompt !== "string" || typeof p.starter_code !== "string") {
					return 'Expected JSON object with "prompt", "starter_code", "test_harness", and "expected_points".';
				}
				return null;
			},
		},
	);

	const prompt = (raw.prompt || "").trim();
	if (!prompt) {
		throw new Error("LLM returned an empty coding challenge prompt.");
	}

	return {
		topic,
		language,
		prompt,
		starter_code: raw.starter_code ?? "",
		test_harness: raw.test_harness ?? "",
		expected_points: Array.isArray(raw.expected_points) ? raw.expected_points : [],
		context_refs: chunks.map((c) => ({
			chunk_id: c.id,
			section_ref: c.section_ref,
			page_start: c.page_start,
			page_end: c.page_end,
		})),
	};
}

function isTimeoutResult(res: { error?: Error; signal: NodeJS.Signals | null }): boolean {
	const code = (res.error as NodeJS.ErrnoException | undefined)?.code;
	return code === "ETIMEDOUT" || res.signal === "SIGTERM" || res.signal === "SIGKILL";
}

export function runCodeSubmission(
	language: CodingLanguage,
	userCode: string,
	testHarness: string,
	opts: { timeoutMs?: number } = {},
): CodeExecutionResult {
	const timeoutMs = opts.timeoutMs ?? 5_000;
	const tmpDir = mkdtempSync(path.join(os.tmpdir(), "tfh-code-"));
	const combinedSource = testHarness.trim() ? `${userCode}\n\n${testHarness}\n` : `${userCode}\n`;

	try {
		if (language === "js") {
			const file = path.join(tmpDir, "solution.mjs");
			writeFileSync(file, combinedSource, "utf-8");
			const res = spawnSync(process.execPath, [file], {
				cwd: tmpDir,
				timeout: timeoutMs,
				encoding: "utf-8",
			});
			const timedOut = isTimeoutResult(res);
			return {
				language,
				passed: !timedOut && !res.error && res.status === 0,
				exit_code: res.status,
				timed_out: timedOut,
				stdout: (res.stdout || "").trim(),
				stderr: (res.stderr || res.error?.message || "").trim(),
			};
		}

		if (language === "py") {
			const file = path.join(tmpDir, "solution.py");
			writeFileSync(file, combinedSource, "utf-8");
			const res = spawnSync("python3", [file], {
				cwd: tmpDir,
				timeout: timeoutMs,
				encoding: "utf-8",
			});
			const timedOut = isTimeoutResult(res);
			return {
				language,
				passed: !timedOut && !res.error && res.status === 0,
				exit_code: res.status,
				timed_out: timedOut,
				stdout: (res.stdout || "").trim(),
				stderr: (res.stderr || res.error?.message || "").trim(),
			};
		}

		// C (gcc -std=c11 -O0)
		const cFile = path.join(tmpDir, "solution.c");
		const binFile = path.join(tmpDir, "solution");
		writeFileSync(cFile, combinedSource, "utf-8");
		const compileRes = spawnSync("gcc", ["-std=c11", "-O0", "-o", binFile, cFile], {
			cwd: tmpDir,
			timeout: timeoutMs,
			encoding: "utf-8",
		});
		if (compileRes.error || compileRes.status !== 0) {
			const compileMsg = (compileRes.stderr || compileRes.error?.message || "Compilation failed").trim();
			return {
				language,
				passed: false,
				exit_code: compileRes.status,
				timed_out: isTimeoutResult(compileRes),
				stdout: (compileRes.stdout || "").trim(),
				stderr: compileMsg,
				compile_error: compileMsg,
			};
		}

		const runRes = spawnSync(binFile, [], {
			cwd: tmpDir,
			timeout: timeoutMs,
			encoding: "utf-8",
		});
		const timedOut = isTimeoutResult(runRes);
		return {
			language,
			passed: !timedOut && !runRes.error && runRes.status === 0,
			exit_code: runRes.status,
			timed_out: timedOut,
			stdout: (runRes.stdout || "").trim(),
			stderr: (runRes.stderr || runRes.error?.message || "").trim(),
		};
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
}

export async function evaluateCodingSubmission(
	store: TutorStore,
	llm: LlmProvider,
	challenge: CodingChallenge,
	userCode: string,
	opts: { timeoutMs?: number } = {},
): Promise<CodingEvaluation> {
	const execution = runCodeSubmission(
		challenge.language,
		userCode,
		challenge.test_harness,
		opts,
	);

	const execSummary =
		`[Automated ${challenge.language.toUpperCase()} Test Execution]\n` +
		`Passed: ${execution.passed}\n` +
		`Timed out: ${execution.timed_out}\n` +
		(execution.compile_error ? `Compile error:\n${execution.compile_error}\n` : "") +
		(execution.stdout ? `Stdout:\n${execution.stdout}\n` : "") +
		(execution.stderr ? `Stderr:\n${execution.stderr}\n` : "");

	const studyChallenge: StudyChallenge = {
		topic: challenge.topic,
		mode_id: "practical_transfer",
		prompt: challenge.prompt,
		expected_points: challenge.expected_points,
		context_refs: challenge.context_refs,
	};

	const rawEval = await evaluateStudyAnswer(
		store,
		llm,
		studyChallenge,
		`\`\`\`${challenge.language}\n${userCode}\n\`\`\`\n\n${execSummary}`,
	);

	// Automated execution evidence caps optimistic AI rubric outcomes when tests fail.
	let aiScore = rawEval.ai_score;
	let aiOutcome = rawEval.ai_outcome;
	const missingConcepts = [...rawEval.missing_concepts];

	if (!execution.passed) {
		aiScore = Math.min(aiScore, 0.6);
		if (aiOutcome === "success") {
			aiOutcome = "partial";
		}
		if ((execution.compile_error || execution.timed_out) && aiScore < 0.4) {
			aiOutcome = "fail";
		}
		const failureTag = execution.compile_error
			? "Code failed to compile"
			: execution.timed_out
				? "Code timed out during execution"
				: "Automated test assertions failed";
		if (!missingConcepts.some((m) => m.toLowerCase().includes("automated test") || m.toLowerCase().includes("compile") || m.toLowerCase().includes("timed out"))) {
			missingConcepts.push(failureTag);
		}
	}

	return {
		...rawEval,
		ai_outcome: aiOutcome,
		ai_score: aiScore,
		missing_concepts: missingConcepts,
		execution,
	};
}
