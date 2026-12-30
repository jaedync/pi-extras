/**
 * One swarm worker in the subagent team: its entry in the run, its spawn,
 * the one correction a reply that missed its schema gets, and its end.
 */
import { MAIN, NAME_MAX } from "../subagents/names.ts";
import type { HostTeam } from "../subagents/contract.ts";
import { type AgentRecord, NO_USAGE } from "../subagents/types.ts";
import { worktreeFooter } from "../subagents/worktree.ts";
import { finalText, reportOf } from "../subagents/sessions.ts";
import type { BoardSeat } from "./board.ts";
import { type AgentPlan, type Checked, correction, NO_REPLY, resultOf, workerTask } from "./calls.ts";
import { ownCopy } from "../own-copy.ts";
import { oneLine } from "./text.ts";
import type { Timers } from "./journal.ts";
import type { CallKey } from "./keys.ts";
import { type AgentEntry, PROMPT_KEEP } from "./report.ts";
import { checkText, NOT_CHECKED, type WorkerCheck, workerCheck } from "./worker-check.ts";

/** A worker's name in the team: the run's name cut so that `-<seq>` fits the team's limit (subagents/names.ts). */
export const workerName = (run: string, seq: number): string => `${run.slice(0, NAME_MAX - 1 - Math.max(3, String(seq).length)).replace(/-+$/, "")}-${seq}`;

export function newEntry(seq: number, plan: AgentPlan, phase: string | undefined, vote: boolean, prompt = "", key?: CallKey): AgentEntry {
	return { seq, label: (plan.label && oneLine(plan.label)) || `agent ${seq}`, phase, model: plan.model.ref, modelLabel: plan.model.label, kind: plan.model.kind, provider: plan.model.provider, vote,
		...(prompt ? { prompt: ownCopy(prompt.slice(0, PROMPT_KEEP)) } : {}), ...(key ? { key } : {}), ...(plan.check ? { check: NOT_CHECKED } : {}),
		state: "queued", units: 0, measured: false, usage: NO_USAGE, toolCalls: 0 };
}

export interface WorkerRun {
	readonly runId: string;
	readonly runName: string;
	/** The owner's swarm.workerMaxMinutes, when set. */
	readonly maxMinutes?: number | undefined;
	/** Workers have the web tools: the script's meta does not say web: false. */
	readonly web: boolean;
	/** What they read in place of main's repository: the script's meta.read. */
	readonly read?: readonly string[] | undefined;
	readonly now: () => number;
	/** Whether the run stopped starting agents: no correction then. */
	readonly stopped: () => boolean;
	/** Why a person stopped agent `seq`, when stopped; guards against async stop races. */
	readonly agentStopped?: (seq: number) => string | undefined;
	readonly live: () => void;
	/** Its message board, when its call names one. */
	readonly board?: BoardSeat | undefined;
}

export interface WorkerEnd {
	readonly record: AgentRecord;
	readonly problem?: string;
	readonly value: unknown;
	/** The budget that ended its first run, when a correction then started another, which clears the record's. */
	readonly firstEnd?: string;
	/** A run of it used tools and ended at its turn limit, so what it replied then may be incomplete. */
	readonly atTurnLimit?: boolean;
	/** How its check ended, when its call has one. */
	readonly check?: WorkerCheck | undefined;
}

/** The team's words for a run that ended at its own turn limit (subagents/team.ts countTurn); tests/swarm-run.test.ts pins them. */
const turnLimitReason = (maxTurns: number | undefined): string | undefined => (maxTurns === undefined ? undefined : `at its ${maxTurns}-turn limit`);

/**
 * Whether the run that `record` ended, which made `before` tool calls before it, used all its turns for its work. It counts also when nothing cut
 * it: a worker that knows its limit can hurry its answer into the last turn. A run with no tool call, as a one-turn summary, had all it needed.
 */
const usedAllTurns = (record: AgentRecord, before: number): boolean =>
	record.maxTurns !== undefined && record.budgetEnd === turnLimitReason(record.maxTurns) && record.toolCalls > before;

