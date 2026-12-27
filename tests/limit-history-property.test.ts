/**
 * Whatever a stream of readings does, the compacted history gives the same
 * resets and the same bounds for each step as a store that keeps every reading.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { compactLimitHistory, historyStateFile, readLimitHistory, recordLimitReadings, type LimitReading } from "../lib/limit-history.ts";
import { detectLimitResets, RESET_JUMP_S, summarizeLimitHistory, type WindowHistory } from "../lib/limit-history-resets.ts";

const RUNS = Number(process.env.LIMIT_HISTORY_RUNS ?? 40);
const STEPS = 250;
const T0 = 1_800_000_000;
const DAY = 86_400;

const root = mkdtempSync(join(tmpdir(), "limit-history-property-"));
after(() => rmSync(root, { recursive: true, force: true }));

/** mulberry32: the same numbers for the same seed, so a failure can be run again. */
function randomFrom(seed: number): (below: number) => number {
	let state = seed;
	return (below) => {
		state = (state + 0x6d2b79f5) | 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32) * below);
	};
}

interface Window { provider: string; key: string; length: number; used: number; resetAt: number }

const WINDOWS: ReadonlyArray<readonly [string, string, number]> = [
	["anthropic", "five_hour", 5 * 3600], ["anthropic", "seven_day", 7 * DAY], ["openai-codex", "seven_day", 7 * DAY],
	["opencode-go", "rolling", 5 * 3600], ["antigravity", "3p-5h", 5 * 3600],
];

/** One provider's meter, moved on to time t: use, a normal end, an early reset, an unused window that slides. */
function advance(window: Window, t: number, random: (below: number) => number): Window {
	let { used, resetAt } = window;
	if (t >= resetAt && random(4) > 0) { used = 0; resetAt = t + window.length; }
	else if (used === 0 && random(3) === 0) resetAt = t + window.length;
	const event = random(60);
	if (event === 0) used = 0;
	else if (event === 1) { used = random(5); resetAt = t + window.length; }
	else if (event < 12) used = Math.min(100, used + random(300) / 100);
	else if (event < 16) used = Math.min(100, used + random(30));
	else if (event === 16) used = Math.max(0, used - random(3));
	return { ...window, used, resetAt };
}

/** The readings as a store with no compaction keeps them: every one that is newer than the last of its window. */
class Uncompacted {
	readonly rows: LimitReading[] = [];
	private readonly newest = new Map<string, number>();
	add(reading: LimitReading): void {
		const id = reading.provider + reading.key;
		if (reading.t <= (this.newest.get(id) ?? 0)) return;
		this.newest.set(id, reading.t);
		this.rows.push({ ...reading, t: Math.floor(reading.t), usedPct: Math.round(reading.usedPct * 100) / 100, resetAt: Math.round(reading.resetAt ?? 0) });
	}
}

/** The two readings on each side of every change of the percent. */
function steps(rows: readonly LimitReading[]): string[] {
	const last = new Map<string, LimitReading>();
	return rows.flatMap((row) => {
		const id = `${row.provider}|${row.key}`;
		const previous = last.get(id);
		last.set(id, row);
		return previous && previous.usedPct !== row.usedPct ? [`${id} ${previous.t}:${previous.usedPct} ${row.t}:${row.usedPct}`] : [];
	});
}

const byWindow = (rows: readonly LimitReading[]): LimitReading[] =>
	WINDOWS.flatMap(([provider, key]) => rows.filter((row) => row.provider === provider && row.key === key));

function check(file: string, truth: Uncompacted, now: number, where: string): void {
	const stored = byWindow(readLimitHistory(file, { now: now * 1000 }));
	const every = byWindow(truth.rows);
	assert.deepEqual(detectLimitResets(stored), detectLimitResets(every), where + ": resets");
	assert.deepEqual(steps(stored), steps(every), where + ": steps");
	assert.deepEqual(
		WINDOWS.map(([provider, key]) => stored.findLast((row) => row.provider === provider && row.key === key)?.t),
		WINDOWS.map(([provider, key]) => every.findLast((row) => row.provider === provider && row.key === key)?.t), where + ": newest reading");
	const known = new Set(every.map((row) => JSON.stringify([row.provider, row.key, row.t, row.usedPct, row.resetAt])));
	for (const row of stored) assert.ok(known.has(JSON.stringify([row.provider, row.key, row.t, row.usedPct, row.resetAt])), where + ": a row that nobody recorded");
	const totals = summarizeLimitHistory(every, now * 1000);
	assert.deepEqual(summarizeLimitHistory(stored, now * 1000), totals, where + ": summary");
	checkResets(every, totals, where);
}

