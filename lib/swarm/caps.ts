/**
 * A swarm run's caps, as one state that only events change: an agent asks to
 * start, starts, ends; Go units come in; a usage window gives a new reading;
 * time passes. The first cap a run crosses stops it for good: no agent starts
 * after that, whatever comes next. The scheduler (scheduler.ts) asks before
 * every start, so no order of events lets a run start more agents, run more
 * at once, or start one past its allowance.
 *
 * Caps, from answer 1351: agents per run, agents at once, wall minutes, and
 * for each provider the run uses, half of one 5-hour window: Go by allowance
 * units, every other windowed provider by how far its window percent rose
 * since the run started, or the percent it reached. A local model is free,
 * runs up to its own limit on the machine, and only in its hours.
 */
import { ModelHolds } from "./model-holds.ts";
import { localModelOf, type SwarmConfig } from "./config.ts";
import { localOpen, type ProviderKind } from "./models.ts";
import { unitDecimals } from "./allowance.ts";

export interface CapLimits {
	readonly maxAgents: number;
	readonly maxConcurrent: number;
	/** Epoch milliseconds after which no agent starts. */
	readonly deadline: number;
	/** Go allowance units the run may use; undefined: no Go cap known (the plan says so). */
	readonly goUnits?: number;
	/** Points a window may rise during the run, and the percent at which no agent starts. */
	readonly windowRise: number;
	readonly windowMax: number;
	/** A local model's limit at once on the machine and its hours (swarm.localModels); a model with none never runs. */
	local(model: string | undefined): LocalLimit;
	/** List dollars the run may spend on a windowed provider that had no reading when its first agent asked to start (M2). */
	readonly fallbackCostUsd?: number;
	/** The machine's local slots, which every run and session shares (local-slots.ts); none in tests that leave them out. */
	readonly machine?: MachineSlots;
	/** The Go window guard across runs and sessions (M4); none in tests that leave it out. */
	readonly goGate?: GoGate;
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

/** The Go units a run may use: its share of the window, or the lower cap its script set (M4). */
export const goCapUnits = (config: Pick<SwarmConfig, "allowanceShare" | "maxGoUnits">, windowUnits: number): number => Math.min(windowUnits * config.allowanceShare, config.maxGoUnits ?? Number.POSITIVE_INFINITY);

/** A run's limits from its config: its share of the Go window, the local hours, and the machine's local slots when there are any. */
export function capLimits(config: SwarmConfig, startedAt: number, windowUnits: number, machine?: MachineSlots, goGate?: GoGate): CapLimits {
	return {
		maxAgents: config.maxAgents, maxConcurrent: config.maxConcurrent, deadline: startedAt + config.maxWallMinutes * 60_000,
		goUnits: goCapUnits(config, windowUnits), windowRise: config.windowRisePct, windowMax: config.windowMaxPct,
		local: (model) => {
			const listed = localModelOf(config, model);
			if (!listed) return CLOSED;
			return listed.bad === undefined ? { max: listed.maxConcurrent, open: (now) => localOpen(now, listed) } : { max: 0, open: () => false, never: `its swarm.localModels entry ${listed.bad}` };
		},
		fallbackCostUsd: config.fallbackCostUsd, ...(machine ? { machine } : {}), ...(goGate ? { goGate } : {}),
	};
}

/**
 * The Go window guard across runs and sessions (M4, go-guard.ts): asked
 * before each Go start, and told the run's live Go agents and its spend.
 */
export interface GoGate {
	/** Why no Go agent may start now, or undefined. */
	refusal(now: number): string | undefined;
	/** The run's live Go agents now. */
	live(count: number): void;
	/** Go units the run used. */
	spent(units: number): void;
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

interface Window { start?: number; now?: number }

export class RunCaps {
	readonly limits: CapLimits;
	private started = 0;
	private readonly live = new Map<number, AgentSlot>();
	private goUsed = 0;
	private readonly windows = new Map<string, Window>();
	private agentCapped = false;
	/** Nothing starts any more, also no agent that the agent cap has counted. */
	private final = false;
	/** Providers the run has started an agent on, or asked to. */
	private readonly used = new Set<string>();
	/** Windowed providers with no reading at their first agent: a list-dollar cap watches them instead (M2). */
	private readonly costCapped = new Set<string>();
	private readonly costs = new Map<string, number>();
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
	window(provider: string): { start?: number; now?: number } { return { ...this.windows.get(provider) }; }
	/** The providers under the list-dollar cap, each with what the run spent on it. */
	costCaps(): Array<{ provider: string; spent: number; cap: number }> {
		const cap = this.limits.fallbackCostUsd;
		return cap === undefined ? [] : [...this.costCapped].map((provider) => ({ provider, spent: this.costs.get(provider) ?? 0, cap }));
	}

