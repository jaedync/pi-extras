/**
 * The machine's ledger of swarm Go units (M4): every run in every Pi session
 * on this machine writes what its Go workers used, by the minute, and what it
 * holds back for its live Go agents. The window guard (go-guard.ts) reads the
 * sum, so runs and sessions see each other's spend before OpenCode's usage
 * reading catches up.
 *
 * One file for each run, which only its own process writes, through a
 * temporary file and a rename: a reader never sees half a file, and two
 * writers never share one, so no lock is needed. A file names its owner (pid,
 * process start, nonce), as the local slots do (local-slots.ts): a run whose
 * Pi is gone holds back nothing, and its units count until they leave the
 * 5-hour window. Files older than that are removed by the next reader.
 */
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { claimId, type ClaimId, ownerAlive, processStart } from "./local-slots.ts";

/** OpenCode Go's 5-hour window. */
export const LEDGER_WINDOW_MS = 5 * 3_600_000;
const BUCKET_MS = 60_000;
/** A file not written for this long holds no unit inside any window: the next reader removes it. */
const STALE_MS = LEDGER_WINDOW_MS + 10 * 60_000;
/** A temporary file this old belongs to a write that never finished. */
const TEMP_STALE_MS = 3_600_000;
/** A run file is a few kilobytes: one bucket a minute for at most 5 hours. */
const MAX_FILE_BYTES = 256 * 1024;
const FILE = /^([A-Za-z0-9_-]{1,64})\.(\d+\.[^.]+\.[0-9a-f]+)\.json$/;
const TEMP = /\.tmp$/;

export interface LedgerTotals {
	/** Go units that every run on the machine used at or after the time asked for. */
	readonly units: number;
	/** Units that live runs hold back for their live Go agents. */
	readonly reserved: number;
	/** Run files that counted. */
	readonly runs: number;
}

interface RunState { readonly file: string; readonly buckets: Map<number, number>; reserve: number; closed: boolean; updatedAt: number }

interface Stored { readonly buckets: ReadonlyArray<readonly [number, number]>; readonly reserve: number; readonly closed: boolean; readonly updatedAt: number }

const codeOf = (error: unknown): unknown => (typeof error === "object" && error !== null && "code" in error ? error.code : undefined);
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const safeRun = (run: string): string => run.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 64) || "run";

/** The folder every Pi on this machine shares for the ledger. */
export function goLedgerDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
	return join(env.XDG_STATE_HOME || join(home, ".local", "state"), "pi-extras", "swarm", "go-ledger");
}

/** A stored run file, or undefined when it is not one. */
function parseStored(text: string): Stored | undefined {
	let value: unknown;
	try { value = JSON.parse(text); } catch (error) {
		if (error instanceof SyntaxError) return undefined;
		throw error;
	}
	if (!value || typeof value !== "object") return undefined;
	const { v, buckets, reserve, closed, updatedAt } = value as Record<string, unknown>;
	if (v !== 1 || !Array.isArray(buckets) || !finite(reserve) || reserve < 0 || typeof closed !== "boolean" || !finite(updatedAt)) return undefined;
	const pairs = buckets.filter((pair): pair is [number, number] => Array.isArray(pair) && pair.length === 2 && finite(pair[0]) && finite(pair[1]) && pair[1] >= 0);
	return pairs.length === buckets.length ? { buckets: pairs, reserve, closed, updatedAt } : undefined;
}

function ownerOf(text: string): ClaimId | undefined {
	const [pid, start, nonce] = text.split(".");
	return pid && start && nonce ? claimId(Number(pid), start, nonce) : undefined;
}

export interface LedgerOwner {
	readonly pid?: number;
	readonly start?: string;
	readonly alive?: (owner: ClaimId) => boolean;
}

/** This process's runs in the machine's ledger, and the sum over every run there. */
export class GoLedger {
	readonly dir: string;
	private readonly owner: string;
	private readonly alive: (owner: ClaimId) => boolean;
	private readonly runs = new Map<string, RunState>();

	constructor(dir: string, owner: LedgerOwner = {}) {
		this.dir = dir;
		const pid = owner.pid ?? process.pid;
		this.owner = claimId(pid, owner.start ?? processStart(pid) ?? "0", randomBytes(4).toString("hex")).text;
		this.alive = owner.alive ?? ((id) => ownerAlive(id));
	}

	/** Adds the Go units that run `run` used at `at`; throws when its file can't be written (the sum in this process still has them). */
	spend(run: string, units: number, at: number): void {
		if (!finite(units) || units <= 0) return;
		const state = this.state(run);
		const bucket = Math.floor(at / BUCKET_MS) * BUCKET_MS;
		state.buckets.set(bucket, (state.buckets.get(bucket) ?? 0) + units);
		this.save(state, at);
	}

