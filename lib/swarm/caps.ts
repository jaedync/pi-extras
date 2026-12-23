/**
 * A swarm run's limits, as one state that only events change: an agent asks
 * to start, starts, ends; Go units come in; time passes. By default only the
 * agents at once are limited, and a provider that turns agents away keeps its
 * own ones waiting (model-holds.ts). The owner's config or the script's
 * meta.caps can set more: agents per run, wall minutes, Go units. The first
 * of those that a run reaches stops it for good: no agent starts after that,
 * whatever comes next. The scheduler (scheduler.ts) asks before every start,
 * so no order of events lets a run start more agents, or more at once.
 *
 * No usage window stops a run by itself (owner, 2026-12-23): only the
 * provider knows what it still takes, and it says so by refusing. A local
 * model runs up to its own limit on the machine, and only in its hours.
 */
import { ModelHolds } from "./model-holds.ts";
import { localModelOf, type SwarmConfig } from "./config.ts";
import { localOpen, type ProviderKind } from "./models.ts";
import { unitDecimals } from "./allowance.ts";

export interface CapLimits {
	/** Agents the run may start; undefined: no limit. */
	readonly maxAgents?: number;
	readonly maxConcurrent: number;
	/** Epoch milliseconds after which no agent starts; infinite for a run with no time limit. */
	readonly deadline: number;
	/** Go allowance units the run may use, when its script set a cap (M4). */
	readonly goUnits?: number;
	/** A local model's limit at once on the machine and its hours (swarm.localModels); a model with none never runs. */
	local(model: string | undefined): LocalLimit;
	/** The machine's local slots, which every run and session shares (local-slots.ts); none in tests that leave them out. */
	readonly machine?: MachineSlots;
}

export interface LocalLimit {
	readonly max: number;
	open(now: number): boolean;
	/** Why the model never runs: its swarm.localModels entry can't be used (review local, 1). */
	readonly never?: string;
}

const CLOSED: LocalLimit = { max: 0, open: () => false, never: "it is not in swarm.localModels" };

/** Why a local agent on `model` may not start now, or undefined when its hours are open. */
export function localRefusal(limit: LocalLimit, model: string | undefined, now: number): string | undefined {
	const name = model ?? "the local model";
	if (limit.never !== undefined) return `${name} never runs: ${limit.never}`;
	return limit.open(now) ? undefined : `${name} runs only in its hours`;
}

/** A run's limits: those its config and its script set, the local hours, and the machine's local slots when there are any. */
export function capLimits(config: SwarmConfig, startedAt: number, machine?: MachineSlots): CapLimits {
	return {
		maxConcurrent: config.maxConcurrent, deadline: config.maxWallMinutes === undefined ? Number.POSITIVE_INFINITY : startedAt + config.maxWallMinutes * 60_000,
		...(config.maxAgents === undefined ? {} : { maxAgents: config.maxAgents }), ...(config.maxGoUnits === undefined ? {} : { goUnits: config.maxGoUnits }),
		local: (model) => {
			const listed = localModelOf(config, model);
			if (!listed) return CLOSED;
			return listed.bad === undefined ? { max: listed.maxConcurrent, open: (now) => localOpen(now, listed) } : { max: 0, open: () => false, never: `its swarm.localModels entry ${listed.bad}` };
		},
		...(machine ? { machine } : {}),
	};
}

/** This run's view of the machine's local slots, by job id and model: true once the job holds one, or why it can't use them. */
export interface MachineSlots {
	ask(job: number, model?: string, max?: number): boolean | string;
	release(job: number): void;
	/** Gives up every claim of the run, at its end. */
	end?(): void;
}

export type Admission =
	| { readonly verdict: "start" }
	/** `retry`: another session holds what it waits for, so no event of this run frees it; ask again later. */
	| { readonly verdict: "wait"; readonly retry?: boolean }
	/** This agent can't run; the run goes on. */
	| { readonly verdict: "refuse"; readonly reason: string }
	/** The run reached a cap: no agent starts from now on. */
	| { readonly verdict: "stopped"; readonly reason: string };

