/**
 * What the limit history (limit-history.ts) shows: resets, and a summary for
 * each window. Both are worked out at each read and stored nowhere, so a
 * better rule also applies to old readings.
 *
 * The rules are those of Tokenfold's detect_resets and persistent_resets
 * (app/limit_readings.py), with these differences:
 * - A window at 0% has nothing to reset. Some providers move the reset time of
 *   an unused window on with the clock, and each gap between two readings would
 *   then look like a reset.
 * - A reset time that moves on counts only with a fall, or when the window was
 *   due.
 * - One reset that arrives in more than one reading is one reset.
 */
import type { LimitReading } from "./limit-history.ts";

/** A smaller fall can be the provider's rounding or a reading that came late. */
export const RESET_DROP_PTS = 10;
/** Reset times move by seconds; one that moves on by more than this belongs to a new cycle. */
export const RESET_JUMP_S = 1200;
/** A real reset starts the meter near zero; a return to this share of the earlier level means that the low reading was an old one, or a correction. */
export const RESET_RECOVERY_FRACTION = 0.8;
const DAY_S = 86_400;

export interface LimitReset {
	readonly provider: string;
	readonly key: string;
	/** The first reading after the reset, in epoch seconds. */
	readonly at: number;
	readonly usedBefore: number;
	readonly usedAfter: number;
	/** When the window was due to reset, and when the new one is, in epoch seconds. */
	readonly dueAt: number;
	readonly nextAt?: number;
	/** The window reset well before it was due. */
	readonly early: boolean;
}

export interface WindowHistory {
	readonly provider: string;
	readonly key: string;
	/** The first and last reading, in epoch seconds. */
	readonly since: number;
	readonly until: number;
	readonly peakPct: number;
	/** Points of the window used in the last 24 hours, over all its cycles. */
	readonly lastDayPct: number;
	readonly earlyResets: readonly LimitReset[];
}

function windowsOf(readings: readonly LimitReading[]): LimitReading[][] {
	const windows = new Map<string, LimitReading[]>();
	for (const reading of readings) {
		const id = `${reading.provider}|${reading.key}`;
		const rows = windows.get(id);
		if (rows) rows.push(reading);
		else windows.set(id, [reading]);
	}
	return [...windows.values()];
}

/** What a reading is next to the one before it: a new cycle, an old reading that came late, or more of the same cycle. */
type Change = "restart" | "old" | "same";

/** Not for a window at 0%: there the reset time can move at each reading. */
const movedOn = (prev: LimitReading, cur: LimitReading): boolean =>
	prev.usedPct > 0 && prev.resetAt !== undefined && cur.resetAt !== undefined && cur.resetAt > prev.resetAt + RESET_JUMP_S;

/** The window was due, or so near it that the reset is not an early one, and the reading does not still show the old reset time. */
function startsAtDueTime(prev: LimitReading, cur: LimitReading): boolean {
	if (prev.resetAt === undefined) return false;
	return cur.resetAt === undefined ? prev.resetAt <= cur.t : movedOn(prev, cur) && prev.resetAt - cur.t <= RESET_JUMP_S;
}

function changeBetween(prev: LimitReading, cur: LimitReading, next: LimitReading | undefined): Change {
	const moved = movedOn(prev, cur);
	const startsWhenDue = startsAtDueTime(prev, cur);
	// A new reset time with no fall is a correction by the provider, until the window is due.
	if (cur.usedPct >= prev.usedPct) return moved && startsWhenDue && prev.resetAt !== undefined && prev.resetAt > prev.t ? "restart" : "same";
	const dropped = cur.usedPct <= prev.usedPct - RESET_DROP_PTS;
	const wiped = cur.usedPct === 0 && prev.resetAt !== undefined && prev.resetAt > cur.t;
	if (!dropped && !moved && !wiped) return "same";
	if (startsWhenDue || !next || next.usedPct < prev.usedPct * RESET_RECOVERY_FRACTION) return "restart";
	// The percent came back: to the earlier level, or it only settled a little lower.
	return next.usedPct - cur.usedPct > prev.usedPct - next.usedPct ? "old" : "same";
}

/** The first reading that is newer than the one at `index`; two can share a second. */
function nextAfter(rows: readonly LimitReading[], index: number): LimitReading | undefined {
	const at = rows[index]?.t ?? 0;
	let next = index + 1;
	while (next < rows.length && (rows[next]?.t ?? 0) <= at) next++;
	return rows[next];
}

/** Whether something at `at` can belong to the same reset as `cur`. */
const near = (at: number | undefined, cur: LimitReading): boolean => at !== undefined && cur.t - at <= RESET_JUMP_S;

/** A listed reset needs an earlier reading that was still in its cycle. */
function resetOf(prev: LimitReading, cur: LimitReading, movedFrom: number | undefined): LimitReset | undefined {
	if (prev.resetAt === undefined || prev.resetAt <= prev.t) return undefined;
	const dueAt = Math.min(prev.resetAt, movedFrom ?? prev.resetAt);
	return {
		provider: cur.provider, key: cur.key, at: cur.t, usedBefore: prev.usedPct, usedAfter: cur.usedPct,
		dueAt, ...(cur.resetAt === undefined ? {} : { nextAt: cur.resetAt }), early: dueAt - cur.t > RESET_JUMP_S,
	};
}

