/**
 * One swarm run: the script in its sandbox (sandbox.ts), each agent() call
 * through the scheduler (scheduler.ts) to a worker in the subagent team, the
 * run's caps (caps.ts), its journal, and one report to main at the end.
 *
 * At a cap no agent starts, live workers wrap up (tools blocked, then their
 * reply), and later calls resolve null as not run; the script goes on to its
 * end with what it has. A stop ends the workers and the script at once.
 */
import { MAIN, NAME_MAX } from "../subagents/names.ts";
import type { HostTeam } from "../subagents/contract.ts";
import { type AgentRecord, NO_USAGE } from "../subagents/types.ts";
import { worktreeFooter } from "../subagents/worktree.ts";
import { type GoWindow, workerUnits } from "./allowance.ts";
import { type AgentPlan, correction, planAgent, resultOf, tally, VERDICT_SCHEMA, voteTask, workerTask } from "./calls.ts";
import { RunCaps } from "./caps.ts";
import { HARD_MAX, type SwarmConfig } from "./config.ts";
import { localOpen, resolveWorkerModel } from "./models.ts";
import { type AgentEntry, type RunState, type RunSummary, reportRecord, reportText, saveJournal } from "./report.ts";
import { runScript, type ScriptOutcome, type ScriptRun } from "./sandbox.ts";
import { Scheduler } from "./scheduler.ts";
import type { ParsedScript } from "./script.ts";

export interface Timers {
	set(fn: () => void, ms: number): unknown;
	clear(handle: unknown): void;
}

