import type { Attempt, SelfRating } from "./types.ts";

// Selectively adapted from ts-fsrs 5.2.3 (FSRS-6), MIT, Open Spaced Repetition.
// See ../../FSRS-LICENSE.txt. Zero runtime dependencies.
const W = [
	0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194,
	0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629,
	1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542,
] as const;

const MINUTE = 60_000;
const DAY = 86_400_000;
const clamp = (v: number, min: number, max: number): number => Math.min(Math.max(v, min), max);
const round8 = (v: number): number => Number(v.toFixed(8));
const DECAY = -W[20];
const FACTOR = round8(Math.exp(Math.pow(DECAY, -1) * Math.log(0.9)) - 1);

/** 0=New, 1=Learning, 2=Review, 3=Relearning */
export type FsrsState = 0 | 1 | 2 | 3;

export interface FsrsSchedule {
	due: number;
	stability: number;
	difficulty: number;
	elapsed_days: number;
	scheduled_days: number;
	reps: number;
	lapses: number;
	learning_steps: number;
	state: FsrsState;
	last_review: number | null;
	dueDay?: string;
}

export interface FsrsSettings {
	retention?: number;
	learningSteps?: number[];
	relearningSteps?: number[];
	dayStart?: number;
}

export type FsrsPreview = Record<SelfRating, FsrsSchedule>;

interface ResolvedSettings {
	learningSteps: number[];
	relearningSteps: number[];
	dayStart: number;
	modifier: number;
}

function assertTimestamp(now: number): number {
	if (!Number.isFinite(now) || !Number.isFinite(new Date(now).getTime())) {
		throw new RangeError("Expected a finite epoch-millisecond timestamp");
	}
	return now;
}

export function dayBounds(now: number, startHour: number = 4): { start: number; end: number } {
	assertTimestamp(now);
	if (!Number.isInteger(startHour) || startHour < 0 || startHour > 23) {
		throw new RangeError("dayStart must be an integer from 0 to 23");
	}
	const start = new Date(now);
	start.setHours(startHour, 0, 0, 0);
	if (start.getTime() > now) {
		start.setDate(start.getDate() - 1);
		start.setHours(startHour, 0, 0, 0);
	}
	const end = new Date(start);
	end.setDate(end.getDate() + 1);
	end.setHours(startHour, 0, 0, 0);
	return { start: start.getTime(), end: end.getTime() };
}

