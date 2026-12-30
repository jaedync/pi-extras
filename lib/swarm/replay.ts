/**
 * A resumed run's journal answers (M3). The run makes its calls again from
 * the start; each call asks here whether the journal of the earlier run has
 * its result. Claude Code's rules:
 *
 * - A call that was done there, with the same key (seq and hash), gets its
 *   saved result and starts no worker.
 * - A call that failed, stopped, was not run or was live there runs again,
 *   and so does a done call that a cap told to wrap up (its reply may be cut)
 *   and one whose check did not pass.
 * - The first call whose key differs (its prompt, options or model changed,
 *   because the script or an earlier result changed), and every call after
 *   it, run again.
 *
 * A seq the earlier run never reached is a call it never made: it runs, and
 * calls after it still match. The journal is data from disk: only calls with
 * a well-formed key count.
 */
import { isAbsolute } from "node:path";
import { type CallKey, MAX_SEQ_CHARS } from "./keys.ts";
import { cleanPost, MAX_POST_CHARS, type Post, type Seat } from "./posts.ts";
import { oneLine, plainText } from "./text.ts";
import type { AgentEntry, AgentState, RunState } from "./report.ts";
import { savedCheck, type WorkerCheck } from "./worker-check.ts";

/** What a reuse carries into the new run's report: a writer's worktree and the line that applies it, the turn limit a reply ended at, and the check that passed. */
export interface SavedFacts {
	readonly worktree?: string;
	readonly apply?: string;
	readonly atTurnLimit?: number;
	readonly check?: WorkerCheck;
}

export interface SavedCall extends SavedFacts {
	readonly key: CallKey;
	readonly state: AgentState;
	readonly result: unknown;
	/** A cap or a stop told it to wrap up: its result may be cut short, so it runs again. */
	readonly wrapped?: boolean;
	/** Existing places that it asked for and could not read. */
	readonly outside?: readonly string[];
	readonly label?: string;
	/** Its place on its board, with its posts. */
	readonly board?: Seat;
}

export type Decision =
	/** `seat`: its place on its board, with its posts. One that runs again posts again. */
	| ({ readonly reuse: true; readonly value: unknown; readonly seat?: Seat } & SavedFacts)
	/** rerun: it failed, stopped or never ended there; changed: its key differs; after-change: an earlier key differed; new: the earlier run has no call there. */
	| { readonly reuse: false; readonly why: "rerun" | "changed" | "after-change" | "new" };

export interface ReplayCounts {
	reused: number;
	rerun: number;
	changed: number;
	fresh: number;
}

/** A done call whose result is whole: one that wrapped up may be cut short, and one with a check counts only when that passed. */
const complete = (call: SavedCall): boolean => call.state === "done" && call.wrapped !== true && call.check?.passed !== false;

export class Replay {
	/** The run whose journal answers. */
	readonly from: string;
	/** The seq of the first call whose key differed. */
	changedAt: string | undefined;
	private readonly saved = new Map<string, SavedCall>();
	private readonly used = new Set<string>();
	/** Each board with a name that a saved call had there, or that a saved post is for, as JSON. */
	private readonly names: ReadonlySet<string>;
	private readonly tally: ReplayCounts = { reused: 0, rerun: 0, changed: 0, fresh: 0 };

	constructor(from: string, calls: readonly SavedCall[]) {
		this.from = from;
		for (const call of calls) if (!this.saved.has(call.key.seq)) this.saved.set(call.key.seq, call);
		this.names = new Set(calls.flatMap(({ board }) => (board ? [board.name, ...board.posts.flatMap(({ to }) => to ?? [])].map((name) => JSON.stringify([board.board, name])) : [])));
	}

	/** Done calls the journal can answer, when the resumed run asks for them in the same way. */
	reusable(): number {
		return [...this.saved.values()].filter(complete).length;
	}

	/** Saved calls that will run again: they failed, stopped or never ended. */
	unfinished(): number {
		return this.saved.size - this.reusable();
	}

	counts(): ReplayCounts {
		return { ...this.tally };
	}

