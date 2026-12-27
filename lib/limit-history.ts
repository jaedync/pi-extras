/**
 * The readings of each limit window over time, on this machine. The shared
 * files of limit-share.ts hold only the newest reading of a provider, so an
 * early reset, or how fast a window filled, is gone at the next poll. This is
 * an append-only file with one short JSON line for each point worth keeping:
 *
 *   {"p":"anthropic","k":"seven_day","t":1800000000,"u":42,"r":1800604800,"s":"h"}
 *
 * p provider, k window, t sample time and r reset time in epoch seconds, u
 * percent used, s "h" for a reply header (absent for a poll).
 *
 * A window reads the same for most polls. Such a flat run keeps its first
 * reading, one reading each HEARTBEAT_S, and its last one. The last one so
 * far waits in a small state file beside the history (its "tail"), so most
 * polls add no bytes. When the reading changes, the tail goes into the history
 * before the new point: the step then has the exact times of the two readings
 * on each side of it. Once a day a compaction folds each flat run of that day
 * to its first and last reading and drops what is older than RETENTION_DAYS. Use
 * only rises until a reset, so two equal readings say all that the ones
 * between them did. The rules follow Tokenfold (app/limit_readings.py).
 *
 * All writes happen under a lock, the history before the state. The state
 * holds the size of the history that it belongs to: after a crash between the
 * two writes, or an edit by hand, the sizes differ and the state is built
 * again from the history. A state file that is lost costs the open tails only.
 */
