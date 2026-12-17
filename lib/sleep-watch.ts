/**
 * sleep-watch: the `sleep` processes a running command has started, seen
 * from the outside, so its row can show how far a wait has got even when the
 * text can't say (`sleep $s`, a loop's passes).
 *
 * A command is found by what its processes share. A foreground bash call's
 * shell gets `PI_EXTRAS_RUN` in its environment, which every process under it
 * inherits; Linux shows a process's environment in /proc, macOS does not, so
 * there foreground calls go unwatched. A background job leads its own process
 * group, which both systems show.
 *
 * Scans run at 1 Hz while a watched command has an active sleep (or right
 * after a new watch starts) and back off to every 2.5 s when idle, stopping
 * completely once nothing is watched. Each scan checks a 16-byte reused buffer
 * for `sleep\n`, skips foreign-UID PIDs via a bounded TTL cache on real /proc,
 * and reads stat/cmdline/environ only for matching sleeps.
 */

import { execFile } from "node:child_process";
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import type { LiveSleeps, SeenSleep } from "./sleep-progress.ts";

export const RUN_VARIABLE = "PI_EXTRAS_RUN";

export interface SleepProcess {
	readonly pid: number;
	readonly pgid: number;
	/** When the process started, ms since the epoch. */
	readonly startedAt: number;
	readonly ms: number;
	/** Its `PI_EXTRAS_RUN`, where the system shows it. */
	readonly run?: string;
}

/** Whose sleeps: a foreground call's run, or a background job's process group. */
export type SleepOwner = { readonly run: string } | { readonly pgid: number };

const ACTIVE_SCAN_MS = 1_000;
const IDLE_SCAN_MS = 2_500;
/** A watch nobody holds stops this long after anyone last asked about it. */
const IDLE_MS = 10_000;
const UID_CACHE_TTL_MS = 30_000;
const UID_CACHE_MAX = 4_096;
const IGNORABLE_PROC_ERRORS = new Set(["ENOENT", "ESRCH", "EACCES", "EPERM", "ENOTDIR", "EISDIR", "EINVAL", "EIO"]);
const FIRST_KEPT = 8;
const RECENT_KEPT = 32;
/** Linux reports start times in clock ticks of 1/100 s (USER_HZ) on every architecture Node runs on. */
const TICKS_PER_SECOND = 100;
const UNIT_MS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };
const SLEEP_ARG = /^(\d+(?:\.\d+)?)([smhd]?)$/;

/** A sleep's length from its argv, as GNU sleep adds its arguments; none for `infinity` or anything else. */
export function sleepArgsMs(argv: readonly string[]): number | undefined {
	if (argv[0]?.split("/").at(-1) !== "sleep" || argv.length < 2) return undefined;
	let total = 0;
	for (const arg of argv.slice(1)) {
		const match = SLEEP_ARG.exec(arg);
		if (!match) return undefined;
		total += Number.parseFloat(match[1]!) * (UNIT_MS[match[2] || "s"] ?? 1_000);
	}
	return total > 0 ? Math.round(total) : undefined;
}

/** ps's elapsed time, `[[dd-]hh:]mm:ss`, in ms. */
export function parseEtime(text: string): number | undefined {
	const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d{2})$/.exec(text.trim());
	if (!match) return undefined;
	const [days, hours, minutes, seconds] = match.slice(1).map((part) => Number(part ?? 0));
	return (((days! * 24 + hours!) * 60 + minutes!) * 60 + seconds!) * 1_000;
}

/**
 * One buffer for every /proc read. Node reads a file of unknown size, as /proc
 * files are, into a new buffer each time: a scan of 500 processes every half
 * second left 9 MB of array buffers, enough to force a full collection of
 * Pi's heap on each scan.
 */
const SCRATCH = Buffer.allocUnsafe(64 * 1024);

const readText = (path: string): string | undefined => {
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		let length = 0;
		for (;;) {
			const read = readSync(fd, SCRATCH, length, SCRATCH.length - length, null);
			if (read === 0) return SCRATCH.toString("latin1", 0, length);
			length += read;
			// A file larger than the buffer (a long environment) is read whole the usual way.
			if (length === SCRATCH.length) return readFileSync(path, "latin1");
		}
	} catch {
		// Gone since the listing, or another user's: neither is ours to watch.
		return undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
};

/** Reused 16-byte buffer for /proc/<pid>/comm reads (TASK_COMM_LEN = 16). */
const COMM_SCRATCH = Buffer.allocUnsafe(16);

function isIgnorableProcError(error: unknown): boolean {
	if (typeof error !== "object" || error === null || !("code" in error)) return false;
	return typeof error.code === "string" && IGNORABLE_PROC_ERRORS.has(error.code);
}

