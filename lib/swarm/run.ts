/**
 * One swarm run: the script in its sandbox (sandbox.ts), each agent() call
 * through the scheduler (scheduler.ts) to a worker in the subagent team, the
 * run's caps (caps.ts), its journal, and one report to main at the end.
 *
 * At a cap no agent starts, live workers wrap up (tools blocked, then their
 * reply), and later calls resolve null as not run; the script goes on to its
 * end with what it has. A stop ends the workers and the script at once.
 */
import { MAIN } from "../subagents/names.ts";
import type { HostTeam } from "../subagents/contract.ts";
import type { AgentRecord } from "../subagents/types.ts";
import { type GoWindow, workerUnits } from "./allowance.ts";
import { type AgentPlan, planAgent, tally, VERDICT_SCHEMA, voteTask } from "./calls.ts";
import { RunCaps } from "./caps.ts";
import type { SwarmConfig } from "./config.ts";
import { JournalWriter, REAL_TIMERS, type Timers } from "./journal.ts";
import { localOpen, resolveWorkerModel } from "./models.ts";
import { type AgentEntry, type RunState, type RunSummary, reportRecord, reportText } from "./report.ts";
import { runScript, type ScriptOutcome, type ScriptRun } from "./sandbox.ts";
import { Scheduler } from "./scheduler.ts";
import type { ParsedScript } from "./script.ts";
import { newEntry, runWorker, settleEntry } from "./worker.ts";

export { JOURNAL_MS, type Timers } from "./journal.ts";
export { workerName } from "./worker.ts";

/** After the wall cap, live workers get this long to wrap up before the run stops them. */
export const WALL_GRACE_MS = 5 * 60_000;
/** A script with no agent live or waiting for this long waits on nothing: it is stuck. */
export const IDLE_MS = 15_000;
/** agent() and vote() calls a run takes in all; past it the run stops (review H3: a loop of calls loaded Pi's main thread). */
export const MAX_CALLS = 10_000;
const MAX_LOGS = 200, MAX_PHASES = 50, MAX_LOG_CHARS = 500;

export interface RunDeps {
	readonly id: string;
	readonly script: ParsedScript;
	readonly args: unknown;
	readonly config: SwarmConfig;
	readonly mainModel: string | undefined;
	/** Read at each spawn: a quiet host may be renewed between agents. Null once the session's subagents closed. */
	readonly team: () => HostTeam | null;
	readonly goWindow: GoWindow;
	/** A provider's 5-hour window percent now, or undefined without a reading. */
	readonly windowPct: (provider: string) => number | undefined;
	readonly subscribeReadings?: (listener: () => void) => () => void;
	readonly now: () => number;
	readonly timers?: Timers;
	/** The run's one report to main. */
	readonly deliver: (report: { record: AgentRecord; text: string }) => void;
	readonly changed?: () => void;
	readonly journalFile?: string;
	readonly warn?: (message: string) => void;
	/** The agent count the card showed, for the band's progress until the script asks for more. */
	readonly expected?: number;
}

export class SwarmRun {
	readonly id: string;
	readonly name: string;
	readonly startedAt: number;
	readonly agents: AgentEntry[] = [];
	readonly phases: string[];
	readonly logs: string[] = [];
	readonly caps: RunCaps;
	state: RunState = "running";
	phase: string | undefined;
	endedAt: number | undefined;
	stopReason: string | undefined;
	private error: string | undefined;
	private result: unknown;
	private readonly deps: RunDeps;
	private readonly scheduler: Scheduler<unknown>;
	private readonly timers: Timers;
	private readonly handles: unknown[] = [];
	private readonly inFlight = new Set<Promise<unknown>>();
	private readonly cleanups: Array<() => void> = [];
	private readonly windowStart = new Map<string, number | undefined>();
	private script: ScriptRun | undefined;
	private idleTimer: unknown;
	private halting = false;
	/** Live workers were told to wrap up. */
	private wrapped = false;
	/** The script ended: the scheduler's stop only ends its line, and is no cap. */
	private closing = false;
	private goTotal = 0;
	private calls = 0;
	private extraNotRun = 0;
	private readonly journal: JournalWriter;
	private report: string | undefined;
	private finished: Promise<void> | undefined;