/** What holds for the resets of any stream. */
function checkResets(rows: readonly LimitReading[], totals: readonly WindowHistory[], where: string): void {
	const last = new Map<string, number>();
	for (const reset of detectLimitResets(rows)) {
		const id = `${reset.provider}|${reset.key}`;
		assert.ok(reset.at - (last.get(id) ?? 0) > RESET_JUMP_S, where + ": one reset shows as two");
		last.set(id, reset.at);
	}
	for (const window of totals) {
		for (const reset of window.earlyResets) {
			assert.ok(reset.usedAfter < reset.usedBefore, where + ": an early reset with no fall");
			assert.ok(reset.usedBefore <= window.peakPct, where + ": an early reset from above the peak");
			assert.ok(reset.dueAt - reset.at > RESET_JUMP_S, where + ": an early reset of a window that was due");
		}
	}
}

test("a reset that arrives in two readings, in any order, is one reset with one start", () => {
	for (let seed = 1; seed <= 2000; seed++) {
		const random = randomFrom(seed);
		const early = random(2) === 0;
		const before = 20 + random(81);
		const low = random(Math.floor(before * 0.5));
		const gap = () => 1 + random(300);
		const due = T0 + (early ? RESET_JUMP_S * 2 + random(5 * DAY) : 30);
		const nextDue = due + 5 * 3600 + random(7 * DAY);
		const at = [T0, T0 + 30 + gap()];
		for (let i = 0; i < 4; i++) at.push((at.at(-1) ?? T0) + gap());
		const straddle = random(2) === 0 ? { usedPct: before - random(3), resetAt: nextDue } : { usedPct: low, resetAt: due };
		const values = [{ usedPct: before, resetAt: due }, straddle, { usedPct: low, resetAt: nextDue }, { usedPct: low + 1, resetAt: nextDue }, { usedPct: low + 3, resetAt: nextDue }];
		const rows = values.map((value, i): LimitReading => ({ provider: "anthropic", key: "seven_day", t: at[i] ?? 0, ...value }));
		const where = `seed ${seed}: ${JSON.stringify(values)}`;
		assert.deepEqual(detectLimitResets(rows).map((each) => [each.usedBefore, each.usedAfter, each.early]), [[before, low, early]], where);
		assert.equal(summarizeLimitHistory(rows, (T0 + 3600) * 1000)[0]?.lastDayPct, low + 3, where);
	}
});

test("readings of the last cycle that come again after a reset change no total and add no reset", () => {
	for (let seed = 1; seed <= 1000; seed++) {
		const random = randomFrom(seed * 7919);
		const rows: LimitReading[] = [];
		const add = (t: number, usedPct: number, resetAt: number) => rows.push({ provider: "anthropic", key: "five_hour", t, usedPct, resetAt });
		let t = T0;
		let total = 0;
		let resetsMade = 0;
		let used = 20 + random(60);
		let resetAt = T0 + 5 * 3600;
		add(t, used, resetAt);
		for (let cycle = 0; cycle < 3; cycle++) {
			for (let i = random(6); i > 0; i--) { const rise = random(4); used += rise; total += rise; add(t += 60 + random(240), used, resetAt); }
			const last = { used, resetAt };
			const due = random(2) === 0;
			t = due ? resetAt + 1 + random(300) : t + 60;
			used = random(4);
			total += used;
			resetsMade++;
			resetAt = Math.max(t, resetAt) + 5 * 3600;
			add(t, used, resetAt);
			for (let i = 0; i < 3; i++) {
				// An early reset needs two new readings in a row: one low reading and then the old level is a stray reading.
				if ((due || i > 0) && random(2) === 0) add(t += 1 + random(60), last.used + random(4) - 1, last.resetAt + random(5) - 2);
				const rise = random(4);
				used += rise;
				total += rise;
				add(t += 60 + random(240), used, resetAt);
			}
			t += RESET_JUMP_S;
			used += 20;
			total += 20;
			add(t, used, resetAt);
		}
		const where = `seed ${seed}: ${JSON.stringify(rows.map((row) => [row.t - T0, row.usedPct, (row.resetAt ?? 0) - T0]))}`;
		assert.equal(detectLimitResets(rows).length, resetsMade, where);
		assert.equal(summarizeLimitHistory(rows, t * 1000)[0]?.lastDayPct, total, where);
	}
});

