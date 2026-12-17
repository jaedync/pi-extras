/**
 * The Go window guard across runs and sessions (M4): a run starts no Go
 * agent when OpenCode Go's 5-hour window would pass `swarm.windowMaxPct`
 * (90% by default). No person sees a prompt first, so the guard acts by
 * itself: the run stops starting agents, as at a spend cap, and its report
 * says when the window resets.
 *
 * What the window holds now is the higher of two counts:
 * - OpenCode's own reading (the usage endpoint, docs:
 *   https://opencode.ai/docs/console/go/#usage), plus the swarm units that
 *   the machine's ledger (go-ledger.ts) has since that reading. Status Plus
 *   polls the endpoint into the process limit store; the usage tool keeps its
 *   last reading in usage-dollars/window-readings.json for every process.
 * - The swarm units of every run on the machine in the last 5 hours.
 * The window starts at first use and lasts five hours, so a reading holds
 * until its reset: later use only adds to it. Go use outside swarms (a main
 * session, a subagent) shows only in the next reading, and OpenCode reports
 * whole percents.
 *
 * A new agent would add what every live swarm agent on the machine may still
 * use (each holds back one agent's estimate) and its own estimate.
 */
import { readFileSync } from "node:fs";
import type { LimitSnapshot } from "../limit-store.ts";
import type { GoGate } from "./caps.ts";
import { type GoLedger, LEDGER_WINDOW_MS } from "./go-ledger.ts";

export interface GoReading {
	/** Percent of the 5-hour window used, as OpenCode reported it. */
	readonly pct: number;
	/** When it was read. */
	readonly atMs: number;
	readonly resetMs?: number;
	readonly source: string;
}

export interface GuardLimits {
	/** Allowance units in one 5-hour window (allowance.ts). */
	readonly windowUnits: number;
	/** The percent that no start may push the window past. */
	readonly maxPct: number;
	/** What one agent may use: the plan's estimate for one worker. */
	readonly perAgent: number;
}

export interface GoUse {
	/** Percent of the window used now, by the higher count. */
	readonly usedPct: number;
	readonly reading?: GoReading;
	/** Swarm units since the reading. */
	readonly sinceUnits: number;
	/** Swarm units of the last 5 hours. */
	readonly windowSwarmUnits: number;
	/** Units that live swarm agents on the machine hold back. */
	readonly reserved: number;
}

const FUTURE_SLACK_MS = 5 * 60_000;
const ROLLING_S = 5 * 3600;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const codeOf = (error: unknown): unknown => (typeof error === "object" && error !== null && "code" in error ? error.code : undefined);
const round1 = (value: number): string => (Math.round(value * 10) / 10).toString();
const clock = (ms: number): string => `${new Date(ms).toISOString().slice(11, 16)} UTC`;

/** OpenCode Go's rolling window in a limit-store snapshot (Status Plus's poll), at the time it was sampled. */
export function storeReading(snapshot: LimitSnapshot | undefined): GoReading | undefined {
	const entry = snapshot?.entries.find((candidate) => !candidate.modelFamily && (candidate.key === "rolling" || candidate.windowSeconds === ROLLING_S) && (finite(candidate.usedPct) || candidate.exhausted));
	if (!snapshot || !entry) return undefined;
	const sampled = entry.sampledMs !== undefined && finite(entry.sampledMs) && entry.sampledMs <= snapshot.atMs ? entry.sampledMs : snapshot.atMs;
	return { pct: entry.exhausted ? 100 : entry.usedPct ?? 0, atMs: sampled, ...(finite(entry.resetMs) ? { resetMs: entry.resetMs } : {}), source: "OpenCode's usage reading" };
}

/** The Go rolling reading that the usage tool keeps for every process; none when the file is missing or broken. */
export function fileReading(file: string): GoReading | undefined {
	let text: string;
	try { text = readFileSync(file, "utf8"); } catch (error) {
		if (codeOf(error) === "ENOENT") return undefined;
		throw error;
	}
	let value: unknown;
	try { value = JSON.parse(text); } catch (error) {
		// The usage tool writes it whole through a rename; a broken file is one a crash cut, and the next reading replaces it.
		if (error instanceof SyntaxError) return undefined;
		throw error;
	}
	const record = value && typeof value === "object" ? (value as Record<string, unknown>)["opencode-go|rolling"] : undefined;
	if (!record || typeof record !== "object") return undefined;
	const { pct, resetMs, atMs } = record as Record<string, unknown>;
	return finite(pct) && finite(resetMs) && finite(atMs) ? { pct, atMs, resetMs, source: "the usage tool's last reading" } : undefined;
}

/** The newest reading that still holds at `now`: its window has not reset, and it is not from the future. */
export function freshest(now: number, readings: ReadonlyArray<GoReading | undefined>): GoReading | undefined {
	let best: GoReading | undefined;
	for (const reading of readings) {
		if (!reading || reading.atMs > now + FUTURE_SLACK_MS) continue;
		const holds = reading.resetMs !== undefined ? reading.resetMs > now : now - reading.atMs < LEDGER_WINDOW_MS;
		if (holds && (!best || reading.atMs > best.atMs)) best = reading;
	}
	return best;
}