/** What a worker reads when it goes on after its provider had turned it away. */
const GO_ON = "Your model's provider had turned you away for a while. Go on with your task from where you were, and reply with its result.";

/** A worker that its provider turned away goes on in its own chat, with all it read so far; false when it can't. */
async function goesOn(team: HostTeam, entry: AgentEntry, run: WorkerRun): Promise<boolean> {
	if (!entry.name || team.get(entry.name)?.state !== "failed") return false;
	const sent = team.send(MAIN, entry.name, GO_ON, { swarmRuntime: true });
	// In the same step, before it works again: what teammates posted while it waited.
	run.board?.hand(false);
	return (await sent).ok;
}

const usedSoFar = (entry: AgentEntry): NonNullable<AgentEntry["prior"]> =>
	({ usage: entry.usage, units: entry.units, toolCalls: entry.toolCalls, turns: entry.turns ?? 0, airtimeMs: entry.airtimeMs ?? 0, ...(entry.shares ? { shares: entry.shares } : {}) });

function spawnWorker(team: HostTeam, entry: AgentEntry, prompt: string, plan: AgentPlan, run: WorkerRun): string {
	const spawned = team.spawn({
		task: workerTask(prompt, plan), parent: MAIN, model: plan.model.ref, readOnly: plan.readOnly, ...(plan.shell ? (plan.readOnly ? { readOnlyShell: true } : { swarmShell: true }) : {}), ...(plan.check ? { check: plan.check } : {}),
		...(plan.worktree ? { isolation: "worktree" as const } : {}), fork: false, blocking: false, swarm: run.runId, ...(plan.maxTurns === undefined ? {} : { maxTurns: plan.maxTurns }),
		...(run.maxMinutes === undefined ? {} : { maxMinutes: run.maxMinutes }), name: workerName(run.runName, entry.seq), ...(run.web ? { swarmWeb: true } : {}), ...(run.read ? { swarmRead: run.read } : {}), ...(run.board ? { swarmBoard: run.board.id } : {}),
	});
	if (!spawned.ok) throw new Error(`the team refused the worker: ${spawned.error}`);
	return spawned.record.name;
}

function stopReasonFor(entry: AgentEntry, run: WorkerRun): string | undefined {
	const why = run.agentStopped?.(entry.seq);
	if (why !== undefined) return why;
	return entry.state === "stopped" ? (entry.reason ?? "the user stopped it") : undefined;
}

function stoppedRecord(team: HostTeam, entry: AgentEntry, reason: string, now: number): AgentRecord {
	const existing = entry.name ? team.get(entry.name) : undefined;
	if (existing) return { ...existing, state: "stopped", stopReason: reason, endedAt: existing.endedAt ?? now };
	return {
		name: entry.name ?? "",
		parent: MAIN,
		depth: 1,
		task: "",
		model: entry.model,
		readOnly: true,
		fork: false,
		blocking: false,
		state: "stopped",
		createdAt: now,
		endedAt: now,
		activity: null,
		stopReason: reason,
		usage: entry.usage,
		toolCalls: entry.toolCalls,
		runs: 0,
	};
}

/**
 * The result of a worker on a board. A post can come after its reply, and then it replies again, so with a schema the last reply that passes
 * counts. The report has only the longest reply and those after it, and also what a turn that broke had written (subagents/sessions.ts), so this
 * reads the replies themselves.
 */
function lastResult(team: HostTeam, { name, report, state }: AgentRecord, plan: AgentPlan): Checked {
	const replies = team.messages(name).filter(finalText);
	const passed = plan.schema && [...replies].reverse().map((reply) => resultOf(finalText(reply), plan)).find((checked) => checked.ok);
	return passed || resultOf(state === "failed" ? reportOf(name, replies) : report, plan);
}

/** What a worker with a check said to its last prompt, or nothing when that reply is empty or cut: what it said before is about work that has changed since. */
const lastReply = (team: HostTeam, name: string): string =>
	finalText(team.messages(name).findLast((message) => ["user", "assistant"].includes((message as { role?: string }).role ?? "")) ?? {});