const REAL_TIMERS: Timers = {
	set: (fn, ms) => { const timer = setTimeout(fn, ms); timer.unref?.(); return timer; },
	clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** After the wall cap, live workers get this long to wrap up before the run stops them. */
export const WALL_GRACE_MS = 5 * 60_000;
/** A script with no agent live or waiting for this long waits on nothing: it is stuck. */
export const IDLE_MS = 15_000;
/** agent() and vote() calls a run takes in all; past it the run stops (review H3: a loop of calls loaded Pi's main thread). */
export const MAX_CALLS = 10_000;
/** The journal is written at most this often while the run works, and once at its end. */
export const JOURNAL_MS = 2_000;
const MAX_LOGS = 200;
const MAX_PHASES = 50;
const MAX_LOG_CHARS = 500;

/** A worker's name in the team: the run's name cut so that `-<seq>` fits the team's limit (subagents/names.ts). */
export const workerName = (run: string, seq: number): string => `${run.slice(0, NAME_MAX - 1 - String(HARD_MAX.agents).length).replace(/-+$/, "")}-${seq}`;

export interface RunDeps {
	readonly id: string;
	readonly script: ParsedScript;
	readonly args: unknown;
	readonly config: SwarmConfig;
	readonly mainModel: string | undefined;
	/** Read at each spawn: a quiet host may be renewed between agents. */
	readonly team: () => HostTeam;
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
	/** The script ended: the scheduler's stop only ends its line, and is no cap. */
	private closing = false;
	private goTotal = 0;
	private calls = 0;
	private extraNotRun = 0;
	private journalTimer: unknown;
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
	}

	/** Starts the script; `done` resolves once the report went to main. */
	start(): Promise<void> {
		if (this.finished) return this.finished;
		this.baseline();
		const team = this.deps.team();
		this.cleanups.push(team.onChange((record) => { if (record?.swarm === this.id) this.workerChanged(record); }));
		if (this.deps.subscribeReadings) this.cleanups.push(this.deps.subscribeReadings(() => this.readingsChanged()));
		const wall = this.deps.config.maxWallMinutes * 60_000;
		this.handles.push(this.timers.set(() => this.scheduler.recheck(), wall), this.timers.set(() => void this.stop("it ran past its wall-time cap and grace"), wall + WALL_GRACE_MS));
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
		for (const entry of this.agents) if (entry.state === "live" && entry.name) void this.deps.team().stop(entry.name, { by: MAIN });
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

	get journal(): string | undefined {
		return this.deps.journalFile;
	}

	get description(): string | undefined {
		return this.deps.script.description;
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
		this.saveJournal();
		return value;
	}

	private async vote(n: number, prompt: string, options: Record<string, unknown>): Promise<unknown> {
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
		const seq = this.agents.length + 1;
		const entry: AgentEntry = { seq, label: plan.label ?? `agent ${seq}`, phase: this.phase, model: plan.model.ref, kind: plan.model.kind, provider: plan.model.provider, vote,
			state: "queued", units: 0, measured: false, usage: NO_USAGE, toolCalls: 0 };
		this.agents.push(entry);
		this.changed();
		return entry;
	}

	/** Runs one worker in the team and returns the script's value for it: its reply, its checked JSON, or null. */
	private async work(entry: AgentEntry, prompt: string, plan: AgentPlan): Promise<unknown> {
		const team = this.deps.team();
		const spawned = team.spawn({
			task: workerTask(prompt, plan), parent: MAIN, model: plan.model.ref, readOnly: plan.readOnly, ...(plan.shell ? { readOnlyShell: true } : {}),
			...(plan.worktree ? { isolation: "worktree" as const } : {}), fork: false, blocking: false, swarm: this.id, maxTurns: plan.maxTurns,
			maxMinutes: this.deps.config.workerMaxMinutes, name: workerName(this.name, entry.seq),
		});
		if (!spawned.ok) throw new Error(`the team refused the worker: ${spawned.error}`);
		entry.name = spawned.record.name;
		entry.state = "live";
		entry.startedAt = this.deps.now();
		this.changed();
		let record = await team.whenDone(entry.name);
		let checked = resultOf(record.report, plan);
		if (!checked.ok && plan.schema && record.state === "idle" && !this.caps.stopped) {
			const sent = await team.send(MAIN, entry.name, correction(checked.error), { swarmRuntime: true });
			if (sent.ok) {
				record = await team.whenDone(entry.name);
				checked = resultOf(record.report, plan);
			}
		}
		this.settle(entry, record, checked.ok ? undefined : checked.error);
		return checked.ok ? checked.value : null;
	}

	/** An ended worker's record into its entry. */
	private settle(entry: AgentEntry, record: AgentRecord, problem: string | undefined): void {
		this.workerChanged(record);
		const ended = record.state === "idle" && problem === undefined;
		entry.state = ended ? "done" : "failed";
		entry.endedAt = record.endedAt ?? this.deps.now();
		if (!ended) entry.reason = problem ?? record.error ?? record.stopReason ?? `it ended ${record.state}`;
		if (record.worktree) {
			entry.worktree = record.worktree.path;
			entry.apply = record.worktreeReport ?? worktreeFooter(record.worktree);
		}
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
		this.scheduler.recheck();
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

	/** The scheduler stopped the run: live workers wrap up, unless the run is being stopped outright. */
	private capped(reason: string): void {
		if (this.closing) return;
		this.stopReason ??= reason;
		if (this.state === "running") this.state = "stopping";
		if (this.halting) return;
		for (const entry of this.agents) if (entry.state === "live" && entry.name) this.deps.team().wrapUp(entry.name, `its swarm run stopped starting agents: ${reason}`);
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
		for (const entry of this.agents) if (entry.state === "live" && entry.name) void this.deps.team().stop(entry.name, { by: MAIN, reason: "its swarm script ended without waiting for it" });
		this.scheduler.stop(this.stopReason ?? "the script ended before it was asked for");
		while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
		this.endedAt = this.deps.now();
		this.state = this.halting ? "stopped" : outcome.ok ? "done" : "failed";
		for (const handle of [...this.handles, this.idleTimer, this.journalTimer]) if (handle !== undefined) this.timers.clear(handle);
		this.journalTimer = undefined;
		for (const cleanup of this.cleanups.splice(0)) cleanup();
		const summary = this.summary();
		const text = reportText(summary);
		this.report = text;
		// Written before the delivery, so a report that finds no host to take it is still on disk.
		this.writeJournal();
		this.deps.deliver({ record: reportRecord(summary, text), text });
		this.changed();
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

	/** Writes the journal once the interval passes; the end writes it at once. */
	private saveJournal(): void {
		if (!this.deps.journalFile || this.journalTimer !== undefined || this.endedAt !== undefined) return;
		this.journalTimer = this.timers.set(() => {
			this.journalTimer = undefined;
			this.writeJournal();
		}, JOURNAL_MS);
	}

	private writeJournal(): void {
		const file = this.deps.journalFile;
		if (!file) return;
		const journal = { version: 1, ...this.summary(), script: this.deps.script.source, args: this.deps.args, logs: this.logs, ...(this.report ? { report: this.report } : {}) };
		saveJournal(file, journal, this.deps.warn ?? (() => undefined));
	}

	private changed(): void {
		this.deps.changed?.();
	}
}
