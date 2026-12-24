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
 * but a reserve: the lowest memory.max above (or the RAM), less what all else
 * holds, less the reserve. The reserve stays for the file cache, which holds
 * the program code. Each start works the limit out again from the kernel's own
 * figures, so any number of Pi sessions can set it at once: they all write
 * nearly the same value, and a lost race lasts until the next start.
 */
import { existsSync, type FSWatcher, readdirSync, watch, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { errorCode, GONE, readIfThere } from "./read-if-there.ts";

const GB = 2 ** 30;

/** The slice that holds the work of all Pi sessions of this user. It is in app.slice, where the scopes were before. */
export const WORK_SLICE = "app-piwork.slice";

export interface WorkGroup {
	readonly slice: string;
	/** Bytes that the work leaves free; by default `defaultReserve`. */
	readonly reserve?: number;
}

/** Where the kernel's files are; a test gives a folder of its own. */
export interface Host { readonly cgroup: string; readonly proc: string }
const HOST: Host = { cgroup: "/sys/fs/cgroup", proc: "/proc" };

// ---------------------------------------------------------------- the setting

/**
 * The reserve on a host where `limit` bytes is all there is: a tenth, from
 * 0.5 to 4 GB. The measurement behind it is in the README under Shell memory.
 */
export function defaultReserve(limit: number): number {
	return Math.min(4 * GB, Math.max(GB / 2, limit / 10));
}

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

// ---------------------------------------------------------------- the kernel's figures

/** A file of "name value" lines, as memory.stat is; empty when it is gone. */
function figures(path: string): Map<string, number> {
	const lines = (readIfThere(path) ?? "").split("\n").filter(Boolean);
	return new Map(lines.map((line) => {
		const [name = "", value] = line.split(/:?\s+/);
		return [name, Number(value)];
	}));
}

/** A memory.max in bytes: Infinity for "max", undefined when the file is gone. */
function maxOf(dir: string): number | undefined {
	const text = readIfThere(join(dir, "memory.max"))?.trim();
	return text === undefined ? undefined : text === "max" ? Infinity : Number(text);
}

interface Use {
	/** Memory that the kernel cannot take back while swap is full: anon, tmpfs and the kernel's own. */
	readonly held: number;
	/** File cache that must go to the disk before it can be taken back. */
	readonly unwritten: number;
}

function useOf(dir: string): Use {
	const stat = figures(join(dir, "memory.stat"));
	const of = (name: string) => stat.get(name) ?? 0;
	const current = Number(readIfThere(join(dir, "memory.current")) ?? 0);
	return {
		// tmpfs is not on the file lists: the kernel can only swap it.
		held: Math.max(0, current - of("inactive_file") - of("active_file") - of("slab_reclaimable")),
		unwritten: of("file_dirty") + of("file_writeback"),
	};
}

/** One limit that the work is under, and what is held of it. */
interface Level { readonly limit: number; readonly held: number }

function levelsAbove(dir: string, host: Host): Level[] {
	const levels: Level[] = [];
	const ram = figures(join(host.proc, "meminfo"));
	const total = ram.get("MemTotal");
	if (total !== undefined) levels.push({ limit: total * 1024, held: (total - (ram.get("MemAvailable") ?? total)) * 1024 });
	for (let above = dirname(dir); above.startsWith(`${host.cgroup}/`); above = dirname(above)) {
		const limit = maxOf(above);
		if (limit !== undefined && limit !== Infinity) levels.push({ limit, held: useOf(above).held });
	}
	return levels;
}

/**
 * What ended calls left in the slice, of the `held` bytes that it holds: files in tmpfs (/tmp,
 * /dev/shm). No kill frees them. Not the shmem figure of memory.stat, which can be seconds late.
 */
function leftByEnded(dir: string, held: number): number {
	const live = readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
	return Math.max(0, live.reduce((left, entry) => left - useOf(join(dir, entry.name)).held, held));
}

// ---------------------------------------------------------------- the start of a call

/** The note comes when programs waited for memory for more than this part of the last 10 seconds, in percent. */
const PRESSURE = 10;

export interface GroupStart {
	/** What memory.max of the slice must be from now on, in bytes. */
	readonly limit: number;
	/** The line for the result of a call that starts while memory is short. */
	readonly note?: string;
}

/** The limit for the slice `dir` now, at the start of a call in it. */
export function groupStart(dir: string, group: WorkGroup, host: Host = HOST): GroupStart {
	const levels = levelsAbove(dir, host);
	const lowest = Math.min(...levels.map((level) => level.limit));
	const reserve = Math.min(group.reserve ?? defaultReserve(lowest), lowest / 2);
	const work = useOf(dir);
	const free = Math.min(...levels.map((level) => level.limit - level.held)) - reserve;
	// Room for a small command, such as the rm that frees /tmp, where nothing else is left.
	const room = reserve / 8;
	// Never below what the work holds: that would kill a running job. And not above the last limit
	// then, or a growing job would get more at each start of another call.
	const kept = Math.min(maxOf(dir) ?? Infinity, work.held + work.unwritten + room);
	let limit = Math.max(work.held + free, kept, room);
	if (limit < work.held + room) limit = Math.max(limit, leftByEnded(dir, work.held) + room);
	const note = shortNote(limit - work.held, reserve, host);
	return { limit: Math.floor(limit), ...(note === undefined ? {} : { note }) };
}

/**
 * Raise the slice's limit now, before the scope starts. The start of the scope
 * takes some memory itself, and in a full slice the kernel would end a process
 * for it. A raise takes no work from the kernel. A lower limit can, so the
 * scope sets that (SET_LIMIT in lib/process-tree.ts), and not Pi's own thread.
 */
export function raiseLimit(dir: string, limit: number): void {
	const now = maxOf(dir);
	if (now === undefined || now >= limit) return;
	try {
		writeFileSync(join(dir, "memory.max"), String(limit));
	} catch (error) {
		// The slice went: systemd makes it again, with no limit, when the scope starts.
		if (!GONE.has(errorCode(error) ?? "")) throw error;
	}
}

function shortNote(left: number, reserve: number, host: Host): string | undefined {
	const waited = Number(/^some avg10=([\d.]+)/m.exec(readIfThere(join(host.proc, "pressure", "memory")) ?? "")?.[1] ?? 0);
	const why = left < reserve / 3 ? `agent jobs can take about ${(Math.max(0, left) / GB).toFixed(1)} GB more`
		: waited >= PRESSURE ? `programs waited for it ${Math.round(waited)}% of the last 10 seconds`
		: undefined;
	return why === undefined ? undefined : `[Memory is short on this machine: ${why}. Run fewer things in parallel.]`;
}

// ---------------------------------------------------------------- the end of a call

/**
 * Counts the processes of one scope that the kernel kills for memory. systemd
 * removes a scope within milliseconds of its last process, and its
 * memory.events with it, so the file is watched while the scope lives.
 */
export class KillWatch {
	private readonly events: string;
	private readonly slice: string;
	private readonly before: { readonly ooms: number; readonly kills: number };
	private seen = 0;
	private watcher: FSWatcher | undefined;

	/** Before the scope starts, or for one that already runs (a job of the Pi before a restart). */
	constructor(scope: string) {
		this.events = join(scope, "memory.events");
		this.slice = dirname(scope);
		const now = this.sliceCounts();
		// A scope that already runs may have had its kill before now.
		this.before = existsSync(scope) ? { ...now, ooms: 0 } : now;
	}

	private sliceCounts(): { ooms: number; kills: number } {
		return {
			// The local file counts only the times that the slice's own limit was hit.
			ooms: figures(join(this.slice, "memory.events.local")).get("oom") ?? 0,
			kills: figures(join(this.slice, "memory.events")).get("oom_kill") ?? 0,
		};
	}

	/** Once the scope is there. */
	start(): void {
		this.look();
		if (this.watcher || !existsSync(this.events)) return;
		try {
			this.watcher = watch(this.events, { persistent: false }, () => this.look());
			// The scope went: the last look has the count.
			this.watcher.on("error", () => this.close());
		} catch (error) {
			process.emitWarning(`work-memory: no watch on ${this.events}: ${String(error)}`);
		}
	}

	/** Read the count now. */
	look(): void {
		this.seen = Math.max(this.seen, figures(this.events).get("oom_kill") ?? 0);
	}

	close(): void {
		this.watcher?.close();
		this.watcher = undefined;
	}

	/**
	 * At the end of the call or job: the sentence that says that the kernel killed
	 * processes of it for memory, or undefined. `sigkilled`: its shell ended by SIGKILL.
	 */
	end(what: "call" | "job", sigkilled: boolean): string | undefined {
		this.look();
		this.close();
		const now = this.sliceCounts();
		// Pi was too busy to see the kill before the scope went: the slice still has the count.
		const missed = this.seen === 0 && sigkilled && now.kills > this.before.kills;
		if (this.seen === 0 && !missed) return undefined;
		const why = now.ooms > this.before.ooms ? "The agent jobs on this machine together hit their memory limit" : "This machine ran out of memory";
		return `${why}, so the kernel killed ${this.seen > 1 ? `${this.seen} processes` : "a process"} of this ${what}: run fewer things in parallel.`;
	}
}