import { randomBytes } from "node:crypto";
import {
	appendFileSync, closeSync, fstatSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync, writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { aheadOfClock } from "./clock-skew.ts";
import { withFileLock } from "./file-lock.ts";
import { writeTextAtomic } from "./json-file.ts";
import { timedSync } from "./sync-ops.ts";

/** The longest time without a stored row while a window keeps reading the same. */
export const HEARTBEAT_S = 600;
/** Reset times move by seconds between readings; a new cycle is hours away. */
export const ANCHOR_JITTER_S = 60;
export const RETENTION_DAYS = 400;
/** Older rows leave the file in blocks of this many days, and reads at once. */
const PRUNE_EACH_DAYS = 30;
const DAY_S = 86_400;
const COMPACT_EACH_S = DAY_S;
/** Between two daily compactions, one more runs when the file doubles, but not for a small file. */
const COMPACT_MIN_BYTES = 1_000_000;
/** How often a read starts again when a writer changed the file under it. */
const SETTLE_READS = 3;
/** Longer than any row: two names of 64 characters and four numbers. */
const FIRST_LINE_BYTES = 256;
/** The state file is written at each reading, so it stays within two disk blocks. */
const MAX_STATE_CHARS = 8_000;
/** A write takes under a millisecond and a daily compaction some tens; Pi's main thread waits no longer than this. */
const LOCK_WAIT_MS = 500;
/** Provider ids and window keys go into file names and logs elsewhere; anything else is no name. */
const NAME = /^[\w.:-]{1,64}$/;

export interface LimitReading {
	readonly provider: string;
	/** The window: "five_hour", "seven_day_fable", "weekly". */
	readonly key: string;
	/** When the provider measured it, in epoch seconds. */
	readonly t: number;
	readonly usedPct: number;
	/** When the window resets, in epoch seconds. */
	readonly resetAt?: number;
	/** From a reply's rate-limit headers; absent for a poll. */
	readonly source?: "headers";
}

/** One line of the history file. */
interface Row { readonly p: string; readonly k: string; readonly t: number; readonly u: number; readonly r?: number; readonly s?: "h" }

/** The open run of one window. */
interface Run {
	/** The newest row in the history. */
	readonly row: Row;
	/** A newer equal reading that is not in the history yet. */
	readonly tail?: Row;
	/** The exact sample time of the newest reading. Rows hold whole seconds, and two replies can come in one. */
	readonly last: number;
}

type Runs = ReadonlyMap<string, Run>;

interface State {
	/** The size of the history that these runs belong to. */
	readonly bytes: number;
	/** The time and the resulting size of the last compaction; size 0 when the start of the history may be anything. */
	readonly compactedAt: number;
	readonly compactedBytes: number;
	readonly runs: Runs;
}

const STATE_VERSION = 1;

/**
 * Where the history of an agent folder's limits is. The default folder's is in
 * the user's state folder. Another agent folder can hold another account, so
 * it keeps its own.
 */
export function limitHistoryFile(shareDir: string, env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
	if (env.PI_EXTRAS_LIMIT_HISTORY_FILE) return env.PI_EXTRAS_LIMIT_HISTORY_FILE;
	const agentDir = dirname(resolve(shareDir));
	if (agentDir !== join(home, ".pi", "agent")) return join(agentDir, "limit-history.jsonl");
	return join(env.XDG_STATE_HOME || join(home, ".local", "state"), "pi-extras", "limit-history.jsonl");
}

export const historyStateFile = (file: string): string => `${file.replace(/\.jsonl$/, "")}.state.json`;

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isSize = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const isName = (value: unknown): value is string => typeof value === "string" && NAME.test(value);
const missing = (error: unknown): boolean => error instanceof Error && "code" in error && error.code === "ENOENT";
const runId = (row: Row): string => `${row.p}|${row.k}`;
const lineOf = (row: Row): string => `${JSON.stringify(row)}\n`;

/** The row for a value read from disk, or undefined when it is none. */
function toRow(value: unknown): Row | undefined {
	if (!isObject(value)) return undefined;
	const { p, k, t, u, r, s } = value;
	if (!isName(p) || !isName(k) || !finite(t) || t <= 0 || !finite(u) || u < 0 || u > 100) return undefined;
	return { p, k, t, u, ...(finite(r) && r > 0 ? { r } : {}), ...(s === "h" ? { s } : {}) };
}

/** The row for a reading. Percents keep two decimals: 0.57 * 100 is 56.99999999999999. */
function rowOf(reading: LimitReading): Row | undefined {
	return toRow({
		p: reading.provider, k: reading.key, t: Math.floor(reading.t), u: Math.round(reading.usedPct * 100) / 100,
		r: reading.resetAt === undefined ? undefined : Math.round(reading.resetAt), s: reading.source === "headers" ? "h" : undefined,
	});
}

const readingOf = (row: Row): LimitReading => ({
	provider: row.p, key: row.k, t: row.t, usedPct: row.u, ...(row.r === undefined ? {} : { resetAt: row.r }), ...(row.s ? { source: "headers" as const } : {}),
});

/** An unused window has no fixed end: some providers move its reset time on with the clock until the first use. */
function sameReset(a: Row, b: Row): boolean {
	if (a.r === undefined || b.r === undefined) return a.r === b.r;
	if (Math.abs(a.r - b.r) <= ANCHOR_JITTER_S) return true;
	return a.u === 0 && b.u === 0 && Math.abs((a.r - a.t) - (b.r - b.t)) <= ANCHOR_JITTER_S;
}

const sameReading = (a: Row, b: Row): boolean => a.u === b.u && sameReset(a, b);

/** The run after one more reading, and the rows that the history gets for it. */
function advance(run: Run | undefined, row: Row, at: number, now: number): { run: Run; rows: readonly Row[] } | undefined {
	// A run stamped well ahead came from a clock that was wrong; it must not hold newer readings off. When the
	// clock is wrong now, and behind, its readings mix with those of the true time until it is set right.
	if (!run || aheadOfClock(run.last * 1000, now)) return { run: { row, last: at }, rows: [row] };
	if (at <= run.last) return undefined;
	if (!sameReading(run.row, row)) return { run: { row, last: at }, rows: run.tail ? [run.tail, row] : [row] };
	if (row.t - run.row.t >= HEARTBEAT_S) return { run: { row, last: at }, rows: [row] };
	return { run: { row: run.row, ...(row.t > run.row.t ? { tail: row } : {}), last: at }, rows: [] };
}

function parseLine(line: string): Row | undefined {
	try {
		return toRow(JSON.parse(line));
	} catch (error) {
		// A line cut short by a crash, or damaged, costs only itself.
		if (error instanceof SyntaxError) return undefined;
		throw error;
	}
}

/** The sample time of a line without parsing the rest, so that a read of the last week skips the older lines fast. */
function lineTime(line: string): number {
	const at = line.indexOf('"t":');
	return at < 0 ? Number.NaN : Number.parseFloat(line.slice(at + 4, at + 20));
}

/** The text of the history; "" when there is none yet. */
function readText(file: string): string {
	try {
		return readFileSync(file, "utf8");
	} catch (error) {
		if (missing(error)) return "";
		throw error;
	}
}

/** The text of a history that no compaction changed during the read, or the text of the last try; a compaction takes a few milliseconds, one time a day. */
function readSettled(file: string): string {
	const version = () => {
		const seen = statSync(file, { throwIfNoEntry: false });
		return seen ? `${seen.ino} ${seen.size} ${seen.mtimeMs}` : "";
	};
	let before = version();
	for (let left = SETTLE_READS; ; left--) {
		const text = readText(file);
		const after = version();
		if (after === before || left <= 1) return text;
		before = after;
	}
}

function rowsIn(text: string, since = 0): Row[] {
	return text.split("\n").flatMap((line) => {
		if (!line || lineTime(line) < since) return [];
		const row = parseLine(line);
		return row ? [row] : [];
	});
}

function toRun(value: unknown): Run | undefined {
	if (!isObject(value) || !finite(value.last)) return undefined;
	const row = toRow(value.row);
	const tail = toRow(value.tail);
	return row ? { row, ...(tail ? { tail } : {}), last: value.last } : undefined;
}

/** The state file, or undefined when it is missing, damaged or from another version. */
function readState(file: string): State | undefined {
	const text = readText(historyStateFile(file));
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch (error) {
		if (error instanceof SyntaxError) return undefined;
		throw error;
	}
	if (!isObject(value) || value.v !== STATE_VERSION || !isSize(value.bytes) || !finite(value.compactedAt) || !isSize(value.compactedBytes)
		|| value.compactedBytes > value.bytes || !Array.isArray(value.runs)) return undefined;
	const runs = value.runs.flatMap((each: unknown) => {
		const run = toRun(each);
		return run ? [[runId(run.row), run] as const] : [];
	});
	return { bytes: value.bytes, compactedAt: value.compactedAt, compactedBytes: value.compactedBytes, runs: new Map(runs) };
}

const stateText = (state: State): string => JSON.stringify({ v: STATE_VERSION, ...state, runs: [...state.runs.values()] });

/** Replaces a file through a rename, with no flush to the disk: a state file that a power cut damages is built again. */
function replaceFile(target: string, text: string): void {
	const temp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		writeFileSync(temp, text, { mode: 0o600 });
		renameSync(temp, target);
	} catch (error) {
		rmSync(temp, { force: true });
		throw error;
	}
}

