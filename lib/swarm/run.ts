/**
 * One swarm run: the script in its sandbox (sandbox.ts), each agent() call
 * through the scheduler (scheduler.ts) to a worker in the subagent team, the
 * run's caps (caps.ts), its journal, and one report to main at the end.
 *
 * At a cap no agent starts, live workers wrap up (tools blocked, then their
 * reply), and later calls resolve null as not run; the script goes on to its
 * end with what it has. A stop ends the workers and the script at once.
 */
import type { HostTeam } from "../subagents/contract.ts";
import type { AgentRecord } from "../subagents/types.ts";
import type { GoWindow } from "./allowance.ts";
import type { GoShare } from "./spend.ts";
import { type AgentPlan, keyOptions, planAgent, runVote, type WorkerDetails } from "./calls.ts";
import { type CallKey, callHash, scriptSeq, voterSeq } from "./keys.ts";
import { type Replay, replayedEntry, reusedEntry } from "./replay.ts";
import { RunControls } from "./controls.ts";
import { machineSlots, type SlotsFor } from "./local-slots.ts";
import { capLimits, type GoGate, RunCaps } from "./caps.ts";
import { oneLine } from "./text.ts";
import type { SwarmConfig } from "./config.ts";
import { JournalWriter, resultSaver, REAL_TIMERS, SPEND_MS, type Timers } from "./journal.ts";
import { RunMeter } from "./meter.ts";
import { type AgentEntry, agentCounts, addLog, addPhase, type RunState, type RunSummary, reportRecord, safeReport } from "./report.ts";
import { MAX_CALLS, runScript, type ScriptOutcome, type ScriptRun } from "./sandbox.ts";
import { type JobResult, Scheduler } from "./scheduler.ts";
import { type Refusing, REFUSALS } from "./provider-holds.ts";
import { refusalOf } from "./refusal.ts";
import { providerOf } from "./models.ts";
import type { RunPlan } from "./plan.ts";
import type { ParsedScript } from "./script.ts";
import { drainAgents, newEntry, runWithRestarts, settleEntry, stopWorkers, wrapUpWorkers } from "./worker.ts";
export { JOURNAL_MS, type Timers } from "./journal.ts";
export { workerName } from "./worker.ts";
export { MAX_CALLS } from "./sandbox.ts";

