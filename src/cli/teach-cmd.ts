import { stdin, stdout } from "node:process";
import { parseArgs } from "node:util";
import { createSchedule, formatInterval, preview, type SelfRating } from "../core/index.ts";
import {
	answerSideQuestion,
	commitStudyAttempt,
	evaluateTeachStep,
	getDiagnosticsReport,
	planLessonSteps,
	summarizeTeachSession,
} from "../engine/index.ts";
import { createProviderFromEnv } from "../llm/index.ts";
import type { TutorStore } from "../store/sqlite.ts";
import { createLineReader, readMultilineAnswer } from "./input.ts";

export async function handleTeachCommand(store: TutorStore, rest: string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args: rest,
		allowPositionals: true,
		options: {
			steps: { type: "string" },
			plan: { type: "boolean" },
			provider: { type: "string" },
			model: { type: "string" },
			"no-think": { type: "boolean" },
			json: { type: "boolean" },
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

	const maxSteps = values.steps ? Number(values.steps) : undefined;
	const llm = createProviderFromEnv({
		provider: values.provider,
		model: values.model,
		think: values["no-think"] ? false : undefined,
	});

	const plan = await planLessonSteps(store, llm, topicId, { maxSteps });
	if (values.plan) {
		if (values.json) {
			console.log(JSON.stringify(plan, null, 2));
		} else {
			console.log(`Guided Lesson Plan: ${plan.topic.title} (${plan.topic.id})`);
			console.log(`Goal: ${plan.lesson_goal}\n`);
			for (const [idx, step] of plan.steps.entries()) {
				console.log(`${idx + 1}. ${step.title}`);
				console.log(`   Explanation: ${step.explanation}`);
				console.log(`   Micro-check: ${step.micro_check}`);
			}
		}
		return;
	}

	console.log(`\n=== Guided Lesson: ${plan.topic.title} (${plan.steps.length} step(s)) ===`);
	console.log(`Goal: ${plan.lesson_goal}`);
	if (plan.context_refs.length > 0) {
		const ref = plan.context_refs[0]!;
		console.log(`Source: ${ref.section_ref} (pp. ${ref.page_start}-${ref.page_end})`);
	}

	const stepResults: Array<{ score: number; missing_concepts: string[] }> = [];
	const stepTranscript: string[] = [];
	const reader = createLineReader(stdin, stdout);
	const startedAt = Date.now();

	try {
		for (let i = 0; i < plan.steps.length; i++) {
			const step = plan.steps[i]!;
			console.log(`\n--- Step ${i + 1}/${plan.steps.length}: ${step.title} ---`);
			console.log(step.explanation);
			console.log(`\nMicro-check: ${step.micro_check}\n`);

			const firstAns = await readMultilineAnswer(reader, {
				onSideQuestion: (q) =>
					answerSideQuestion(store, llm, plan.topic.id, q, {
						modeId: "self_explanation",
						activePrompt: `${step.explanation}\n${step.micro_check}`,
					}),
			});

			let latestEval = await evaluateTeachStep(store, llm, plan, i, firstAns, { attemptInStep: 1 });
			stepTranscript.push(`[Step ${i + 1}: ${step.title}] ${firstAns}`);
			console.log(
				`\nCheck: ${latestEval.understood ? "UNDERSTOOD" : "NEEDS REPAIR"} (${Math.round(latestEval.score * 100)}%) — ${latestEval.feedback}`,
			);

			if (!latestEval.understood && (latestEval.repair_explanation || latestEval.follow_up_question)) {
				if (latestEval.repair_explanation) {
					console.log(`Repair explanation: ${latestEval.repair_explanation}`);
				}
				const followUp = latestEval.follow_up_question || step.micro_check;
				console.log(`\nFollow-up check: ${followUp}\n`);
				const retryAns = await readMultilineAnswer(reader, {
					onSideQuestion: (q) =>
						answerSideQuestion(store, llm, plan.topic.id, q, {
							modeId: "self_explanation",
							activePrompt: followUp,
						}),
				});
				latestEval = await evaluateTeachStep(store, llm, plan, i, retryAns, { attemptInStep: 2 });
				stepTranscript.push(`[Step ${i + 1} repair] ${retryAns}`);
				console.log(
					`\nFollow-up result: ${latestEval.understood ? "UNDERSTOOD" : "PARTIAL"} (${Math.round(latestEval.score * 100)}%) — ${latestEval.feedback}`,
				);
			}

			stepResults.push({
				score: latestEval.score,
				missing_concepts: latestEval.missing_concepts,
			});
		}

		const durationMs = Date.now() - startedAt;
		const summary = summarizeTeachSession(stepResults);
		console.log(
			`\n=== Lesson Summary: ${summary.ai_outcome.toUpperCase()} (avg=${Math.round(summary.ai_score * 100)}%, time=${(durationMs / 1000).toFixed(1)}s) ===`,
		);
		if (summary.missing_concepts.length > 0) {
			console.log(`Remaining gaps: ${summary.missing_concepts.join(", ")}`);
		}

		const nowMs = Date.now();
		const currentSched = store.getAllSchedules().get(plan.topic.id) ?? createSchedule(nowMs);
		const intervals = preview(currentSched, nowMs);
		const ratingStr =
			(await reader.question(
				`\nSelf-rating [1=Again (${formatInterval(intervals[1], nowMs)}), 2=Hard (${formatInterval(intervals[2], nowMs)}), 3=Good (${formatInterval(intervals[3], nowMs)}), 4=Easy (${formatInterval(intervals[4], nowMs)})]: `,
			)) ?? "";
		const parsedRating = Number(ratingStr.trim());
		const selfRating: SelfRating =
			parsedRating === 1 || parsedRating === 2 || parsedRating === 3 || parsedRating === 4
				? parsedRating
				: summary.ai_outcome === "success"
					? 3
					: 2;
		const notes = (await reader.question("Optional note on gap/insight (Enter to skip): ")) ?? "";

		const { mastery } = commitStudyAttempt(store, {
			topic_id: plan.topic.id,
			mode_id: "self_explanation",
			duration_ms: durationMs,
			self_rating: selfRating,
			ai_outcome: summary.ai_outcome,
			ai_score: summary.ai_score,
			ai_feedback: `Guided lesson (${plan.steps.length} steps): ${plan.lesson_goal}`,
			missing_concepts: summary.missing_concepts,
			prompt_text: plan.steps.map((s, idx) => `${idx + 1}. ${s.title}: ${s.micro_check}`).join("\n"),
			user_response: stepTranscript.join("\n\n"),
			notes: notes.trim() || null,
		});

		const updatedSched = store.getAllSchedules().get(plan.topic.id);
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
}
