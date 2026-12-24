/**
 * Starting a run: the one path from a script to a started run. The model's
 * swarm tool, /swarm resume, /swarm run and /swarm-research all come
 * through here, so every run passes the same gate and the same checks.
 * There is no approval card (owner decision, 2026-12-16): the run starts at
 * once, and its plan (plan.ts) stays on it as data. What holds a run is
 * the gate (no subagent starts one), the sandbox (fail closed: no start
 * where the script's process could reach the network), the model list and
 * the limits that the owner or the script set.
 */
import type { GoWindow } from "./allowance.ts";
import { buildPlan, expectedAgents, type ResumeNote, type RunPlan } from "./plan.ts";
import { lowerCaps, type SwarmConfig } from "./config.ts";
import { type GateContext, gateRefusal } from "./gate.ts";
import type { JournalLookup } from "./journals.ts";
import { existsSync } from "node:fs";
import { Replay, type SavedCall } from "./replay.ts";
import { readerOf, readingOf } from "./reads.ts";
import { reducedSandboxRefusal, type SandboxLevel } from "./sandbox-level.ts";
import { type ParsedScript, parseScript } from "./script.ts";

export interface Launch {
	readonly script: ParsedScript;
	readonly args: unknown;
	readonly config: SwarmConfig;
	readonly mainModel: string | undefined;
	readonly goWindow: GoWindow;
	readonly expected: number;
	/** The count that the plan gives, when it has one: main's, or that of a script with no open fan-out. */
	readonly planned?: number;
	readonly sessionFile: string | undefined;
	/** The session entry the run starts after; null before the first (status-plus-swarm.ts). */
	readonly startedOn?: string | null;
	/** A resumed run's earlier journal (M3). */
	readonly replay?: Replay;
	/** What the run will do: the data the approval card used to show. */
	readonly plan: RunPlan;
	/** meta.read as absolute paths. */
	readonly read?: readonly string[];
}

export interface StartDeps {
	/** Whether this session's subagent team is open; workers are its members. */
	readonly served: () => boolean;
	readonly config: () => SwarmConfig;
	/** What keeps the script's process in on this host. */
	readonly sandbox: () => SandboxLevel;
	readonly goWindow: (config: SwarmConfig, now: number) => Promise<GoWindow>;
	readonly windowPct: (provider: string) => number | undefined;
	readonly now: () => number;
	/** Builds the run and starts it; returns its id. */
	readonly launch: (launch: Launch) => string;
	/** Resolves once run `id` ended and its report left main's mail: a print or JSON session's command waits for it (review M4 round 3, M1). */
	readonly settle?: (id: string) => Promise<void>;
}

export interface StartContext extends GateContext {
	/** Where main works; Pi always gives it. */
	readonly cwd?: string;
	readonly model?: { readonly provider: string; readonly id: string };
	readonly sessionManager?: { getSessionFile?(): string | undefined; getLeafId?(): string | null; getEntry?(id: string): { readonly type: string; readonly parentId: string | null } | undefined };
}

/** A script to start, with its args, the model's agent count, and for a resume its journal; `origin` says where a saved or bundled script came from. */
export interface StartRequest {
	readonly script: ParsedScript;
	readonly args: unknown;
	readonly agents?: number;
	/** Where `agents` comes from when the model did not give it. */
	readonly agentsFrom?: { readonly text: string; readonly atMost?: boolean };
	readonly replay?: Replay;
	readonly resume?: ResumeNote;
	readonly origin?: string;
	/** Why it can't start now, asked again just before the start: a resume that another call started meanwhile (review M3 round 2, L1). */
	readonly blocked?: () => string | undefined;
}

export const sessionFileOf = (ctx: StartContext): string | undefined => ctx.sessionManager?.getSessionFile?.();

export interface Started {
	readonly id: string;
	readonly plan: RunPlan;
}

/** Starts the run that `request` asks for, at once; throws why it can't start here. An aborted call starts nothing. */
/** The session entry that a run started now follows. A label's id is not kept by a fork, so it is the entry under the label. */
function startEntry(ctx: StartContext): string | null | undefined {
	const session = ctx.sessionManager;
	let id = session?.getLeafId?.();
	for (let entry = id ? session?.getEntry?.(id) : undefined; entry?.type === "label"; entry = id ? session?.getEntry?.(id) : undefined) id = entry.parentId;
	return id;
}

export async function startRun(deps: StartDeps, request: StartRequest, signal: AbortSignal | undefined, ctx: StartContext): Promise<Started> {
	const refusal = gateRefusal(ctx);
	if (refusal) throw new Error(refusal);
	if (!deps.served()) throw new Error("This session's subagents are not open, and swarm workers are subagents. Run /subagents to see why.");
	// A script's meta.caps can set a limit for its run, never raise the owner's (M4).
	const config = lowerCaps(deps.config(), request.script.caps);
	const sandbox = deps.sandbox();
	// Fail closed: no run where the script's process could reach the network (M2).
	const reduced = reducedSandboxRefusal(sandbox, config.allowReducedSandbox);
	if (reduced) throw new Error(reduced);
	const reading = ctx.cwd === undefined ? undefined : readingOf({ script: request.script, args: request.args, cwd: ctx.cwd, vm: config.vm !== undefined });
	const now = deps.now();
	// Before the wait: main's session can go on meanwhile.
	const startedOn = startEntry(ctx);
	const goWindow = await deps.goWindow(config, now);
	const mainModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
	const counted = request.agents !== undefined ? { expected: request.agents } : {};
	const plan = buildPlan({ script: request.script, config, mainModel, goWindow, ...counted, ...(request.agentsFrom ? { expectedFrom: request.agentsFrom } : {}), now, windowPct: deps.windowPct, sandbox,
		...(request.resume ? { resume: request.resume } : {}), ...(request.origin ? { origin: request.origin } : {}), args: request.args, ...(reading ? { reading } : {}) });
	if (signal?.aborted) throw new Error("The swarm call was aborted before its run started: no run started.");
	const blocked = request.blocked?.();
	if (blocked) throw new Error(blocked);
	const expected = expectedAgents({ script: request.script, config, ...counted });
	const id = deps.launch({ script: request.script, args: request.args, config, mainModel, goWindow, expected, ...(request.agents !== undefined || !request.script.estimate.open ? { planned: expected } : {}), sessionFile: sessionFileOf(ctx), plan, ...(reading?.read ? { read: reading.read } : {}), ...(startedOn !== undefined ? { startedOn } : {}), ...(request.replay ? { replay: request.replay } : {}) });
	return { id, plan };
}

