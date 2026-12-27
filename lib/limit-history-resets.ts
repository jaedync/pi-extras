/**
 * What the limit history (limit-history.ts) shows: resets, and a summary for
 * each window. Both are worked out at each read and stored nowhere, so a
 * better rule also applies to old readings.
 *
 * The rules are those of Tokenfold's detect_resets and persistent_resets
 * (app/limit_readings.py), with one difference: a window at 0% has nothing to
 * reset. Some providers move the reset time of an unused window on with the
 * clock, and each gap between two readings would then look like a reset.
 */
import type { LimitReading } from "./limit-history.ts";

/** A smaller fall can be the provider's rounding or a reading that came late. */
export const RESET_DROP_PTS = 10;
/** Reset times move by seconds; one that moves on by more than this belongs to a new cycle. */
export const RESET_JUMP_S = 1200;
/** A real reset starts the meter near zero; a return to this share of the earlier level means that the low reading was an old one. */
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

/** The reset between two neighbor readings of one window. The earlier one must still be in its cycle. */
function resetBetween(prev: LimitReading, cur: LimitReading): LimitReset | undefined {
	if (prev.resetAt === undefined || prev.resetAt <= prev.t || prev.usedPct === 0) return undefined;
	const dropped = cur.usedPct <= prev.usedPct - RESET_DROP_PTS;
	const jumped = cur.resetAt !== undefined && cur.resetAt > prev.resetAt + RESET_JUMP_S;
	const wiped = cur.usedPct === 0 && prev.resetAt > cur.t;
	if (!dropped && !jumped && !wiped) return undefined;
	return {
		provider: cur.provider, key: cur.key, at: cur.t, usedBefore: prev.usedPct, usedAfter: cur.usedPct,
		dueAt: prev.resetAt, ...(cur.resetAt === undefined ? {} : { nextAt: cur.resetAt }),
		early: prev.resetAt - cur.t > RESET_JUMP_S,
	};
}

/** The first reading that is newer than the one at `index`; two can share a second. */
function nextAfter(rows: readonly LimitReading[], index: number): LimitReading | undefined {
	const at = rows[index]?.t ?? 0;
	let next = index + 1;
	while (next < rows.length && (rows[next]?.t ?? 0) <= at) next++;
	return rows[next];
}

/** The resets of one window, and its readings without the old ones that came late. */
function analyze(rows: readonly LimitReading[]): { resets: LimitReset[]; current: LimitReading[] } {
	const resets: LimitReset[] = [];
	const late = new Set<LimitReading>();
	rows.forEach((cur, index) => {
		const prev = rows[index - 1];
		const reset = prev ? resetBetween(prev, cur) : undefined;
		if (!reset) return;
		const next = nextAfter(rows, index);
		if (next && next.usedPct >= reset.usedBefore * RESET_RECOVERY_FRACTION) late.add(cur);
		else resets.push(reset);
	});
	return { resets, current: late.size ? rows.filter((row) => !late.has(row)) : [...rows] };
}

/** The resets that the readings show, for each window by itself. The readings of a window must be oldest first. */
export function detectLimitResets(readings: readonly LimitReading[]): LimitReset[] {
	return windowsOf(readings).flatMap((rows) => analyze(rows).resets).sort((a, b) => a.at - b.at);
}

/** Points used between two neighbor readings: the rise, or all of the new cycle's use after a reset. */
function used(prev: LimitReading, cur: LimitReading): number {
	if (cur.usedPct >= prev.usedPct) return cur.usedPct - prev.usedPct;
	const restarted = cur.usedPct <= prev.usedPct - RESET_DROP_PTS || (cur.resetAt ?? 0) > (prev.resetAt ?? 0) + RESET_JUMP_S;
	return restarted ? cur.usedPct : 0;
}

/** One reset can show as two when its percent and its reset time arrive in different readings. */
function distinct(resets: readonly LimitReset[]): LimitReset[] {
	return resets.filter((reset, index) => {
		const before = resets[index - 1];
		return !before || reset.at - before.at > RESET_JUMP_S;
	});
}

export function summarizeLimitHistory(readings: readonly LimitReading[], now = Date.now()): WindowHistory[] {
	return windowsOf(readings).flatMap((rows) => {
		const first = rows[0];
		const last = rows.at(-1);
		if (!first || !last) return [];
		const { resets, current } = analyze(rows);
		const dayAgo = now / 1000 - DAY_S;
		const lastDay = current.reduce((sum, cur, index) => {
			const prev = current[index - 1];
			return prev && cur.t > dayAgo ? sum + used(prev, cur) : sum;
		}, 0);
		return [{
			provider: first.provider, key: first.key, since: first.t, until: last.t,
			peakPct: current.reduce((peak, row) => Math.max(peak, row.usedPct), 0),
			lastDayPct: Math.round(lastDay * 100) / 100,
			earlyResets: distinct(resets.filter((reset) => reset.early && reset.usedAfter < reset.usedBefore)),
		}];
	});
}
