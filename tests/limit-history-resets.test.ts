/** Resets that arrive in more than one reading, old readings between new ones, and what both do to the summary. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { LimitReading } from "../lib/limit-history.ts";
import { detectLimitResets, RESET_JUMP_S, summarizeLimitHistory } from "../lib/limit-history-resets.ts";

const T0 = 1_800_000_000;
const DAY = 86_400;
const WEEK = 7 * DAY;

type Point = readonly [after: number, usedPct: number, resetAfter?: number];
const rowsOf = (points: readonly Point[]): LimitReading[] =>
	points.map(([after, usedPct, resetAfter]) => ({ provider: "anthropic", key: "seven_day", t: T0 + after, usedPct, ...(resetAfter === undefined ? {} : { resetAt: T0 + resetAfter }) }));
const resets = (points: readonly Point[]) => detectLimitResets(rowsOf(points)).map((each) => [each.at - T0, each.usedBefore, each.usedAfter, each.early]);
function summary(points: readonly Point[]) {
	const [window] = summarizeLimitHistory(rowsOf(points), (T0 + (points.at(-1)?.[0] ?? 0)) * 1000);
	return { peakPct: window?.peakPct, lastDayPct: window?.lastDayPct, early: window?.earlyResets.map((each) => [each.usedBefore, each.usedAfter]) };
}

test("a reset whose new time comes before its low percent is one reset, from the first percent to the last", () => {
	const points: Point[] = [[0, 60, WEEK], [60, 55, 2 * WEEK], [120, 0, 2 * WEEK], [180, 2, 2 * WEEK]];
	assert.deepEqual(resets(points), [[60, 60, 0, true]]);
	assert.deepEqual(summary(points), { peakPct: 60, lastDayPct: 2, early: [[60, 0]] });
});

test("a reset whose low percent comes before its new time is one reset", () => {
	const points: Point[] = [[0, 60, WEEK], [60, 2, WEEK], [120, 3, 2 * WEEK]];
	assert.deepEqual(resets(points), [[60, 60, 2, true]]);
	assert.deepEqual(summary(points), { peakPct: 60, lastDayPct: 3, early: [[60, 2]] });
});

test("a reset time that moves on while the percent stays or rises is no reset before the window is due", () => {
	for (const points of [[[0, 12, WEEK], [60, 12, WEEK + 1800]], [[0, 12, WEEK], [60, 15, WEEK + 3600]]] satisfies Point[][]) {
		assert.deepEqual(resets(points), []);
		assert.deepEqual(summary(points).early, []);
	}
	// After the due time it is the normal start of a cycle that already has some use.
	assert.deepEqual(resets([[0, 12, 30], [60, 15, WEEK]]), [[60, 12, 15, false]]);
	assert.equal(summary([[0, 12, 30], [60, 15, WEEK]]).lastDayPct, 15);
});

test("a rise is never an old reading, so the summary keeps the peak that a reset starts from", () => {
	const points: Point[] = [[0, 10, WEEK], [60, 90, 2 * WEEK], [120, 10, 2 * WEEK]];
	assert.deepEqual(resets(points), [[120, 90, 10, true]]);
	assert.deepEqual(summary(points), { peakPct: 90, lastDayPct: 90, early: [[90, 10]] });
});

test("the reading after an old one is compared with the reading before it", () => {
	const points: Point[] = [[0, 60, WEEK], [60, 20, DAY], [120, 60, WEEK]];
	assert.deepEqual(resets(points), []);
	assert.deepEqual(summary(points), { peakPct: 60, lastDayPct: 0, early: [] });
});

test("a percent that settles a little lower does not make every later reading an old one", () => {
	assert.deepEqual(summary([[0, 100, WEEK], [60, 80, WEEK], [120, 81, WEEK], [180, 82, WEEK]]), { peakPct: 100, lastDayPct: 2, early: [] });
	assert.deepEqual(summary([[0, 60, WEEK], [60, 55, 2 * WEEK], [120, 56, 2 * WEEK], [180, 57, 2 * WEEK]]), { peakPct: 60, lastDayPct: 2, early: [] });
});

test("a window that ends on time shows no early reset when its new percent comes late", () => {
	assert.deepEqual(resets([[0, 60, 100], [110, 60, WEEK], [170, 0, WEEK]]), [[110, 60, 0, false]]);
	// The clock of the provider can be some seconds ahead.
	assert.deepEqual(resets([[0, 60, 100], [98, 60, WEEK], [170, 0, WEEK]]), [[98, 60, 0, false]]);
	assert.deepEqual(resets([[0, 60, 100], [110, 60, 100], [170, 60, WEEK], [230, 0, WEEK]]), [[230, 60, 0, false]]);
});

test("two resets that are more than 20 minutes apart stay two", () => {
	const points: Point[] = [[0, 60, WEEK], [60, 0, WEEK], [600, 30, WEEK], [60 + RESET_JUMP_S + 1, 0, WEEK], [2000, 1, WEEK]];
	assert.deepEqual(resets(points), [[60, 60, 0, true], [61 + RESET_JUMP_S, 30, 0, true]]);
	assert.equal(summary(points).lastDayPct, 31);
});

test("an old reading of the last cycle just after a reset counts as no use", () => {
	const streams: Array<readonly [total: number, points: Point[]]> = [
		[3, [[0, 60, 300], [360, 1, 18_360], [420, 60, 300], [480, 2, 18_360], [540, 3, 18_360]]],
		[1, [[0, 100, 300], [290, 0, WEEK + 300], [295, 100, 300], [350, 0, WEEK + 300], [540, 1, WEEK + 300]]],
		[3, [[0, 60, WEEK], [60, 1, 2 * WEEK], [120, 2, 2 * WEEK], [180, 60, WEEK], [240, 2, 2 * WEEK], [300, 3, 2 * WEEK]]],
		[1, [[0, 60, WEEK], [60, 0, 2 * WEEK], [60, 60, WEEK], [120, 1, 2 * WEEK]]],
		// The old cycle went on after its last stored reading, so the old one can be higher.
		[3, [[0, 60, 300], [360, 1, 18_360], [420, 61, 300], [480, 2, 18_360], [540, 3, 18_360]]],
		[3, [[0, 60, WEEK], [60, 1, 2 * WEEK], [120, 2, 2 * WEEK], [180, 61, WEEK], [240, 3, 2 * WEEK]]],
		// The new reset time came first, so the reset starts from a reading that already has it.
		[4, [[0, 60, WEEK], [60, 60, 2 * WEEK], [120, 1, 2 * WEEK], [180, 2, 2 * WEEK], [240, 60, WEEK], [300, 3, 2 * WEEK], [360, 4, 2 * WEEK]]],
		// A flat run of the old reading, past the 20 minutes.
		[2, [[0, 60, 300], [360, 1, 18_360], [1000, 60, 300], [1400, 60, 300], [1700, 60, 300], [1760, 2, 18_360]]],
	];
	for (const [total, points] of streams) {
		assert.equal(summary(points).lastDayPct, total, JSON.stringify(points));
		assert.equal(resets(points).length, 1, JSON.stringify(points));
	}
});

test("use after an early reset that keeps its reset time counts, also when the low reading has no reset time", () => {
	const points: Point[] = [[0, 60, WEEK], [60, 0], [120, 0], [1080, 30, WEEK], [7200, 30, WEEK], [7260, 0, 2 * WEEK], [7320, 1, 2 * WEEK]];
	assert.deepEqual(summary(points), { peakPct: 60, lastDayPct: 31, early: [[60, 0], [30, 0]] });
});

test("a low reading with no reset time after the due time starts a new cycle, whatever comes next", () => {
	const late: Point[] = [[0, 60, 300], [360, 0], [10_800, 55, 18_300]];
	assert.deepEqual(resets(late), [[360, 60, 0, false]]);
	assert.equal(summary(late).lastDayPct, 55);
	assert.equal(summary([[0, 10, 300], [360, 0], [660, 8, 18_300], [960, 9, 18_300]]).lastDayPct, 9);
	assert.equal(summary([[0, 60, 400], [300, 20, 400], [420, 50, 18_400], [480, 51, 18_400]]).lastDayPct, 51);
});
