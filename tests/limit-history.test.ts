import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs, { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	compactLimitHistory, historyStateFile, limitHistoryFile, readLimitHistory, recordLimitReadings, type LimitReading,
} from "../lib/limit-history.ts";
import { detectLimitResets, summarizeLimitHistory } from "../lib/limit-history-resets.ts";

const made: string[] = [];
function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	made.push(dir);
	return dir;
}
after(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

const T0 = 1_800_000_000;
const WEEK = 7 * 86_400;
const DAY = 86_400;
const history = () => join(tempDir("limit-history-"), "state", "limit-history.jsonl");
const reading = (t: number, usedPct: number, resetAt: number | undefined = T0 + WEEK, more: Partial<LimitReading> = {}): LimitReading =>
	({ provider: "anthropic", key: "seven_day", t, usedPct, ...(resetAt === undefined ? {} : { resetAt }), ...more });
const record = (file: string, ...readings: LimitReading[]): number =>
	readings.reduce((rows, each) => rows + recordLimitReadings(file, [each], each.t * 1000), 0);
const lines = (file: string): string[] => readFileSync(file, "utf8").split("\n").filter(Boolean);
const points = (file: string, now = T0 + WEEK): Array<[number, number]> => readLimitHistory(file, { now: now * 1000 }).map((each) => [each.t - T0, each.usedPct]);

test("a reading is one short line, in a folder and file that only the user can open", () => {
	const file = history();
	record(file, reading(T0, 12, T0 + 3600, { source: "headers" }));
	assert.deepEqual(lines(file), [`{"p":"anthropic","k":"seven_day","t":${T0},"u":12,"r":${T0 + 3600},"s":"h"}`]);
	assert.equal(statSync(file).mode & 0o777, 0o600);
	assert.equal(statSync(historyStateFile(file)).mode & 0o777, 0o600);
	assert.equal(statSync(dirname(file)).mode & 0o777, 0o700);
	assert.deepEqual(readLimitHistory(file, { now: T0 * 1000 }), [reading(T0, 12, T0 + 3600, { source: "headers" })]);
});

test("a flat run adds no bytes until the heartbeat, and a read still shows its newest reading", () => {
	const file = history();
	record(file, reading(T0, 40));
	const size = statSync(file).size;
	assert.equal(record(file, reading(T0 + 60, 40), reading(T0 + 120, 40), reading(T0 + 599, 40)), 0);
	assert.equal(statSync(file).size, size);
	assert.deepEqual(points(file), [[0, 40], [599, 40]]);
	assert.equal(record(file, reading(T0 + 600, 40)), 1);
	assert.deepEqual(points(file), [[0, 40], [600, 40]]);
});

test("a change first writes the end of the flat run, so the step keeps its exact bounds", () => {
	const file = history();
	record(file, reading(T0, 40), reading(T0 + 60, 40), reading(T0 + 120, 40), reading(T0 + 180, 41));
	assert.equal(lines(file).length, 3);
	assert.deepEqual(points(file), [[0, 40], [120, 40], [180, 41]]);
});

test("reset times that differ by a minute are one run; a later one is a new run", () => {
	const file = history();
	record(file, reading(T0, 40, T0 + 7200), reading(T0 + 60, 40, T0 + 7260), reading(T0 + 120, 40, T0 + 7140));
	assert.equal(lines(file).length, 1);
	record(file, reading(T0 + 180, 40, T0 + 7261));
	assert.equal(lines(file).length, 3);
});

test("an unused window whose reset time moves with the clock is one flat run", () => {
	const file = history();
	const sliding = Array.from({ length: 10 }, (_, i) => reading(T0 + i * 300, 0, T0 + i * 300 + 18_000));
	record(file, ...sliding);
	assert.equal(lines(file).length, 5, "one row for each 10 minutes, not one for each reading");
	assert.deepEqual(detectLimitResets(readLimitHistory(file, { now: (T0 + DAY) * 1000 })), []);
});

test("each window of each provider has its own run", () => {
	const file = history();
	const both = (t: number, a: number, b: number) => recordLimitReadings(file, [reading(t, a), reading(t, b, T0 + WEEK, { provider: "openai-codex" })], t * 1000);
	both(T0, 10, 20);
	both(T0 + 60, 10, 21);
	assert.deepEqual(readLimitHistory(file, { provider: "anthropic", now: (T0 + 60) * 1000 }).map((each) => each.usedPct), [10, 10]);
	assert.deepEqual(readLimitHistory(file, { provider: "openai-codex", key: "seven_day", now: (T0 + 60) * 1000 }).map((each) => each.usedPct), [20, 21]);
	assert.deepEqual(readLimitHistory(file, { key: "five_hour", now: (T0 + 60) * 1000 }), []);
	assert.deepEqual(readLimitHistory(file, { since: T0 + 30, now: (T0 + 60) * 1000 }).map((each) => each.t), [T0 + 60, T0 + 60]);
});

test("a reading that is not newer than the last one changes nothing", () => {
	const file = history();
	record(file, reading(T0, 40), reading(T0 + 60, 41));
	assert.equal(recordLimitReadings(file, [reading(T0 + 60, 41), reading(T0 + 30, 5)], (T0 + 60) * 1000), 0);
	assert.deepEqual(points(file), [[0, 40], [60, 41]]);
});

test("a reading that is no percent, has no usable name or comes from a clock that ran ahead is refused", () => {
	const file = history();
	const bad = [
		reading(T0, Number.NaN), reading(T0, -1), reading(T0, 101), reading(Number.NaN, 5), reading(Number.POSITIVE_INFINITY, 5), reading(0, 5),
		reading(T0 + 301, 5), reading(T0, 5, undefined, { provider: "" }), reading(T0, 5, undefined, { key: "a\nb" }), reading(T0, 5, undefined, { key: "k".repeat(65) }),
	];
	assert.equal(recordLimitReadings(file, bad, T0 * 1000), 0);
	assert.equal(existsSync(file), false);
	assert.equal(recordLimitReadings(file, [reading(T0 + 299, 5), reading(T0, 5, Number.NaN, { key: "x" })], T0 * 1000), 2);
	assert.equal(readLimitHistory(file, { key: "x", now: T0 * 1000 })[0]?.resetAt, undefined);
});

test("readings of a clock that ran a year ahead stay out of reads and do not hold later ones off", () => {
	const file = history();
	const ahead = T0 + 365 * DAY;
	record(file, reading(T0, 40), reading(ahead, 90), reading(ahead + 60, 90));
	record(file, reading(T0 + 120, 41), reading(T0 + 180, 41), reading(T0 + 240, 42));
	assert.deepEqual(points(file, T0 + 300), [[0, 40], [120, 41], [180, 41], [240, 42]]);
});

test("a deleted or damaged state file is built again from the history", () => {
	for (const damage of [(state: string) => rmSync(state), (state: string) => writeFileSync(state, "{torn"), (state: string) => writeFileSync(state, "[]"), (state: string) => writeFileSync(state, "")]) {
		const file = history();
		record(file, reading(T0, 40), reading(T0 + 60, 41));
		damage(historyStateFile(file));
		assert.deepEqual(points(file), [[0, 40], [60, 41]]);
		assert.equal(record(file, reading(T0 + 120, 41)), 0, "the run goes on from the last stored reading");
		assert.equal(record(file, reading(T0 + 180, 42)), 2);
		assert.deepEqual(points(file), [[0, 40], [60, 41], [120, 41], [180, 42]]);
	}
});

test("a torn last line and lines that are no reading cost only themselves", () => {
	const file = history();
	record(file, reading(T0, 40), reading(T0 + 60, 41));
	appendFileSync(file, `not json\n[1]\nnull\n{"p":"anthropic","k":"seven_day","t":"soon","u":4}\n{"p":"anthropic","k":"seven_day","t":${T0 + 90},"u":400}\n{"p":"anthr`);
	assert.deepEqual(points(file), [[0, 40], [60, 41]]);
	record(file, reading(T0 + 120, 42));
	assert.deepEqual(points(file), [[0, 40], [60, 41], [120, 42]]);
	compactLimitHistory(file, (T0 + 120) * 1000);
	assert.equal(lines(file).length, 3);
	assert.deepEqual(points(file), [[0, 40], [60, 41], [120, 42]]);
});

test("a reading that adds no row still closes a torn line, so the next row keeps its own line", () => {
	const file = history();
	record(file, reading(T0, 40), reading(T0 + 60, 41));
	appendFileSync(file, '{"p":"anthr');
	assert.equal(record(file, reading(T0 + 120, 41)), 0);
	record(file, reading(T0 + 180, 42));
	assert.deepEqual(points(file), [[0, 40], [60, 41], [120, 41], [180, 42]]);
	// The last newline alone is gone: the row before it is whole.
	const whole = readFileSync(file, "utf8");
	writeFileSync(file, whole.slice(0, -1));
	record(file, reading(T0 + 240, 42), reading(T0 + 300, 43));
	assert.deepEqual(points(file), [[0, 40], [60, 41], [120, 41], [180, 42], [240, 42], [300, 43]]);
});

test("a state file with sizes that cannot be is built again", () => {
	for (const compactedBytes of [1e9, -5, 1.5]) {
		const file = history();
		record(file, reading(T0, 40), reading(T0 + 60, 41));
		const state = historyStateFile(file);
		writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, "utf8")), compactedBytes }));
		for (let day = 1; day <= 3; day++) record(file, reading(T0 + day * DAY, 41 + day));
		assert.equal(points(file).length, 5);
	}
});