export function studyDay(now: number, startHour: number = 4): string {
	const date = new Date(dayBounds(now, startHour).start);
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function ordinal(now: number, startHour: number): number {
	const date = new Date(dayBounds(now, startHour).start);
	return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY;
}

function reviewDue(now: number, days: number, dayStart: number): number {
	const date = new Date(dayBounds(now, dayStart).start);
	date.setDate(date.getDate() + days);
	date.setHours(dayStart, 0, 0, 0);
	return date.getTime();
}

function settingsFor(settings: FsrsSettings): ResolvedSettings {
	const retention = settings.retention ?? 0.9;
	if (!Number.isFinite(retention) || retention <= 0 || retention > 1) {
		throw new RangeError("retention must be in (0, 1]");
	}
	const learningSteps = settings.learningSteps ?? [1, 10];
	const relearningSteps = settings.relearningSteps ?? [10];
	for (const steps of [learningSteps, relearningSteps]) {
		if (!Array.isArray(steps) || steps.some((step) => !Number.isFinite(step) || step <= 0)) {
			throw new RangeError("Learning steps must be arrays of positive minutes");
		}
	}
	const dayStart = settings.dayStart ?? 4;
	dayBounds(0, dayStart);
	return {
		learningSteps,
		relearningSteps,
		dayStart,
		modifier: round8((Math.pow(retention, 1 / DECAY) - 1) / FACTOR),
	};
}

export function createSchedule(now: number = Date.now()): FsrsSchedule {
	return {
		due: assertTimestamp(now),
		stability: 0,
		difficulty: 0,
		elapsed_days: 0,
		scheduled_days: 0,
		reps: 0,
		lapses: 0,
		learning_steps: 0,
		state: 0,
		last_review: null,
	};
}

function initDifficulty(rating: SelfRating): number {
	return round8(W[4] - Math.exp((rating - 1) * W[5]) + 1);
}

function nextDifficulty(difficulty: number, rating: SelfRating): number {
	const delta = round8((-W[6] * (rating - 3) * (10 - difficulty)) / 9);
	return clamp(round8(W[7] * initDifficulty(4) + (1 - W[7]) * (difficulty + delta)), 1, 10);
}

function shortStability(stability: number, rating: SelfRating): number {
	const increase = Math.pow(stability, -W[19]) * Math.exp(W[17] * (rating - 3 + W[18]));
	return round8(clamp(stability * (rating >= 3 ? Math.max(increase, 1) : increase), 0.001, 36500));
}

function reviewStability(schedule: FsrsSchedule, rating: SelfRating, elapsed: number): number {
	const { difficulty: d, stability: s } = schedule;
	const r = round8(Math.pow(1 + (FACTOR * elapsed) / s, DECAY));
	if (rating === 1) {
		const forgotten = round8(
			clamp(
				W[11] * Math.pow(d, -W[12]) * (Math.pow(s + 1, W[13]) - 1) * Math.exp((1 - r) * W[14]),
				0.001,
				36500,
			),
		);
		return clamp(round8(s / Math.exp(W[17] * W[18])), 0.001, forgotten);
	}
	const hard = rating === 2 ? W[15] : 1;
	const easy = rating === 4 ? W[16] : 1;
	return round8(
		clamp(
			s *
				(1 +
					Math.exp(W[8]) *
						(11 - d) *
						Math.pow(s, -W[9]) *
						(Math.exp((1 - r) * W[10]) - 1) *
						hard *
						easy),
			0.001,
			36500,
		),
	);
}

function intervalDays(stability: number, settings: ResolvedSettings): number {
	return clamp(Math.round(stability * settings.modifier), 1, 36500);
}

function learningInfo(
	schedule: FsrsSchedule,
	rating: SelfRating,
	settings: ResolvedSettings,
): { minutes: number; step: number } {
	const steps =
		schedule.state === 2 || schedule.state === 3
			? settings.relearningSteps
			: settings.learningSteps;
	let step = schedule.learning_steps || 0;
	if (schedule.state === 1 && rating >= 3) step += 1;
	if (steps.length === 0 || step >= steps.length) return { minutes: 0, step: 0 };
	if (schedule.state === 2) return { minutes: steps[step]!, step: 0 };
	if (rating === 1) return { minutes: steps[0]!, step: 0 };
	if (rating === 2) {
		const mins =
			steps.length === 1 ? steps[0]! * 1.5 : (steps[0]! + steps[1]!) / 2;
		return { minutes: Math.round(mins), step };
	}
	if (rating === 3 && steps[step + 1] !== undefined) {
		return { minutes: Math.round(steps[step + 1]!), step: step + 1 };
	}
	return { minutes: 0, step: 0 };
}

function applySteps(
	next: FsrsSchedule,
	previous: FsrsSchedule,
	rating: SelfRating,
	now: number,
	settings: ResolvedSettings,
): void {
	const { minutes, step } = learningInfo(previous, rating, settings);
	if (minutes > 0) {
		next.learning_steps = step;
		next.scheduled_days = Math.floor(minutes / 1440);
		next.state =
			minutes < 1440 ? (previous.state === 2 ? 3 : ((previous.state || 1) as FsrsState)) : 2;
		next.due = now + Math.round(minutes) * MINUTE;
	} else {
		next.learning_steps = 0;
		next.state = 2;
		next.scheduled_days = intervalDays(next.stability, settings);
		next.due = reviewDue(now, next.scheduled_days, settings.dayStart);
	}
}

export function rate(
	schedule: FsrsSchedule,
	rating: SelfRating,
	now: number = Date.now(),
	settings: FsrsSettings = {},
): FsrsSchedule {
	assertTimestamp(now);
	if (!Number.isInteger(rating) || rating < 1 || rating > 4) {
		throw new RangeError("rating must be 1–4");
	}
	if (!schedule || !Number.isInteger(schedule.state) || schedule.state < 0 || schedule.state > 3) {
		throw new RangeError("Invalid schedule state");
	}
	const options = settingsFor(settings);
	const steps =
		schedule.state === 2 || schedule.state === 3
			? options.relearningSteps
			: options.learningSteps;
	let current = schedule;
	if (steps.length > 0 && current.learning_steps >= steps.length) {
		current = { ...current, learning_steps: steps.length - 1 };
	}

	const elapsed =
		current.state === 0 || current.last_review === null
			? 0
			: Math.max(0, ordinal(now, options.dayStart) - ordinal(current.last_review, options.dayStart));

	const next: FsrsSchedule = {
		...current,
		elapsed_days: elapsed,
		reps: current.reps + 1,
		last_review: now,
	};

	if (current.state === 0) {
		next.stability = Math.max(W[rating - 1]!, 0.1);
		next.difficulty = clamp(initDifficulty(rating), 1, 10);
	} else {
		next.difficulty = nextDifficulty(current.difficulty, rating);
		next.stability =
			current.state === 2
				? reviewStability(current, rating, elapsed)
				: shortStability(current.stability, rating);
	}

	if (current.state !== 2 || rating === 1) {
		if (current.state === 2) next.lapses += 1;
		applySteps(next, current, rating, now, options);
	} else {
		const hard = Math.min(
			intervalDays(reviewStability(current, 2, elapsed), options),
			intervalDays(reviewStability(current, 3, elapsed), options),
		);
		const good = Math.max(intervalDays(reviewStability(current, 3, elapsed), options), hard + 1);
		const easy = Math.max(intervalDays(reviewStability(current, 4, elapsed), options), good + 1);
		const chosenDays = rating === 2 ? hard : rating === 3 ? good : easy;
		next.scheduled_days = chosenDays;
		next.state = 2;
		next.learning_steps = 0;
		next.due = reviewDue(now, chosenDays, options.dayStart);
	}

	if (next.state === 2) {
		next.dueDay = studyDay(next.due, options.dayStart);
	} else {
		delete next.dueDay;
	}
	return next;
}

export function preview(
	schedule: FsrsSchedule,
	now: number = Date.now(),
	settings: FsrsSettings = {},
): FsrsPreview {
	return {
		1: rate(schedule, 1, now, settings),
		2: rate(schedule, 2, now, settings),
		3: rate(schedule, 3, now, settings),
		4: rate(schedule, 4, now, settings),
	};
}

export function isDue(
	schedule: FsrsSchedule,
	now: number = Date.now(),
	startHour: number = 4,
): boolean {
	const today = studyDay(now, startHour);
	if (schedule.state === 2 && schedule.dueDay) {
		return today >= schedule.dueDay;
	}
	return schedule.due <= now;
}

export function formatInterval(schedule: FsrsSchedule, now: number = Date.now()): string {
	if (schedule.state === 2 && schedule.scheduled_days > 0) {
		const days = schedule.scheduled_days;
		if (days >= 365) return `${Math.round(days / 365)}y`;
		if (days >= 30) return `${Math.round(days / 30)}mo`;
		return `${days}d`;
	}
	const mins = Math.max(1, Math.round((schedule.due - now) / MINUTE));
	if (mins >= 1440) {
		return `${Math.round(mins / 1440)}d`;
	}
	return `${mins}m`;
}

export function forgettingCurve(elapsedDays: number, stability: number): number {
	if (!Number.isFinite(stability) || stability <= 0) return 0;
	if (!Number.isFinite(elapsedDays) || elapsedDays <= 0) return 1;
	return clamp(round8(Math.pow(1 + (FACTOR * elapsedDays) / stability, DECAY)), 0, 1);
}

export function computeRetrievability(
	schedule: FsrsSchedule,
	now: number = Date.now(),
): number {
	if (schedule.state === 0 || schedule.last_review === null || schedule.stability <= 0) {
		return 0;
	}
	const elapsedDays = Math.max(0, (now - schedule.last_review) / DAY);
	return forgettingCurve(elapsedDays, schedule.stability);
}

/**
 * Cap FSRS rating by objective AI rubric evidence so overconfident self-ratings
 * cannot postpone reviews when the learner actually missed the concept.
 */
export function effectiveFsrsRating(
	attempt: Pick<Attempt, "self_rating" | "ai_outcome" | "ai_score">,
): SelfRating {
	let cap: SelfRating = 4;
	if (attempt.ai_outcome === "fail") {
		cap = 1;
	} else if (attempt.ai_outcome === "partial") {
		cap = 2;
	} else if (
		attempt.ai_outcome === null &&
		attempt.ai_score !== null &&
		Number.isFinite(attempt.ai_score)
	) {
		if (attempt.ai_score < 0.4) cap = 1;
		else if (attempt.ai_score < 0.75) cap = 2;
	}
	return Math.min(attempt.self_rating, cap) as SelfRating;
}

/**
 * Derive current FSRS-6 state deterministically from an append-only list of Attempts.
 */
export function replayScheduleFromAttempts(
	attempts: ReadonlyArray<Attempt>,
	settings: FsrsSettings = {},
): FsrsSchedule | null {
	if (attempts.length === 0) return null;
	const sorted = [...attempts].sort(
		(a, b) => a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id),
	);
	const firstTs = Date.parse(sorted[0]!.timestamp);
	let schedule = createSchedule(Number.isFinite(firstTs) ? firstTs : Date.now());
	for (const att of sorted) {
		const ts = Date.parse(att.timestamp);
		if (!Number.isFinite(ts)) continue;
		schedule = rate(schedule, effectiveFsrsRating(att), ts, settings);
	}
	return schedule;
}