	constructor(deps: RunDeps) {
		this.deps = deps;
		this.id = deps.id;
		this.name = deps.script.name;
		this.phases = [...deps.script.phases];
		this.startedAt = deps.now();
		this.timers = deps.timers ?? REAL_TIMERS;
		const { config } = deps;
		const goUnits = deps.goWindow.units * config.allowanceShare;
		this.caps = new RunCaps({
			maxAgents: config.maxAgents, maxConcurrent: config.maxConcurrent, deadline: this.startedAt + config.maxWallMinutes * 60_000,
			goUnits, windowRise: config.windowRisePct, windowMax: config.windowMaxPct, localMax: config.local.maxConcurrent,
			localOpen: (now) => localOpen(now, config.local),
		});
		this.scheduler = new Scheduler<unknown>(this.caps, { now: deps.now, onStop: (reason) => this.capped(reason) });
		this.journal = new JournalWriter(deps.journalFile, this.timers, () => this.journalData(), deps.warn);
	}

	/** Starts the script; `done` resolves once the report went to main. */
	start(): Promise<void> {
		if (this.finished) return this.finished;
		this.baseline();
		const team = this.deps.team();
		if (!team) throw new Error("This session's subagents are not open, and swarm workers are subagents.");
		this.cleanups.push(team.onChange((record) => { if (record?.swarm === this.id) this.workerChanged(record); }));
		if (this.deps.subscribeReadings) this.cleanups.push(this.deps.subscribeReadings(() => this.readingsChanged()));
		const wall = this.deps.config.maxWallMinutes * 60_000;
		this.handles.push(this.timers.set(() => this.recheck(), wall), this.timers.set(() => void this.stop("it ran past its wall-time cap and grace"), wall + WALL_GRACE_MS));
		this.script = runScript(this.deps.script.body, this.deps.args, {
			agent: (request) => this.agent(request.prompt, request.options),
			vote: (request) => this.vote(request.n, request.prompt, request.options),
			phase: (title) => this.enterPhase(title),
			log: (text) => this.log(text),
		});
		this.armIdle();
		this.finished = this.script.done.then((outcome) => this.end(outcome));
		return this.finished;
	}

	/** Stops the run now: no agent starts, live workers stop, the script ends. */
	async stop(why: string): Promise<void> {
		if (this.state !== "running" && this.state !== "stopping") return;
		this.halting = true;
		this.stopReason ??= why;
		this.scheduler.stop(why);
		this.stopLive();
		await this.script?.stop(`stopped: ${why}`);
	}

	/** Agents that ended, of all asked for so far. */
	counts(): { done: number; total: number; live: number } {
		const ended = this.agents.filter((entry) => entry.state === "done" || entry.state === "failed" || entry.state === "not-run").length;
		return { done: ended, total: this.agents.length, live: this.agents.filter((entry) => entry.state === "live").length };
	}

	/** The agents the band counts toward: those asked for, or the card's estimate while it is larger. */
	total(): number {
		return Math.max(this.agents.length, this.deps.expected ?? 0);
	}

	/** Output tokens all its workers wrote so far. */
	outputTokens(): number {
		return this.agents.reduce((sum, entry) => sum + entry.usage.output, 0);
	}

	get journalFile(): string | undefined {
		return this.deps.journalFile;
	}

	/** The Go units the run used, and its cap. */
	goUse(): { units: number; cap: number | undefined } {
		return { units: this.goTotal, cap: this.caps.limits.goUnits };
	}

	private async agent(prompt: string, options: Record<string, unknown>, vote = false): Promise<unknown> {
		if (++this.calls > MAX_CALLS) {
			void this.stop(`its script made more than ${MAX_CALLS} agent and vote calls`);
			return null;
		}
		const planned = planAgent(prompt, options, this.deps.config, this.deps.mainModel);
		if (!planned.ok) {
			this.log(`agent() refused: ${planned.error}`);
			throw new Error(planned.error);
		}
		// Past the one that meets the cap, a call can never start: it is counted, with no entry or journal write.
		if (this.agents.length > this.caps.limits.maxAgents) {
			this.extraNotRun++;
			return null;
		}
		const { plan } = planned;
		const entry = this.entry(plan, vote);
		const job = this.scheduler.submit({ kind: plan.model.kind, provider: plan.model.provider }, () => this.work(entry, prompt, plan));
		this.track(job);
		this.armIdle();
		const result = await job;
		if (result.status !== "done") {
			entry.state = result.status === "not-run" ? "not-run" : "failed";
			entry.reason = result.reason;
		}
		this.changed();
		const value = result.status === "done" ? result.value : null;
		entry.result = value;
		this.journal.later();
		return value;
	}