test("rows that a crash left twice count once, also two steps in one second", () => {
	const file = history();
	record(file, reading(T0, 60), reading(T0 + 60.1, 62), reading(T0 + 60.5, 0), reading(T0 + 120, 3));
	const once = points(file);
	// A crash between the two writes of a daily compaction leaves the end of the old rows behind the folded ones.
	appendFileSync(file, lines(file).slice(1).map((line) => `${line}\n`).join(""));
	assert.deepEqual(points(file), once);
	compactLimitHistory(file, (T0 + 180) * 1000);
	assert.deepEqual(points(file), once);
	assert.equal(lines(file).length, once.length);
});

test("the end of a flat run survives a deleted history file", () => {
	const file = history();
	record(file, reading(T0, 40), reading(T0 + 60, 40));
	rmSync(file);
	record(file, reading(T0 + 120, 41));
	assert.deepEqual(points(file), [[60, 40], [120, 41]]);
});

test("a crash between the history write and the state write loses and invents nothing", () => {
	const file = history();
	record(file, reading(T0, 40), reading(T0 + 60, 40));
	const before = readFileSync(historyStateFile(file));
	record(file, reading(T0 + 120, 41));
	writeFileSync(historyStateFile(file), before);
	assert.deepEqual(points(file), [[0, 40], [60, 40], [120, 41]]);
	record(file, reading(T0 + 180, 41), reading(T0 + 240, 42));
	assert.deepEqual(points(file), [[0, 40], [60, 40], [120, 41], [180, 41], [240, 42]]);
});