	/** Whether an agent on `slot` may start now. Asking counts its provider as used, so its window is watched; `job` names a local agent's machine claim. */
	admit(slot: AgentSlot, now: number, job = 0): Admission {
		this.used.add(slot.provider);
		if (slot.kind === "window" && this.windows.get(slot.provider)?.start === undefined && this.limits.fallbackCostUsd !== undefined) this.costCapped.add(slot.provider);
		const reason = slot.again ? this.stopsAgain(now) ?? (this.agentCapped ? undefined : this.crossed(now, false)) : this.stopReason ?? this.crossed(now, true);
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
		if (slot.kind === "go") return this.admitGo(now);
		return slot.kind === "local" ? this.admitLocal(job, slot.model) : { verdict: "start" };
	}

	/** A Go agent, if the window across runs and sessions has room for it (M4); a refusal stops the run, as a spend cap does. */
	private admitGo(now: number): Admission {
		const reason = this.limits.goGate?.refusal(now);
		if (reason === undefined) return { verdict: "start" };
		this.stopReason = reason;
		this.stopAt = now;
		this.final = true;
		return { verdict: "stopped", reason };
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
	start(id: number, slot: AgentSlot, asked: number): void {
		if (this.live.has(id)) throw new Error(`Agent ${id} has already started.`);
		if (!slot.again) this.started++;
		this.live.set(id, slot);
		this.holds.started(heldAs(slot), { job: id, agent: slot.agent }, asked);
		this.claiming.delete(id);
		if (slot.kind === "go") this.limits.goGate?.live(this.liveOf("go"));
	}

	end(id: number): void {
		const slot = this.live.get(id);
		const kind = slot?.kind;
		if (slot) this.holds.ended(heldAs(slot), id);
		if (kind === "local") this.limits.machine?.release(id);
		this.live.delete(id);
		if (kind === "go") this.limits.goGate?.live(this.liveOf("go"));
	}

	/** Go allowance units that came in; returns the cap the run crossed, if one. */
	addUnits(units: number, now: number): string | undefined {
		if (Number.isFinite(units) && units > 0) {
			this.goUsed += units;
			this.limits.goGate?.spent(units);
		}
		return this.check(now);
	}

	/** A provider's list cost so far (the highest total seen); returns the cap the run crossed, if one. */
	addCost(provider: string, total: number, now: number): string | undefined {
		if (Number.isFinite(total) && total > (this.costs.get(provider) ?? 0)) this.costs.set(provider, total);
		return this.check(now);
	}

	/** One more start for an agent that is live again in its own slot (a restart); returns why not, past the agent cap or after a stop. */
	restart(now: number, kind?: ProviderKind): string | undefined {
		const reason = this.stopReason ?? this.overSpend(now);
		if (reason) return `the run stopped starting agents: ${reason}`;
		// A restarted Go worker can spend another agent's share, so it asks the Go window guard as a start does (M4); a refusal stops only the restart.
		const window = kind === "go" ? this.limits.goGate?.refusal(now) : undefined;
		if (window) return `no Go agent starts now: ${window}`;
		if (this.started >= this.limits.maxAgents) return `a restart would pass the agent cap of ${this.limits.maxAgents}`;
		this.started++;
		return undefined;
	}

	/** A window's percent now; the first reading of a run is its baseline. Returns the cap the run crossed, if one. */
	reading(provider: string, pct: number, now: number): string | undefined {
		if (!Number.isFinite(pct)) return this.check(now);
		const window = this.windows.get(provider) ?? {};
		this.windows.set(provider, { start: window.start ?? pct, now: pct });
		return this.check(now);
	}

	/** Stops the run if a cap is crossed now; returns why it stopped, if it has. */
	check(now: number): string | undefined {
		return this.stopReason ?? this.crossed(now, false);
	}

	/** Why an agent that started before can't go on now, if so. The agent cap has counted it, so that cap alone does not keep it back. */
	stopsAgain(now: number): string | undefined {
		return this.agentCapped && !this.final ? this.overSpend(now) : this.stopReason;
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
			: starting && this.started >= limits.maxAgents ? this.agentCap()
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
		return this.costCrossed() ?? this.windowCrossed();
	}

	private costCrossed(): string | undefined {
		for (const { provider, spent, cap } of this.costCaps()) {
			if (spent >= cap) return `it spent $${spent.toFixed(2)} of its $${cap.toFixed(2)} list-cost cap on ${provider}, which had no 5-hour reading`;
		}
		return undefined;
	}

	private agentCap(): string {
		this.agentCapped = true;
		return `it reached its cap of ${this.limits.maxAgents} agents`;
	}

	private windowCrossed(): string | undefined {
		for (const provider of this.used) {
			const window = this.windows.get(provider);
			if (window?.now === undefined) continue;
			if (window.now >= this.limits.windowMax) return `the ${provider} 5-hour window reached ${window.now}%`;
			if (window.start !== undefined && window.now - window.start >= this.limits.windowRise) return `the ${provider} 5-hour window rose ${window.now - window.start} points during the run`;
		}
		return undefined;
	}
}
