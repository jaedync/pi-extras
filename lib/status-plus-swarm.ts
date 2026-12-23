/**
 * What the session's swarm runs spent (lib/swarm), for the footer's totals. A
 * run in this process is read from memory, so its workers count while they
 * work; a run of an earlier process is read from its journal, which sits
 * beside the session's file. A run counts on the branch that started it, as a
 * subagent does. A resumed run is a run of its own, and the results it reuses
 * carry no usage, so nothing counts twice.
 */
import { basename, dirname, join } from "node:path";
import { evidenceFiles, evidenceHeader, evidenceJson, type EvidenceBudget } from "./status-plus-evidence.ts";
import { EMPTY_PROVIDER } from "./status-plus-render.ts";
import type { BranchEntry, SessionStats, TranscriptSource } from "./status-plus-transcript.ts";
import { RUN_ID } from "./swarm/journals.ts";

/** What one model of a worker used (subagents/types.ts ModelShare). */
export interface SpendShare {
	/** A worker's own has its provider too: `opencode-go/deepseek-v4.1-flash`. */
	readonly model: string;
	readonly provider: string;
	readonly usage: { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number; readonly cost: number };
	/** Its replies and the time the model took for them; a journal from before 0.52.0 has neither. */
	readonly turns?: number;
	readonly airtimeMs?: number;
}

/** What one worker used, as a run (swarm/report.ts AgentEntry) and its journal keep it. */
export interface WorkerSpend extends SpendShare {
	readonly toolCalls: number;
	/** The same usage by the model that answered: a worker can go on with a fallback model of another provider. */
	readonly shares?: readonly SpendShare[] | undefined;
}

export interface SwarmRunSpend {
	readonly id: string;
	readonly startedAt: number;
	/** None while it works. */
	readonly endedAt?: number | undefined;
	/** The session entry the run started after; null before the first. A journal from before 0.52.0 does not say. */
	readonly startedOn?: string | null | undefined;
	readonly journalFile?: string | undefined;
	readonly agents: readonly WorkerSpend[];
}

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields | undefined => (value !== null && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined);
const amount = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);

function spendShare(value: unknown): SpendShare[] {
	const share = fields(value);
	const usage = fields(share?.usage);
	if (!share || !usage || typeof share.model !== "string" || typeof share.provider !== "string") return [];
	return [{
		model: share.model, provider: share.provider, turns: amount(share.turns), airtimeMs: amount(share.airtimeMs),
		usage: { input: amount(usage.input), output: amount(usage.output), cacheRead: amount(usage.cacheRead), cacheWrite: amount(usage.cacheWrite), cost: amount(usage.cost) },
	}];
}

function workerSpend(value: unknown): WorkerSpend[] {
	const worker = fields(value);
	const saved = Array.isArray(worker?.shares) ? worker.shares : [];
	const shares = saved.flatMap(spendShare);
	// One that can't be read would leave its spend out: the worker's own total then stands for all.
	return spendShare(worker).map((total) => ({ ...total, toolCalls: amount(worker?.toolCalls), ...(shares.length === saved.length ? { shares } : {}) }));
}

/** What the footer needs of a journal; its results and prompts are most of the file. */
function journalSpend(value: unknown): SwarmRunSpend | undefined {
	const run = fields(value);
	if (!run || typeof run.id !== "string" || !Array.isArray(run.agents)) return undefined;
	const startedOn = typeof run.startedOn === "string" || run.startedOn === null ? { startedOn: run.startedOn } : {};
	return { id: run.id, startedAt: amount(run.startedAt), ...startedOn, agents: run.agents.flatMap(workerSpend) };
}

/** What every journal of the session at `file` starts with (swarm/journals.ts journalPath). */
const journalStem = (file: string): string => `${file.replace(/\.jsonl$/, "")}.swarm-`;

/** Journals read in one walk; the rest wait for the next, so many of them do not hold Pi's main thread in one block. */
const MAX_JOURNAL_BYTES = 16 * 1024 * 1024;

/** The runs of the session at `file` that have a journal, but for those in `known`. */
function savedRuns(file: string, known: ReadonlySet<string | undefined>, budget: EvidenceBudget): SwarmRunSpend[] {
	const folder = dirname(file);
	const stem = basename(journalStem(file));
	// The folder also has the files of every other session: only the names that fit are worth a path.
	return evidenceFiles(folder).flatMap((name) => {
		const id = name.startsWith(stem) && name.endsWith(".json") ? name.slice(stem.length, -".json".length) : "";
		if (!RUN_ID.test(id)) return [];
		const path = join(folder, name);
		if (known.has(path)) return [];
		const run = evidenceJson(path, budget, journalSpend) as SwarmRunSpend | undefined;
		return run?.id === id ? [run] : [];
	});
}

/** More forks of forks than a person makes. */
const MAX_PARENTS = 16;

/** The session that the one at `file` was forked from; none when its file is gone. */
function parentOf(file: string): string | undefined {
	const parent = fields(evidenceHeader(file))?.parentSession;
	return typeof parent === "string" ? parent : undefined;
}

