/**
 * A swarm run's spend: each Go worker's allowance units into the run's total
 * and its cap, and each provider's 5-hour window from the run's start, which
 * the rise cap counts from.
 */
import type { AgentRecord, Usage } from "../subagents/types.ts";
import { type GoWindow, workerUnits } from "./allowance.ts";
import type { RunCaps } from "./caps.ts";
import type { SwarmConfig } from "./config.ts";
import { resolveWorkerModel } from "./models.ts";
import type { AgentEntry } from "./report.ts";

export interface MeterDeps {
	readonly caps: RunCaps;
	readonly goWindow: GoWindow;
	/** A provider's 5-hour window percent now, or undefined without a reading. */
	readonly windowPct: (provider: string) => number | undefined;
	readonly now: () => number;
}

export const addUsage = (a: Usage, b: Usage): Usage => ({ input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite, cost: a.cost + b.cost });

export interface WindowUse { readonly provider: string; readonly start: number | undefined; readonly end: number | undefined }

export class RunMeter {
	private readonly deps: MeterDeps;
	private readonly windowStart = new Map<string, number | undefined>();
	private goTotal = 0;

	constructor(deps: MeterDeps) {
		this.deps = deps;
	}

	/** The Go units the run used: the highest total so far. */
	get units(): number {
		return this.goTotal;
	}

	/** Each provider's window at the start, for the models the script names and the default. */
	baseline(models: readonly string[], config: SwarmConfig, mainModel: string | undefined, at: number): void {
		for (const query of [...models, config.defaultModel]) {
			const resolved = resolveWorkerModel(query, config, mainModel);
			if (!resolved.ok || resolved.model.kind === "local" || this.windowStart.has(resolved.model.provider)) continue;
			const pct = this.deps.windowPct(resolved.model.provider);
			this.windowStart.set(resolved.model.provider, pct);
			if (pct !== undefined) this.deps.caps.reading(resolved.model.provider, pct, at);
		}
	}

	/** A worker's record into its entry, beside what its earlier workers used (a restart): its usage, and for Go its units, which raise the run's total. */
	usage(entry: AgentEntry, record: AgentRecord, agents: readonly AgentEntry[]): void {
		const prior = entry.prior;
		entry.usage = prior ? addUsage(prior.usage, record.usage) : record.usage;
		entry.toolCalls = (prior?.toolCalls ?? 0) + record.toolCalls;
		if (entry.kind === "window") {
			const spent = agents.filter((agent) => agent.provider === entry.provider).reduce((sum, agent) => sum + agent.usage.cost, 0);
			this.deps.caps.addCost(entry.provider, spent, this.deps.now());
		}
		if (entry.kind !== "go") return;
		const use = workerUnits(record, this.deps.goWindow.multiplier);
		entry.units = (prior?.units ?? 0) + use.units;
		entry.measured = use.measured;
		const total = agents.filter((agent) => agent.kind === "go").reduce((sum, agent) => sum + agent.units, 0);
		// Measured units can come in under the estimate they replace; the cap keeps the highest total, never more.
		if (total > this.goTotal) {
			this.deps.caps.addUnits(total - this.goTotal, this.deps.now());
			this.goTotal = total;
		}
	}

	/** New window readings for the providers the run uses. */
	readings(agents: readonly AgentEntry[]): void {
		const now = this.deps.now();
		for (const provider of this.providers(agents)) {
			const pct = this.deps.windowPct(provider);
			if (pct !== undefined) this.deps.caps.reading(provider, pct, now);
		}
	}

	/** Each provider's window at the start and now, for the report. */
	windows(agents: readonly AgentEntry[]): WindowUse[] {
		return this.providers(agents).map((provider) => ({ provider, start: this.windowStart.get(provider) ?? this.deps.caps.window(provider).start, end: this.deps.windowPct(provider) }));
	}

	private providers(agents: readonly AgentEntry[]): string[] {
		return [...new Set([...this.windowStart.keys(), ...agents.filter((entry) => entry.kind !== "local").map((entry) => entry.provider)])];
	}
}