test("one old lower reading inside a flat run changes no reset and no total", () => {
	let tried = 0;
	for (let seed = 1; seed <= 400; seed++) {
		const random = randomFrom(seed * 104_729);
		let window: Window = { provider: "anthropic", key: "five_hour", length: 5 * 3600, used: 30, resetAt: T0 + 9000 };
		const rows = Array.from({ length: 80 }, (_, i): LimitReading => {
			if (random(3) === 0) window = { ...advance(window, T0 + i * 300, random) };
			return { provider: window.provider, key: window.key, t: T0 + i * 300, usedPct: window.used, resetAt: window.resetAt };
		});
		const equal = (i: number, j: number) => rows[i]?.usedPct === rows[j]?.usedPct && rows[i]?.resetAt === rows[j]?.resetAt;
		const places = rows.flatMap((row, i) => i > 0 && i + 1 < rows.length && row.usedPct >= 10 && equal(i - 1, i) && equal(i, i + 1) ? [i] : []);
		const place = places[random(places.length)];
		const row = place === undefined ? undefined : rows[place];
		if (place === undefined || !row) continue;
		tried++;
		const old: LimitReading = { ...row, t: row.t + 150, usedPct: random(Math.floor(row.usedPct) - 9), resetAt: (row.resetAt ?? 0) - random(3) * 9000 };
		const mixed = [...rows.slice(0, place + 1), old, ...rows.slice(place + 1)];
		const now = (T0 + DAY) * 1000;
		assert.deepEqual(detectLimitResets(mixed), detectLimitResets(rows), `seed ${seed}`);
		assert.deepEqual(summarizeLimitHistory(mixed, now), summarizeLimitHistory(rows, now), `seed ${seed}`);
	}
	assert.ok(tried > 100, `${tried} streams had a flat run`);
});

test("compaction changes no reset, no step and no newest reading, in any order of events", () => {
	let events = 0;
	for (let seed = 1; seed <= RUNS; seed++) {
		const random = randomFrom(seed);
		const file = join(root, `run-${seed}.jsonl`);
		const truth = new Uncompacted();
		let windows: Window[] = WINDOWS.map(([provider, key, length]) => ({ provider, key, length, used: random(60), resetAt: T0 + random(length) }));
		let now = T0;
		const sent: LimitReading[] = [];
		for (let step = 0; step < STEPS; step++) {
			now += [1, 20, 60, 60, 300, 300, 300, 900, 4 * 3600, DAY][random(random(5) === 0 ? 10 : 7)] ?? 60;
			windows = windows.map((window) => random(6) === 0 ? window : advance(window, now, random));
			// A crash can cost the tails of the windows that the same write only moved on, so it hits a write of one window.
			const crash = random(8) === 0;
			const batch = (crash ? windows.slice(random(windows.length)).slice(0, 1) : windows.filter(() => random(5) > 0)).map((window): LimitReading => ({
				provider: window.provider, key: window.key, t: now + random(1000) / 1000, usedPct: window.used,
				// Codex sends seconds until the reset, so its reset time moves by a few seconds; some jitter goes past a minute.
				resetAt: window.resetAt + (random(20) === 0 ? random(200) - 100 : random(4)),
			}));
			// An old percent sent late with a new time, and old readings sent again with their own time.
			const old = sent[random(sent.length + 1)];
			if (old && !crash && random(12) === 0) batch.push({ ...old, t: now + 1 });
			if (old && !crash && random(6) === 0) batch.push(old);
			sent.push(...batch);
			const before = crash ? { state: stateOf(file), size: sizeOf(file) } : undefined;
			recordLimitReadings(file, batch, now * 1000);
			for (const reading of batch) truth.add(reading);
			// A crash after the history write and before the state write.
			if (before?.state && sizeOf(file) !== before.size) writeFileSync(historyStateFile(file), before.state);
			if (random(40) === 0) compactLimitHistory(file, now * 1000);
			if (random(25) === 0) check(file, truth, now, `seed ${seed} step ${step}`);
		}
		check(file, truth, now, `seed ${seed} at the end`);
		compactLimitHistory(file, now * 1000);
		check(file, truth, now, `seed ${seed} after a last compaction`);
		events += detectLimitResets(byWindow(truth.rows)).length;
	}
	assert.ok(events > RUNS * 5, `the streams must have resets to compare, and had ${events}`);
});

const sizeOf = (file: string): number => statSync(file, { throwIfNoEntry: false })?.size ?? 0;
const stateOf = (file: string): string | undefined => sizeOf(historyStateFile(file)) > 0 ? readFileSync(historyStateFile(file), "utf8") : undefined;