function isPidName(name: string): boolean {
	if (name.length === 0) return false;
	for (let i = 0; i < name.length; i++) {
		const code = name.charCodeAt(i);
		if (code < 48 || code > 57) return false;
	}
	return true;
}

function isSleepComm(path: string): boolean {
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const read = readSync(fd, COMM_SCRATCH, 0, COMM_SCRATCH.length, 0);
		return (
			read === 6 &&
			COMM_SCRATCH[0] === 115 &&
			COMM_SCRATCH[1] === 108 &&
			COMM_SCRATCH[2] === 101 &&
			COMM_SCRATCH[3] === 101 &&
			COMM_SCRATCH[4] === 112 &&
			COMM_SCRATCH[5] === 10
		);
	} catch (error) {
		if (!isIgnorableProcError(error)) throw error;
		return false;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/**
 * Bounded TTL cache for /proc/<pid> UID checks (real /proc only).
 * Positive values hold expiresAt for foreign-UID PIDs (skipped with 0 syscalls).
 * Negative values hold -expiresAt for own-UID PIDs (comm still checked; statSync skipped).
 */
const pidUidCache = new Map<string, number>();

/**
 * Cache of parsed /proc/<pid> metadata for live `sleep` processes (real /proc only).
 * Pruned on every scan to keep only PIDs still running as `sleep`, since a sleep's
 * cmdline, start time, pgid and PI_EXTRAS_RUN do not change while it runs.
 */
const sleepInfoCache = new Map<string, { readonly sleep: SleepProcess; readonly ctimeMs: number }>();

function rememberPidUid(name: string, foreign: boolean, now: number): void {
	if (!pidUidCache.has(name) && pidUidCache.size >= UID_CACHE_MAX) {
		for (const [key, value] of pidUidCache) {
			const expiresAt = value < 0 ? -value : value;
			if (expiresAt <= now) pidUidCache.delete(key);
		}
		if (pidUidCache.size >= UID_CACHE_MAX) {
			for (const oldest of pidUidCache.keys()) {
				pidUidCache.delete(oldest);
				break;
			}
		}
	}
	const expiresAt = now + UID_CACHE_TTL_MS;
	pidUidCache.set(name, foreign ? expiresAt : -expiresAt);
}

let realBootMs: number | undefined;

function bootMs(proc: string): number | undefined {
	if (proc === "/proc" && realBootMs !== undefined) return realBootMs;
	const btime = /^btime (\d+)$/m.exec(readText(`${proc}/stat`) ?? "");
	const ms = btime ? Number(btime[1]) * 1_000 : undefined;
	if (proc === "/proc" && ms !== undefined) realBootMs = ms;
	return ms;
}

function linuxSleep(proc: string, pid: number, boot: number): SleepProcess | undefined {
	const ms = sleepArgsMs((readText(`${proc}/${pid}/cmdline`) ?? "").split("\0").filter(Boolean));
	const stat = readText(`${proc}/${pid}/stat`);
	if (ms === undefined || !stat) return undefined;
	// The fields after the command name, which may itself hold spaces or brackets.
	const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	const pgid = Number(fields[2]);
	const ticks = Number(fields[19]);
	if (!Number.isFinite(pgid) || !Number.isFinite(ticks)) return undefined;
	const run = (readText(`${proc}/${pid}/environ`) ?? "").split("\0").find((entry) => entry.startsWith(`${RUN_VARIABLE}=`))?.slice(RUN_VARIABLE.length + 1);
	return { pid, pgid, startedAt: boot + (ticks / TICKS_PER_SECOND) * 1_000, ms, ...(run ? { run } : {}) };
}

/** The sleeps running now, from /proc. */
export function linuxSleeps(proc = "/proc"): SleepProcess[] {
	let names: string[];
	try {
		names = readdirSync(proc);
	} catch (error) {
		if (!isIgnorableProcError(error)) throw error;
		return [];
	}
	const myUid = proc === "/proc" && typeof process.getuid === "function" ? process.getuid() : undefined;
	const now = myUid !== undefined ? Date.now() : 0;
	const found: SleepProcess[] = [];
	let seenSleeps: Set<string> | undefined;
	const livePids = myUid !== undefined && pidUidCache.size > 0 ? new Set<string>() : undefined;
	let boot: number | undefined;
	let bootLoaded = false;

	for (let i = 0; i < names.length; i++) {
		const name = names[i];
		if (name === undefined || !isPidName(name)) continue;
		livePids?.add(name);

		let uidChecked = false;
		if (myUid !== undefined) {
			const cached = pidUidCache.get(name);
			if (cached !== undefined) {
				if (cached > 0) {
					if (cached > now) continue;
					pidUidCache.delete(name);
				} else if (-cached > now) {
					uidChecked = true;
				} else {
					pidUidCache.delete(name);
				}
			}
		}

		if (!isSleepComm(`${proc}/${name}/comm`)) {
			if (myUid !== undefined && !uidChecked) {
				try {
					const { uid } = statSync(`${proc}/${name}`);
					rememberPidUid(name, uid !== myUid, now);
				} catch (error) {
					if (!isIgnorableProcError(error)) throw error;
				}
			}
			continue;
		}

		let sleepCtimeMs: number | undefined;
		if (myUid !== undefined) {
			seenSleeps ??= new Set();
			seenSleeps.add(name);
			try {
				sleepCtimeMs = statSync(`${proc}/${name}`).ctimeMs;
			} catch (error) {
				if (!isIgnorableProcError(error)) throw error;
				continue;
			}
			const cachedSleep = sleepInfoCache.get(name);
			if (cachedSleep !== undefined && cachedSleep.ctimeMs === sleepCtimeMs && now <= cachedSleep.sleep.startedAt + cachedSleep.sleep.ms + 5_000) {
				found.push(cachedSleep.sleep);
				continue;
			}
		}

		if (!bootLoaded) {
			boot = bootMs(proc);
			bootLoaded = true;
		}
		if (boot === undefined) return [];
		const sleep = linuxSleep(proc, Number(name), boot);
		if (sleep) {
			if (myUid !== undefined && sleepCtimeMs !== undefined) {
				if (sleepInfoCache.size >= UID_CACHE_MAX) sleepInfoCache.clear();
				sleepInfoCache.set(name, { sleep, ctimeMs: sleepCtimeMs });
			}
			found.push(sleep);
		}
	}

	if (livePids !== undefined) {
		for (const key of pidUidCache.keys()) {
			if (!livePids.has(key)) pidUidCache.delete(key);
		}
	}
	if (myUid !== undefined && sleepInfoCache.size > 0) {
		if (seenSleeps === undefined) {
			sleepInfoCache.clear();
		} else {
			for (const key of sleepInfoCache.keys()) {
				if (!seenSleeps.has(key)) sleepInfoCache.delete(key);
			}
		}
	}
	return found;
}

/** The sleeps running now, from ps; macOS shows no other process's environment, so no run. */
export function macSleeps(now = Date.now()): Promise<SleepProcess[]> {
	return new Promise((resolve) => {
		execFile("ps", ["-A", "-ww", "-o", "pid=,pgid=,etime=,command="], { timeout: 2_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
			if (error) return resolve([]);
			const found: SleepProcess[] = [];
			for (const line of stdout.split("\n")) {
				const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
				const elapsed = match ? parseEtime(match[3]!) : undefined;
				const ms = match ? sleepArgsMs(match[4]!.trim().split(/\s+/)) : undefined;
				if (match && elapsed !== undefined && ms !== undefined) found.push({ pid: Number(match[1]), pgid: Number(match[2]), startedAt: now - elapsed, ms });
			}
			resolve(found);
		});
	});
}

interface Timers {
	setInterval(fn: () => void, ms: number): unknown;
	clearInterval(handle: unknown): void;
}

interface Watched {
	refs: number;
	askedAt: number;
	count: number;
	/** The sleeps running at the last scan, so each is counted once. */
	seen: ReadonlySet<string>;
	first: SeenSleep[];
	recent: SeenSleep[];
	running?: SeenSleep;
}

const keyOf = (owner: SleepOwner) => ("run" in owner ? `run:${owner.run}` : `pgid:${owner.pgid}`);
const owns = (key: string, sleep: SleepProcess) => key === `pgid:${sleep.pgid}` || (sleep.run !== undefined && key === `run:${sleep.run}`);

export interface SleepWatchOptions {
	list: () => SleepProcess[] | Promise<SleepProcess[]>;
	now?: () => number;
	timers?: Timers;
	seesRuns?: boolean;
	scanMs?: number;
	activeScanMs?: number;
	idleScanMs?: number;
}

export class SleepWatch {
	private readonly list: () => SleepProcess[] | Promise<SleepProcess[]>;
	private readonly now: () => number;
	private readonly timers: Timers;
	/** Whether the system shows a process's environment, so a foreground call's run can be found. */
	private readonly seesRuns: boolean;
	private readonly activeScanMs: number;
	private readonly idleScanMs: number;
	private readonly watched = new Map<string, Watched>();
	private handle: unknown;
	private intervalMs: number | undefined;
	private generation = 0;
	private scanning = false;

	constructor(options: SleepWatchOptions) {
		this.list = options.list;
		this.seesRuns = options.seesRuns ?? true;
		this.now = options.now ?? Date.now;
		this.activeScanMs = options.activeScanMs ?? options.scanMs ?? ACTIVE_SCAN_MS;
		this.idleScanMs = options.idleScanMs ?? options.scanMs ?? IDLE_SCAN_MS;
		this.timers = options.timers ?? { setInterval: (fn, ms) => setInterval(fn, ms).unref(), clearInterval: (handle) => clearInterval(handle as NodeJS.Timeout) };
	}

	/** Watches an owner until the returned function is called. */
	watch(owner: SleepOwner): () => void {
		// A run nobody can see is not worth a scan.
		if ("run" in owner && !this.seesRuns) return () => {};
		const key = keyOf(owner);
		const entry = this.entry(key);
		entry.refs++;
		if (this.intervalMs !== this.activeScanMs) this.schedule(this.activeScanMs);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			entry.refs--;
			if (entry.refs > 0) return;
			this.watched.delete(key);
			if (this.watched.size === 0) this.stop();
		};
	}

	/** What an owner's sleeps are so far; asking keeps the owner watched for a while. */
	sleeps(owner: SleepOwner): LiveSleeps | undefined {
		if ("run" in owner && !this.seesRuns) return undefined;
		const key = keyOf(owner);
		const known = this.watched.get(key);
		const entry = known ?? this.entry(key);
		entry.askedAt = this.now();
		if (!known || entry.count === 0) return undefined;
		return { count: entry.count, first: [...entry.first], recent: [...entry.recent], ...(entry.running ? { running: entry.running } : {}) };
	}

	private entry(key: string): Watched {
		let entry = this.watched.get(key);
		let added = false;
		if (!entry) {
			entry = { refs: 0, askedAt: this.now(), count: 0, seen: new Set(), first: [], recent: [] };
			this.watched.set(key, entry);
			this.generation++;
			added = true;
		}
		if (this.handle === undefined || added) this.schedule(this.activeScanMs);
		return entry;
	}

	private schedule(ms: number): void {
		if (this.handle !== undefined && this.intervalMs === ms) return;
		if (this.handle !== undefined) this.timers.clearInterval(this.handle);
		this.intervalMs = ms;
		this.handle = this.timers.setInterval(() => void this.scan(), ms);
	}

	private async scan(): Promise<void> {
		if (this.scanning) return;
		this.scanning = true;
		const generation = this.generation;
		try {
			const now = this.now();
			for (const [key, entry] of this.watched) if (entry.refs <= 0 && now - entry.askedAt > IDLE_MS) this.watched.delete(key);
			if (this.watched.size === 0) return this.stop();
			const sleeps = await this.list();
			if (this.watched.size === 0) return this.stop();
			let hasActiveSleep = false;
			for (const [key, entry] of this.watched) {
				this.record(entry, sleeps.filter((sleep) => owns(key, sleep)));
				if (entry.running !== undefined || entry.seen.size > 0) hasActiveSleep = true;
			}
			this.schedule(hasActiveSleep || this.generation !== generation ? this.activeScanMs : this.idleScanMs);
		} catch {
			// A failed scan only leaves the rows without live progress until the next one.
		} finally {
			this.scanning = false;
		}
	}

	private record(entry: Watched, sleeps: readonly SleepProcess[]): void {
		let running: SeenSleep | undefined;
		const present = new Set<string>();
		for (const sleep of [...sleeps].sort((a, b) => a.startedAt - b.startedAt)) {
			const id = `${sleep.pid}:${Math.round(sleep.startedAt)}`;
			present.add(id);
			if (!entry.seen.has(id)) {
				const seen: SeenSleep = { index: entry.count++, startedAt: sleep.startedAt, ms: sleep.ms };
				if (entry.first.length < FIRST_KEPT) entry.first = [...entry.first, seen];
				entry.recent = [...entry.recent, seen].slice(-RECENT_KEPT);
			}
			running = entry.recent.find((seen) => seen.startedAt === sleep.startedAt) ?? running;
		}
		entry.seen = present;
		entry.running = running;
	}

	private stop(): void {
		if (this.handle !== undefined) this.timers.clearInterval(this.handle);
		this.handle = undefined;
		this.intervalMs = undefined;
	}
}

const SHARED = Symbol.for("pi-extras.sleep-watch.v1");

/** One watch for every extension in this process, so a job and a call are scanned once together. */
export function sharedSleepWatch(): SleepWatch {
	const host = globalThis as { [SHARED]?: SleepWatch };
	const linux = process.platform === "linux";
	host[SHARED] ??= new SleepWatch({ list: linux ? () => linuxSleeps() : process.platform === "darwin" ? () => macSleeps() : () => [], seesRuns: linux });
	return host[SHARED];
}
