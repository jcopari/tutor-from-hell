import assert from "node:assert/strict";
import test from "node:test";
import {
	computeRetrievability,
	createSchedule,
	effectiveFsrsRating,
	forgettingCurve,
	formatInterval,
	isDue,
	preview,
	rate,
	replayScheduleFromAttempts,
	studyDay,
	type Attempt,
} from "../src/core/index.ts";

const MINUTE = 60_000;
const DAY = 86_400_000;

test("createSchedule initializes a fresh New (state 0) FSRS schedule", () => {
	const now = Date.UTC(2026, 11, 6, 12, 0, 0);
	const sched = createSchedule(now);
	assert.equal(sched.state, 0);
	assert.equal(sched.reps, 0);
	assert.equal(sched.lapses, 0);
	assert.equal(sched.stability, 0);
	assert.equal(sched.difficulty, 0);
	assert.equal(sched.due, now);
	assert.equal(sched.last_review, null);
});

test("rate transitions New -> Learning -> Review and preserves strict interval ordering", () => {
	const t0 = new Date(2026, 11, 6, 12, 0, 0).getTime();
	const fresh = createSchedule(t0);

	// New rated 1 (Again) -> 1m learning step
	const r1 = rate(fresh, 1, t0);
	assert.equal(r1.state, 1);
	assert.equal(r1.due, t0 + 1 * MINUTE);
	assert.equal(r1.reps, 1);

	// New rated 2 (Hard) -> average of [1m, 10m] = 6m
	const r2 = rate(fresh, 2, t0);
	assert.equal(r2.state, 1);
	assert.equal(r2.due, t0 + 6 * MINUTE);

	// New rated 3 (Good) -> second learning step 10m
	const r3 = rate(fresh, 3, t0);
	assert.equal(r3.state, 1);
	assert.equal(r3.learning_steps, 1);
	assert.equal(r3.due, t0 + 10 * MINUTE);

	// New rated 4 (Easy) -> graduates directly to Review (state 2)
	const r4 = rate(fresh, 4, t0);
	assert.equal(r4.state, 2);
	assert.ok(r4.scheduled_days >= 1);
	assert.ok(typeof r4.dueDay === "string");

	// Learning step 1 rated 3 (Good) -> graduates to Review
	const t1 = t0 + 10 * MINUTE;
	const graduated = rate(r3, 3, t1);
	assert.equal(graduated.state, 2);
	assert.ok(graduated.scheduled_days >= 1);

	// Review state later rated -> hard <= good < easy
	const t2 = t1 + graduated.scheduled_days * DAY;
	const prev = preview(graduated, t2);
	assert.ok(prev[2].scheduled_days <= prev[3].scheduled_days);
	assert.ok(prev[3].scheduled_days < prev[4].scheduled_days);

	// Ensure preview did not mutate graduated
	assert.equal(graduated.reps, 2);
});

test("lapse in Review increments lapses and transitions to Relearning (state 3)", () => {
	const t0 = new Date(2026, 11, 1, 10, 0, 0).getTime();
	const s1 = rate(createSchedule(t0), 4, t0); // directly Review
	assert.equal(s1.state, 2);

	const t1 = t0 + s1.scheduled_days * DAY;
	const lapsed = rate(s1, 1, t1);
	assert.equal(lapsed.lapses, 1);
	assert.equal(lapsed.state, 3);
	assert.equal(lapsed.due, t1 + 10 * MINUTE);
	assert.equal(lapsed.dueDay, undefined);
});

test("isDue respects learning timestamps and studyDay rollover for Review state", () => {
	const t0 = new Date(2026, 11, 6, 10, 0, 0).getTime();
	const reviewSched = rate(createSchedule(t0), 4, t0);
	assert.equal(reviewSched.state, 2);
	assert.equal(isDue(reviewSched, t0), false);

	const dueDayStr = reviewSched.dueDay!;
	const [y, m, d] = dueDayStr.split("-").map(Number);
	// Before 4:00 AM rollover on dueDay -> still previous studyDay
	const beforeRollover = new Date(y!, m! - 1, d!, 3, 59, 0).getTime();
	assert.equal(studyDay(beforeRollover, 4) < dueDayStr, true);
	assert.equal(isDue(reviewSched, beforeRollover, 4), false);

	// At 4:00 AM rollover on dueDay -> due!
	const atRollover = new Date(y!, m! - 1, d!, 4, 0, 0).getTime();
	assert.equal(isDue(reviewSched, atRollover, 4), true);
});