/**
 * The state for a history that the state file does not belong to: each
 * window's newest row, and the old state's tails that are newer than it.
 */
function rebuild(text: string, bytes: number, old: State | undefined, now: number): { state: State; rows: readonly Row[] } {
	const newest = new Map<string, Run>();
	for (const row of rowsIn(text)) {
		const kept = newest.get(runId(row));
		if (!aheadOfClock(row.t * 1000, now) && (!kept || row.t >= kept.row.t)) newest.set(runId(row), { row, last: row.t });
	}
	const rows: Row[] = [];
	for (const [id, { tail, last }] of old?.runs ?? []) {
		const step = tail && !aheadOfClock(tail.t * 1000, now) ? advance(newest.get(id), tail, Math.max(tail.t, last), now) : undefined;
		if (!step) continue;
		newest.set(id, step.run);
		rows.push(...step.rows);
	}
	// The next compaction reads the whole history again. With no earlier one on record it runs at once, and takes damaged lines out.
	return { state: { bytes, compactedAt: old?.compactedAt ?? (bytes > 0 ? 0 : Math.floor(now / 1000)), compactedBytes: 0, runs: newest }, rows };
}

/**
 * Sorted rows without exact copies: a tail can also be in the history, and a
 * crash in a compaction leaves rows twice. Copies share their second, but
 * another row of that second can be between them. A percent that comes back
 * in one second looks the same, and shows again at the next reading.
 */
function distinct(rows: readonly Row[]): Row[] {
	const second = new Map<string, { t: number; seen: Set<string> }>();
	return rows.filter((row) => {
		const id = runId(row);
		const last = second.get(id);
		const point = `${row.u}|${row.r}`;
		if (last?.t !== row.t) second.set(id, { t: row.t, seen: new Set([point]) });
		else if (last.seen.has(point)) return false;
		else last.seen.add(point);
		return true;
	});
}

