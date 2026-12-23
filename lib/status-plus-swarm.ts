/**
 * What the session's swarm runs spent (lib/swarm), for the footer's totals. A
 * run in this process is read from memory, so its workers count while they
 * work; a run of an earlier process is read from its journal, which sits
 * beside the session's file. A run counts on the branch that started it, as a
 * subagent does. A resumed run is a run of its own, and the results it reuses
 * carry no usage, so nothing counts twice.
 */
import { dirname, join } from "node:path";
import { evidenceFiles, evidenceHeader, evidenceJson } from "./status-plus-evidence.ts";
import { EMPTY_PROVIDER } from "./status-plus-render.ts";
import type { BranchEntry, SessionStats, TranscriptSource } from "./status-plus-transcript.ts";
import { RUN_ID } from "./swarm/journals.ts";

/** What one worker used, as a run (swarm/report.ts AgentEntry) and its journal keep it. */
export interface WorkerSpend {
	/** With its provider: `opencode-go/deepseek-v4.1-flash`. */
	readonly model: string;
	readonly provider: string;
	readonly usage: { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number; readonly cost: number };
	readonly toolCalls: number;
	/** Its replies and the time the model took for them; a journal from before 0.51.4 has neither. */
	readonly turns?: number;
	readonly airtimeMs?: number;
}

export interface SwarmRunSpend {
	readonly id: string;
	readonly startedAt: number;
	/** The session entry the run started after; null before the first. A journal from before 0.51.4 does not say. */
	readonly startedOn?: string | null | undefined;
	readonly journalFile?: string | undefined;
	readonly agents: readonly WorkerSpend[];
}

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields | undefined => (value !== null && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined);
const amount = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);

function workerSpend(value: unknown): WorkerSpend[] {
	const worker = fields(value);
	const usage = fields(worker?.usage);
	if (!worker || !usage || typeof worker.model !== "string" || typeof worker.provider !== "string") return [];
	return [{
		model: worker.model, provider: worker.provider, toolCalls: amount(worker.toolCalls), turns: amount(worker.turns), airtimeMs: amount(worker.airtimeMs),
		usage: { input: amount(usage.input), output: amount(usage.output), cacheRead: amount(usage.cacheRead), cacheWrite: amount(usage.cacheWrite), cost: amount(usage.cost) },
	}];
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

/** The runs of the session at `file` that have a journal, but for those in `known`. */
function savedRuns(file: string, known: ReadonlySet<string | undefined>): SwarmRunSpend[] {
	const stem = journalStem(file);
	return evidenceFiles(dirname(file)).flatMap((name) => {
		const path = join(dirname(file), name);
		const id = path.startsWith(stem) && name.endsWith(".json") ? path.slice(stem.length, -".json".length) : "";
		if (!RUN_ID.test(id) || known.has(path)) return [];
		const run = evidenceJson(path, undefined, journalSpend) as SwarmRunSpend | undefined;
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

function startedHere(runs: readonly SwarmRunSpend[], branch: readonly BranchEntry[]): SwarmRunSpend[] {
	if (runs.length === 0) return [];
	const entries = new Set<unknown>(branch.map((entry) => entry.id));
	const isNamed = runs.some((run) => run.startedOn === undefined) ? named(branch) : () => false;
	return runs.filter((run) => run.startedOn === null || (run.startedOn === undefined ? isNamed(run) : entries.has(run.startedOn)));
}

function addWorker(stats: SessionStats, worker: WorkerSpend, costOf: TranscriptSource["costOf"]): void {
	const { model, provider: id, usage } = worker;
	const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
	// It waits for its turn, or its result came from an earlier run.
	if (prompt + usage.output + usage.cost === 0) return;
	stats.turns += worker.turns ?? 0;
	stats.toolCalls += worker.toolCalls;
	for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) stats.tokens[key] += usage[key];
	const provider = stats.providers.get(id) ?? { ...EMPTY_PROVIDER };
	const name = model.startsWith(`${id}/`) ? model.slice(id.length + 1) : model;
	provider.cost += costOf({ role: "assistant", provider: id, model: name, timestamp: 0, content: [], usage: { ...usage, cost: { total: usage.cost } } });
	provider.airtimeMs += worker.airtimeMs ?? 0;
	provider.inputTokens += prompt;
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
	const saved = file === undefined ? [] : lineage(file, source.getParentSession?.()).flatMap((session) => savedRuns(session, known));
	for (const run of startedHere([...live, ...saved], branch)) for (const worker of run.agents) addWorker(stats, worker, source.costOf);
}