export interface AgentSlot {
	readonly kind: ProviderKind;
	readonly provider: string;
	/** The model's reference: a local model's limit and hours are its own. */
	readonly model?: string;
	/** Its number in the run: a refused one has a wait of its own (model-holds.ts). */
	readonly agent?: number;
	/** It started before and goes on, so the agent cap has counted it. */
	readonly again?: boolean;
	/** It tried its model while that answered nobody: one that did not try yet goes first. */
	readonly last?: boolean;
}

/** What a refusal holds back: agents on one model. */
export const heldAs = (slot: AgentSlot): string => slot.model ?? slot.provider;

export class RunCaps {
	readonly limits: CapLimits;
	private started = 0;
	private readonly live = new Map<number, AgentSlot>();
	private goUsed = 0;
	private agentCapped = false;
	/** Asked to finish: agents that started go on to their end, and no other starts. */
	private finishing = false;
	/** Nothing starts any more, also no agent that started before. */
	private final = false;
	/** Local jobs with a claim on a machine slot that have not started: at most the local limit, so a run does not fill the machine's line. */
	private readonly claiming = new Map<number, string | undefined>();
	private stopReason: string | undefined;
	private stopAt: number | undefined;

	/** Models that turn agents away: only their own agents wait. */
	readonly holds: ModelHolds;

	constructor(limits: CapLimits) {
		this.limits = limits;
		this.holds = new ModelHolds(limits.deadline);
	}

	/** Why the run stopped, once it has. */
	get stopped(): string | undefined {
		return this.stopReason;
	}

	/** When a cap stopped the run (M4): the time of the event that crossed it; undefined after a stop that no cap made. */
	get stoppedAt(): number | undefined {
		return this.stopAt;
	}

	/** Whether the run stopped at its agent cap: what is live then is within the cap, unlike at a spend or time cap. */
	get atAgentCap(): boolean {
		return this.agentCapped;
	}

	get startedCount(): number { return this.started; }
	get liveCount(): number { return this.live.size; }
	get units(): number { return this.goUsed; }
	liveOf(kind: ProviderKind): number { return [...this.live.values()].filter((slot) => slot.kind === kind).length; }

	/** Whether an agent on `slot` may start now; `job` names a local agent's machine claim. */
	admit(slot: AgentSlot, now: number, job = 0): Admission {
		const reason = slot.again ? this.stopsAgain(now) ?? (this.agentCapped || this.finishing ? undefined : this.crossed(now, false)) : this.stopReason ?? this.crossed(now, true);
		if (reason) return { verdict: "stopped", reason };
		const closed = slot.kind === "local" ? localRefusal(this.limits.local(slot.model), slot.model, now) : undefined;
		if (closed) return { verdict: "refuse", reason: closed };
		if (this.live.size >= this.limits.maxConcurrent) return { verdict: "wait" };
		const held = this.holds.keeps(heldAs(slot), slot.agent, now);
		if (held) {
			// Another session may need the machine slot that it claimed meanwhile.
			this.drop(job);
			return held.refuse !== undefined ? { verdict: "refuse", reason: held.refuse } : { verdict: "wait", retry: true };
		}
		return slot.kind === "local" ? this.admitLocal(job, slot.model) : { verdict: "start" };
	}

	/** A local agent within its model's limit in this run, then on the machine (M2): each local model has its own. */
	private admitLocal(job: number, model: string | undefined): Admission {
		const { max } = this.limits.local(model);
		const live = [...this.live.values()].filter((slot) => slot.kind === "local" && slot.model === model).length;
		const others = [...this.claiming].filter(([id, claimed]) => id !== job && claimed === model).length;
		if (live + others >= max) return { verdict: "wait" };
		const { machine } = this.limits;
		if (!machine) return { verdict: "start" };
		this.claiming.set(job, model);
		const asked = machine.ask(job, model, max);
		if (asked === true) return { verdict: "start" };
		if (asked === false) return { verdict: "wait", retry: true };
		this.drop(job);
		return { verdict: "refuse", reason: asked };
	}