/** The same reset after one more reading: the percent can still fall, and the new reset time can come last. */
function extended(reset: LimitReset, cur: LimitReading): LimitReset {
	const newTime = cur.usedPct > 0 && cur.resetAt !== undefined && cur.resetAt > (reset.nextAt ?? 0) + RESET_JUMP_S;
	return { ...reset, usedAfter: Math.min(reset.usedAfter, cur.usedPct), ...(newTime ? { nextAt: cur.resetAt } : {}) };
}

const sameCycle = (a: LimitReading, b: LimitReading): boolean =>
	a.resetAt !== undefined && b.resetAt !== undefined && Math.abs(a.resetAt - b.resetAt) <= RESET_JUMP_S;

/**
 * A reading of the cycle before the last reset, after one of the new cycle.
 * Its reset time tells, not its percent: the old cycle can have gone on after
 * its last stored reading. When a low reading has no reset time, the window
 * can have been reset early and kept its time, so then it must have been due.
 */
function ofEndedCycle(ended: LimitReading, prev: LimitReading, cur: LimitReading): boolean {
	if (!sameCycle(ended, cur) || sameCycle(ended, prev) || cur.usedPct <= prev.usedPct) return false;
	return prev.resetAt !== undefined || (ended.resetAt !== undefined && ended.resetAt <= cur.t);
}

interface Use {
	readonly at: number;
	readonly points: number;
}

interface Analysis {
	readonly resets: readonly LimitReset[];
	readonly peakPct: number;
	/** The points used at each reading; a new cycle counts from 0. */
	readonly use: readonly Use[];
}

/**
 * One pass over the readings of one window. An old reading that came late
 * counts for nothing, also not as the one before the next. The percent and the
 * reset time of one reset can arrive in different readings, so all that falls
 * within RESET_JUMP_S of a reset belongs to it.
 */
function analyze(rows: readonly LimitReading[]): Analysis {
	const resets: LimitReset[] = [];
	const rises: Use[] = [];
	const starts: Use[] = [];
	/** The reading that showed the one before it to be old. It is back at the earlier level, so it starts no cycle. */
	let back: LimitReading | undefined;
	/** The last reading before the newest cycle, and a reading of that ended cycle that came again. */
	let ended: LimitReading | undefined;
	let again: LimitReading | undefined;
	/** When the reset time last moved on, and the reading before that. */
	let moved: { at: number; from: LimitReading } | undefined;
	let prev = rows[0];
	let peakPct = prev?.usedPct ?? 0;
	rows.forEach((cur, index) => {
		if (!prev || index === 0) return;
		const start = starts.at(-1);
		const sameStart = start !== undefined && near(start.at, cur);
		// A flat run of an old reading stays old to its end, so that folding it changes nothing.
		if (ended && ofEndedCycle(ended, prev, cur) && (sameStart || again?.usedPct === cur.usedPct)) {
			again = cur;
			return;
		}
		again = undefined;
		const next = nextAfter(rows, index);
		const change = cur === back && !startsAtDueTime(prev, cur) ? "same" : changeBetween(prev, cur, next);
		if (change === "old") {
			back = next;
			return;
		}
		const movedFrom = near(moved?.at, cur) ? moved?.from : undefined;
		const reset = resets.at(-1);
		if (reset && near(reset.at, cur)) resets[resets.length - 1] = extended(reset, cur);
		else if (change === "restart") {
			const found = resetOf(prev, cur, movedFrom?.resetAt);
			if (found) resets.push(found);
		}
		if (sameStart) starts[starts.length - 1] = { at: start.at, points: Math.min(start.points, cur.usedPct) };
		if (change === "restart" && !sameStart) {
			starts.push({ at: cur.t, points: cur.usedPct });
			ended = movedFrom ?? prev;
		} else rises.push({ at: cur.t, points: Math.max(0, cur.usedPct - prev.usedPct) });
		if (movedOn(prev, cur)) moved = { at: cur.t, from: prev };
		peakPct = Math.max(peakPct, cur.usedPct);
		prev = cur;
	});
	return { resets, peakPct, use: [...rises, ...starts] };
}

/** The resets that the readings show, for each window by itself. The readings of a window must be oldest first. */
export function detectLimitResets(readings: readonly LimitReading[]): LimitReset[] {
	return windowsOf(readings).flatMap((rows) => analyze(rows).resets).sort((a, b) => a.at - b.at);
}

export function summarizeLimitHistory(readings: readonly LimitReading[], now = Date.now()): WindowHistory[] {
	const dayAgo = now / 1000 - DAY_S;
	return windowsOf(readings).flatMap((rows) => {
		const first = rows[0];
		const last = rows.at(-1);
		if (!first || !last) return [];
		const { resets, peakPct, use } = analyze(rows);
		const lastDay = use.reduce((sum, { at, points }) => at > dayAgo ? sum + points : sum, 0);
		return [{
			provider: first.provider, key: first.key, since: first.t, until: last.t, peakPct,
			lastDayPct: Math.round(lastDay * 100) / 100,
			earlyResets: resets.filter((reset) => reset.early),
		}];
	});
}