/** This session's file and those it was forked from: a fork copies the entries that started their runs, ids and all. */
function lineage(file: string, parent: string | undefined): string[] {
	const files = [file];
	for (let next = parent; next !== undefined && !files.includes(next) && files.length <= MAX_PARENTS; next = parentOf(next)) files.push(next);
	return files;
}

/** The runs that a branch names: what links a journal that does not say where its run started. */
function named(branch: readonly BranchEntry[]): (run: SwarmRunSpend) => boolean {
	const ids = new Set<unknown>();
	const starts = new Set<unknown>();
	for (const entry of branch) {
		if (entry.type === "message" && entry.message?.role === "toolResult" && (entry.message as Fields).toolName === "swarm") ids.add(fields((entry.message as Fields).details)?.id);
		if (entry.type !== "custom_message" || entry.customType !== "subagent-report") continue;
		const reports = fields(entry.details)?.reports;
		for (const report of Array.isArray(reports) ? reports : []) if (fields(report)?.model === "swarm") starts.add(fields(report)?.startedAt);
	}
	return (run) => ids.has(run.id) || starts.has(run.startedAt);
}

/**
 * The session entry that was newest when a run of this session started. A
 * journal from before 0.52.0 has no other sign of a run that a script or a
 * command started, until its report comes.
 */
function entryAt(entries: readonly BranchEntry[], startedAt: number): string | undefined {
	return entries.findLast((entry) => entry.id !== undefined && Date.parse(entry.timestamp) <= startedAt)?.id;
}

/** The runs that this branch started; `own`: those of this session, not of one it was forked from. */
function startedHere(runs: readonly SwarmRunSpend[], own: ReadonlySet<SwarmRunSpend>, branch: readonly BranchEntry[], source: TranscriptSource): SwarmRunSpend[] {
	if (runs.length === 0) return [];
	const entries = new Set<unknown>(branch.map((entry) => entry.id));
	const old = runs.some((run) => run.startedOn === undefined);
	const isNamed = old ? named(branch) : () => false;
	const all = old ? source.getEntries?.() ?? [] : [];
	const isAfter = (run: SwarmRunSpend): boolean => {
		const id = own.has(run) ? entryAt(all, run.startedAt) : undefined;
		return id !== undefined && entries.has(id);
	};
	return runs.filter((run) => run.startedOn === null || (run.startedOn === undefined ? isNamed(run) || isAfter(run) : entries.has(run.startedOn)));
}

const isEmpty = ({ usage }: SpendShare): boolean => usage.input + usage.cacheRead + usage.cacheWrite + usage.output + usage.cost === 0;

function addWorker(stats: SessionStats, worker: WorkerSpend, costOf: TranscriptSource["costOf"]): void {
	// It waits for its turn, or its result came from an earlier run.
	if (isEmpty(worker)) return;
	stats.toolCalls += worker.toolCalls;
	for (const share of worker.shares?.length ? worker.shares : [worker]) addShare(stats, share, costOf);
}

function addShare(stats: SessionStats, share: SpendShare, costOf: TranscriptSource["costOf"]): void {
	const { model, provider: id, usage } = share;
	stats.turns += share.turns ?? 0;
	// A request that failed before its first token opens no row.
	if (isEmpty(share)) return;
	for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) stats.tokens[key] += usage[key];
	const provider = stats.providers.get(id) ?? { ...EMPTY_PROVIDER };
	const name = model.startsWith(`${id}/`) ? model.slice(id.length + 1) : model;
	provider.cost += costOf({ role: "assistant", provider: id, model: name, timestamp: 0, content: [], usage: { ...usage, cost: { total: usage.cost } } });
	provider.airtimeMs += share.airtimeMs ?? 0;
	provider.inputTokens += usage.input + usage.cacheRead + usage.cacheWrite;
	provider.outputTokens += usage.output;
	stats.providers.set(id, provider);
}

/** Adds to `stats` what the runs that this branch started spent. Main's context, cache and clock stay its own. */
export function addSwarms(stats: SessionStats, branch: readonly BranchEntry[], source: TranscriptSource): void {
	const file = source.getSessionFile?.();
	// This process may still hold the runs of the session it had before.
	const live = (source.getSwarmRuns?.() ?? []).filter((run) => file === undefined || run.journalFile === `${journalStem(file)}${run.id}.json`);
	const known = new Set(live.map((run) => run.journalFile));
	// The journals of sessions with no file share one folder, so nothing there says whose they are.
	const budget: EvidenceBudget = { bytes: MAX_JOURNAL_BYTES, anySize: true };
	const saved = file === undefined ? [] : lineage(file, source.getParentSession?.()).map((session) => savedRuns(session, known, budget));
	const own = new Set([...live, ...(saved[0] ?? [])]);
	if (budget.deferred) stats.partial = true;
	for (const run of startedHere([...live, ...saved.flat()], own, branch, source)) for (const worker of run.agents) addWorker(stats, worker, source.costOf);
}