	/**
	 * The name on `board` of the call with `key`, which it keeps when it is as it was, or has the same label at its place. Saved posts name their
	 * reader so, also after an edit, so no other call gets a name that `hadName`: the call that had it may never come again, or have left the journal
	 * in a resume before this one.
	 */
	nameOf(key: CallKey | undefined, board: string, label: string): string | undefined {
		const saved = key && this.saved.get(key.seq);
		return saved?.board?.board === board && (saved.key.hash === key?.hash || saved.label === label) ? saved.board.name : undefined;
	}

	hadName(board: string, name: string): boolean {
		return this.names.has(JSON.stringify([board, name]));
	}

	/** The largest number of a post that a saved call wrote or did not read, so that new ones come after all of them. */
	lastPost(): number {
		return [...this.saved.values()].flatMap(({ board }) => [...(board?.posts ?? []).map(({ n }) => n), ...(board?.unread ?? [])]).reduce((last, n) => Math.max(last, n), 0);
	}

	/** Whether the call with `key` gets a saved result; a call with no key never does, and one with a check (`checks`) only a result that says that it passed. */
	decide(key: CallKey | undefined, checks = false): Decision {
		if (this.changedAt !== undefined) return this.live("after-change");
		const saved = key && !this.used.has(key.seq) ? this.saved.get(key.seq) : undefined;
		if (!key || !saved) return this.live("new");
		this.used.add(key.seq);
		if (saved.key.hash !== key.hash) {
			this.changedAt = key.seq;
			return this.live("changed");
		}
		if (!complete(saved) || (checks && !saved.check)) return this.live("rerun");
		this.tally.reused++;
		return { reuse: true, ...(saved.board ? { seat: saved.board } : {}), value: saved.result, ...(saved.worktree !== undefined ? { worktree: saved.worktree } : {}), ...(saved.apply !== undefined ? { apply: saved.apply } : {}), ...(saved.atTurnLimit !== undefined ? { atTurnLimit: saved.atTurnLimit } : {}), ...(saved.check ? { check: saved.check } : {}) };
	}

	private live(why: "rerun" | "changed" | "after-change" | "new"): Decision {
		if (why === "rerun") this.tally.rerun++;
		else if (why === "new") this.tally.fresh++;
		else this.tally.changed++;
		return { reuse: false, why };
	}
}

/** An entry the journal answered: done at once, with no worker and no spend. A writer keeps its worktree, so the report still lists its changes. */
export function reusedEntry(entry: AgentEntry, saved: { readonly value: unknown } & SavedFacts, now: number): void {
	entry.replay = "reused";
	entry.state = "done";
	entry.result = saved.value;
	if (saved.worktree !== undefined) entry.worktree = saved.worktree;
	if (saved.apply !== undefined) entry.apply = saved.apply;
	if (saved.atTurnLimit !== undefined) entry.atTurnLimit = saved.atTurnLimit;
	if (saved.check) entry.check = saved.check;
	entry.startedAt = now;
	entry.endedAt = now;
}

/** An entry that runs live in a resumed run, with why; the first changed call is logged. */
export function replayedEntry(entry: AgentEntry, why: "rerun" | "changed" | "after-change" | "new", from: string, log: (text: string) => void): void {
	entry.replay = why === "after-change" ? "changed" : why;
	if (why === "changed") log(`agent ${entry.seq} (${entry.label}): its prompt or options differ from run ${from}; it and every later call run again`);
}

/** The part of a run's journal that a resume reads. */
export interface ResumeJournal {
	readonly id: string;
	readonly name: string;
	readonly state: RunState;
	readonly interrupted: boolean;
	readonly script: string;
	readonly args: unknown;
	readonly calls: readonly SavedCall[];
	/** The run that this one resumed, if it was a resume. */
	readonly resumedFrom?: string;
}

/** The largest journal a resume reads: far more than thousands of agents write, and still one string for Node. */
export const MAX_JOURNAL_CHARS = 256 * 1024 * 1024;
const STATES: ReadonlySet<string> = new Set(["queued", "live", "done", "failed", "stopped", "not-run"]);
const RUN_STATES: ReadonlySet<string> = new Set(["running", "stopping", "done", "failed", "stopped"]);
const SAVED_SEQ = /^(?:\d+\.\d+\/)*\d+(?::\d+)?$/;
const HASH = /^[0-9a-f]{32}$/;
/** The longest worktree path or apply text a journal entry may give. */
const MAX_WRITER_CHARS = 4096;

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** A post as the journal has it. */
function savedPost(value: unknown): Post | undefined {
	if (!isRecord(value) || !Number.isSafeInteger(value.n) || typeof value.at !== "number" || typeof value.text !== "string" || value.text.length > MAX_POST_CHARS) return undefined;
	return { n: value.n as number, at: value.at, text: cleanPost(value.text), ...(typeof value.to === "string" ? { to: oneLine(value.to) } : {}) };
}

