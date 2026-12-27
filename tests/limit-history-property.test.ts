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
import { detectLimitResets, summarizeLimitHistory } from "../lib/limit-history-resets.ts";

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
	const totals = (rows: readonly LimitReading[]) => summarizeLimitHistory(rows, now * 1000).map(({ peakPct, since, until }) => ({ peakPct, since, until }));
	assert.deepEqual(totals(stored), totals(every), where + ": summary");
}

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