/** The first and last row of each flat run. */
function fold(rows: readonly Row[]): Row[] {
	const kept: Row[] = [];
	const open = new Map<string, { first: Row; last?: Row }>();
	for (const row of distinct(rows)) {
		const id = runId(row);
		const run = open.get(id);
		if (run && sameReading(run.first, row)) {
			if (row.t > run.first.t) run.last = row;
			continue;
		}
		if (run) kept.push(run.first, ...(run.last ? [run.last] : []));
		open.set(id, { first: row });
	}
	for (const run of open.values()) kept.push(run.first, ...(run.last ? [run.last] : []));
	return kept.sort(byTime);
}

const byTime = (a: Row, b: Row): number => a.t - b.t;

/**
 * The whole history, folded and pruned. The age counts from the newest reading
 * when that is older than the clock, so a clock that is far ahead for one
 * write prunes nothing. Rows ahead of the clock stay, because the clock may be
 * what is wrong. Returns the time before which nothing stays.
 */
function compactAll(file: string, now: number): number {
	const stored = readText(file);
	const rows = rowsIn(stored).sort(byTime);
	const cutoff = Math.min(now / 1000, rows.at(-1)?.t ?? 0) - RETENTION_DAYS * DAY_S;
	const text = fold(rows.filter((row) => row.t >= cutoff)).map(lineOf).join("");
	if (text !== stored) writeTextAtomic(file, text);
	return cutoff;
}

/**
 * Folds only the rows after the last compaction, in place. The folded rows go
 * over the start of the old ones, and then the rest is cut off: a crash
 * between the two leaves rows twice, which a read drops. The flush keeps that
 * order on the disk, so a power cut cannot leave a short file of old rows.
 */
function compactNew(fd: number, from: number): void {
	const added = Buffer.alloc(fstatSync(fd).size - from);
	readSync(fd, added, 0, added.length, from);
	const folded = Buffer.from(fold(rowsIn(added.toString("utf8")).sort(byTime)).map(lineOf).join(""));
	if (folded.length >= added.length || writeSync(fd, folded, 0, folded.length, from) !== folded.length) return;
	fsyncSync(fd);
	ftruncateSync(fd, from + folded.length);
}

/** The sample time of the first row: the oldest one after a compaction of the whole history. */
function firstTime(fd: number): number {
	const start = Buffer.alloc(FIRST_LINE_BYTES);
	return lineTime(start.toString("utf8", 0, readSync(fd, start, 0, start.length, 0)));
}

/** A rewrite of a history of a year can hold Pi's main thread for 0.3 s, so most days change only the end of the file. */
function compactInto(file: string, state: State, now: number): { state: State; cutoff: number } {
	const fd = openSync(file, "r+");
	let all = state.compactedBytes === 0;
	try {
		all ||= firstTime(fd) < now / 1000 - (RETENTION_DAYS + PRUNE_EACH_DAYS) * DAY_S;
		if (!all) compactNew(fd, state.compactedBytes);
	} finally {
		closeSync(fd);
	}
	const cutoff = all ? compactAll(file, now) : 0;
	const bytes = statSync(file).size;
	return { state: { ...state, bytes, compactedAt: Math.floor(now / 1000), compactedBytes: bytes }, cutoff };
}

function compactionDue(state: State, now: number): boolean {
	if (state.bytes === 0) return false;
	return Math.abs(now / 1000 - state.compactedAt) >= COMPACT_EACH_S || state.bytes > Math.max(COMPACT_MIN_BYTES, 2 * state.compactedBytes);
}

/**
 * Lets the oldest runs go until the state fits its file; the rows are their
 * tails, for the history. There is room for about 40 windows. With more, a
 * flat reading of a window that was let go adds a row again.
 */
function trimmed(state: State): { state: State; text: string; rows: readonly Row[] } {
	const runs = new Map(state.runs);
	const rows: Row[] = [];
	const oldest = [...runs].sort(([, a], [, b]) => a.last - b.last);
	let text = stateText(state);
	while (text.length > MAX_STATE_CHARS && runs.size > 1) {
		const next = oldest.shift();
		if (!next) break;
		runs.delete(next[0]);
		if (next[1].tail) rows.push(next[1].tail);
		text = stateText({ ...state, runs });
	}
	return { state: { ...state, runs }, text, rows };
}