/** Runs one worker and waits for its end: its reply, or its checked JSON after at most one correction. What goes before what with a check is in worker-check.ts. */
export async function runWorker(team: HostTeam, entry: AgentEntry, prompt: string, plan: AgentPlan, run: WorkerRun): Promise<WorkerEnd> {
	if (plan.check) entry.check = NOT_CHECKED;
	const preStop = stopReasonFor(entry, run);
	if (preStop !== undefined) return { record: stoppedRecord(team, entry, preStop, run.now()), value: null };
	const calls = entry.name ? team.get(entry.name)?.toolCalls ?? 0 : 0;
	const again = await goesOn(team, entry, run);
	const postStop = stopReasonFor(entry, run);
	if (postStop !== undefined) {
		if (again && entry.name) await team.stop(entry.name, { by: MAIN, reason: postStop });
		return { record: stoppedRecord(team, entry, postStop, run.now()), value: null };
	}
	// A new worker for the same agent counts on from what the earlier ones used.
	if (!again && entry.name) entry.prior = usedSoFar(entry);
	const name = again && entry.name ? entry.name : spawnWorker(team, entry, prompt, plan, run);
	entry.name = name;
	entry.state = "live";
	delete entry.reason;
	entry.startedAt = run.now();
	if (!again) run.board?.hand(true);
	run.live();
	const result = (ended: AgentRecord) => (plan.check ? resultOf(lastReply(team, name), plan) : run.board ? lastResult(team, ended, plan) : resultOf(ended.report, plan));
	let record = await team.whenDone(name);
	let checked = result(record);
	let check = plan.check && workerCheck(record);
	let first: { firstEnd?: string } = {};
	let atTurnLimit = usedAllTurns(record, again ? calls : 0);
	if (!checked.ok && plan.schema && check?.passed !== false && record.state === "idle" && !run.stopped() && run.agentStopped?.(entry.seq) === undefined) {
		const sent = await team.send(MAIN, name, correction(checked.error), { swarmRuntime: true });
		if (sent.ok) {
			first = record.budgetEnd ? { firstEnd: record.budgetEnd } : {};
			const before = record.toolCalls;
			record = await team.whenDone(name);
			atTurnLimit ||= usedAllTurns(record, before);
			checked = result(record);
			check = plan.check && workerCheck(record);
		}
	}
	if (check?.passed === false) return { record, problem: `its ${checkText(check)}`, value: null, atTurnLimit, check, ...first };
	// A post that comes after a worker's final reply only lets it reply again: when that turn breaks, the reply it gave still counts.
	if (run.board && record.state === "failed" && checked.ok) record = { ...record, state: "idle" };
	if (checked.ok) return { record, value: checked.value, atTurnLimit, check, ...first };
	// The checker's words quote the reply (its keys, its JSON), and the reason goes into main's report as a fact; the worker got them in its correction (review M4 round 2, M1).
	return { record, problem: checked.error === NO_REPLY ? NO_REPLY : SCHEMA_MISS, value: null, atTurnLimit, check, ...first };
}

/** Why an agent whose reply missed its schema failed, in the runtime's own words. */
export const SCHEMA_MISS = "its reply did not match its schema";

export interface Restarts {
	/** Whether a person asked to restart agent `seq`; asking is used up. */
	take(seq: number): boolean;
	/** Why the caps refuse one more start, if they do. */
	refuse(): string | undefined;
	log(text: string): void;
	ended(record: AgentRecord): void;
}

/** Runs the agent's worker, and again for each restart a person asked for while the caps allow; what earlier workers used stays on the entry. */
export async function runWithRestarts(team: () => HostTeam, entry: AgentEntry, prompt: string, plan: AgentPlan, run: WorkerRun, restarts: Restarts): Promise<WorkerEnd> {
	let end = await runWorker(team(), entry, prompt, plan, run);
	restarts.ended(end.record);
	while (restarts.take(entry.seq)) {
		if (run.agentStopped?.(entry.seq) !== undefined) break;
		// A worker that ended on its own before the restart's stop reached it keeps its result (review M2 round 1, L2).
		if (end.record.state !== "stopped") { restarts.log(`agent ${entry.seq} ended before its restart reached it; its result stays`); break; }
		const refused = restarts.refuse();
		if (refused) { restarts.log(`agent ${entry.seq} was not restarted: ${refused}`); break; }
		entry.restarts = (entry.restarts ?? 0) + 1;
		end = await runWorker(team(), entry, prompt, plan, run);
		restarts.ended(end.record);
	}
	return end;
}