	private async vote(n: number, prompt: string, options: Record<string, unknown>): Promise<unknown> {
		// A refused vote counts too, so a loop of them meets the call limit (review round 2, M-a).
		if (++this.calls > MAX_CALLS) {
			void this.stop(`its script made more than ${MAX_CALLS} agent and vote calls`);
			return null;
		}
		const { label, ...rest } = options;
		const base = typeof label === "string" ? label : "vote";
		// A wrong option fails the call once, not each voter as an unverified vote.
		const checked = planAgent(voteTask(prompt), { ...rest, schema: VERDICT_SCHEMA, label: base.slice(0, 60) }, this.deps.config, this.deps.mainModel);
		if (!checked.ok) {
			this.log(`vote() refused: ${checked.error}`);
			throw new Error(checked.error.replace(/^agent\(/, "vote("));
		}
		const ballots = Array.from({ length: n }, (_, index) => this.agent(voteTask(prompt), { ...rest, schema: VERDICT_SCHEMA, label: `${base} ${index + 1}/${n}`.slice(0, 60) }, true)
			.then((value) => value, (error: unknown) => { this.log(`a voter failed: ${error instanceof Error ? error.message : String(error)}`); return null; }));
		return tally(await Promise.all(ballots));
	}

	private entry(plan: AgentPlan, vote: boolean): AgentEntry {
		const entry = newEntry(this.agents.length + 1, plan, this.phase, vote);
		this.agents.push(entry);
		this.changed();
		return entry;
	}

	/** Runs one worker in the team and returns the script's value for it: its reply, its checked JSON, or null. */
	private async work(entry: AgentEntry, prompt: string, plan: AgentPlan): Promise<unknown> {
		const team = this.deps.team();
		if (!team) throw new Error("This session's subagents closed.");
		const end = await runWorker(team, entry, prompt, plan, {
			runId: this.id, runName: this.name, maxMinutes: this.deps.config.workerMaxMinutes, now: this.deps.now,
			stopped: () => this.caps.stopped !== undefined, live: () => this.changed(),
		});
		this.workerChanged(end.record);
		settleEntry(entry, end, this.deps.now());
		return end.value;
	}

	/** A worker's usage changed: its units, the run's Go total, and the caps. */
	private workerChanged(record: AgentRecord): void {
		const entry = this.agents.find((candidate) => candidate.name === record.name);
		if (!entry) return;
		entry.usage = record.usage;
		entry.toolCalls = record.toolCalls;
		if (entry.kind === "go") {
			const use = workerUnits(record, this.deps.goWindow.multiplier);
			entry.units = use.units;
			entry.measured = use.measured;
			const total = this.agents.filter((agent) => agent.kind === "go").reduce((sum, agent) => sum + agent.units, 0);
			// Measured units can come in under the estimate they replace; the cap keeps the highest total, never more.
			if (total > this.goTotal) {
				this.caps.addUnits(total - this.goTotal, this.deps.now());
				this.goTotal = total;
			}
		}
		this.readingsChanged();
	}

	/** New window readings for the providers the run uses. */
	private readingsChanged(): void {
		const now = this.deps.now();
		for (const provider of this.providers()) {
			const pct = this.deps.windowPct(provider);
			if (pct !== undefined) this.caps.reading(provider, pct, now);
		}
		this.recheck();
		this.changed();
	}

	/** Each provider's window at the start, which the rise cap counts from. */
	private baseline(): void {
		const models = [...this.deps.script.models, this.deps.config.defaultModel];
		for (const query of models) {
			const resolved = resolveWorkerModel(query, this.deps.config, this.deps.mainModel);
			if (!resolved.ok || resolved.model.kind === "local" || this.windowStart.has(resolved.model.provider)) continue;
			const pct = this.deps.windowPct(resolved.model.provider);
			this.windowStart.set(resolved.model.provider, pct);
			if (pct !== undefined) this.caps.reading(resolved.model.provider, pct, this.startedAt);
		}
	}

	private providers(): string[] {
		return [...new Set([...this.windowStart.keys(), ...this.agents.filter((entry) => entry.kind !== "local").map((entry) => entry.provider)])];
	}

	/** The scheduler stopped the run: live workers wrap up, unless the run is being stopped outright or met its agent cap. */
	private capped(reason: string): void {
		if (this.closing) return;
		this.stopReason ??= reason;
		if (this.state === "running") this.state = "stopping";
		// Live workers are within the agent cap, so they finish their tasks; a spend or time cap cuts them short.
		if (this.halting || (this.caps.atAgentCap && this.stopReason === reason)) return this.changed();
		this.wrapUpLive(`its swarm run stopped starting agents: ${reason}`);
	}

	/** Caps that new readings or the clock may cross: the scheduler's, and after the agent cap, the spend and time caps. */
	private recheck(): void {
		this.scheduler.recheck();
		if (!this.caps.atAgentCap || this.wrapped || this.halting || this.closing) return;
		const over = this.caps.overSpend(this.deps.now());
		if (over) this.wrapUpLive(`its swarm run went over a cap: ${over}`);
	}

	private wrapUpLive(why: string): void {
		this.wrapped = true;
		const team = this.deps.team();
		for (const entry of this.agents) if (entry.state === "live" && entry.name) team?.wrapUp(entry.name, why);
		this.changed();
	}

	private enterPhase(title: string): void {
		const phase = title.slice(0, 80);
		if (!this.phases.includes(phase) && this.phases.length >= MAX_PHASES) return;
		this.phase = phase;
		if (!this.phases.includes(phase)) this.phases.push(phase);
		this.changed();
	}

	private log(text: string): void {
		this.logs.push(text.slice(0, MAX_LOG_CHARS));
		if (this.logs.length > MAX_LOGS) this.logs.splice(0, this.logs.length - MAX_LOGS);
	}

	private track(promise: Promise<unknown>): void {
		this.inFlight.add(promise);
		const done = () => { this.inFlight.delete(promise); this.armIdle(); };
		promise.then(done, done);
	}

	/** A script with nothing live or waiting, for IDLE_MS, waits on nothing; it is stopped. */
	private armIdle(): void {
		if (this.idleTimer !== undefined) this.timers.clear(this.idleTimer);
		this.idleTimer = undefined;
		if (this.inFlight.size > 0 || this.endedAt !== undefined || !this.script) return;
		this.idleTimer = this.timers.set(() => {
			if (this.inFlight.size === 0 && this.endedAt === undefined) void this.stop(`its script waited ${IDLE_MS / 1000} s with no agent live or waiting`);
		}, IDLE_MS);
	}

	/** The script ended: workers it never awaited stop, the others end, and the report goes to main. */
	private async end(outcome: ScriptOutcome): Promise<void> {
		if (outcome.ok) this.result = outcome.value;
		// A stop ends the script with the stop's own words, which the report already leads with.
		else if (!this.halting) this.error = outcome.error;
		this.closing = true;
		this.stopLive("its swarm script ended without waiting for it");
		this.scheduler.stop(this.stopReason ?? "the script ended before it was asked for");
		while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
		this.endedAt = this.deps.now();
		this.state = this.halting ? "stopped" : outcome.ok ? "done" : "failed";
		for (const handle of [...this.handles, this.idleTimer]) if (handle !== undefined) this.timers.clear(handle);
		for (const cleanup of this.cleanups.splice(0)) cleanup();
		const { summary, text } = this.finalReport();
		this.report = text;
		// Written before the delivery, so a report that finds no host to take it is still on disk.
		this.journal.close();
		this.deps.deliver({ record: reportRecord(summary, text), text });
		this.changed();
	}

	/** The report, or one that says why it could not be built: the run always reports (review round 2, H-A). */
	private finalReport(): { summary: RunSummary; text: string } {
		const build = () => { const summary = this.summary(); return { summary, text: reportText(summary) }; };
		try {
			return build();
		} catch (error) {
			this.result = undefined;
			this.error = `its report could not be built: ${error instanceof Error ? error.message : String(error)}`;
			this.state = "failed";
			return build();
		}
	}

	/** Stops each live worker; with no team left, there is none to stop. */
	private stopLive(reason?: string): void {
		const team = this.deps.team();
		for (const entry of this.agents) if (entry.state === "live" && entry.name) void team?.stop(entry.name, { by: MAIN, ...(reason ? { reason } : {}) });
	}

	private summary(): RunSummary {
		const { config, script } = this.deps;
		const windows = this.providers().map((provider) => ({ provider, start: this.windowStart.get(provider) ?? this.caps.window(provider).start, end: this.deps.windowPct(provider) }));
		return {
			id: this.id, name: this.name, ...(script.description ? { description: script.description } : {}), state: this.state, startedAt: this.startedAt, endedAt: this.endedAt ?? this.deps.now(),
			...(this.stopReason ? { stopReason: this.stopReason } : {}),
			...(this.error ? { error: this.error } : {}), ...(this.result !== undefined ? { result: this.result } : {}),
			agents: this.agents, phases: this.phases, maxAgents: config.maxAgents, ...(this.caps.limits.goUnits !== undefined ? { goCap: this.caps.limits.goUnits } : {}),
			windows, ...(this.deps.journalFile ? { journal: this.deps.journalFile } : {}), ...(this.extraNotRun > 0 ? { extraNotRun: this.extraNotRun } : {}),
		};
	}

	private journalData(): unknown {
		return { version: 1, ...this.summary(), script: this.deps.script.source, args: this.deps.args, logs: this.logs, ...(this.report ? { report: this.report } : {}) };
	}

	private changed(): void {
		this.deps.changed?.();
	}
}