/** The state that belongs to the history now, the rows it still owes the history, and whether a torn last line is open. */
function open(file: string, now: number): { state: State; rows: readonly Row[]; torn: boolean; rebuilt: boolean } {
	const state = readState(file);
	const bytes = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
	if (state && state.bytes === bytes) return { state, rows: [], torn: false, rebuilt: false };
	const text = readText(file);
	return { ...rebuild(text, bytes, state, now), torn: text !== "" && !text.endsWith("\n"), rebuilt: true };
}

/**
 * Adds rows, then saves the state that counts them: in this order, so a crash
 * between the two shows as a wrong size. What is older than the cutoff of a
 * compaction goes, so the tail of a retired window does not come back.
 */
function commit(file: string, state: State, rows: readonly Row[], torn: boolean, cutoff: number): void {
	const fitted = trimmed({ ...state, runs: new Map([...state.runs].filter(([, run]) => run.last >= cutoff)) });
	const all = [...rows, ...fitted.rows].filter((row) => row.t >= cutoff);
	const text = (torn ? "\n" : "") + all.map(lineOf).join("");
	if (text) appendFileSync(file, text, { mode: 0o600 });
	replaceFile(historyStateFile(file), fitted.rows.length || text ? stateText({ ...fitted.state, bytes: state.bytes + Buffer.byteLength(text) }) : fitted.text);
}

/**
 * Records readings, of one or more windows. One that is not newer than the
 * last of its window changes nothing, so several processes can record the same
 * reading. Returns the number of rows that the history got. Throws when the
 * files cannot be read or written.
 */
export function recordLimitReadings(file: string, readings: readonly LimitReading[], now = Date.now()): number {
	const valid = readings.flatMap((reading) => {
		const row = rowOf(reading);
		return row && !aheadOfClock(reading.t * 1000, now) ? [{ row, at: reading.t }] : [];
	}).sort((a, b) => a.at - b.at);
	if (valid.length === 0) return 0;
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	return withFileLock(file, () => {
		const opened = open(file, now);
		const runs = new Map(opened.state.runs);
		const rows = [...opened.rows];
		let changed = opened.rebuilt;
		for (const { row, at } of valid) {
			const step = advance(runs.get(runId(row)), row, at, now);
			if (!step) continue;
			changed = true;
			runs.set(runId(row), step.run);
			rows.push(...step.rows);
		}
		if (!changed) return 0;
		const due = compactionDue(opened.state, now);
		const base = due ? timedSync("limit history compaction", () => compactInto(file, opened.state, now)) : { state: opened.state, cutoff: 0 };
		commit(file, { ...base.state, runs }, rows, opened.torn && !due, base.cutoff);
		return rows.length;
	}, LOCK_WAIT_MS);
}

/** Folds and prunes the history now. recordLimitReadings does this once a day by itself. */
export function compactLimitHistory(file: string, now = Date.now()): void {
	if (!statSync(file, { throwIfNoEntry: false })) return;
	withFileLock(file, () => {
		// The history can go away while this waits for the lock.
		if (!statSync(file, { throwIfNoEntry: false })) return;
		const opened = open(file, now);
		const { state, cutoff } = timedSync("limit history compaction", () => compactInto(file, opened.state, now));
		commit(file, state, opened.rows, false, cutoff);
	}, LOCK_WAIT_MS);
}

export interface HistoryFilter {
	readonly provider?: string;
	readonly key?: string;
	/** Epoch seconds; at most RETENTION_DAYS back. */
	readonly since?: number;
	readonly now?: number;
}

/**
 * The stored readings, oldest first, with the newest one of each window. It
 * takes no lock: it reads the state before the history, so a tail that a
 * writer moves between the two shows once or twice, never not at all.
 */
export function readLimitHistory(file: string, filter: HistoryFilter = {}): LimitReading[] {
	const now = filter.now ?? Date.now();
	const since = Math.max(filter.since ?? 0, now / 1000 - RETENTION_DAYS * DAY_S);
	const tails = [...readState(file)?.runs.values() ?? []].flatMap((run) => run.tail ? [run.tail] : []);
	const rows = [...tails, ...rowsIn(readSettled(file), since)].filter((row) => row.t >= since && !aheadOfClock(row.t * 1000, now)
		&& (filter.provider === undefined || row.p === filter.provider) && (filter.key === undefined || row.k === filter.key)).sort(byTime);
	return distinct(rows).map(readingOf);
}
