/**
 * One swarm run: the script in its sandbox (sandbox.ts), each agent() call
 * through the scheduler (scheduler.ts) to a worker in the subagent team, the
 * run's limits (caps.ts), its journal, and one report to main at the end.
 *
 * A run works until its script ends: it has no limit on agents, time or
 * spend unless the owner or the script set one, and it waits for a provider
 * that turns its agents away (model-holds.ts), however long, and tells main
 * so (delays.ts). At a limit that was set no agent starts, live workers wrap
 * up (tools blocked, then their reply), and later calls resolve null as not
 * run; the script goes on to its end with what it has. A stop ends the
 * workers and the script at once.
 */
import { checkRuns } from "../subagents/checks.ts";
import type { HostTeam } from "../subagents/contract.ts";
import type { AgentRecord } from "../subagents/types.ts";
import type { GoWindow } from "./allowance.ts";
import type { GoShare } from "./spend.ts";
import { type AgentPlan, keyOptions, planAgent, runVote, type WorkerDetails } from "./calls.ts";
import { type CallKey, callHash, scriptSeq, voterSeq } from "./keys.ts";
import { type Replay, replayedEntry, reusedEntry } from "./replay.ts";
import type { Seat } from "./posts.ts";
import { Boards } from "./board.ts";
import { RunControls } from "./controls.ts";
import { RunDelays } from "./delays.ts";
import { machineSlots, type SlotsFor } from "./local-slots.ts";
import { type AgentSlot, capLimits, RunCaps } from "./caps.ts";
import { oneLine } from "./text.ts";
import type { SwarmConfig } from "./config.ts";
import { JournalWriter, resultSaver, REAL_TIMERS, SPEND_MS, type Timers } from "./journal.ts";
import { RunMeter } from "./meter.ts";
import { Growth, GROWTH_MS, paceOf, paceText } from "./pace.ts";
import { REFUSED_MS, RefusedCalls } from "./refused-calls.ts";
import { type AgentEntry, agentCounts, addLog, addPhase, type RunState, type RunSummary, reportRecord, safeReport } from "./report.ts";
import { runScript, type ScriptOutcome, type ScriptRun } from "./sandbox.ts";
import { type JobResult, Scheduler } from "./scheduler.ts";
import type { Refusing } from "./model-holds.ts";
import { type Refusal, refusalOf } from "./refusal.ts";
import type { RunPlan } from "./plan.ts";
import type { ParsedScript } from "./script.ts";
import { drainAgents, newEntry, runWithRestarts, settleEntry, stopWorkers, wrapUpWorkers } from "./worker.ts";
export { JOURNAL_MS, type Timers } from "./journal.ts";
export { workerName } from "./worker.ts";

