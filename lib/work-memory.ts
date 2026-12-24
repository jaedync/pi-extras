/**
 * work-memory: one memory limit for all shell work of the agents on a Linux host.
 *
 * Each bash call and shell job runs in a systemd scope (lib/process-tree.ts).
 * With a limit, these scopes sit together in one slice of the user's systemd,
 * so the kernel ends a process of theirs before the host has no memory left.
 * Without one, on 2026-12-23, compilers and test runs of several agents took
 * all memory up to the user's limit with swap full. The kernel then dropped
 * the program code of every process, and all Pi sessions stood still for up
 * to 41 s at a time while they read it back from the disk.
 *
 * The limit is not a fixed share. The work may take all memory that is free
 * but a reserve, which stays for the file cache: that holds the program code.
 * While a call or job of this Pi runs, a timer works the limit out again from
 * the kernel's own figures, so it follows what others take and free. Any
 * number of Pi sessions can do so at once: they all write nearly the same value.
 */
import { closeSync, constants, existsSync, type FSWatcher, openSync, watch, writeSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { errorCode, GONE, readIfThere } from "./read-if-there.ts";

const GB = 2 ** 30;
const MB = 2 ** 20;

/** The slice that holds the work of all Pi sessions of this user. It is in app.slice, where the scopes were before. */
export const WORK_SLICE = "app-piwork.slice";

export interface WorkGroup {
	readonly slice: string;
	/** Bytes that the work leaves free; by default a tenth of the host's limit, at most 4 GB. */
	readonly reserve?: number;
}

/** Where the kernel's files are; a test gives a folder of its own. */
export interface Host { readonly cgroup: string; readonly proc: string }
const HOST: Host = { cgroup: "/sys/fs/cgroup", proc: "/proc" };

/** The group that the `shellMemory` section of pi-extras.json asks for; undefined with `reserveGB: 0`, which turns the limit off. */
export function workGroup(section: Record<string, unknown>): WorkGroup | undefined {
	const { reserveGB } = section;
	if (reserveGB === 0) return undefined;
	if (typeof reserveGB !== "number" || !Number.isFinite(reserveGB) || reserveGB < 0) return { slice: WORK_SLICE };
	return { slice: WORK_SLICE, reserve: reserveGB * GB };
}

/**
 * The cgroup folder of the group's slice, or undefined where there can be none:
 * the user manager has no memory controller, or it does not start scopes in app.slice.
 */
export function groupDir(parent: string, group: WorkGroup): string | undefined {
	if (basename(parent) !== "app.slice") return undefined;
	if (!(readIfThere(join(parent, "cgroup.controllers")) ?? "").split(/\s+/).includes("memory")) return undefined;
	// systemd puts app-a-b.slice in app-a.slice, and that in app.slice.
	const parts = basename(group.slice, ".slice").split("-");
	return join(dirname(parent), ...parts.map((_, index) => `${parts.slice(0, index + 1).join("-")}.slice`));
}

// ---------------------------------------------------------------- the arithmetic

/** What the kernel says of the host and the slice, in bytes. */
export interface Memory {
	/**
	 * Each limit that the work is under (the RAM, every memory.max above), and what the kernel cannot
	 * take back of it. `zram`: free swap in zram, which takes RAM when it fills, and is charged to no cgroup.
	 */
	readonly levels: readonly { readonly limit: number; readonly held: number; readonly zram?: number }[];
	/** What the work itself holds and the kernel cannot take back: programs, tmpfs files and the kernel's own. */
	readonly held: number;
	/** Its file cache that must go to the disk first. */
	readonly unwritten: number;
	/** The part of `held` that no kill frees: files in tmpfs, of live jobs and of ended calls. */
	readonly stuck: number;
	/** The limit that the slice has now. */
	readonly last: number;
}

/**
 * Without a setting there is a limit from here on. On a smaller machine idle programs can hold most of
 * the RAM, and a build that pushed them to swap before would swap itself. A machine with 16 GB
 * shows less: about 15.5, or 13.5 when its graphics take 2.
 */
const SMALLEST = 13 * GB;
/** A shell with an `rm` or `git` starts in 2 MB. */
const LEAST = 4 * MB;

/**
 * The limit for the slice, Infinity for none, and the reserve that it leaves. Free swap does not count:
 * at the limit the work swaps its own pages. The rules are in tests/work-memory-limit.test.ts.
 */
export function limitOf({ levels, held, unwritten, stuck, last }: Memory, asked?: number): { limit: number; reserve: number } {
	const lowest = Math.min(...levels.map((level) => level.limit));
	if (lowest === Infinity || (asked === undefined && lowest < SMALLEST)) return { limit: Infinity, reserve: 0 };
	const reserve = Math.min(asked ?? Math.min(4 * GB, lowest / 10), lowest / 2);
	const left = Math.min(...levels.map((level) => level.limit - level.held));
	// The RAM for what zram may still take in: about half (3.4 GB for 7.7 on one machine), so the reserve is there
	// when it is full. But at most the reserve again, or work that fits would swap because the zram is large.
	const share = Math.min(...levels.map((level) => level.limit - level.held - Math.min((level.zram ?? 0) / 2, reserve))) - reserve;
	// The work always gets this much, also out of the reserve.
	const floor = Math.min(GB, lowest / 4);
	const fair = Math.max(held + share, floor);
	const room = floor / 4;
	// When others take memory, a running job keeps what it holds and the room. But not more than the last
	// limit, or a job that grows would get the room again at each step. Files alone are no running job.
	const running = Math.min(last, held + unwritten + Math.min(room, held - stuck));
	// Files in tmpfs must not end the small commands of others. The room over them is there once; after
	// that only enough for the `rm` that frees them, or calls that each leave files would use up the reserve.
	const files = Math.max(Math.min(stuck, fair) + room, stuck + LEAST);
	const most = held + Math.max(left, LEAST);
	return { limit: Math.floor(Math.max(held + unwritten, Math.min(most, Math.max(fair, running, files)))), reserve };
}

// ---------------------------------------------------------------- the kernel's figures

/** The numbers of a file with lines as "anon 5", "MemTotal: 5 kB" or, from ZFS, "size 4 5"; undefined for a missing name or file. */
function figures(path: string): (name: string) => number | undefined {
	const text = readIfThere(path) ?? "";
	return (name) => {
		const value = new RegExp(`^${name}:? +(?:\\d+ +)?(\\d+)`, "m").exec(text)?.[1];
		return value === undefined ? undefined : Number(value);
	};
}

/** A file with one number, or Infinity for "max"; undefined when it is gone. */
function bytesIn(path: string): number | undefined {
	const text = readIfThere(path)?.trim();
	return text === undefined ? undefined : /^\d+$/.test(text) ? Number(text) : Infinity;
}

function useOf(dir: string): { current: number; held: number; unwritten: number; anon: number } {
	const stat = figures(join(dir, "memory.stat"));
	const of = (name: string) => stat(name) ?? 0;
	const current = bytesIn(join(dir, "memory.current")) ?? 0;
	return {
		current,
		// tmpfs is not on the file lists: the kernel can only swap it.
		held: Math.max(0, current - of("inactive_file") - of("active_file") - of("slab_reclaimable")),
		unwritten: of("file_dirty") + of("file_writeback"),
		anon: of("anon"),
	};
}

/** The file cache of ZFS above its minimum: the kernel can take it back, but does not count it in MemAvailable. */
function zfsCache(host: Host): number {
	const file = join(host.proc, "spl", "kstat", "zfs", "arcstats");
	if (!existsSync(file)) return 0;
	const cache = figures(file);
	return Math.max(0, (cache("size") ?? 0) - (cache("c_min") ?? 0));
}

/** Swap in zram that is not used yet. */
function freeZram(host: Host): number {
	const swaps = (readIfThere(join(host.proc, "swaps")) ?? "").matchAll(/^\/dev\/zram\d+\s+\S+\s+(\d+)\s+(\d+)/gm);
	return [...swaps].reduce((free, [, size, used]) => free + (Number(size) - Number(used)) * 1024, 0);
}

function memoryOf(dir: string, host: Host): Memory & { readonly current: number } {
	const levels: Memory["levels"][number][] = [];
	const ram = figures(join(host.proc, "meminfo"));
	const total = ram("MemTotal");
	if (total !== undefined) {
		levels.push({ limit: total * 1024, held: (total - (ram("MemAvailable") ?? total)) * 1024 - zfsCache(host), zram: freeZram(host) });
	}
	// With the top folder: in a container it has the container's own limit.
	for (let above = dirname(dir); above.startsWith(host.cgroup); above = dirname(above)) {
		const limit = bytesIn(join(above, "memory.max")) ?? Infinity;
		if (limit !== Infinity) levels.push({ limit, held: useOf(above).held });
	}
	const { current, held, unwritten, anon } = useOf(dir);
	return { levels, held, unwritten, stuck: Math.max(0, held - anon), last: bytesIn(join(dir, "memory.max")) ?? Infinity, current };
}

/** The note comes when programs waited for memory for more than this part of the last 10 seconds, in percent. */
const PRESSURE = 10;

export interface GroupLimit {
	/** What memory.max of the slice must be from now on, in bytes; Infinity for no limit. */
	readonly limit: number;
	/** The line for the result of a call that starts now, when memory is short. */
	note(): string | undefined;
	readonly memory: ReturnType<typeof memoryOf>;
}

/** The limit for the slice `dir` now. */
export function groupLimit(dir: string, group: WorkGroup, host: Host = HOST): GroupLimit {
	const memory = memoryOf(dir, host);
	const { limit, reserve } = limitOf(memory, group.reserve);
	return { limit, memory, note: () => shortNote(limit - memory.held, reserve, host) };
}

function shortNote(left: number, reserve: number, host: Host): string | undefined {
	const waited = Number(/^some avg10=([\d.]+)/m.exec(readIfThere(join(host.proc, "pressure", "memory")) ?? "")?.[1] ?? 0);
	const why = left < reserve / 3 ? `agent jobs can take about ${(Math.max(0, left) / GB).toFixed(1)} GB more`
		: waited >= PRESSURE ? `programs waited for it ${Math.round(waited)}% of the last 10 seconds`
		: undefined;
	return why === undefined ? undefined : `[Memory is short on this machine: ${why}. Run fewer things in parallel.]`;
}

// ---------------------------------------------------------------- the limit follows

/**
 * Set the limit of the slice `dir` from what is free now. When that fails, the work goes on
 * under the limit that the slice has.
 */
export function setLimit(dir: string, group: WorkGroup, host: Host = HOST): GroupLimit | undefined {
	let now: GroupLimit | undefined;
	try {
		now = groupLimit(dir, group, host);
		const { limit, memory } = now;
		const file = join(dir, "memory.max");
		const text = limit === Infinity ? "max" : String(limit);
		const waits = shared.lowering.has(file);
		if (waits) shared.lowering.set(file, true);
		if (limit === memory.last) return now;
		if (limit >= memory.current || !reclaimsInWrite(host)) {
			const fd = openSync(file, constants.O_WRONLY | constants.O_NONBLOCK);
			try { writeSync(fd, text); } finally { closeSync(fd); }
		} else if (!waits) lower(file, text, () => setLimit(dir, group, host)).catch(failed);
	} catch (error) {
		failed(error);
	}
	return now;
}

/**
 * A limit below what the slice holds makes the kernel take file cache back. From Linux 6.16 the work does
 * that itself, with O_NONBLOCK. Before, the write waits for it, so it must not be on Pi's own thread.
 */
function reclaimsInWrite(host: Host): boolean {
	const [, major, minor] = /^(\d+)\.(\d+)/.exec(readIfThere(join(host.proc, "sys", "kernel", "osrelease")) ?? "") ?? [];
	return Number(major ?? 0) * 1000 + Number(minor ?? 0) < 6016;
}

/** Lower a limit on a thread of the pool. A newer step may have raised it before that thread was free: then `again` decides. */
async function lower(file: string, text: string, again: () => void): Promise<void> {
	const { lowering } = shared;
	lowering.set(file, false);
	try {
		const handle = await open(file, constants.O_WRONLY);
		try {
			if (!lowering.get(file)) await handle.writeFile(text);
		} finally {
			await handle.close();
		}
	} finally {
		const newer = lowering.get(file);
		lowering.delete(file);
		if (newer) again();
	}
}

let warned = false;
/** Neither the limit nor a count may stop a call or Pi: one warning, and the work goes on. */
function failed(error: unknown): void {
	// No slice: systemd makes it when the scope starts, and removes it after the last one.
	if (warned || GONE.has(errorCode(error) ?? "")) return;
	warned = true;
	process.emitWarning(`work-memory: could not set the memory limit or count kills: ${String(error)}`);
}

const STEP_MS = 2000;

/**
 * On the process, not in this module: Pi loads it once for each extension, and again at a /reload while jobs
 * run on. So there is one timer, and the newest setting holds for all.
 */
interface Shared {
	/** The calls and jobs of this Pi that run in a group. */
	readonly live: Set<WorkScope>;
	/** By slice folder. */
	readonly groups: Map<string, WorkGroup>;
	/** The files that a thread of the pool lowers, one write for each at a time; true when a newer step ran since. */
	readonly lowering: Map<string, boolean>;
	timer?: ReturnType<typeof setInterval> | undefined;
}
const SHARED = Symbol.for("pi-extras.work-memory.v1");
const shared: Shared = (globalThis as { [SHARED]?: Shared })[SHARED] ??= { live: new Set(), groups: new Map(), lowering: new Map() };

function step(): void {
	const { live, groups } = shared;
	for (const slice of new Set([...live].map((scope) => scope.slice))) {
		const counts = countsOf(slice);
		for (const scope of live) {
			if (scope.slice === slice && !scope.look(false, counts) && !existsSync(scope.dir)) live.delete(scope);
		}
		const group = groups.get(slice);
		if (group) setLimit(slice, group);
	}
	stopWhenIdle();
}

function stopWhenIdle(): void {
	if (shared.live.size > 0) return;
	clearInterval(shared.timer);
	shared.timer = undefined;
}

// ---------------------------------------------------------------- one call or job

const GROUP_FULL = "The agent jobs on this machine together hit their memory limit";
const HOST_FULL = "This machine ran out of memory";

function countIn(file: string, name: string): number | undefined {
	try {
		return figures(file)(name);
	} catch (error) {
		failed(error);
		return undefined;
	}
}

interface Counts { readonly ooms: number; readonly kills: number }

/** The slice's own counts, of all its scopes. */
function countsOf(slice: string): Counts {
	return {
		// The local file counts only the times that the slice's own limit was hit.
		ooms: countIn(join(slice, "memory.events.local"), "oom") ?? 0,
		kills: countIn(join(slice, "memory.events"), "oom_kill") ?? 0,
	};
}

/**
 * The scope of one call or job in the group. While it runs, the limit of the
 * slice follows (step), and the processes of it that the kernel kills for memory
 * are counted. systemd removes a scope within milliseconds of its last process,
 * and its memory.events with it, so the count is also read while the scope runs.
 */
export class WorkScope {
	readonly dir: string;
	readonly slice: string;
	private readonly events: string;
	/** The slice's counts at the last look. */
	private counts: Counts;
	private killed = 0;
	private why = "";
	/** The last look came after the end, so it missed nothing. */
	private sure = false;
	private watcher: FSWatcher | undefined;
	private tell: (() => void) | undefined;

	/** Before the scope starts, or for one that already runs (a job of the Pi before a restart). */
	constructor(dir: string, group: WorkGroup) {
		this.dir = dir;
		this.events = join(dir, "memory.events");
		this.slice = dirname(dir);
		shared.groups.set(this.slice, group);
		this.counts = countsOf(this.slice);
		this.killed = countIn(this.events, "oom_kill") ?? 0;
		// A kill before now: nothing tells which limit it was.
		if (this.killed > 0) this.why = "Memory ran out";
	}

	/** Once the scope is there: count its kills, and let the limit follow until it ends. */
	start(): void {
		if (!this.look()) return;
		shared.live.add(this);
		shared.timer ??= setInterval(step, STEP_MS);
		shared.timer.unref?.();
		try {
			// systemd takes the limit away from a slice with no scope, so the first one starts without.
			const group = shared.groups.get(this.slice);
			if (group && bytesIn(join(this.slice, "memory.max")) === Infinity) setLimit(this.slice, group);
			this.watcher = watch(this.events, { persistent: false }, () => this.look());
			this.watcher.on("error", () => this.watcher?.close());
		} catch (error) {
			failed(error);
		}
	}

	/** Read the scope's count now; false when it cannot, mostly since the scope is gone. `ended`: its shell has ended. `counts`: of the slice, just before. */
	look(ended = false, counts = countsOf(this.slice)): boolean {
		const killed = countIn(this.events, "oom_kill");
		if (killed === undefined) return false;
		if (killed > this.killed) {
			this.why ||= countsOf(this.slice).ooms > this.counts.ooms ? GROUP_FULL : HOST_FULL;
			this.killed = killed;
		}
		this.counts = counts;
		this.sure ||= ended;
		if (this.killed > 0) this.told();
		return true;
	}

	/** Call `tell` once, when the kernel has killed a process of this scope. */
	onKill(tell: () => void): void {
		this.tell = tell;
		if (this.killed > 0) this.told();
	}

	private told(): void {
		const tell = this.tell;
		this.tell = undefined;
		tell?.();
	}

	close(): void {
		this.watcher?.close();
		this.watcher = undefined;
		shared.live.delete(this);
		stopWhenIdle();
	}

	/** The sentence that says that the kernel killed processes of it for memory, or undefined. */
	killNote(what: "call" | "job"): string | undefined {
		if (this.killed > 0) return `${this.why}, so the kernel killed ${this.killed > 1 ? `${this.killed} processes` : "a process"} of this ${what}: run fewer things in parallel.`;
		if (this.sure) return undefined;
		// The scope went before Pi could look: only the slice still has a count, of all its scopes.
		const now = countsOf(this.slice);
		if (now.kills <= this.counts.kills) return undefined;
		return `${now.ooms > this.counts.ooms ? GROUP_FULL : HOST_FULL}, and the kernel may have killed a process of this ${what}: run fewer things in parallel.`;
	}

	/** At the end of the call or job: the last look, and the sentence. */
	end(what: "call" | "job"): string | undefined {
		this.look(true);
		this.close();
		return this.killNote(what);
	}
}
