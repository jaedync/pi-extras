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
import type { GoWindow } from "./allowance.ts";
import { type AgentPlan, planAgent, runVote } from "./calls.ts";
import { RunControls } from "./controls.ts";
import { type LocalSlots, machineSlots } from "./local-slots.ts";
import { RunCaps } from "./caps.ts";
import type { SwarmConfig } from "./config.ts";
import { JournalWriter, REAL_TIMERS, type Timers } from "./journal.ts";
import { RunMeter } from "./meter.ts";
import { localOpen } from "./models.ts";
import { type AgentEntry, type RunState, type RunSummary, reportRecord, reportText } from "./report.ts";
import { MAX_CALLS, runScript, type ScriptOutcome, type ScriptRun } from "./sandbox.ts";
import { Scheduler } from "./scheduler.ts";
import type { ParsedScript } from "./script.ts";
import { markUnended, newEntry, runWorker, settleEntry } from "./worker.ts";

export { JOURNAL_MS, type Timers } from "./journal.ts";
/** agent() and vote() calls a run takes in all; past it the run stops (review H3). */
export { MAX_CALLS } from "./sandbox.ts";
export { workerName } from "./worker.ts";

/** After the wall cap, live workers get this long to wrap up before the run stops them. */
export const WALL_GRACE_MS = 5 * 60_000;
/** A script with no agent live or waiting for this long waits on nothing: it is stuck. */
export const IDLE_MS = 15_000;
/** After the script ends or the run stops, workers get this long to end before the report goes without them. */
export const END_WAIT_MS = 30_000;
/** How often a local agent asks again for a machine slot that other sessions hold (M2). */
export const LOCAL_RETRY_MS = 2_000;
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
	/** The machine's local slots, shared by every run and session (M2). */
	readonly localSlots?: LocalSlots;
}

export class SwarmRun {
	readonly id: string;
	readonly name: string;
	readonly description: string | undefined;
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
	private readonly meter: RunMeter;
	private script: ScriptRun | undefined;
	private idleTimer: unknown;
	private retryTimer: unknown;
	private halting = false;
	/** Live workers were told to wrap up. */
	private wrapped = false;
	/** The script ended: the scheduler's stop only ends its line, and is no cap. */
	private closing = false;
	private calls = 0;
	private extraNotRun = 0;
	private readonly journal: JournalWriter;
	private report: string | undefined;
	private finished: Promise<void> | undefined;
	private stopping: Promise<void> | undefined;
	private readonly stopSent = new Set<string>();
	/** The overlay's pause, stop and restart, and the vote tally (M2). */
	readonly controls: RunControls;

	constructor(deps: RunDeps) {
		this.deps = deps;
		this.id = deps.id;
		this.name = deps.script.name;
		this.description = deps.script.description;
		this.phases = [...deps.script.phases];
		this.startedAt = deps.now();
		this.timers = deps.timers ?? REAL_TIMERS;
		const { config } = deps;
		const goUnits = deps.goWindow.units * config.allowanceShare;
		this.caps = new RunCaps({
			maxAgents: config.maxAgents, maxConcurrent: config.maxConcurrent, deadline: this.startedAt + config.maxWallMinutes * 60_000,
			goUnits, windowRise: config.windowRisePct, windowMax: config.windowMaxPct, localMax: config.local.maxConcurrent,
			localOpen: (now) => localOpen(now, config.local), fallbackCostUsd: config.fallbackCostUsd, ...(deps.localSlots ? { machine: machineSlots(deps.localSlots, deps.id, deps.warn) } : {}),
		});
		this.scheduler = new Scheduler<unknown>(this.caps, { now: deps.now, onStop: (reason) => this.capped(reason), retry: () => this.retryLater() });
		this.meter = new RunMeter({ caps: this.caps, goWindow: deps.goWindow, windowPct: deps.windowPct, now: deps.now });
		this.journal = new JournalWriter(deps.journalFile, this.timers, () => this.journalData(), deps.warn);
		this.controls = new RunControls({ agents: this.agents, scheduler: this.scheduler, caps: this.caps, team: deps.team, running: () => this.state === "running", changed: () => this.changed() });
	}