function savedSeat(value: unknown): Seat | undefined {
	if (!isRecord(value) || typeof value.board !== "string" || typeof value.name !== "string" || !Array.isArray(value.posts)) return undefined;
	const unread = Array.isArray(value.unread) ? value.unread.filter((n): n is number => Number.isSafeInteger(n)) : [];
	return { board: value.board, name: oneLine(value.name), posts: value.posts.map(savedPost).filter((post): post is Post => post !== undefined), ...(unread.length > 0 ? { unread } : {}) };
}

function savedCall(value: unknown): SavedCall | undefined {
	if (!isRecord(value) || !isRecord(value.key) || typeof value.state !== "string" || !STATES.has(value.state)) return undefined;
	const { seq, hash } = value.key;
	if (typeof seq !== "string" || seq.length > MAX_SEQ_CHARS + 4 || !SAVED_SEQ.test(seq) || typeof hash !== "string" || !HASH.test(hash)) return undefined;
	// Text that goes to main in the report: plain, and the worktree an absolute path on one line (review M3 round 1, L1).
	const text = (item: unknown): string | undefined => (typeof item === "string" && item.length > 0 && item.length <= MAX_WRITER_CHARS ? plainText(item) : undefined);
	const path = text(value.worktree);
	const worktree = path !== undefined && isAbsolute(path) && !/[\r\n]/.test(path) ? path : undefined;
	const apply = worktree === undefined ? undefined : text(value.apply);
	const board = savedSeat(value.board);
	const check = savedCheck(value.check);
	// Whether it passed can't be told: the call runs again.
	if (value.check !== undefined && !check) return undefined;
	return { key: { seq, hash }, state: value.state as AgentState, result: value.result, ...(typeof value.label === "string" ? { label: value.label } : {}), ...(board ? { board } : {}), ...(value.wrapped === true ? { wrapped: true } : {}), ...(Array.isArray(value.outside) ? { outside: value.outside.filter((place): place is string => typeof place === "string" && isAbsolute(place)) } : {}), ...(Number.isInteger(value.atTurnLimit) && (value.atTurnLimit as number) > 0 ? { atTurnLimit: value.atTurnLimit as number } : {}), ...(worktree !== undefined ? { worktree } : {}), ...(apply !== undefined ? { apply } : {}), ...(check ? { check } : {}) };
}

export type ReadResult = { ok: true; journal: ResumeJournal } | { ok: false; error: string };

/** A journal's text, read as data; an error says what is wrong with it. */
export function readJournal(text: string): ReadResult {
	if (text.length > MAX_JOURNAL_CHARS) return { ok: false, error: `the journal is larger than ${MAX_JOURNAL_CHARS} characters` };
	let data: unknown;
	try { data = JSON.parse(text); } catch (error) { return { ok: false, error: `the journal is not JSON: ${error instanceof Error ? error.message : String(error)}` }; }
	if (!isRecord(data)) return { ok: false, error: "the journal is not a JSON object" };
	const { id, name, state, script, args, agents, interrupted, resumedFrom } = data;
	if (typeof id !== "string" || !id || typeof name !== "string" || typeof state !== "string" || !RUN_STATES.has(state)) return { ok: false, error: "the journal has no run id, name or state" };
	if (typeof script !== "string" || !script) return { ok: false, error: "the journal has no script" };
	if (!Array.isArray(agents)) return { ok: false, error: "the journal has no agent list" };
	const calls = agents.map(savedCall).filter((call): call is SavedCall => call !== undefined);
	return { ok: true, journal: { id, name, state: state as RunState, interrupted: interrupted === true, script, args, calls, ...(typeof resumedFrom === "string" ? { resumedFrom } : {}) } };
}