test("a compaction drops readings older than 400 days and folds each flat run to its first and last row", () => {
	const file = history();
	const old = T0 - 431 * DAY;
	record(file, reading(old, 7, old + WEEK));
	record(file, ...Array.from({ length: 20 }, (_, i) => reading(T0 + i * 600, 40)), reading(T0 + 12_060, 41));
	// The daily compaction runs by itself, before the first row that is written after 24 hours.
	record(file, reading(T0 + DAY + 1, 42));
	assert.deepEqual(points(file), [[0, 40], [19 * 600, 40], [12_060, 41], [DAY + 1, 42]]);
	assert.equal(lines(file).length, 4);
	assert.deepEqual(readdirSync(dirname(file)).sort(), ["limit-history.jsonl", "limit-history.state.json"]);
	assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("a history that is deleted while a compaction waits for its lock is no error", (t) => {
	const file = history();
	record(file, reading(T0, 40), reading(T0 + 60, 41), reading(T0 + 120, 41));
	const { linkSync } = fs;
	const taken = t.mock.method(fs, "linkSync", (from: string, to: string) => { rmSync(file, { force: true }); linkSync(from, to); });
	syncBuiltinESMExports();
	try {
		compactLimitHistory(file, (T0 + 180) * 1000);
	} finally {
		taken.mock.restore();
		syncBuiltinESMExports();
	}
	assert.equal(taken.mock.callCount(), 1);
	record(file, reading(T0 + 240, 42));
	assert.deepEqual(points(file), [[120, 41], [240, 42]]);
});

test("a window with no reading for longer than 400 days leaves the state and does not come back", () => {
	const file = history();
	const retired = (t: number) => reading(t, 7, t + WEEK, { key: "retired" });
	record(file, retired(T0), retired(T0 + 60));
	for (let day = 0; day <= 432; day += 8) record(file, reading(T0 + day * DAY + 120, day % 90, T0 + day * DAY + WEEK));
	assert.doesNotMatch(readFileSync(historyStateFile(file), "utf8"), /retired/);
	// A history that changed by hand makes the state be built again, with the tails that it had.
	appendFileSync(file, "\n");
	record(file, reading(T0 + 433 * DAY, 1, T0 + 440 * DAY));
	assert.doesNotMatch(readFileSync(file, "utf8"), /retired/);
});

test("each later day changes only the end of the file, and old rows leave it once a month", () => {
	const file = history();
	const day = (n: number) => record(file, ...Array.from({ length: 5 }, (_, i) => reading(T0 + n * DAY + i * 600, n % 90, T0 + n * DAY + WEEK)));
	const days = (now: number) => readLimitHistory(file, { now: (T0 + now * DAY) * 1000 }).map((each) => (each.t - T0) / DAY);
	const oldestStored = () => (Number(JSON.parse(lines(file)[0] ?? "{}").t) - T0) / DAY;
	for (let n = 0; n < 3; n++) day(n);
	const { ino } = statSync(file);
	for (let n = 3; n <= 425; n++) day(n);
	assert.equal(statSync(file).ino, ino, "no rewrite of the whole file");
	assert.equal(lines(file).length, 425 * 2 + 5, "2 rows for each finished day");
	assert.equal(oldestStored(), 0);
	assert.ok(Math.min(...days(425.1)) >= 25, "a read keeps to 400 days");
	for (let n = 426; n <= 435; n++) day(n);
	assert.ok(oldestStored() > 25);
	assert.deepEqual(new Set(days(435.1).map(Math.floor)).size, 400);
});

test("a clock that is wrong for one write does not prune the history", () => {
	const file = history();
	record(file, reading(T0, 40), reading(T0 + 60, 41));
	record(file, reading(T0 + 800 * DAY, 3, T0 + 801 * DAY));
	assert.deepEqual(points(file, T0 + 120), [[0, 40], [60, 41]]);
	compactLimitHistory(file, 1000);
	assert.deepEqual(points(file, T0 + 120), [[0, 40], [60, 41]]);
});

test("the state file stays under 8 KB, and a window it lets go keeps its last reading", () => {
	const file = history();
	const wide = (i: number, t: number) => reading(t, 5, T0 + WEEK, { provider: `provider-with-a-long-name-${i}`, key: `window-with-a-long-name-${i}` });
	for (let i = 0; i < 120; i++) recordLimitReadings(file, [wide(i, T0 + i), wide(i, T0 + i + 0.5), wide(i, T0 + i + 2)], (T0 + i + 2) * 1000);
	assert.ok(statSync(historyStateFile(file)).size < 8192);
	const all = readLimitHistory(file, { now: (T0 + 200) * 1000 });
	for (let i = 0; i < 120; i++) assert.deepEqual(all.filter((each) => each.key.endsWith(`-${i}`)).map((each) => each.t - T0), [i, i + 2]);
});

test("a history file that cannot be read is an error, not an empty history to write over", () => {
	const file = history();
	mkdirSync(file, { recursive: true });
	assert.throws(() => record(file, reading(T0, 1)));
	assert.throws(() => readLimitHistory(file));
	assert.deepEqual(readLimitHistory(join(tempDir("limit-history-none-"), "none.jsonl")), []);
});

test("the default agent folder keeps its history in the state folder; another agent folder keeps its own", () => {
	assert.equal(limitHistoryFile("/h/.pi/agent/status-plus-limits", {}, "/h"), "/h/.local/state/pi-extras/limit-history.jsonl");
	assert.equal(limitHistoryFile("/h/.pi/agent/status-plus-limits", { XDG_STATE_HOME: "/state" }, "/h"), "/state/pi-extras/limit-history.jsonl");
	assert.equal(limitHistoryFile("/work/agent/status-plus-limits", {}, "/h"), "/work/agent/limit-history.jsonl");
	assert.equal(limitHistoryFile("/work/agent/status-plus-limits", { PI_EXTRAS_LIMIT_HISTORY_FILE: "/x/y.jsonl" }, "/h"), "/x/y.jsonl");
});

test("processes that write at the same time lose no window's readings", async () => {
	const file = history();
	const WRITERS = 6, STEPS = 40;
	const script = `
		import { recordLimitReadings } from ${JSON.stringify(new URL("../lib/limit-history.ts", import.meta.url).href)};
		const [file, id] = process.argv.slice(1);
		for (let i = 0; i < ${STEPS}; i++) {
			const t = ${T0} + i * 60;
			const row = { t, resetAt: ${T0 + WEEK} };
			const both = [{ ...row, provider: "p" + id, key: "own", usedPct: Math.floor(i / 3) }, { ...row, provider: "all", key: "shared", usedPct: Math.floor(i / 3) }];
			// Writers with no pause between writes can hold one of them off for longer than it waits.
			for (let saved = false; !saved;) {
				try { recordLimitReadings(file, both, t * 1000); saved = true; } catch (error) { if (!String(error).includes("Try again")) throw error; }
			}
		}
	`;
	const exits = await Promise.all(Array.from({ length: WRITERS }, (_, id) => new Promise<string>((resolve) => {
		const child = spawn(process.execPath, ["--input-type=module", "-e", script, file, String(id)], { stdio: ["ignore", "ignore", "pipe"] });
		let problem = "";
		child.stderr.on("data", (chunk: Buffer) => { problem += chunk.toString(); });
		child.on("close", (code) => resolve(`${code} ${problem}`));
	})));
	assert.deepEqual(exits, Array.from({ length: WRITERS }, () => "0 "));
	const at = { now: (T0 + DAY) * 1000 };
	const own = readLimitHistory(file, { provider: "p0", ...at });
	assert.deepEqual([own[0]?.t, own.at(-1)?.t], [T0, T0 + (STEPS - 1) * 60]);
	for (let id = 1; id < WRITERS; id++) assert.deepEqual(readLimitHistory(file, { provider: `p${id}`, ...at }).map(({ t, usedPct }) => [t, usedPct]), own.map(({ t, usedPct }) => [t, usedPct]));
	const shared = readLimitHistory(file, { provider: "all", ...at });
	assert.equal(new Set(shared.map((each) => each.t)).size, shared.length, "one row for each sample, whoever wrote it");
	assert.deepEqual(shared.at(-1)?.usedPct, own.at(-1)?.usedPct);
	assert.deepEqual(readdirSync(dirname(file)).sort(), ["limit-history.jsonl", "limit-history.state.json"]);
});

// ---- resets, by the rules of Tokenfold's detect_resets and persistent_resets ----

const resets = (...rows: LimitReading[]) => detectLimitResets(rows).map((each) => [each.at - T0, each.usedBefore, each.usedAfter, each.early]);

test("a fall of 10 points, a wipe to 0 or a reset time that jumps ahead is a reset; a small dip is not", () => {
	assert.deepEqual(resets(reading(T0, 62), reading(T0 + 60, 52)), [[60, 62, 52, true]]);
	assert.deepEqual(resets(reading(T0, 62), reading(T0 + 60, 52.5)), []);
	assert.deepEqual(resets(reading(T0, 9), reading(T0 + 60, 0)), [[60, 9, 0, true]]);
	assert.deepEqual(resets(reading(T0, 30), reading(T0 + 60, 25, T0 + WEEK + 1201)), [[60, 30, 25, true]]);
	assert.deepEqual(resets(reading(T0, 30), reading(T0 + 60, 25, T0 + WEEK + 1200)), []);
});

test("a window that reset on time is no early reset, and one that had already ended is no reset at all", () => {
	assert.deepEqual(resets(reading(T0, 62, T0 + 30), reading(T0 + 60, 0, T0 + 18_000)), [[60, 62, 0, false]]);
	assert.deepEqual(resets(reading(T0, 62, T0 - 5), reading(T0 + 60, 0, T0 + 18_000)), []);
	assert.deepEqual(resets({ provider: "anthropic", key: "seven_day", t: T0, usedPct: 62 }, reading(T0 + 60, 0)), []);
});

test("a window at 0% has nothing to reset", () => {
	assert.deepEqual(resets(reading(T0, 0, T0 + 18_000), reading(T0 + 7200, 0, T0 + 25_200)), []);
	assert.deepEqual(resets(reading(T0, 0, T0 + 18_000), reading(T0 + 7200, 4, T0 + 25_200)), []);
});

test("a low reading that the next one takes back was an old reading, not a reset", () => {
	assert.deepEqual(resets(reading(T0, 60), reading(T0 + 60, 20), reading(T0 + 120, 48)), []);
	assert.deepEqual(resets(reading(T0, 60), reading(T0 + 60, 20), reading(T0 + 120, 47)), [[60, 60, 20, true]]);
	assert.deepEqual(resets(reading(T0, 60), reading(T0 + 60, 20)), [[60, 60, 20, true]]);
});

test("readings of several windows do not mix", () => {
	assert.deepEqual(resets(reading(T0, 60), reading(T0 + 1, 5, T0 + WEEK, { key: "five_hour" }), reading(T0 + 60, 61), reading(T0 + 61, 6, T0 + WEEK, { key: "five_hour" })), []);
});

test("the summary gives each window its peak, its use in the last day and its early resets", () => {
	const now = T0 + 2 * DAY;
	const rows = [
		reading(T0, 10), reading(T0 + DAY - 60, 30), reading(T0 + DAY + 60, 34), reading(T0 + DAY + 120, 20), reading(T0 + DAY + 180, 34),
		reading(T0 + DAY + 240, 0, T0 + 9 * DAY), reading(T0 + DAY + 300, 3, T0 + 9 * DAY),
	];
	const [window, ...rest] = summarizeLimitHistory(rows, now * 1000);
	assert.deepEqual(rest, []);
	assert.equal(window?.since, T0);
	assert.equal(window?.until, T0 + DAY + 300);
	assert.equal(window?.peakPct, 34);
	assert.equal(window?.lastDayPct, 7, "4 points before the reset and 3 after it; the old reading of 20% counts for nothing");
	assert.deepEqual(window?.earlyResets.map((each) => [each.usedBefore, each.usedAfter]), [[34, 0]]);
});