/** After the wall cap, live workers get this long to wrap up before the run stops them. */
export const WALL_GRACE_MS = 5 * 60_000;
/** A script with no agent live or waiting for this long waits on nothing: it is stuck. */
export const IDLE_MS = 15_000;
/** After the script ends or the run stops, workers get this long to end before the report goes without them. */
export const END_WAIT_MS = 30_000;
/** How often a local agent asks again for a machine slot that other sessions hold (M2). */
export const LOCAL_RETRY_MS = 2_000;
/** Refusals of one agent, while its provider answers others, after which it fails. */
const TIMES_ALONE = 3;
/** How often an agent was turned away since its own last reply, or since its start, and the replies its provider had given by then. */
interface Refusals { readonly answers: number; readonly times: number }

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
	/** The agent count the plan expects, for the band's progress until the script asks for more. */
	readonly expected?: number;
	/** What the run will do, worked out at its start (plan.ts): data for the transcript row and /swarm. */
	readonly plan?: RunPlan;
	/** The machine's local slots, shared by every run and session (M2). */
	readonly localSlots?: SlotsFor;
	/** The session entry the run started after; null before the first. The footer counts the run on that entry's branch. */
	readonly startedOn?: string | null;
	/** The characters of its result that main's context has room for when the run ends (report.ts resultRoom). */
	readonly resultRoom?: () => number;
	/** A resumed run's earlier journal, which answers the calls whose keys match (M3). */
	readonly replay?: Replay;
	/** The Go window guard across runs and sessions (M4, go-guard.ts); at the run's end it holds back nothing, and its spend stays for 5 hours. */
	readonly goGate?: GoGate & { close(): void };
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
	/** Stopped by a /reload or the session's end (M3). */
	interrupted = false;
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
	/** Agents that go back in line, and what each has been refused. */
	private readonly turnedAway = new Set<number>();
	private readonly refusals = new Map<number, Refusals>();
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
		this.description = deps.script.description === undefined ? undefined : oneLine(deps.script.description);
		this.phases = [...deps.script.phases];
		this.startedAt = deps.now();
		this.timers = deps.timers ?? REAL_TIMERS;
		this.caps = new RunCaps(capLimits(deps.config, this.startedAt, deps.goWindow.units, deps.localSlots ? machineSlots(deps.localSlots, deps.id, deps.warn) : undefined, deps.goGate));
		this.scheduler = new Scheduler<unknown>(this.caps, { now: deps.now, onStop: (reason) => this.capped(reason), retry: () => this.retryLater() });
		this.meter = new RunMeter({ caps: this.caps, goWindow: deps.goWindow, windowPct: deps.windowPct, now: deps.now });
		this.journal = new JournalWriter(deps.journalFile, this.timers, () => this.journalData(), deps.warn);
		this.controls = new RunControls({ agents: this.agents, scheduler: this.scheduler, caps: this.caps, team: deps.team, running: () => this.state === "running", changed: () => this.changed(), now: deps.now });
	}

	/** Starts the script; `done` resolves once the report went to main. */
	start(): Promise<void> {
		if (this.finished) return this.finished;
		this.meter.baseline(this.deps.script.models, this.deps.config, this.deps.mainModel, this.startedAt);
		const team = this.deps.team();
		if (!team) throw new Error("This session's subagents are not open, and swarm workers are subagents.");
		this.cleanups.push(team.onChange((record) => { if (record?.swarm === this.id) this.workerChanged(record); }), () => this.deps.goGate?.close());
		if (this.deps.subscribeReadings) this.cleanups.push(this.deps.subscribeReadings(() => this.readingsChanged()));
		const wall = this.deps.config.maxWallMinutes * 60_000;
		this.handles.push(this.timers.set(() => this.recheck(), wall), this.timers.set(() => void this.stop("it ran past its wall-time cap and grace"), wall + WALL_GRACE_MS));
		this.script = runScript(this.deps.script.body, this.deps.args, {
			agent: (request) => this.agent(request.prompt, request.options, { seq: scriptSeq(request.site) }),
			vote: (request) => this.vote(request.n, request.prompt, request.options, scriptSeq(request.site)),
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

	/** Stops the run because Pi reloads or the session ends: its report and journal say so, and offer /swarm resume (M3). */
	interrupt(why: string): Promise<void> {
		// A person's stop under way stays theirs (review M3 round 1, L4). The journal is written now: Pi may end before the run's last write (L3; round 2, L2).
		const live = this.state === "running" || this.state === "stopping";
		if (live && !this.halting) this.interrupted = true;
		const stopping = this.stop(why);
		if (live) this.journal.now();
		return stopping;
	}

	private async halt(why: string): Promise<void> {
		this.halting = true;
		this.stopReason ??= why;
		this.scheduler.stop(why);
		stopWorkers(this.agents, this.deps.team(), this.stopSent);
		await this.script?.stop(`stopped: ${why}`);
	}

	/** Pumps the line again after a while: an agent waits for a machine slot that another session holds. */
	private retryLater(): void {
		if (this.retryTimer !== undefined) return;
		this.retryTimer = this.timers.set(() => { this.retryTimer = undefined; this.scheduler.pump(); }, LOCAL_RETRY_MS);
		this.handles.push(this.retryTimer);
	}

	/** Agents that ended, of all asked for so far. */
	counts(): { done: number; total: number; live: number } { return agentCounts(this.agents); }

	/** The agents the progress bar counts toward: the model's estimate while it runs, the ones that ran once it ended. */
	total(): number {
		return this.endedAt === undefined ? Math.max(this.agents.length, this.deps.expected ?? 0) : this.agents.length;
	}

	/** Output tokens all its workers wrote so far. */
	outputTokens(): number { return this.agents.reduce((sum, entry) => sum + entry.usage.output, 0); }

	/** The script as given, meta block included: what "s" in the view saves and /swarm script shows (M3). */
	get source(): string { return this.deps.script.source; }
	get plan(): RunPlan | undefined { return this.deps.plan; }
	get resumedFrom(): string | undefined { return this.deps.replay?.from; }
	get startedOn(): string | null | undefined { return this.deps.startedOn; }

	get journalFile(): string | undefined { return this.deps.journalFile; }
	/** Script error text when the run failed without a stop reason, for the transcript row. */
	get scriptError(): string | undefined { return this.error; }

	/** The providers that turn agents away now, or did until the run gave them up. */
	refusing(): Refusing[] { return this.caps.holds.refusing(); }

	/** The Go units the run used, its cap, and one 5-hour window. */
	goUse(): GoShare { return { units: this.meter.units, cap: this.caps.limits.goUnits, window: this.deps.goWindow.units }; }

	/** Counts a call; past the limit the run stops (review H3), also for refused calls (review round 2, M-a). */
	private overCalls(): boolean {
		if (++this.calls <= MAX_CALLS) return false;
		void this.stop(`its script made more than ${MAX_CALLS} agent and vote calls`);
		return true;
	}

	private async agent(prompt: string, options: Record<string, unknown>, call: { vote?: boolean; seq?: string | undefined } = {}): Promise<unknown> {
		if (this.overCalls()) return null;
		const planned = planAgent(prompt, options, this.deps.config, this.deps.mainModel);
		if (!planned.ok) {
			this.log(`agent() refused: ${planned.error}`);
			throw new Error(planned.error);
		}
		const { plan } = planned;
		const key = call.seq === undefined ? undefined : { seq: call.seq, hash: callHash(prompt, keyOptions(options, call.vote === true), plan.model.ref, this.deps.script.web) };
		const saved = this.deps.replay?.decide(key);
		if (saved?.reuse) {
			reusedEntry(this.entry(plan, call.vote === true, prompt, key), saved, this.deps.now());
			this.journal.later();
			return saved.value;
		}
		// Past the one that meets the cap, a call can never start: it is counted, with no entry or journal write. Reused entries started no worker (M3).
		if (this.agents.filter((entry) => entry.replay !== "reused").length > this.caps.limits.maxAgents) {
			this.extraNotRun++;
			return null;
		}
		const entry = this.entry(plan, call.vote === true, prompt, key);
		if (saved) replayedEntry(entry, saved.why, this.deps.replay?.from ?? "", (text) => this.log(text));
		let result = await this.job(entry, prompt, plan);
		while (this.turnedAway.delete(entry.seq)) result = await this.job(entry, prompt, plan, true);
		// A person stopped it in line: its state says so already.
		if (result.status !== "done" && entry.state !== "stopped") {
			// One that worked before its provider turned it away did run.
			entry.state = result.status === "not-run" && entry.startedAt === undefined ? "not-run" : "failed";
			entry.reason = result.reason;
			if (entry.state === "failed") entry.endedAt = this.deps.now();
		}
		this.changed();
		const value = result.status === "done" ? result.value : null;
		entry.result = value;
		this.journal.later();
		return value;
	}

	/** One start of the agent, once its turn comes. */
	private async job(entry: AgentEntry, prompt: string, plan: AgentPlan, again = false): Promise<JobResult<unknown>> {
		const { id, result: job } = this.scheduler.submitJob({ kind: plan.model.kind, provider: plan.model.provider, model: plan.model.ref, ...(again ? { again } : {}) }, (id) => this.work(entry, prompt, plan, id));
		this.controls.queued(entry.seq, id);
		this.track(job);
		this.armIdle();
		const result = await job;
		this.controls.settled(entry.seq);
		return result;
	}

	private async vote(n: number, prompt: string, options: Record<string, unknown>, seq: string | undefined): Promise<unknown> {
		if (this.overCalls()) return null;
		const { config, mainModel } = this.deps;
		const phase = this.phase;
		const voter = (task: string, ballot: Record<string, unknown>, index: number) => this.agent(task, ballot, { vote: true, seq: seq === undefined ? undefined : voterSeq(seq, index) });
		const result = await runVote(n, prompt, options, { config, mainModel, agent: voter, log: (text) => this.log(text) });
		this.controls.voted(phase, result.verdict);
		return result;
	}

	private entry(plan: AgentPlan, vote: boolean, prompt: string, key: CallKey | undefined): AgentEntry {
		const entry = newEntry(this.agents.length + 1, plan, this.phase, vote, prompt, key);
		this.agents.push(entry);
		this.changed();
		return entry;
	}

	/** Runs one worker in the team and returns the script's value for it: its reply, its checked JSON, or null. */
	private async work(entry: AgentEntry, prompt: string, plan: AgentPlan, job: number): Promise<unknown> {
		const run = {
			runId: this.id, runName: this.name, maxMinutes: this.deps.config.workerMaxMinutes, web: this.deps.script.web, now: this.deps.now,
			stopped: () => this.caps.stopped !== undefined, live: () => this.changed(),
		};
		if (!this.refusals.has(entry.seq)) this.refusals.set(entry.seq, { answers: this.caps.holds.answers(entry.provider), times: 0 });
		// A restart takes the same task in the same slot (M2).
		const end = await runWithRestarts(() => this.liveTeam(), entry, prompt, plan, run, {
			take: (seq) => this.controls.takeRestart(seq), refuse: () => this.controls.restartRefusal(entry) ?? this.caps.restart(this.deps.now(), entry.kind), log: (text) => this.log(text), ended: (record) => this.workerChanged(record),
		});
		settleEntry(entry, end, this.deps.now());
		if (entry.state === "done") this.answered(entry, end.record);
		else if (entry.state === "failed") this.backInLine(entry, end.record, job);
		// The last words of a worker that failed or was stopped are no reply.
		if (entry.state !== "done") return null;
		if (!plan.details) return end.value;
		return { reply: end.value, turns: entry.turns ?? 0, atTurnLimit: entry.atTurnLimit !== undefined } satisfies WorkerDetails;
	}

	/** The agent goes back in line for the provider that turned it away. When others got replies meanwhile and only it did not, the trouble is its own, and it fails. */
	private backInLine(entry: AgentEntry, record: AgentRecord, job: number): void {
		const refusal = refusalOf(record, this.deps.now());
		if (!refusal) return;
		const { holds } = this.caps;
		const { provider, seq } = entry;
		const now = this.deps.now();
		const { answers, times } = this.refusals.get(seq) ?? { answers: holds.answers(provider), times: 0 };
		this.refusals.set(seq, { answers, times: times + 1 });
		if (times + 1 >= TIMES_ALONE && holds.answers(provider) > answers && holds.onlyRefuses(provider, seq)) {
			holds.release(provider);
			return;
		}
		const before = holds.refusing().length;
		holds.refused(provider, { job, agent: seq }, refusal.why, now, refusal.resetAt);
		if (holds.refusing().length > before) this.log(`${provider} turned ${REFUSALS} agents away in a row; its agents wait, and one tries again now and then`);
		if (this.caps.stopsAgain(now) !== undefined || this.closing || this.halting) return;
		this.turnedAway.add(seq);
		entry.state = "queued";
		entry.reason = `its provider turned it away: ${refusal.why}`;
		delete entry.endedAt;
		this.changed();
	}

	/** The agent got a reply: when it came from its own provider and not from a fallback model's, agents that waited for that provider may start. */
	private answered(entry: AgentEntry, record: AgentRecord): void {
		const { holds } = this.caps;
		if (providerOf(record.model) !== entry.provider) return;
		const freed = holds.answered(entry.provider);
		this.refusals.set(entry.seq, { answers: holds.answers(entry.provider), times: 0 });
		if (!freed) return;
		this.log(`${entry.provider} answers again`);
		this.scheduler.pump();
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
		const replies = entry.turns ?? 0, wrote = entry.usage.output;
		this.meter.usage(entry, record, this.agents);
		if (entry.turns !== replies) this.journal.later(SPEND_MS);
		// Not the turns: a request that failed counts as one too.
		if (entry.usage.output > wrote) this.answered(entry, record);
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
		wrapUpWorkers(this.agents, this.deps.team(), why);
		this.changed();
	}

	private enterPhase(title: string): void {
		const phase = addPhase(this.phases, title);
		if (phase === undefined) return;
		this.phase = phase;
		this.changed();
	}

	private log(text: string): void { addLog(this.logs, text); }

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
		stopWorkers(this.agents, this.deps.team(), this.stopSent, "its swarm script ended without waiting for it");
		this.scheduler.stop(this.stopReason ?? "the script ended before it was asked for");
		await drainAgents(this.inFlight, this.timers, END_WAIT_MS, this.agents, this.deps.now);
		this.endedAt = this.deps.now();
		this.state = this.halting ? "stopped" : outcome.ok ? "done" : "failed";
		for (const handle of [...this.handles, this.idleTimer]) if (handle !== undefined) this.timers.clear(handle);
		for (const cleanup of this.cleanups.splice(0)) cleanup();
		this.caps.limits.machine?.end?.();
		const { summary, text } = safeReport(() => this.summary(), this.deps.resultRoom?.(), (error) => {
			this.result = undefined;
			this.error = `its report could not be built: ${error}`;
			this.state = "failed";
		}, resultSaver(this.deps.journalFile, this.deps.warn));
		this.report = text;
		// Written before the delivery, so a report that finds no host to take it is still on disk.
		this.journal.close();
		this.deps.deliver({ record: reportRecord(summary, text), text });
		this.changed();
	}

	private summary(): RunSummary {
		const { config, script } = this.deps;
		const windows = this.meter.windows(this.agents);
		return {
			id: this.id, name: this.name, ...(script.description ? { description: script.description } : {}), state: this.state, startedAt: this.startedAt, endedAt: this.endedAt ?? this.deps.now(),
			...(this.stopReason ? { stopReason: this.stopReason } : {}),
			...(this.error ? { error: this.error } : {}), ...(this.result !== undefined ? { result: this.result } : {}),
			agents: this.agents, phases: this.phases, maxAgents: config.maxAgents, ...(this.caps.limits.goUnits !== undefined ? { goCap: this.caps.limits.goUnits, goWindow: this.deps.goWindow.units } : {}),
			windows, ...(this.refusing().length > 0 ? { refusing: this.refusing() } : {}), ...(this.deps.journalFile ? { journal: this.deps.journalFile } : {}), ...(this.extraNotRun > 0 ? { extraNotRun: this.extraNotRun } : {}),
			...(this.caps.costCaps().length > 0 ? { costCaps: this.caps.costCaps() } : {}),
			...(this.interrupted ? { interrupted: true } : {}), ...(this.deps.replay ? { resumedFrom: this.deps.replay.from } : {}), ...(this.deps.plan ? { plan: this.deps.plan } : {}), ...(this.caps.stoppedAt !== undefined ? { cappedAt: this.caps.stoppedAt } : {}),
		};
	}

	private journalData(): unknown {
		return { version: 2, ...this.summary(), ...(this.startedOn !== undefined ? { startedOn: this.startedOn } : {}), script: this.deps.script.source, args: this.deps.args, logs: this.logs, ...(this.report ? { report: this.report } : {}) };
	}

	private changed(): void {
		this.deps.changed?.();
	}
}