	/** Sets the units that run `run` holds back for its live Go agents. */
	reserve(run: string, units: number, at: number): void {
		const state = this.state(run);
		const next = finite(units) && units > 0 ? units : 0;
		if (next === state.reserve && !state.closed) return;
		state.reserve = next;
		this.save(state, at);
	}

	/** The run ended: it holds back nothing, and its units count until they leave the window. */
	close(run: string, at: number): void {
		const state = this.runs.get(run);
		if (!state || state.closed) return;
		state.closed = true;
		state.reserve = 0;
		this.save(state, at);
	}

	/** Every run on the machine: units used at or after `since`, and what live runs hold back. Removes files that no window needs. */
	totals(since: number, now: number): LedgerTotals {
		let units = 0, reserved = 0, runs = 0;
		this.forget(now);
		const mine = new Set([...this.runs.values()].map((state) => state.file));
		for (const state of this.runs.values()) {
			units += sumSince(state.buckets, since);
			if (!state.closed) reserved += state.reserve;
			runs++;
		}
		for (const name of this.list()) {
			if (mine.has(name)) continue;
			const stored = this.read(name, now);
			if (!stored) continue;
			units += sumSince(new Map(stored.buckets), since);
			const owner = ownerOf(FILE.exec(name)?.[2] ?? "");
			if (!stored.closed && owner && this.alive(owner)) reserved += stored.reserve;
			runs++;
		}
		return { units, reserved, runs };
	}

	/** Own runs that ended and that no window needs any more: out of memory, and their files out of the folder. */
	private forget(now: number): void {
		for (const [run, state] of this.runs) {
			if (!state.closed || now - state.updatedAt <= STALE_MS) continue;
			this.runs.delete(run);
			removeQuietly(join(this.dir, state.file));
		}
	}

	private state(run: string): RunState {
		let state = this.runs.get(run);
		if (!state) {
			state = { file: `${safeRun(run)}.${this.owner}.json`, buckets: new Map(), reserve: 0, closed: false, updatedAt: 0 };
			this.runs.set(run, state);
		}
		return state;
	}

	private list(): string[] {
		try {
			return readdirSync(this.dir);
		} catch (error) {
			// No folder yet: no run on this machine has written one.
			if (codeOf(error) === "ENOENT") return [];
			throw error;
		}
	}

	/** A run file of another process, or undefined; removes it, or a temporary file, once no window needs it. */
	private read(name: string, now: number): Stored | undefined {
		const path = join(this.dir, name);
		const info = lstatSync(path, { throwIfNoEntry: false });
		if (!info?.isFile()) return undefined;
		if (TEMP.test(name)) {
			if (now - info.mtimeMs > TEMP_STALE_MS) removeQuietly(path);
			return undefined;
		}
		if (!FILE.test(name) || info.size > MAX_FILE_BYTES) return undefined;
		const stored = parseStored(readText(path));
		const updated = stored?.updatedAt ?? info.mtimeMs;
		if (now - updated > STALE_MS) {
			removeQuietly(path);
			return undefined;
		}
		return stored;
	}

	private save(state: RunState, at: number): void {
		const cutoff = at - LEDGER_WINDOW_MS - BUCKET_MS;
		for (const bucket of state.buckets.keys()) if (bucket < cutoff) state.buckets.delete(bucket);
		state.updatedAt = Math.max(state.updatedAt, at);
		mkdirSync(this.dir, { recursive: true, mode: 0o700 });
		const temp = join(this.dir, `.${state.file}.${randomBytes(4).toString("hex")}.tmp`);
		const body = { v: 1, buckets: [...state.buckets.entries()], reserve: state.reserve, closed: state.closed, updatedAt: state.updatedAt };
		try {
			writeFileSync(temp, JSON.stringify(body), { mode: 0o600 });
			renameSync(temp, join(this.dir, state.file));
		} catch (error) {
			rmSync(temp, { force: true });
			throw error;
		}
	}
}

function sumSince(buckets: ReadonlyMap<number, number>, since: number): number {
	let sum = 0;
	// A bucket that the time asked for falls inside counts whole: the guard then counts a little high, never low.
	for (const [bucket, units] of buckets) if (bucket + BUCKET_MS > since) sum += units;
	return sum;
}

/** A file's text; empty when another reader removed it since the listing. */
function readText(path: string): string {
	try { return readFileSync(path, "utf8"); } catch (error) {
		if (codeOf(error) === "ENOENT") return "";
		throw error;
	}
}

function removeQuietly(path: string): void {
	try { unlinkSync(path); } catch (error) {
		// Another reader removed it first.
		if (codeOf(error) !== "ENOENT") throw error;
	}
}
