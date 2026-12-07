import { stdin, stdout } from "node:process";
import { parseArgs } from "node:util";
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
	type SelfRating,
	type StudyModeId,
} from "../core/index.ts";
import {
	answerSideQuestion,
	buildProbePlan,
	commitStudyAttempt,
	diagnoseProbeOutcome,
	evaluateCodingSubmission,
	evaluateStudyAnswer,
	generateCodingChallenge,
	generateProbeChallenge,
	generateStudyChallenge,
	getDiagnosticsReport,
	type CodingLanguage,
} from "../engine/index.ts";
import { createProviderFromEnv } from "../llm/index.ts";
import type { TutorStore } from "../store/sqlite.ts";

function isValidMode(mode: string): mode is StudyModeId {
	return DEFAULT_STUDY_MODES.some((m) => m.id === mode);
}

export async function handleStudyCommand(store: TutorStore, rest: string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args: rest,
		allowPositionals: true,
		options: {
			mode: { type: "string" },
			provider: { type: "string" },
			model: { type: "string" },
			"no-think": { type: "boolean" },
			blind: { type: "boolean" },
			code: { type: "boolean" },
			lang: { type: "string" },
			editor: { type: "boolean" },
			delimiter: { type: "string" },
		},
	});

	let topicId = positionals[0];
	if (!topicId) {
		const diag = getDiagnosticsReport(store, { roadmapLimit: 1 });
		const top = diag.recommendations[0];
		if (!top) {
			throw new Error("No study topics available. Run `tfh ingest <file> --domain <area>` first.");
		}
		topicId = top.topic.id;
	}

	const llm = createProviderFromEnv({
		provider: values.provider,
		model: values.model,
		think: values["no-think"] ? false : undefined,
	});

	if (values.code) {
		const langRaw = (values.lang || "js").trim().toLowerCase();
		if (langRaw !== "js" && langRaw !== "py" && langRaw !== "c") {
			throw new Error(`Invalid coding language '${values.lang}'. Choose: js, py, c`);
		}
		const language = langRaw as CodingLanguage;
		const challenge = await generateCodingChallenge(store, llm, topicId, language);
		console.log(`\n=== Coding Study Session: ${challenge.topic.title} [practical_transfer / ${language}] ===`);
		if (challenge.context_refs.length > 0) {
			const ref = challenge.context_refs[0]!;
			console.log(`Source: ${ref.section_ref} (pp. ${ref.page_start}-${ref.page_end})`);
		}
		console.log(`\n${challenge.prompt}\n`);
		if (challenge.starter_code.trim()) {
			console.log(`Starter code (${language}):\n${challenge.starter_code}\n`);
		}

		const headerLines = [`Coding Challenge: ${challenge.topic.title} (${language})`, ...challenge.prompt.split(/\r?\n/)];
		const commentPrefix = language === "py" ? "#" : "//";
		const filename = language === "py" ? "solution.py" : language === "c" ? "solution.c" : "solution.mjs";

		const reader = createLineReader(stdin, stdout);
		try {
			const startedAt = Date.now();
			const userCode = values.editor
				? openExternalEditor({
						headerLines,
						initialText: challenge.starter_code,
						commentPrefix,
						filename,
					})
				: await readMultilineAnswer(reader, {
						delimiter: values.delimiter,
						onEdit: () =>
							openExternalEditor({
								headerLines,
								initialText: challenge.starter_code,
								commentPrefix,
								filename,
							}),
						onSideQuestion: (q) =>
							answerSideQuestion(store, llm, challenge.topic.id, q, {
								modeId: "practical_transfer",
								activePrompt: challenge.prompt,
							}),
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

			console.log(`\nRunning automated ${language} tests and AI rubric evaluation...`);
			const evaluation = await evaluateCodingSubmission(store, llm, challenge, userCode);
			console.log(
				`\nAutomated Tests (${language}): ${evaluation.execution.passed ? "PASSED" : "FAILED"}${evaluation.execution.timed_out ? " (TIMED OUT)" : ""}`,
			);
			if (evaluation.execution.compile_error) {
				console.log(`Compile Error:\n${evaluation.execution.compile_error}`);
			}
			if (evaluation.execution.stdout) {
				console.log(`Stdout:\n${evaluation.execution.stdout}`);
			}
			if (evaluation.execution.stderr && !evaluation.execution.compile_error) {
				console.log(`Stderr:\n${evaluation.execution.stderr}`);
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
			const ratingStr =
				(await reader.question(
					`\nSelf-rating [1=Again (${formatInterval(intervals[1], nowMs)}), 2=Hard (${formatInterval(intervals[2], nowMs)}), 3=Good (${formatInterval(intervals[3], nowMs)}), 4=Easy (${formatInterval(intervals[4], nowMs)})]: `,
				)) ?? "";
			const parsedRating = Number(ratingStr.trim());
			const selfRating: SelfRating =
				parsedRating === 1 || parsedRating === 2 || parsedRating === 3 || parsedRating === 4
					? parsedRating
					: 2;
			const notes = (await reader.question("Optional note on gap/insight (Enter to skip): ")) ?? "";

			const { mastery } = commitStudyAttempt(store, {
				topic_id: challenge.topic.id,
				mode_id: "practical_transfer",
				duration_ms: durationMs,
				confidence_pre: confidencePre,
				self_rating: selfRating,
				ai_outcome: evaluation.ai_outcome,
				ai_score: evaluation.ai_score,
				ai_feedback: evaluation.feedback,
				missing_concepts: evaluation.missing_concepts,
				prompt_text: challenge.prompt,
				user_response: userCode,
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
		} finally {
			reader.close();
		}
		return;
	}

	const modeRaw = values.mode || "auto";
	if (modeRaw !== "auto" && !isValidMode(modeRaw)) {
		throw new Error(
			`Invalid mode '${modeRaw}'. Choose: auto, ${DEFAULT_STUDY_MODES.map((m) => m.id).join(", ")}`,
		);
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
		: [`Topic: ${challenge.topic.title} [${challenge.mode_id}]`, ...challenge.prompt.split(/\r?\n/)];
	const reader = createLineReader(stdin, stdout);
	try {
		const startedAt = Date.now();
		const userResponse = values.editor
			? openExternalEditor({ headerLines })
			: await readMultilineAnswer(reader, {
					delimiter: values.delimiter,
					onEdit: () => openExternalEditor({ headerLines }),
					onSideQuestion: (q) =>
						answerSideQuestion(store, llm, challenge.topic.id, q, {
							modeId: challenge.mode_id,
							activePrompt: challenge.prompt,
							blind: blindMode,
						}),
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
		const notes = (await reader.question("Optional note on gap/insight (Enter to skip): ")) ?? "";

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
}

export async function handleProbeCommand(store: TutorStore, rest: string[]): Promise<void> {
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
}
