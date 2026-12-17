/**
 * One swarm worker in the subagent team: its entry in the run, its spawn,
 * the one correction a reply that missed its schema gets, and its end.
 */
import { MAIN, NAME_MAX } from "../subagents/names.ts";
import type { HostTeam } from "../subagents/contract.ts";
import { type AgentRecord, NO_USAGE } from "../subagents/types.ts";
import { worktreeFooter } from "../subagents/worktree.ts";
import { type AgentPlan, correction, resultOf, workerTask } from "./calls.ts";
import { HARD_MAX } from "./config.ts";
import { type AgentEntry, PROMPT_KEEP } from "./report.ts";

/** A worker's name in the team: the run's name cut so that `-<seq>` fits the team's limit (subagents/names.ts). */
export const workerName = (run: string, seq: number): string => `${run.slice(0, NAME_MAX - 1 - String(HARD_MAX.agents).length).replace(/-+$/, "")}-${seq}`;

export function newEntry(seq: number, plan: AgentPlan, phase: string | undefined, vote: boolean, prompt = ""): AgentEntry {
	return { seq, label: plan.label ?? `agent ${seq}`, phase, model: plan.model.ref, modelLabel: plan.model.label, kind: plan.model.kind, provider: plan.model.provider, vote,
		...(prompt ? { prompt: prompt.slice(0, PROMPT_KEEP) } : {}),
		state: "queued", units: 0, measured: false, usage: NO_USAGE, toolCalls: 0 };
}

export interface WorkerRun {
	readonly runId: string;
	readonly runName: string;
	readonly maxMinutes: number;
	/** The script's meta web: workers get the web tools only then. */
	readonly web: boolean;
	readonly now: () => number;
	/** Whether the run stopped starting agents: no correction then. */
	readonly stopped: () => boolean;
	readonly live: () => void;
}

export interface WorkerEnd { readonly record: AgentRecord; readonly problem?: string; readonly value: unknown }

/** Runs one worker and waits for its end: its reply, or its checked JSON after at most one correction. */
export async function runWorker(team: HostTeam, entry: AgentEntry, prompt: string, plan: AgentPlan, run: WorkerRun): Promise<WorkerEnd> {
	const spawned = team.spawn({
		task: workerTask(prompt, plan), parent: MAIN, model: plan.model.ref, readOnly: plan.readOnly, ...(plan.shell ? { readOnlyShell: true } : {}),
		...(plan.worktree ? { isolation: "worktree" as const } : {}), fork: false, blocking: false, swarm: run.runId, maxTurns: plan.maxTurns,
		maxMinutes: run.maxMinutes, name: workerName(run.runName, entry.seq), ...(run.web ? { swarmWeb: true } : {}),
	});
	if (!spawned.ok) throw new Error(`the team refused the worker: ${spawned.error}`);
	entry.name = spawned.record.name;
	entry.state = "live";
	entry.startedAt = run.now();
	run.live();
	let record = await team.whenDone(entry.name);
	let checked = resultOf(record.report, plan);
	if (!checked.ok && plan.schema && record.state === "idle" && !run.stopped()) {
		const sent = await team.send(MAIN, entry.name, correction(checked.error), { swarmRuntime: true });
		if (sent.ok) {
			record = await team.whenDone(entry.name);
			checked = resultOf(record.report, plan);
		}
	}
	return checked.ok ? { record, value: checked.value } : { record, problem: checked.error, value: null };
}

/** An ended worker's record into its entry. */
export function settleEntry(entry: AgentEntry, end: WorkerEnd, now: number): void {
	const { record, problem } = end;
	const ended = record.state === "idle" && problem === undefined;
	entry.state = ended ? "done" : record.state === "stopped" ? "stopped" : "failed";
	entry.endedAt = record.endedAt ?? now;
	if (entry.state === "stopped") entry.reason = `stopped: ${record.stopReason ?? "its run stopped it"}`;
	// A worker that failed says why itself; "no reply" is only what that left behind.
	else if (!ended) entry.reason = (record.state !== "idle" ? record.error : undefined) ?? problem ?? record.error ?? record.stopReason ?? `it ended ${record.state}`;
	if (record.worktree) {
		entry.worktree = record.worktree.path;
		entry.apply = record.worktreeReport ?? worktreeFooter(record.worktree);
	}
}

/** Entries still live or queued when the run gives up waiting for them: failed, with why. */
export function markUnended(entries: readonly AgentEntry[], reason: string): void {
	for (const entry of entries) {
		if (entry.state !== "live" && entry.state !== "queued") continue;
		entry.state = "failed";
		entry.reason = reason;
	}
}