	/** Starts the script; `done` resolves once the report went to main. */
	start(): Promise<void> {
		if (this.finished) return this.finished;
		this.meter.baseline(this.deps.script.models, this.deps.config, this.deps.mainModel, this.startedAt);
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
	stop(why: string): Promise<void> {
		if (this.state !== "running" && this.state !== "stopping") return Promise.resolve();
		// Once: a flood of calls past the limit, or many /swarm stop commands, stop each worker once.
		this.stopping ??= this.halt(why);
		return this.stopping;
	}

	private async halt(why: string): Promise<void> {
		this.halting = true;
		this.stopReason ??= why;
		this.scheduler.stop(why);
		this.stopLive();
		await this.script?.stop(`stopped: ${why}`);
	}

	/** Pumps the line again after a while: an agent waits for a machine slot that another session holds. */
	private retryLater(): void {
		if (this.retryTimer !== undefined) return;
		this.retryTimer = this.timers.set(() => { this.retryTimer = undefined; this.scheduler.pump(); }, LOCAL_RETRY_MS);
		this.handles.push(this.retryTimer);
	}

	/** Agents that ended, of all asked for so far. */
	counts(): { done: number; total: number; live: number } {
		const ended = this.agents.filter((entry) => entry.state === "done" || entry.state === "failed" || entry.state === "stopped" || entry.state === "not-run").length;
		return { done: ended, total: this.agents.length, live: this.agents.filter((entry) => entry.state === "live").length };
	}

	/** The agents the band counts toward: those asked for, or the card's estimate while it is larger. */
	/** The agents the progress bar counts toward: the model's estimate while it runs, the ones that ran once it ended. */
	total(): number {
		return this.endedAt === undefined ? Math.max(this.agents.length, this.deps.expected ?? 0) : this.agents.length;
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
		return { units: this.meter.units, cap: this.caps.limits.goUnits };
	}

	/** Counts a call; past the limit the run stops (review H3), also for refused calls (review round 2, M-a). */
	private overCalls(): boolean {
		if (++this.calls <= MAX_CALLS) return false;
		void this.stop(`its script made more than ${MAX_CALLS} agent and vote calls`);
		return true;
	}

	private async agent(prompt: string, options: Record<string, unknown>, vote = false): Promise<unknown> {
		if (this.overCalls()) return null;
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
		const entry = this.entry(plan, vote, prompt);
		const { id, result: job } = this.scheduler.submitJob({ kind: plan.model.kind, provider: plan.model.provider }, () => this.work(entry, prompt, plan));
		this.controls.queued(entry.seq, id);
		this.track(job);
		this.armIdle();
		const result = await job;
		this.controls.settled(entry.seq);
		// A person stopped it in line: its state says so already.
		if (result.status !== "done" && entry.state !== "stopped") {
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
		if (this.overCalls()) return null;
		const { config, mainModel } = this.deps;
		const phase = this.phase;
		const result = await runVote(n, prompt, options, { config, mainModel, agent: (task, voter) => this.agent(task, voter, true), log: (text) => this.log(text) });
		this.controls.voted(phase, result.verdict);
		return result;
	}

	private entry(plan: AgentPlan, vote: boolean, prompt: string): AgentEntry {
		const entry = newEntry(this.agents.length + 1, plan, this.phase, vote, prompt);
		this.agents.push(entry);
		this.changed();
		return entry;
	}

	/** Runs one worker in the team and returns the script's value for it: its reply, its checked JSON, or null. */
	private async work(entry: AgentEntry, prompt: string, plan: AgentPlan): Promise<unknown> {
		const run = {
			runId: this.id, runName: this.name, maxMinutes: this.deps.config.workerMaxMinutes, web: this.deps.script.web, now: this.deps.now,
			stopped: () => this.caps.stopped !== undefined, live: () => this.changed(),
		};
		let end = await runWorker(this.liveTeam(), entry, prompt, plan, run);
		this.workerChanged(end.record);
		// A restart: what this worker used stays on the entry, and a new worker takes the same task in the same slot.
		while (this.controls.takeRestart(entry.seq)) {
			const refused = this.caps.restart(this.deps.now());
			if (refused) { this.log(`agent ${entry.seq} was not restarted: ${refused}`); break; }
			entry.prior = { usage: entry.usage, units: entry.units, toolCalls: entry.toolCalls };
			entry.restarts = (entry.restarts ?? 0) + 1;
			end = await runWorker(this.liveTeam(), entry, prompt, plan, run);
			this.workerChanged(end.record);
		}
		settleEntry(entry, end, this.deps.now());
		return end.value;
	}

	private liveTeam(): HostTeam {
		const team = this.deps.team();
		if (!team) throw new Error("This session's subagents closed.");
		return team;
	}

	/** A worker's usage changed: its units, the run's Go total, and the caps. */
	private workerChanged(record: AgentRecord): void {
		const entry = this.agents.find((candidate) => candidate.name === record.name);
		if (!entry) return;
		this.meter.usage(entry, record, this.agents);
		this.readingsChanged();
	}

	/** New window readings for the providers the run uses. */
	private readingsChanged(): void {
		this.meter.readings(this.agents);
		this.recheck();
		this.changed();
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
		await this.drain();
		this.endedAt = this.deps.now();
		this.state = this.halting ? "stopped" : outcome.ok ? "done" : "failed";
		for (const handle of [...this.handles, this.idleTimer]) if (handle !== undefined) this.timers.clear(handle);
		for (const cleanup of this.cleanups.splice(0)) cleanup();
		this.deps.localSlots?.releaseWhere(`${this.id}:`);
		const { summary, text } = this.finalReport();
		this.report = text;
		// Written before the delivery, so a report that finds no host to take it is still on disk.
		this.journal.close();
		this.deps.deliver({ record: reportRecord(summary, text), text });
		this.changed();
	}

	/** Waits for the agents in flight, at most END_WAIT_MS: a worker that never ends must not hold back the report (review round 3). */
	private async drain(): Promise<void> {
		let timer: unknown;
		const late = new Promise<void>((resolve) => { timer = this.timers.set(resolve, END_WAIT_MS); });
		const settled = (async () => { while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]); })();
		await Promise.race([settled, late]);
		this.timers.clear(timer);
		markUnended(this.agents, `it did not end within ${END_WAIT_MS / 1000} s after its run ended`);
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

	/** Stops each live worker once; with no team left, there is none to stop. */
	private stopLive(reason?: string): void {
		const team = this.deps.team();
		for (const entry of this.agents) {
			if (entry.state !== "live" || !entry.name || !team || this.stopSent.has(entry.name)) continue;
			this.stopSent.add(entry.name);
			void team.stop(entry.name, { by: MAIN, ...(reason ? { reason } : {}) });
		}
	}

	private summary(): RunSummary {
		const { config, script } = this.deps;
		const windows = this.meter.windows(this.agents);
		return {
			id: this.id, name: this.name, ...(script.description ? { description: script.description } : {}), state: this.state, startedAt: this.startedAt, endedAt: this.endedAt ?? this.deps.now(),
			...(this.stopReason ? { stopReason: this.stopReason } : {}),
			...(this.error ? { error: this.error } : {}), ...(this.result !== undefined ? { result: this.result } : {}),
			agents: this.agents, phases: this.phases, maxAgents: config.maxAgents, ...(this.caps.limits.goUnits !== undefined ? { goCap: this.caps.limits.goUnits } : {}),
			windows, ...(this.deps.journalFile ? { journal: this.deps.journalFile } : {}), ...(this.extraNotRun > 0 ? { extraNotRun: this.extraNotRun } : {}),
			...(this.caps.costCaps().length > 0 ? { costCaps: this.caps.costCaps() } : {}),
		};
	}

	private journalData(): unknown {
		return { version: 1, ...this.summary(), script: this.deps.script.source, args: this.deps.args, logs: this.logs, ...(this.report ? { report: this.report } : {}) };
	}

	private changed(): void {
		this.deps.changed?.();
	}
}
