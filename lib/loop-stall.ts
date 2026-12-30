/**
 * Finds stalls of Pi's main thread and says what they were made of.
 *
 * A timer that should fire every TICK_MS fires late when the thread was busy
 * or blocked; the lateness is the stall. For each stall the record gives the
 * main thread's own CPU time in the window (close to the stall: JavaScript or
 * GC work), the time it was ready to run and no CPU was free, the memory pages
 * it had to read back from disk or swap, the GC pause time, the slow
 * synchronous operations that `timedSync` recorded (lib/sync-ops.ts), and the
 * disk I/O pressure. `stallCause` names the part that explains the stall.
 */
import { appendFile, rename, stat } from "node:fs/promises";
import { SHORT_LOCK, tryLock } from "./file-lock.ts";
import type { SyncOp } from "./sync-ops.ts";

/** How often the timer should fire. */
export const TICK_MS = 250;
/** The shortest stall worth a log line: below it a user hardly notices a pause. */
export const STALL_MS = 500;
/** GC entries arrive after the stall that held them; wait this long before the record is made. */
export const SETTLE_MS = 50;
/** The log is rotated once it grows past this. */
export const LOG_MAX_BYTES = 1024 * 1024;

/** Pages read back in one stall that make memory the likely cause; a busy Pi reads a few at any time. */
const MANY_FAULTS = 100;

/** The kernel's running totals for the main thread (Linux). */
export interface ThreadWaits {
	/** Time the thread was ready to run and waited for a CPU. */
	readonly cpuQueueMs: number;
	/** Memory pages read back from disk or swap, for the whole process. */
	readonly majorFaults: number;
}

export interface Stall {
	/** Wall-clock time the stall was found, ms since the epoch. */
	readonly at: number;
	/** How late the timer fired. */
	readonly lagMs: number;
	/** The window the facts below cover: from the last on-time tick to the late one. */
	readonly windowMs: number;
	/** Main-thread CPU time in the window; undefined where Node can't tell (before 23.9). */
	readonly threadCpuMs: number | undefined;
	/** The thread's waits in the window; undefined off Linux. */
	readonly cpuQueueMs?: number;
	readonly majorFaults?: number;
	readonly gcMs: number;
	readonly syncOps: readonly SyncOp[];
	/** The first lines of /proc/pressure/io, shortened; undefined off Linux. */
	readonly ioPressure: string | undefined;
	readonly heapMb: number;
	readonly rssMb: number;
}

export interface LoopStallDeps {
	/** Monotonic ms (performance.now()). */
	readonly now: () => number;
	readonly wallNow: () => number;
	/** The main thread's CPU time in microseconds, or undefined where unknown. */
	readonly threadCpuMicros: () => number | undefined;
	readonly waits?: () => ThreadWaits | undefined;
	readonly gcMsBetween: (from: number, to: number) => number;
	readonly syncOpsBetween: (from: number, to: number) => readonly SyncOp[];
	readonly ioPressure: () => string | undefined;
	readonly memory: () => { heapUsed: number; rss: number };
	readonly timers: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void };
	readonly onStall: (stall: Stall) => void;
	readonly onError: (error: unknown) => void;
	readonly stallMs?: number;
	readonly tickMs?: number;
}

export interface LoopStallWatch {
	stop(): void;
}

const MB = 1024 * 1024;

export function loopStallWatch(deps: LoopStallDeps): LoopStallWatch {
	const tickMs = deps.tickMs ?? TICK_MS;
	const stallMs = deps.stallMs ?? STALL_MS;
	let stopped = false;
	let timer: unknown;
	let settle: unknown;
	let waitsFailed = false;
	/** The counters are extra: one that cannot be read (no file handle left, say) must not end Pi from this timer. */
	const readWaits = (): ThreadWaits | undefined => {
		try { return deps.waits?.(); }
		catch (error) {
			if (!waitsFailed) deps.onError(error);
			waitsFailed = true;
			return undefined;
		}
	};
	let armedAt = deps.now();
	let armedCpu = deps.threadCpuMicros();
	let armedWaits = readWaits();

	const arm = () => {
		armedAt = deps.now();
		armedCpu = deps.threadCpuMicros();
		armedWaits = readWaits();
		timer = deps.timers.setTimeout(tick, tickMs);
	};

	function tick(): void {
		timer = undefined;
		if (stopped) return;
		const firedAt = deps.now();
		const lagMs = firedAt - armedAt - tickMs;
		if (lagMs >= stallMs) {
			const from = armedAt;
			const cpu = deps.threadCpuMicros();
			const threadCpuMs = cpu !== undefined && armedCpu !== undefined ? (cpu - armedCpu) / 1000 : undefined;
			const waits = readWaits();
			const waited = waits && armedWaits
				? { cpuQueueMs: waits.cpuQueueMs - armedWaits.cpuQueueMs, majorFaults: waits.majorFaults - armedWaits.majorFaults } : {};
			const at = deps.wallNow();
			settle = deps.timers.setTimeout(() => {
				settle = undefined;
				if (stopped) return;
				try {
					const { heapUsed, rss } = deps.memory();
					deps.onStall({
						at, lagMs, windowMs: firedAt - from, threadCpuMs, ...waited, gcMs: deps.gcMsBetween(from, firedAt),
						syncOps: deps.syncOpsBetween(from, firedAt), ioPressure: deps.ioPressure(),
						heapMb: heapUsed / MB, rssMb: rss / MB,
					});
				} catch (error) { deps.onError(error); }
			}, SETTLE_MS);
		}
		arm();
	}

	arm();
	return {
		stop() {
			stopped = true;
			if (timer !== undefined) deps.timers.clearTimeout(timer);
			if (settle !== undefined) deps.timers.clearTimeout(settle);
			timer = undefined;
			settle = undefined;
		},
	};
}