test("formatInterval formats minutes, days, and months cleanly", () => {
	const t0 = new Date(2026, 11, 6, 10, 0, 0).getTime();
	const prev = preview(createSchedule(t0), t0);
	assert.equal(formatInterval(prev[1], t0), "1m");
	assert.equal(formatInterval(prev[2], t0), "6m");
	assert.equal(formatInterval(prev[3], t0), "10m");
	assert.match(formatInterval(prev[4], t0), /^\d+(d|mo|y)$/);
});

test("replayScheduleFromAttempts deterministically matches step-by-step rate() calls", () => {
	assert.equal(replayScheduleFromAttempts([]), null);

	const t0 = "2026-12-01T10:00:00.000Z";
	const t1 = "2026-12-01T10:15:00.000Z";
	const t2 = "2026-12-05T14:00:00.000Z";

	const attempts: Attempt[] = [
		// Deliberately out of order to verify chronological sort
		{
			id: "a2",
			topic_id: "top1",
			mode_id: "self_explanation",
			timestamp: t1,
			duration_ms: 5000,
			self_rating: 3,
			ai_outcome: null,
			ai_score: null,
			ai_feedback: null,
			prompt_text: null,
			user_response: null,
			notes: null,
		},
		{
			id: "a1",
			topic_id: "top1",
			mode_id: "active_recall",
			timestamp: t0,
			duration_ms: 5000,
			self_rating: 3,
			ai_outcome: null,
			ai_score: null,
			ai_feedback: null,
			prompt_text: null,
			user_response: null,
			notes: null,
		},
		{
			id: "a3",
			topic_id: "top1",
			mode_id: "practical_transfer",
			timestamp: t2,
			duration_ms: 8000,
			self_rating: 4,
			ai_outcome: null,
			ai_score: null,
			ai_feedback: null,
			prompt_text: null,
			user_response: null,
			notes: null,
		},
	];

	const replayed = replayScheduleFromAttempts(attempts)!;
	let manual = createSchedule(Date.parse(t0));
	manual = rate(manual, 3, Date.parse(t0));
	manual = rate(manual, 3, Date.parse(t1));
	manual = rate(manual, 4, Date.parse(t2));
	assert.deepEqual(replayed, manual);
});

test("invalid ratings or settings throw RangeError", () => {
	const s = createSchedule(1_000_000);
	assert.throws(() => rate(s, 5 as unknown as 4, 1_000_000), RangeError);
	assert.throws(() => rate(s, 3, 1_000_000, { retention: 0 }), RangeError);
	assert.throws(() => rate(s, 3, 1_000_000, { learningSteps: [-1] }), RangeError);
});

test("effectiveFsrsRating caps overconfident self_rating by AI evidence and keeps learning state on fail", () => {
	assert.equal(
		effectiveFsrsRating({ self_rating: 4, ai_outcome: "fail", ai_score: 0.2 }),
		1,
	);
	assert.equal(
		effectiveFsrsRating({ self_rating: 4, ai_outcome: "partial", ai_score: 0.55 }),
		2,
	);
	assert.equal(
		effectiveFsrsRating({ self_rating: 2, ai_outcome: "success", ai_score: 0.9 }),
		2,
	);
	assert.equal(
		effectiveFsrsRating({ self_rating: 4, ai_outcome: null, ai_score: 0.25 }),
		1,
	);
	assert.equal(
		effectiveFsrsRating({ self_rating: 3, ai_outcome: null, ai_score: 0.55 }),
		2,
	);
	assert.equal(
		effectiveFsrsRating({ self_rating: 4, ai_outcome: null, ai_score: null }),
		4,
	);

	const overconfidentFail: Attempt = {
		id: "af1",
		topic_id: "top_oc",
		mode_id: "active_recall",
		timestamp: "2026-12-06T12:00:00.000Z",
		duration_ms: 8000,
		self_rating: 4,
		ai_outcome: "fail",
		ai_score: 0.2,
		ai_feedback: "Wrong mechanism",
		prompt_text: null,
		user_response: null,
		notes: null,
	};
	const replayed = replayScheduleFromAttempts([overconfidentFail])!;
	assert.equal(replayed.state, 1);
	assert.equal(replayed.scheduled_days, 0);
});

test("forgettingCurve and computeRetrievability model power-law memory decay by stability", () => {
	assert.equal(forgettingCurve(0, 10), 1);
	const atStability = forgettingCurve(10, 10);
	assert.ok(Math.abs(atStability - 0.9) < 0.01);
	assert.ok(forgettingCurve(7, 30) > forgettingCurve(7, 1));

	const t0 = Date.UTC(2026, 11, 1, 10, 0, 0);
	assert.equal(computeRetrievability(createSchedule(t0), t0), 0);
});
