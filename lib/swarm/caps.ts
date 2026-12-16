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
 * since the run started, or the percent it reached. The local model is free,
 * runs two at a time, and only in its hours.
 */
import type { ProviderKind } from "./models.ts";

export interface CapLimits {
	readonly maxAgents: number;
	readonly maxConcurrent: number;
	/** Epoch milliseconds after which no agent starts. */
	readonly deadline: number;
	/** Go allowance units the run may use; undefined: no Go cap known (the card says so). */
	readonly goUnits?: number;
	/** Points a window may rise during the run, and the percent at which no agent starts. */
	readonly windowRise: number;
	readonly windowMax: number;
	readonly localMax: number;
	localOpen(now: number): boolean;
}

export type Admission =
	| { readonly verdict: "start" }
	| { readonly verdict: "wait" }
	/** This agent can't run; the run goes on. */
	| { readonly verdict: "refuse"; readonly reason: string }
	/** The run reached a cap: no agent starts from now on. */
	| { readonly verdict: "stopped"; readonly reason: string };

export interface AgentSlot {
	readonly kind: ProviderKind;
	readonly provider: string;
}

interface Window { start?: number; now?: number }

export class RunCaps {
	readonly limits: CapLimits;
	private started = 0;
	private readonly live = new Map<number, AgentSlot>();
	private goUsed = 0;
	private readonly windows = new Map<string, Window>();
	private agentCapped = false;
	/** Providers the run has started an agent on, or asked to. */
	private readonly used = new Set<string>();
	private stopReason: string | undefined;

	constructor(limits: CapLimits) {
		this.limits = limits;
	}

	/** Why the run stopped, once it has. */
	get stopped(): string | undefined {
		return this.stopReason;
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

	/** Whether an agent on `slot` may start now. Asking counts its provider as used, so its window is watched. */
	admit(slot: AgentSlot, now: number): Admission {
		this.used.add(slot.provider);
		const reason = this.stopReason ?? this.crossed(now, true);
		if (reason) return { verdict: "stopped", reason };
		if (slot.kind === "local" && !this.limits.localOpen(now)) return { verdict: "refuse", reason: "the local model runs only in its hours" };
		if (this.live.size >= this.limits.maxConcurrent) return { verdict: "wait" };
		if (slot.kind === "local" && this.liveOf("local") >= this.limits.localMax) return { verdict: "wait" };
		return { verdict: "start" };
	}

	/** Call only after `admit` said start. */
	start(id: number, slot: AgentSlot): void {
		if (this.live.has(id)) throw new Error(`Agent ${id} has already started.`);
		this.started++;
		this.live.set(id, slot);
	}

	end(id: number): void {
		this.live.delete(id);
	}

	/** Go allowance units that came in; returns the cap the run crossed, if one. */
	addUnits(units: number, now: number): string | undefined {
		if (Number.isFinite(units) && units > 0) this.goUsed += units;
		return this.check(now);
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

	/** Stops the run for `reason` (a stop the user asked for, a failed script); the first reason stays. */
	stop(reason: string): void {
		this.stopReason ??= reason;
	}

	/** The cap crossed now, which stops the run; `starting` counts the agent about to start against the agent cap. */
	private crossed(now: number, starting: boolean): string | undefined {
		const { limits } = this;
		const reason = now >= limits.deadline ? "it reached its wall-time cap"
			: starting && this.started >= limits.maxAgents ? this.agentCap()
				: limits.goUnits !== undefined && this.goUsed >= limits.goUnits ? `it used ${this.goUsed.toFixed(2)} of its ${limits.goUnits.toFixed(2)} Go allowance units`
					: this.windowCrossed();
		if (reason) this.stopReason = reason;
		return reason;
	}

	/** A spend or time cap crossed now, without stopping the run: after the agent cap, live workers still answer to these. */
	overSpend(now: number): string | undefined {
		const { limits } = this;
		if (now >= limits.deadline) return "it reached its wall-time cap";
		if (limits.goUnits !== undefined && this.goUsed >= limits.goUnits) return `it used ${this.goUsed.toFixed(2)} of its ${limits.goUnits.toFixed(2)} Go allowance units`;
		return this.windowCrossed();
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