const round = (ms: number) => Math.round(ms);

/** The totals from the text of /proc/self/schedstat ("ran waited slices", in ns) and a fault count. */
export function threadWaits(schedstat: string, majorFaults: number): ThreadWaits | undefined {
	const waited = /^\d+ (\d+) /.exec(schedstat)?.[1];
	return waited === undefined ? undefined : { cpuQueueMs: Number(waited) / 1e6, majorFaults };
}

/** What held the thread for at least half of the stall; undefined without the counters to tell. */
export function stallCause(stall: Stall): string | undefined {
	const half = stall.lagMs / 2;
	if (stall.gcMs >= half) return "garbage collection";
	if ((stall.cpuQueueMs ?? 0) >= half) return "waiting for a CPU";
	if (stall.syncOps.reduce((sum, op) => sum + op.ms, 0) >= half) return "a file operation";
	if (stall.threadCpuMs !== undefined && stall.threadCpuMs >= half) return "Pi's own work";
	if (stall.threadCpuMs === undefined || stall.cpuQueueMs === undefined) return undefined;
	return (stall.majorFaults ?? 0) >= MANY_FAULTS ? "reading memory back from disk or swap" : "blocked in a system call";
}

/** Tells the other extensions of a stall that Pi made itself: `{ ms, session }`. auto-update.ts listens. */
export const LOOP_STALL_EVENT = "pi-extras:loop-stall";

/** The length of a stall that Pi's own code made; undefined for one that the machine made, which a newer version would not change. */
export function ownStallMs(stall: Stall): number | undefined {
	const cause = stallCause(stall);
	return cause === "Pi's own work" || cause === "garbage collection" ? stall.lagMs : undefined;
}

/** One log line; it names kinds of operations and numbers, never paths or content. */
export function formatStall(stall: Stall): string {
	const cpu = stall.threadCpuMs === undefined ? "CPU unknown" : `CPU ${round(stall.threadCpuMs)} ms`;
	const ops = stall.syncOps.length === 0 ? "none recorded"
		: stall.syncOps.map((op) => `${op.label} ${round(op.ms)} ms`).join(", ");
	const cause = stallCause(stall);
	const waits = [
		...(stall.cpuQueueMs === undefined ? [] : [`waited ${round(stall.cpuQueueMs)} ms for a CPU`]),
		...(stall.majorFaults === undefined ? [] : [`${stall.majorFaults} pages read from disk or swap`]),
	];
	return [
		`${new Date(stall.at).toISOString()} main thread stalled ${round(stall.lagMs)} ms${cause ? `, ${cause}` : ""}`,
		`(window ${round(stall.windowMs)} ms: ${[cpu, ...waits].join(", ")}, GC ${round(stall.gcMs)} ms)`,
		`sync ops: ${ops};`,
		`io: ${stall.ioPressure ?? "unknown"};`,
		`heap ${round(stall.heapMb)} MB, rss ${round(stall.rssMb)} MB`,
	].join(" ");
}

/** `some avg10=.. full avg10=..` from the text of /proc/pressure/io. */
export function shortPressure(text: string): string | undefined {
	const parts = text.split("\n").flatMap((line) => {
		const match = /^(some|full) avg10=([\d.]+)/.exec(line);
		return match ? [`${match[1]} avg10=${match[2]}`] : [];
	});
	return parts.length > 0 ? parts.join(" ") : undefined;
}

/** True for an ENOENT error: the file or the kernel feature is not there. */
export function isMissing(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

/** Writes wait here, so the lines, the rotation and the notes about failures keep their order. */
let writes: Promise<void> = Promise.resolve();

/** Runs `task` after the writes queued before it, also when they failed; the caller hears of its own failure. */
export function inStallOrder(task: () => void | Promise<void>): Promise<void> {
	const run = async () => { await task(); };
	const done = writes.then(run, run);
	writes = done;
	return done;
}

/** Settles once every write queued so far is done. Pi quits with process.exit, which does not wait for them. */
/** How long a quitting Pi waits for queued stall lines; a write that hangs must not keep Pi open. */
export const SHUTDOWN_WAIT_MS = 1_000;

export function stallLinesWritten(): Promise<void> {
	return Promise.allSettled([writes]).then(() => undefined);
}

/** stallLinesWritten, but done after `limitMs` at most: a stuck write then stays behind and Pi can quit. */
export function stallLinesWrittenWithin(limitMs = SHUTDOWN_WAIT_MS): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const bound = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, limitMs);
		timer.unref?.();
	});
	return Promise.race([stallLinesWritten(), bound]).finally(() => clearTimeout(timer));
}

/**
 * Appends a line, first moving a log past `maxBytes` to `<file>.1` (one old copy is kept).
 * The write is off the main thread: in a storm of stalls, a slow disk must not add to each one.
 */
export function appendStallLine(file: string, line: string, maxBytes = LOG_MAX_BYTES): Promise<void> {
	return inStallOrder(async () => {
		let size = 0;
		try { size = (await stat(file)).size; }
		catch (error) { if (!isMissing(error)) throw error; }
		if (size > maxBytes) {
			const lock = tryLock(`${file}.lock`, SHORT_LOCK);
			if (lock) {
				try {
					if ((await stat(file)).size > maxBytes) await rename(file, `${file}.1`);
				} catch (error) {
					if (!isMissing(error)) throw error;
				} finally {
					lock.release();
				}
			}
		}
		await appendFile(file, `${line}\n`, { mode: 0o600 });
	});
}