/** The session's runs, as a resume reads them. */
export type RunsLike = ReadonlyArray<{ readonly id: string; readonly state: string; readonly resumedFrom?: string | undefined }>;

/** `id` and the runs it resumed, nearest first, through the runs this session knows; `parent` is its own journal's resumedFrom. */
function lineage(runs: RunsLike, id: string, parent?: string): string[] {
	const line = [id];
	for (let from = parent ?? runs.find((run) => run.id === id)?.resumedFrom; from !== undefined && !line.includes(from); from = runs.find((run) => run.id === from)?.resumedFrom) line.push(from);
	return line;
}

/**
 * Why run `id` can't be resumed now: it still runs, or a live run shares its
 * line of resumes, so both would reuse the same results and writer worktrees
 * (review M3 round 1, L5; round 2, L3; round 3, L1).
 */
export function resumeBlocked(runs: RunsLike, id: string, parent?: string): string | undefined {
	const live = runs.filter((run) => run.state === "running" || run.state === "stopping");
	if (live.some((run) => run.id === id)) return `Swarm ${id} is still running. Stop it first (/swarm stop ${id}), or wait for its report.`;
	const mine = lineage(runs, id, parent);
	for (const run of live) {
		const shared = lineage(runs, run.id).find((one) => mine.includes(one));
		if (shared === id) return `Swarm ${run.id} is already resuming ${id}. Stop it first (/swarm stop ${run.id}), or wait for its report.`;
		if (shared !== undefined) return `Swarm ${run.id} is live and also goes on from ${shared}, as ${id} does, so both would reuse the same results. Stop it first (/swarm stop ${run.id}), or wait for its report.`;
	}
	return undefined;
}

/** A saved writer's result without its worktree is a claim about changes that are gone: the writer runs again. */
const withWorktree = (call: SavedCall): SavedCall => (call.worktree === undefined || existsSync(call.worktree) ? call : { key: call.key, state: "not-run", result: null });

/** An agent that asked for a place it could not read worked without it: it runs again once it can read one. */
const withPlaces = (call: SavedCall, reads: (path: string) => boolean): SavedCall => (call.outside?.some(reads) ? { ...call, state: "not-run", result: null } : call);

export interface ResumeInput {
	/** The script in place of the journal's. */
	readonly edited?: string | undefined;
	/** Where main works. */
	readonly cwd?: string | undefined;
	/** The run gets a VM (reads.ts). */
	readonly vm?: boolean;
	readonly home?: string;
}

/** Which places the resumed run's workers read; throws why it can't start, with how to resume it all the same. */
function resumedReader(id: string, script: ParsedScript, args: unknown, { edited, cwd, vm = false, home }: ResumeInput): (path: string) => boolean {
	if (cwd === undefined) return () => false;
	const input = { script, args, cwd, vm, ...(home === undefined ? {} : { home }) };
	try { readingOf(input); }
	catch (error) {
		if (edited !== undefined || !(error instanceof Error)) throw error;
		throw new Error(`${error.message} Then call the swarm tool with action resume, id ${id} and the edited script: finished agents keep their results.`, { cause: error });
	}
	return readerOf(input);
}

/** What a resume of run `id` starts: its journal's script (or an edited one) and args, and a replay of its results. Throws why it can't be resumed. */
export function resumeRequest(id: string, lookup: JournalLookup, runs: () => RunsLike, input: ResumeInput = {}): StartRequest {
	const { edited } = input;
	const parent = lookup.ok ? lookup.journal.resumedFrom : undefined;
	const blocked = resumeBlocked(runs(), id, parent);
	if (blocked) throw new Error(blocked);
	if (!lookup.ok) throw new Error(lookup.error);
	const { journal } = lookup;
	const parsed = parseScript(edited ?? journal.script, journal.name);
	if (!parsed.ok) throw new Error(`The script of ${id} can't run: ${parsed.error}`);
	const reads = resumedReader(id, parsed.script, journal.args, input);
	const replay = new Replay(journal.id, journal.calls.map((call) => withPlaces(withWorktree(call), reads)));
	const resume: ResumeNote = { from: journal.id, state: journal.interrupted ? "interrupted" : journal.state, reusable: replay.reusable(), unfinished: replay.unfinished(), edited: edited !== undefined };
	const agents = journal.calls.length > 0 ? { agents: journal.calls.length, agentsFrom: { text: `as many as ${journal.id} asked for` } } : {};
	return { script: parsed.script, args: journal.args, ...agents, replay, resume, blocked: () => resumeBlocked(runs(), id, parent) };
}