	/** A job left the line without starting: its machine claim, if any, goes. */
	drop(job: number): void {
		if (this.claiming.delete(job)) this.limits.machine?.release(job);
	}

	/** Call only after `admit` said start; `asked`: since when agents on its model stand in line. */
	start(id: number, slot: AgentSlot, asked: number, now = asked): void {
		if (this.live.has(id)) throw new Error(`Agent ${id} has already started.`);
		if (!slot.again) this.started++;
		this.live.set(id, slot);
		this.holds.started(heldAs(slot), { job: id, agent: slot.agent }, asked, now);
		this.claiming.delete(id);
	}

	end(id: number): void {
		const slot = this.live.get(id);
		if (slot) this.holds.ended(heldAs(slot), id);
		if (slot?.kind === "local") this.limits.machine?.release(id);
		this.live.delete(id);
	}

	/** Go allowance units that came in; returns the cap the run crossed, if one. */
	addUnits(units: number, now: number): string | undefined {
		if (Number.isFinite(units) && units > 0) this.goUsed += units;
		return this.check(now);
	}

	/** One more start for an agent that is live again in its own slot (a restart); returns why not, past the agent cap or after a stop. */
	restart(now: number): string | undefined {
		const reason = this.stopReason ?? this.overSpend(now);
		if (reason) return `the run stopped starting agents: ${reason}`;
		if (this.full()) return `a restart would pass the agent cap of ${this.limits.maxAgents}`;
		this.started++;
		return undefined;
	}

	/** Whether the run started all the agents it may. */
	full(): boolean {
		return this.limits.maxAgents !== undefined && this.started >= this.limits.maxAgents;
	}

	/** Stops the run if a cap is crossed now; returns why it stopped, if it has. */
	check(now: number): string | undefined {
		return this.stopReason ?? this.crossed(now, false);
	}

	/** Why an agent that started before can't go on now, if so. The agent cap has counted it, and a run that was asked to finish waits for it, so neither keeps it back. */
	stopsAgain(now: number): string | undefined {
		return (this.agentCapped || this.finishing) && !this.final ? this.overSpend(now) : this.stopReason;
	}

	/** Starts no more agents, for `reason`; those that started go on. */
	finish(reason: string): void {
		this.stopReason ??= reason;
		this.finishing = true;
	}

	/** Stops the run for `reason` (a stop the user asked for, a failed script); the first reason stays. */
	stop(reason: string): void {
		this.stopReason ??= reason;
		this.final = true;
	}

	/** The cap crossed now, which stops the run; `starting` counts the agent about to start against the agent cap. */
	private crossed(now: number, starting: boolean): string | undefined {
		const { limits } = this;
		const reason = now >= limits.deadline ? "it reached its wall-time cap"
			: starting && this.full() ? this.agentCap()
				: this.overSpend(now);
		if (reason) {
			this.stopReason = reason;
			this.stopAt = now;
		}
		return reason;
	}

	/** A spend or time cap crossed now, without stopping the run: after the agent cap, live workers still answer to these. */
	overSpend(now: number): string | undefined {
		const { limits } = this;
		if (now >= limits.deadline) return "it reached its wall-time cap";
		if (limits.goUnits !== undefined && this.goUsed >= limits.goUnits) return `it used ${this.goUsed.toFixed(unitDecimals(limits.goUnits))} of its ${limits.goUnits.toFixed(unitDecimals(limits.goUnits))} Go allowance units`;
		return undefined;
	}

	private agentCap(): string {
		this.agentCapped = true;
		return `it reached its cap of ${this.limits.maxAgents} agents`;
	}
}