/** Waits for the agents in flight, at most `ms`: a worker that never ends must not hold back the report (review round 3). Those still live then fail. */
export async function drainAgents(inFlight: ReadonlySet<Promise<unknown>>, timers: Timers, ms: number, agents: readonly AgentEntry[], now: () => number): Promise<void> {
	let timer: unknown;
	const late = new Promise<void>((resolve) => { timer = timers.set(resolve, ms); });
	const settled = (async () => { while (inFlight.size > 0) await Promise.allSettled([...inFlight]); })();
	await Promise.race([settled, late]);
	timers.clear(timer);
	markUnended(agents, `it did not end within ${ms / 1000} s after its run ended`, now());
}

/** An ended worker's record into its entry. */
export function settleEntry(entry: AgentEntry, end: WorkerEnd, now: number): void {
	const { record } = end;
	// A check's own words name the limit already.
	const problem = end.problem !== undefined && end.atTurnLimit && end.check?.passed !== false ? `${end.problem}; it ended ${turnLimitReason(record.maxTurns)}` : end.problem;
	const ended = record.state === "idle" && problem === undefined;
	entry.state = ended ? "done" : record.state === "stopped" ? "stopped" : "failed";
	entry.endedAt = record.endedAt ?? now;
	// The team cut it at a time budget or a window: its reply may be short, so a resume runs it again (review M3 round 2, M1). Its own
	// turn limit is the budget the script gave it, and the preamble asks for the result in the last reply; the hash covers maxTurns (round 3, M1).
	const limit = turnLimitReason(record.maxTurns);
	const ends = [end.firstEnd, record.budgetEnd].filter((why) => why !== undefined);
	if (ended && ends.some((why) => why !== limit)) entry.wrapped = true;
	if (end.atTurnLimit) entry.atTurnLimit = record.maxTurns;
	else delete entry.atTurnLimit;
	delete entry.checking;
	if (end.check) entry.check = end.check;
	if (entry.state === "stopped") entry.reason = `stopped: ${record.stopReason ?? "its run stopped it"}`;
	// A worker that failed says why itself; "no reply" is only what that left behind.
	else if (!ended) entry.reason = (record.state !== "idle" ? record.error : undefined) ?? problem ?? record.error ?? record.stopReason ?? `it ended ${record.state}`;
	if (record.worktree) {
		entry.worktree = record.worktree.path;
		entry.apply = record.worktreeReport ?? worktreeFooter(record.worktree);
	}
}

/** Stops each live worker once (`sent` keeps the names); with no team left, there is none to stop. */
export function stopWorkers(agents: readonly AgentEntry[], team: HostTeam | null, sent: Set<string>, reason?: string): void {
	for (const entry of agents) {
		if (entry.state !== "live" || !entry.name || !team || sent.has(entry.name)) continue;
		sent.add(entry.name);
		void team.stop(entry.name, { by: MAIN, ...(reason ? { reason } : {}) });
	}
}

/** Tells each live worker to wrap up: tools blocked, then its reply, which the entry marks as maybe cut short (M3). */
export function wrapUpWorkers(agents: readonly AgentEntry[], team: HostTeam | null, why: string): void {
	for (const entry of agents) {
		if (entry.state !== "live" || !entry.name || !team) continue;
		entry.wrapped = true;
		team.wrapUp(entry.name, why);
	}
}

/** Entries still live or queued when the run gives up waiting for them: failed, with why. */
export function markUnended(entries: readonly AgentEntry[], reason: string, now: number): void {
	for (const entry of entries) {
		if (entry.state !== "live" && entry.state !== "queued") continue;
		entry.state = "failed";
		entry.reason = reason;
		entry.endedAt = now;
	}
}
