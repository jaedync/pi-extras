/**
 * What a person can do to a running swarm from the /swarm overlay (M2): hold
 * new starts and let them go, stop one agent (a queued one never starts, a
 * live one stops now), and restart a live agent on the same task, as one more
 * start against the agent cap. Also the vote tally the overlay shows.
 */
import { MAIN } from "../subagents/names.ts";
import type { HostTeam } from "../subagents/contract.ts";
import { localRefusal, type RunCaps } from "./caps.ts";
import type { AgentEntry } from "./report.ts";
import type { Scheduler } from "./scheduler.ts";

export interface ControlDeps {
	readonly agents: readonly AgentEntry[];
	readonly scheduler: Pick<Scheduler<unknown>, "cancel" | "hold" | "paused">;
	readonly caps: Pick<RunCaps, "stopped" | "full" | "limits">;
	readonly team: () => HostTeam | null;
	/** Whether the run still starts agents: a pause means nothing after it ends. */
	readonly running: () => boolean;
	readonly changed: () => void;
	readonly now: () => number;
	readonly clearTurnedAway?: (seq: number) => void;
}

export interface Tally { readonly verified: number; readonly refuted: number; readonly unverified: number }

export class RunControls {
	private readonly deps: ControlDeps;
	/** Each queued agent's job in the scheduler, by its seq. */
	private readonly jobs = new Map<number, number>();
	/** Live agents a person asked to restart. */
	private readonly restarting = new Set<number>();
	/** Agents a person asked to stop, with the stop reason. */
	private readonly stoppedAgents = new Map<number, string>();
	/** Each vote() call's verdict, by the phase it was asked in. */
	private readonly verdicts: Array<{ phase: string | undefined; verdict: boolean | null }> = [];

	constructor(deps: ControlDeps) {
		this.deps = deps;
	}

	/** Whether new starts are held; live agents go on. */
	get paused(): boolean {
		return this.deps.scheduler.paused;
	}

	pause(): void {
		if (!this.deps.running()) return;
		this.deps.scheduler.hold(true);
		this.deps.changed();
	}

	resume(): void {
		this.deps.scheduler.hold(false);
		this.deps.changed();
	}

	/** The agent `seq` waits in line as job `id`, until `settled`. */
	queued(seq: number, id: number): void {
		this.jobs.set(seq, id);
	}

	settled(seq: number): void {
		this.jobs.delete(seq);
	}

	/** Stops one agent; returns why it can't, if so. */
	async stopAgent(seq: number, why = "the user stopped it"): Promise<string | undefined> {
		const entry = this.deps.agents[seq - 1];
		if (!entry || (entry.state !== "queued" && entry.state !== "live")) return `agent ${seq} is not queued or live`;
		if (entry.state === "queued") {
			this.stoppedAgents.set(seq, why);
			entry.state = "stopped";
			delete entry.turnedAway;
			this.deps.clearTurnedAway?.(seq);
			entry.reason = `stopped ${entry.startedAt === undefined ? "before it started" : "while it waited for its provider"}: ${why}`;
			this.deps.scheduler.cancel(this.jobs.get(seq) ?? -1, entry.reason);
			this.deps.changed();
			return undefined;
		}
		this.stoppedAgents.set(seq, why);
		this.restarting.delete(seq);
		delete entry.turnedAway;
		this.deps.clearTurnedAway?.(seq);
		await this.deps.team()?.stop(entry.name ?? "", { by: MAIN, reason: why });
		return undefined;
	}

	/** Whether a person asked to stop agent `seq`. */
	isStopped(seq: number): boolean {
		return this.stoppedAgents.has(seq);
	}

	/** Why a person stopped agent `seq`, when stopped. */
	stopReasonOf(seq: number): string | undefined {
		return this.stoppedAgents.get(seq);
	}

	/** Stops a live agent so that its run starts it again; returns why it can't, if so. The run checks the caps again before the new start. */
	async restartAgent(seq: number): Promise<string | undefined> {
		const entry = this.deps.agents[seq - 1];
		const { caps } = this.deps;
		if (!entry || entry.state !== "live" || !entry.name) return `agent ${seq} is not live`;
		if (caps.stopped) return `the run stopped starting agents: ${caps.stopped}`;
		const refused = this.restartRefusal(entry);
		if (refused) return refused;
		if (caps.full()) return `a restart would pass the agent cap of ${caps.limits.maxAgents}`;
		this.restarting.add(seq);
		await this.deps.team()?.stop(entry.name, { by: MAIN, reason: "the user restarted it" });
		return undefined;
	}

	/** Why a restart can't start now, apart from the caps: a pause holds it, and a local agent waits for the local hours (review M2 round 1, L2). */
	restartRefusal(entry: Pick<AgentEntry, "kind" | "model">): string | undefined {
		if (this.paused) return "the run holds new starts, and a restart is a new start; resume the run first";
		return entry.kind === "local" ? localRefusal(this.deps.caps.limits.local(entry.model), entry.model, this.deps.now()) : undefined;
	}

	/** Whether the agent's worker ended for a restart; asking takes the request. */
	takeRestart(seq: number): boolean {
		return this.restarting.delete(seq);
	}

	voted(phase: string | undefined, verdict: boolean | null): void {
		this.verdicts.push({ phase, verdict });
		this.deps.changed();
	}

	/** The verdicts of the vote() calls asked in `phase`. */
	tally(phase: string | undefined): Tally {
		const own = this.verdicts.filter((vote) => vote.phase === phase);
		const count = (verdict: boolean | null) => own.filter((vote) => vote.verdict === verdict).length;
		return { verified: count(true), refuted: count(false), unverified: count(null) };
	}
}