test("a state file that is lost at any time costs at most the open end of a flat run", () => {
	for (let seed = 1; seed <= RUNS; seed++) {
		const random = randomFrom(seed * 7919);
		const file = join(root, `lost-${seed}.jsonl`);
		const truth = new Uncompacted();
		let used = 0;
		let now = T0;
		for (let step = 0; step < 80; step++) {
			now += 60;
			if (random(4) === 0) used = random(8) === 0 ? 0 : Math.min(100, used + 1 + random(15));
			const reading: LimitReading = { provider: "anthropic", key: "seven_day", t: now, usedPct: used, resetAt: T0 + 7 * DAY };
			recordLimitReadings(file, [reading], now * 1000);
			truth.add(reading);
			if (random(5) === 0) random(2) === 0 ? rmSync(historyStateFile(file)) : writeFileSync(historyStateFile(file), ["", "{", "null", "{\"v\":1}"][random(4)] ?? "");
		}
		const stored = readLimitHistory(file, { now: now * 1000 });
		const changes = (rows: readonly LimitReading[]) => rows.filter((row, index) => row.usedPct !== rows[index - 1]?.usedPct);
		assert.deepEqual(changes(stored), changes(truth.rows), `seed ${seed}`);
	}
});

interface Meter { provider: string; key: string; length: number; slides: boolean; perDay: number; decimals: number; used: number; resetAt: number }

/**
 * The windows that 4 plans showed on 2026-12-27, with the points a day that
 * each one used: from its percent and the time since its cycle began, or for
 * a 5 hour window from the week's use and the ratio of the two sizes.
 */
const PLANS: ReadonlyArray<readonly [provider: string, key: string, days: number, perDay: number]> = [
	["anthropic", "five_hour", 5 / 24, 47], ["anthropic", "seven_day", 7, 4.7], ["anthropic", "seven_day_fable", 7, 0],
	["openai-codex", "seven_day", 7, 10],
	["opencode-go", "rolling", 5 / 24, 20], ["opencode-go", "weekly", 7, 7.8], ["opencode-go", "monthly", 30, 2.7],
	["antigravity", "gemini-5h", 5 / 24, 10], ["antigravity", "gemini-weekly", 7, 1], ["antigravity", "3p-5h", 5 / 24, 5], ["antigravity", "3p-weekly", 7, 1],
];

/** Use over 14 hours of each day, in bursts: a poll sees none, or up to twice the mean of a busy poll. */
function pollDay(meters: Meter[], day: number, random: (below: number) => number): LimitReading[] {
	return Array.from({ length: 288 }, (_, slot) => slot).flatMap((slot) => meters.map((meter): LimitReading => {
		const at = T0 + day * DAY + slot * 300;
		if (at >= meter.resetAt) { meter.used = 0; meter.resetAt = at + meter.length; }
		if (slot >= 96 && slot < 264 && random(3) > 0) meter.used = Math.min(100, meter.used + (meter.perDay / 112) * (random(200) / 100));
		if (meter.slides && meter.used === 0) meter.resetAt = at + meter.length;
		return { provider: meter.provider, key: meter.key, t: at, usedPct: Math.floor(meter.used * meter.decimals) / meter.decimals, resetAt: meter.resetAt };
	}));
}

const DAYS = Number(process.env.LIMIT_HISTORY_DAYS ?? 400);
const FACTOR = Number(process.env.LIMIT_HISTORY_LOAD ?? 1);
const BUSIEST = new Set(["anthropic five_hour", "openai-codex seven_day", "opencode-go rolling", "antigravity gemini-5h"]);
const LOADS = [
	{ name: "the busiest window of each", plans: PLANS.filter(([provider, key]) => BUSIEST.has(`${provider} ${key}`)), maxBytes: 5_000_000 },
	{ name: "all 11 windows", plans: PLANS, maxBytes: 8_000_000 },
];
for (const { name, plans, maxBytes } of LOADS) {
	test(`400 days of 4 providers polled each 5 minutes stay small: ${name}`, (t) => {
		const file = join(root, `load-${plans.length}.jsonl`);
		const random = randomFrom(2026);
		const meters = plans.map(([provider, key, days, perDay]): Meter =>
			({ provider, key, length: days * DAY, slides: provider === "antigravity", perDay: perDay * FACTOR, decimals: 1, used: 0, resetAt: T0 }));
		let raw = 0;
		let largestState = 0;
		for (let day = 0; day < DAYS; day++) {
			const batch = pollDay(meters, day, random);
			raw += batch.reduce((sum, row) => sum + JSON.stringify({ p: row.provider, k: row.key, t: row.t, u: row.usedPct, r: row.resetAt }).length + 1, 0);
			recordLimitReadings(file, batch, (T0 + (day + 1) * DAY) * 1000);
			largestState = Math.max(largestState, sizeOf(historyStateFile(file)));
		}
		const size = sizeOf(file);
		t.diagnostic(`${name}: ${raw} bytes uncompacted, ${size} stored (${(raw / size).toFixed(1)}x), ${Math.round((size * 365) / DAYS)} a year, state file at most ${largestState}`);
		assert.ok((size * 365) / DAYS < maxBytes * Math.max(1, FACTOR), `${size} bytes`);
		assert.ok(largestState < 8192);
	});
}