/** After the wall cap, live workers get this long to wrap up before the run stops them. */
export const WALL_GRACE_MS = 5 * 60_000;
/** A script with no agent live or waiting for this long waits on nothing, or computes without an end: it is stuck. */
export const IDLE_MS = 5 * 60_000;
/** Calls that start no agent, such as refused ones or those past a cap: a script that never stops making them is stuck too. */
export const MAX_IDLE_CALLS = 100_000;
/** After the script ends or the run stops, workers get this long to end before the report goes without them. */
export const END_WAIT_MS = 30_000;
/** How often a local agent asks again for a machine slot that other sessions hold (M2). */
export const LOCAL_RETRY_MS = 2_000;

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
	/** The count that the plan gave, if it gave one: main hears when the run outgrows it (pace.ts). */
	readonly planned?: number;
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
	/** What the workers read in place of main's repository (reads.ts). */
	readonly read?: readonly string[];
	/** A resumed run's earlier journal, which answers the calls whose keys match (M3). */
	readonly replay?: Replay;
	/** When a used-up plan has room for the model again, for a refusal that does not say (allowance.ts limitReset). */
	readonly resetOf?: (model: string, now: number) => number | undefined;
	/** A note to main while the run works, and the provider of main's model now: who hears of a delay (delays.ts). */
	readonly tell?: (text: string) => void;
	readonly mainProvider?: () => string | undefined;
	/** Why no writer's shell or check runs here, if none does (calls.ts planAgent). */
	readonly noSandbox?: () => string | undefined;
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
	private readonly delays: RunDelays;
	private script: ScriptRun | undefined;
	private watched: HostTeam | undefined;
	private unwatch: (() => void) | undefined;
	private idleTimer: unknown;
	private retryTimer: unknown;
	private halting = false;
	/** Asked to finish: no agent starts, and those at work end by themselves. */
	draining = false;
	private readonly growth: Growth;
	private growthTimer: unknown;
	private readonly refusedCalls: RefusedCalls;
	private refusedTimer: unknown;
	/** Live workers were told to wrap up. */
	private wrapped = false;
	/** The script ended: the scheduler's stop only ends its line, and is no cap. */
	private closing = false;
	private idleCalls = 0;
	/** Agents of each model that wait or work. */
	private readonly openOn = new Map<string, number>();
	/** Each worker's agent, once its record changed: that happens many times for each reply. */
	private readonly byName = new Map<string, AgentEntry>();
	/** Agents that go back in line, and whether others go before them. */
	private readonly turnedAway = new Map<number, { readonly last: boolean }>();
	private extraNotRun = 0;
	private readonly journal: JournalWriter;
	private report: string | undefined;
	private finished: Promise<void> | undefined;
	private stopping: Promise<void> | undefined;
	private readonly stopSent = new Set<string>();
	/** The overlay's pause, stop and restart, and the vote tally (M2). */
	readonly controls: RunControls;
	private readonly boards: Boards;

	constructor(deps: RunDeps) {
		this.deps = deps;
		this.id = deps.id;
		this.name = deps.script.name;
		this.description = deps.script.description === undefined ? undefined : oneLine(deps.script.description);
		this.phases = [...deps.script.phases];
		this.startedAt = deps.now();
		this.timers = deps.timers ?? REAL_TIMERS;
		this.caps = new RunCaps(capLimits(deps.config, this.startedAt, deps.localSlots ? machineSlots(deps.localSlots, deps.id, deps.warn) : undefined));
		this.scheduler = new Scheduler<unknown>(this.caps, { now: deps.now, onStop: (reason) => this.capped(reason), retry: () => this.retryLater() });
		this.meter = new RunMeter({ caps: this.caps, goWindow: deps.goWindow, windowPct: deps.windowPct, now: deps.now });
		this.delays = new RunDelays({ id: deps.id, now: deps.now, tell: deps.tell, mainProvider: deps.mainProvider });
		this.growth = new Growth(deps.id, deps.planned);
		this.refusedCalls = new RefusedCalls(deps.id);
		this.journal = new JournalWriter(deps.journalFile, this.timers, () => this.journalData(), deps.warn);
		this.controls = new RunControls({ agents: this.agents, scheduler: this.scheduler, caps: this.caps, team: deps.team, running: () => this.state === "running", changed: () => this.changed(), now: deps.now, clearTurnedAway: (seq) => { this.turnedAway.delete(seq); } });
		this.boards = new Boards({
			team: deps.team, now: deps.now, log: (text) => this.log(text), replay: deps.replay, stopped: (seq) => this.controls.isStopped(seq),
			// Before the reply of the agent that wrote it, so the script that reads the reply has the post too.
			posted: (board, { from, to, text }, at) => { this.script?.post({ board, at, from, to: to ?? null, text }); this.journal.later(); this.changed(); },
		});
		this.cleanups.push(() => this.boards.close());
	}

	/** Starts the script; `done` resolves once the report went to main. */
	start(): Promise<void> {
		if (this.finished) return this.finished;
		this.meter.baseline(this.deps.script.models, this.deps.config, this.deps.mainModel);
		const team = this.deps.team();
		if (!team) throw new Error("This session's subagents are not open, and swarm workers are subagents.");
		this.watch(team);
		this.cleanups.push(() => this.unwatch?.());
		if (this.deps.subscribeReadings) this.cleanups.push(this.deps.subscribeReadings(() => this.readingsChanged()));
		const { maxWallMinutes } = this.deps.config;
		if (maxWallMinutes !== undefined) this.armWall(maxWallMinutes * 60_000);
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

	/** Hears of the workers' changes from the team that has them: a quiet host may be renewed after a reload, and the next worker then works in another one. */
	private watch(team: HostTeam): void {
		if (team === this.watched) return;
		this.unwatch?.();
		this.watched = team;
		this.unwatch = team.onChange((record) => { if (record?.swarm === this.id) this.workerChanged(record); });
	}

	private armWall(ms: number): void {
		this.handles.push(this.timers.set(() => this.recheck(), ms), this.timers.set(() => void this.stop("it ran past its wall-time cap and grace"), ms + WALL_GRACE_MS));
	}

	/** Starts no more agents; those at work finish their tasks, and the script goes on to its end with what it has. False when the run ends already. */
	drain(why: string): boolean {
		if (this.state !== "running" || this.draining) return false;
		this.draining = true;
		this.scheduler.finish(why);
		// A hold on new starts would keep a worker that its provider turned away from ever going on.
		this.controls.resume();
		return true;
	}

	/** Agents that wait for a provider that turned them away, and how long until the next try. */
	waiting(): { agents: number; nextTryIn: number } | undefined {
		const tries = this.refusing().map(({ nextTry }) => nextTry).filter((at) => at !== undefined);
		const agents = this.agents.filter(({ state }) => state === "queued").length;
		return agents === 0 || tries.length === 0 ? undefined : { agents, nextTryIn: Math.max(0, Math.min(...tries) - this.deps.now()) };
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
		// A drain that is cut short ended for the later reason.
		this.stopReason = this.draining ? why : this.stopReason ?? why;
		this.scheduler.stop(why);
		stopWorkers(this.agents, this.deps.team(), this.stopSent);
		await this.script?.stop(`stopped: ${why}`);
	}

	/** Pumps the line again after a while: an agent waits for a machine slot that another session holds. */
	private retryLater(): void {
		if (this.retryTimer !== undefined) return;
		this.retryTimer = this.timers.set(() => { this.retryTimer = undefined; this.scheduler.pump(); }, LOCAL_RETRY_MS);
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

	/** The models that keep some agent waiting now, and those that the run gave up. */
	refusing(): Refusing[] {
		const asks = (model: string, ...states: string[]) => this.agents.some((agent) => agent.model === model && states.includes(agent.state));
		return this.caps.holds.refusing().filter(({ model, state, room = 0 }) => {
			if (state === "out") return true;
			return state === "trying" ? asks(model, "live") : asks(model, "queued") && (state === "held" || room < this.caps.limits.maxConcurrent);
		});
	}

	/** The Go units the run used, its cap, and one 5-hour window. */
	goUse(): GoShare { return { units: this.meter.units, cap: this.caps.limits.goUnits, window: this.deps.goWindow.units }; }

	/** Counts a call that started no agent; past the limit the run stops (review H3; round 2, M-a). A call that starts one is never too many. */
	private idleCall(): void {
		if (++this.idleCalls > MAX_IDLE_CALLS) void this.stop(`its script made more than ${MAX_IDLE_CALLS} calls that started no agent`);
	}

	/** A call that the script got wrong. Main hears of it now, not only from the report. */
	private refused(error: string): void {
		if (!this.refusedCalls.add(error) || this.refusedTimer !== undefined) return;
		this.refusedTimer = this.timers.set(() => {
			this.refusedTimer = undefined;
			const note = this.refusedCalls.note();
			if (note && this.state === "running") this.deps.tell?.(note);
		}, REFUSED_MS);
	}

	private async agent(prompt: string, options: Record<string, unknown>, call: { vote?: boolean; seq?: string | undefined } = {}): Promise<unknown> {
		const planned = planAgent(prompt, options, this.deps.config, this.deps.mainModel, this.deps.noSandbox);
		if (!planned.ok) {
			this.idleCall();
			this.log(`agent() refused: ${planned.error}`);
			this.refused(planned.error);
			throw new Error(planned.error);
		}
		const { plan } = planned;
		const key = call.seq === undefined ? undefined : { seq: call.seq, hash: callHash(prompt, keyOptions(options, call.vote === true), plan.model.ref, this.deps.script.webAsked) };
		const saved = this.deps.replay?.decide(key, plan.check !== undefined);
		if (saved?.reuse) {
			reusedEntry(this.entry(plan, call.vote === true, prompt, key, saved.seat), saved, this.deps.now());
			this.journal.later();
			return saved.value;
		}
		// Past the one that meets the cap, a call can never start: it is counted, with no entry or journal write. Reused entries started no worker (M3).
		const { maxAgents } = this.caps.limits;
		if (maxAgents !== undefined && this.agents.filter((entry) => entry.replay !== "reused").length > maxAgents) {
			this.extraNotRun++;
			this.idleCall();
			return null;
		}
		const entry = this.entry(plan, call.vote === true, prompt, key);
		this.openOn.set(entry.model, (this.openOn.get(entry.model) ?? 0) + 1);
		if (saved) replayedEntry(entry, saved.why, this.deps.replay?.from ?? "", (text) => this.log(text));
		let result = await this.job(entry, prompt, plan);
		for (let back = this.turnedAway.get(entry.seq); back; back = this.turnedAway.get(entry.seq)) {
			this.turnedAway.delete(entry.seq);
			if (entry.state === "stopped" || this.controls.isStopped(entry.seq)) break;
			result = await this.job(entry, prompt, plan, { again: true, ...back });
		}
		this.caps.holds.left(entry.model, entry.seq);
		// A person stopped it in line: its state says so already.
		if (result.status !== "done" && entry.state !== "stopped") {
			// One that worked before its provider turned it away did run.
			entry.state = result.status === "not-run" && entry.startedAt === undefined ? "not-run" : "failed";
			entry.reason = result.reason;
			if (entry.state === "failed") entry.endedAt = this.deps.now();
		}
		this.settled(entry.model);
		// Counted in a row, since a script that still starts agents is not stuck.
		if (entry.startedAt !== undefined) this.idleCalls = 0;
		else if (result.status === "not-run") this.idleCall();
		this.changed();
		const value = result.status === "done" ? result.value : null;
		entry.result = value;
		this.journal.later();
		return value;
	}

	/** One start of the agent, once its turn comes. */
	private async job(entry: AgentEntry, prompt: string, plan: AgentPlan, back: Pick<AgentSlot, "again" | "last"> = {}): Promise<JobResult<unknown>> {
		const { id, result: job } = this.scheduler.submitJob({ kind: plan.model.kind, provider: plan.model.provider, model: plan.model.ref, agent: entry.seq, ...back }, (id) => this.work(entry, prompt, plan, id));
		this.controls.queued(entry.seq, id);
		this.track(job);
		this.armIdle();
		const result = await job;
		this.controls.settled(entry.seq);
		return result;
	}

	private async vote(n: number, prompt: string, options: Record<string, unknown>, seq: string | undefined): Promise<unknown> {
		const { config, mainModel } = this.deps;
		let phase = this.phase;
		let recorded = false;
		const voter = (task: string, ballot: Record<string, unknown>, index: number) => {
			if (!recorded && typeof ballot.phase === "string") {
				recorded = true;
				phase = addPhase(this.phases, ballot.phase) ?? this.phase;
			}
			return this.agent(task, ballot, { vote: true, seq: seq === undefined ? undefined : voterSeq(seq, index) });
		};
		const result = await runVote(n, prompt, options, { config, mainModel, agent: voter, log: (text) => this.log(text) }).catch((error: unknown) => { this.idleCall(); this.refused(error instanceof Error ? error.message : String(error)); throw error; });
		this.controls.voted(phase, result.verdict);
		return result;
	}

	private entry(plan: AgentPlan, vote: boolean, prompt: string, key: CallKey | undefined, seat?: Seat): AgentEntry {
		const entry = newEntry(this.agents.length + 1, plan, (plan.phase === undefined ? undefined : addPhase(this.phases, plan.phase)) ?? this.phase, vote, prompt, key);
		this.agents.push(entry);
		if (plan.board !== undefined) this.boards.join(entry, plan.board, prompt, seat);
		if (this.growthTimer === undefined && this.growth.news(this.agents.length)) this.growthTimer = this.timers.set(() => this.tellGrowth(), GROWTH_MS);
		this.changed();
		return entry;
	}

	private tellGrowth(): void {
		this.growthTimer = undefined;
		const note = this.state === "running" ? this.growth.note(this.agents.length, paceText(paceOf(this.agents), { window: this.deps.goWindow.units, atOnce: this.caps.limits.maxConcurrent })) : undefined;
		if (note) this.deps.tell?.(note);
	}

	/** Runs one worker in the team and returns the script's value for it: its reply, its checked JSON, or null. */
	private async work(entry: AgentEntry, prompt: string, plan: AgentPlan, job: number): Promise<unknown> {
		const run = {
			runId: this.id, runName: this.name, maxMinutes: this.deps.config.workerMaxMinutes, web: this.deps.script.web, read: this.deps.read, now: this.deps.now,
			stopped: () => this.caps.stopped !== undefined && !this.draining, agentStopped: (seq: number) => this.controls.stopReasonOf(seq), live: () => this.changed(), board: this.boards.of(entry),
		};
		// A restart takes the same task in the same slot (M2).
		const end = await runWithRestarts(() => this.liveTeam(), entry, prompt, plan, run, {
			take: (seq) => this.controls.takeRestart(seq), refuse: () => this.controls.restartRefusal(entry) ?? this.caps.restart(this.deps.now()), log: (text) => this.log(text), ended: (record) => this.workerChanged(record),
		});
		const userStop = this.controls.stopReasonOf(entry.seq);
		const stoppedBefore = entry.state === "stopped";
		const keptReason = entry.reason;
		settleEntry(entry, end, this.deps.now());
		if (entry.state === "done") run.board?.noteUnread();
		if (stoppedBefore) {
			entry.state = "stopped";
			entry.reason = keptReason ?? `stopped: ${userStop ?? "the user stopped it"}`;
			delete entry.turnedAway;
		} else if (userStop !== undefined && entry.state !== "done") {
			entry.state = "stopped";
			entry.reason = `stopped: ${userStop}`;
			delete entry.turnedAway;
		}
		// It ended by itself, so no provider turned it away: its check did not pass, or its reply does not count.
		const itsOwn = entry.state === "failed" && end.record.state === "idle";
		if (entry.state === "done") this.answered(entry);
		else if (entry.state === "failed" && !itsOwn) this.backInLine(entry, end.record, job);
		// The last words of a worker that failed or was stopped are no reply.
		if (!plan.details) return entry.state === "done" ? end.value : null;
		// A script with details can use what a check said that did not pass.
		if (entry.state !== "done" && !(itsOwn && end.check?.passed === false)) return null;
		const check = end.check && { passed: end.check.passed, exitCode: end.check.exitCode, output: end.check.output };
		return { reply: end.value, turns: entry.turns ?? 0, atTurnLimit: entry.atTurnLimit !== undefined, ...(check ? { check } : {}) } satisfies WorkerDetails;
	}

	/** The agent goes back in line for the model that turned it away, unless the trouble is its own or no try can come before the run's end. */
	private backInLine(entry: AgentEntry, record: AgentRecord, job: number): void {
		const now = this.deps.now();
		const refusal = this.withReset(entry.model, refusalOf(record, now), now);
		if (!refusal) {
			delete entry.turnedAway;
			return;
		}
		entry.turnedAway = refusal.why;
		const { goesOn, last = false, turned } = this.caps.holds.refused(entry.model, { job, agent: entry.seq }, refusal, now);
		if (turned === "held") this.log(`${entry.model} turns every agent away: ${refusal.why}; one at a time tries it again now and then`);
		if (turned === "out") this.log(`${entry.model} kept turning agents away; no more of its agents start`);
		if (this.caps.stopsAgain(now) !== undefined || this.closing || this.halting || entry.state === "stopped" || this.controls.isStopped(entry.seq)) return;
		if (goesOn) {
			this.turnedAway.set(entry.seq, { last });
			entry.state = "queued";
			entry.reason = `its provider turned it away: ${refusal.why}`;
			delete entry.endedAt;
		}
		this.delayed(entry.model, refusal);
		this.changed();
	}

	/** A limit that names no reset: the provider's own readings may know it. */
	private withReset(model: string, refusal: Refusal | undefined, now: number): Refusal | undefined {
		if (!refusal || refusal.resetAt !== undefined || refusal.kind === "overloaded") return refusal;
		const resetAt = this.deps.resetOf?.(model, now);
		return resetAt === undefined ? refusal : { ...refusal, resetAt };
	}

	/** After a refusal: whether the model keeps its agents waiting now, which main may hear of. */
	private delayed(model: string, refusal: Refusal): void {
		const waiting = this.inLine(model);
		const patience = this.caps.holds.patience(model);
		if (waiting === 0 || patience === undefined) return this.delays.over(model);
		this.delays.silent(model, { ...refusal, patience }, { waiting, others: this.agents.filter((agent) => agent.model !== model && agent.state === "live").length });
	}

	private inLine(model: string): number { return this.agents.filter((agent) => agent.model === model && agent.state === "queued").length; }

	/** One agent of `model` came to its end. A silence that no agent waits in delays nothing, such as after a stop of the last one. */
	private settled(model: string): void {
		const open = (this.openOn.get(model) ?? 1) - 1;
		this.openOn.set(model, open);
		if (open === 0) this.delays.over(model);
	}

	/** The agent got a reply, from its own model or a fallback: agents that wait for that model may start again, all or one more. */
	private answered(entry: AgentEntry): void {
		delete entry.turnedAway;
		const { freed, more } = this.caps.holds.answered(entry.model, entry.seq, this.deps.now());
		if (freed) this.log(`agents on ${entry.model} get replies again`);
		this.delays.over(entry.model);
		if (more) this.scheduler.answers(entry.model);
	}

	private liveTeam(): HostTeam {
		const team = this.deps.team();
		if (!team) throw new Error("This session's subagents closed.");
		this.watch(team);
		return team;
	}

	/** A worker's usage changed: its units, the run's Go total, and the caps. */
	private workerChanged(record: AgentRecord): void {
		const entry = this.byName.get(record.name) ?? this.agents.find((candidate) => candidate.name === record.name);
		if (!entry) return;
		this.byName.set(record.name, entry);
		const replies = entry.turns ?? 0;
		this.meter.usage(entry, record);
		// Kept over a restart, whose worker starts with none.
		if (record.outside) entry.outside = [...new Set([...(entry.outside ?? []), ...record.outside])];
		if (checkRuns(record)) entry.checking = true;
		else delete entry.checking;
		if (entry.turns !== replies) this.journal.later(SPEND_MS);
		// A request that failed adds no turn; one that a stop cut short is no reply either.
		if ((entry.turns ?? 0) > replies && record.state !== "stopped") this.answered(entry);
		this.readingsChanged();
	}

	/** New window readings for the providers the run uses. */
	private readingsChanged(): void {
		this.meter.readings();
		this.recheck();
		this.changed();
	}

	/** The scheduler stopped the run: live workers wrap up, unless the run is being stopped outright or met its agent cap. */
	private capped(reason: string): void {
		if (this.closing) return;
		this.stopReason ??= reason;
		if (this.state === "running") this.state = "stopping";
		// Live workers are within the agent cap, so they finish their tasks, as in a drain; a spend or time cap cuts them short.
		if (this.halting || this.draining || (this.caps.atAgentCap && this.stopReason === reason)) return this.changed();
		this.wrapUpLive(`its swarm run stopped starting agents: ${reason}`);
	}

	/** Caps that new readings or the clock may cross: the scheduler's, and after the agent cap, the spend and time caps. */
	private recheck(): void {
		this.scheduler.recheck();
		if (!(this.caps.atAgentCap || this.draining) || this.wrapped || this.halting || this.closing) return;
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
			if (this.inFlight.size === 0 && this.endedAt === undefined) void this.stop(`its script went on for ${IDLE_MS / 60_000} minutes with no agent live or waiting`);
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
		for (const handle of [...this.handles, this.idleTimer, this.retryTimer, this.growthTimer, this.refusedTimer]) if (handle !== undefined) this.timers.clear(handle);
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
		const windows = this.meter.windows(this.agents), delays = this.delays.list(), refused = this.refusedCalls.summary();
		return {
			id: this.id, name: this.name, ...(script.description ? { description: script.description } : {}), state: this.state, startedAt: this.startedAt, endedAt: this.endedAt ?? this.deps.now(),
			...(this.stopReason ? { stopReason: this.stopReason } : {}),
			...(this.error ? { error: this.error } : {}), ...(this.result !== undefined ? { result: this.result } : {}),
			agents: this.agents, phases: this.phases, ...(config.maxAgents === undefined ? {} : { maxAgents: config.maxAgents }), goWindow: this.deps.goWindow.units, ...(this.caps.limits.goUnits === undefined ? {} : { goCap: this.caps.limits.goUnits }),
			windows, ...(this.deps.journalFile ? { journal: this.deps.journalFile } : {}), ...(this.extraNotRun > 0 ? { extraNotRun: this.extraNotRun } : {}),
			...(delays.length > 0 ? { delays } : {}), ...(refused.length > 0 ? { refused } : {}),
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