/** What the window holds now, from the reading and the machine's ledger. */
export function goUse(ledger: Pick<GoLedger, "totals">, reading: GoReading | undefined, windowUnits: number, now: number): GoUse {
	const window = ledger.totals(now - LEDGER_WINDOW_MS, now);
	const sinceUnits = reading ? ledger.totals(reading.atMs, now).units : 0;
	const swarmPct = (100 * window.units) / windowUnits;
	const measuredPct = reading ? reading.pct + (100 * sinceUnits) / windowUnits : 0;
	return { usedPct: Math.max(measuredPct, swarmPct), ...(reading ? { reading } : {}), sinceUnits, windowSwarmUnits: window.units, reserved: window.reserved };
}

/** The percent the window would reach with every live agent's share and one more agent. */
export const wouldPassPct = (use: GoUse, limits: GuardLimits): number => use.usedPct + (100 * (use.reserved + limits.perAgent)) / limits.windowUnits;

/** Why a Go agent may not start now, or undefined. */
export function guardRefusal(use: GoUse, limits: GuardLimits, now: number): string | undefined {
	if (wouldPassPct(use, limits) <= limits.maxPct) return undefined;
	const reset = use.reading?.resetMs !== undefined && use.reading.resetMs > now ? `; it resets at ${clock(use.reading.resetMs)}` : "";
	return `the OpenCode Go 5-hour window would pass ${limits.maxPct}%: ${round1(use.usedPct)}% used (${usedFrom(use, now)}), ${use.reserved.toFixed(2)} units held for live swarm agents, and ${limits.perAgent.toFixed(2)} for the next agent${reset}`;
}

function usedFrom(use: GoUse, now: number): string {
	const swarm = `swarm runs on this machine used ${use.windowSwarmUnits.toFixed(2)} units in the last 5 hours`;
	if (!use.reading) return `no OpenCode reading; ${swarm}`;
	const age = Math.max(0, Math.round((now - use.reading.atMs) / 60_000));
	return `${use.reading.source} of ${use.reading.pct}%, ${age} min old, plus ${use.sinceUnits.toFixed(2)} swarm units since`;
}

/** The plan's line for the guard. */
export function useText(use: GoUse, limits: GuardLimits, now: number): string {
	return `${round1(use.usedPct)}% used (${usedFrom(use, now)}); no Go agent starts once one would pass ${limits.maxPct}%`;
}

export interface RunGateDeps extends GuardLimits {
	readonly run: string;
	/** One agent's estimate at `now`, when it changes with the peak hours (review M4 round 1, L3); else `perAgent`. */
	readonly perAgentAt?: (now: number) => number;
	readonly ledger: Pick<GoLedger, "totals" | "spend" | "reserve" | "close" | "dir">;
	/** The freshest OpenCode reading now, or undefined. */
	readonly reading: () => GoReading | undefined;
	readonly now: () => number;
	readonly warn: (message: string) => void;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** One run's view of the guard (caps.ts GoGate): it asks before each Go start, and writes its spend and its live agents to the ledger. */
export class RunGoGate implements GoGate {
	private readonly deps: RunGateDeps;
	private warned = false;

	constructor(deps: RunGateDeps) {
		this.deps = deps;
	}

	/** Why no Go agent may start now; a ledger that can't be read refuses, as a full local slot folder does (local-slots.ts). */
	refusal(now: number): string | undefined {
		try {
			return guardRefusal(goUse(this.deps.ledger, this.deps.reading(), this.deps.windowUnits, now), { ...this.deps, perAgent: this.perAgent(now) }, now);
		} catch (error) {
			return `the Go ledger in ${this.deps.ledger.dir} can't be read, so the OpenCode Go 5-hour window is unknown: ${message(error)}`;
		}
	}

	live(count: number): void {
		const now = this.deps.now();
		this.write(() => this.deps.ledger.reserve(this.deps.run, count * this.perAgent(now), now));
	}

	private perAgent(now: number): number {
		return this.deps.perAgentAt?.(now) ?? this.deps.perAgent;
	}

	spent(units: number): void {
		this.write(() => this.deps.ledger.spend(this.deps.run, units, this.deps.now()));
	}

	/** The run ended: it holds back nothing more. */
	close(): void {
		this.write(() => this.deps.ledger.close(this.deps.run, this.deps.now()));
	}

	/** A failed write keeps the count in this process; other sessions miss it until a write succeeds, so say so once. */
	private write(change: () => void): void {
		try { change(); } catch (error) {
			if (this.warned) return;
			this.warned = true;
			this.deps.warn(`swarm ${this.deps.run}: could not write the Go ledger in ${this.deps.ledger.dir} (${message(error)}); other Pi sessions do not see this run's Go use until a write works.`);
		}
	}
}
