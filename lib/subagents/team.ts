/**
 * The team: every child agent's record, the concurrency queue, nesting, and
 * the runs of its children. Messages between `main`, children and siblings go
 * where routing.ts says. Sessions are made by an injected launcher, so all of
 * this runs in tests without a model.
 * A run whose model can't serve it goes on, as the same run, on a fallback
 * model (fallback.ts); one whose session went stale moves to a new session at
 * its next turn boundary (swap.ts).
 * A child is not done until its own children have reported. A run that a
 * peer's message started and that ends idle reports to its parent without
 * waking it: main reads it at its next turn, a child parent at its next run
 * (hand-up.ts).
 * When a child's session is held and when it goes is sessions.ts's to say.
 * A run that met a ChatGPT plan limit with no fallback left waits for the
 * reset without a session or slot, and goes on as the same run (plan-wait.ts).
 */
import { ownCopy } from "../own-copy.ts";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { afterBlock, afterError, isLinePlace, queuedActivity, stopOrder, waitingFor } from "./after.ts";
import { minutesAndUp } from "../duration.ts";
import { MAIN, nameFor } from "./names.ts";
import { budgetError, type BudgetUse, RunBudgets } from "./budget.ts";
import { windowReason, type WindowReading } from "./windows.ts";
import type { HostTeam, SendResult } from "./contract.ts";
import { checkError, mergeCheck, RunChecks } from "./checks.ts";
import { checkoutOf } from "./checkout.ts";
import { EditLocks } from "./edit-lock.ts";
import { AGY_CUT_OFF_NOTE, agyCutOff } from "./antigravity.ts";
import { classifyFailure, fallbackNote, planFallback, turnsAway } from "./fallback.ts";
import { blockedOnWait, decidePlanWait, endWait, type PlanTimer, planWaitActivity, planWaitNote, PlanWaits, REAL_TIMER, type RunningClock } from "./plan-wait.ts";
import type { RecoveryConfig } from "../rate-limit-recovery/config.ts";
import { clockNote, runClockHead } from "./format.ts";
import { messagesSince, stillUnread, unreadToInbox } from "./mailbox.ts";
import { MainAnswers } from "./answers.ts";
import { OpenQuestions } from "./questions.ts";
import { launchPrompt, ResumePrompts } from "./resume-prompts.ts";
import { Slots } from "./slots.ts";
import { handUp, handUpFailure, type HandUpHost, panelUp } from "./hand-up.ts";
import { heldForPanel, panelBusy, panelOf } from "./panel.ts";
import { saveReport } from "./reports.ts";
import { causeWords, staleCauses, SWAP_NOTE, swapActivity, swapDue, TurnSwaps } from "./swap.ts";
import { Routing, type SendOptions } from "./routing.ts";
import { OpenSessions } from "./sessions.ts";
import { WorkTrees } from "./work-trees.ts";
import { RunWrapUps, type WrapUpTimes } from "./wrap-up.ts";
import type { Thinking } from "./models.ts";
import { placeChild } from "./placement.ts";
import {
	ACTIVE_STATES, type AgentRecord, type ChildHandle, LIVE_STATES, type Launcher, type MainDelivery, neverStarted, NO_USAGE, type RunLimits, type SpawnRequest, WAITING_FOR_MODEL,
} from "./types.ts";

export interface TeamOptions {
	launcher: Launcher;
	/** The fullest usage window that governs `model` now (windows.ts); undefined without a reading. */
	windowUse?(model: string): WindowReading | undefined;
	/** Main's working directory; children start there unless a spawn names a cwd, and helpers inherit their parent's. */
	cwd?: string;
	deliverToMain(delivery: MainDelivery): void;
	maxConcurrent: number;
	maxDepth: number;
	replyTimeoutMs: number;
	/**
	 * The child's session file, fixed before it starts so the spawn result can
	 * name it and Status Plus counts the child's usage as it accrues.
	 */
	sessionFileFor?: (name: string) => string | undefined;
	now?: () => number;
	warn?: (message: string) => void;
	/** Restored sessions have no handle until resumed, but their inspector still has a transcript. */
	messagesFor?: (record: AgentRecord) => readonly unknown[];
	prepareResume?: (record: AgentRecord) => { model: string; note?: string; notice?: string };
	/** How long a finished child keeps its session in memory before it is released; default IDLE_RELEASE_MS (sessions.ts). */
	idleReleaseMs?: number;
	/** Each run's limits when the spawn names none; without them a run has no limit. */
	runBudget?: RunLimits;
	/** When a run gets its budget notes (budget.ts), and how long it may take to wrap up at the limit (wrap-up.ts); tests make these small. */
	budgetTimes?: Partial<WrapUpTimes>;
	/** Model references a run goes on with, in order, when its model can't serve it (fallback.ts); unset or empty turns fallback off. */
	fallbackModels?: readonly string[] | (() => readonly string[]);
	/** The thinking level a spawn of `model` gets when the call names none (models.ts `thinkingFor`); a fallback model gets its own. */
	defaultThinking?(model: string): Thinking | undefined;
	/** Whether a running child whose session went stale moves to a new session at its next turn boundary (swap.ts); default true. */
	swapAtTurn?: boolean;
	/** Whether a launch now would take `model`; a run on one it would not keeps its session. Unset: every model. */
	modelAllowed?(model: string): boolean;
	/** Writes one line to the operational log: each swap. */
	log?(message: string): void;
	/** The parent's rateLimitRecovery settings, read at a plan limit (plan-wait.ts); unset, a run that meets one fails. */
	planWait?(): RecoveryConfig | undefined;
	/** The plan wait's timer; tests give their own. */
	planTimer?: PlanTimer;
	/** Sleep implementation used by bash-rest; tests inject a deterministic latch. */
	pause?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

type Listener = (record: AgentRecord | null) => void;

/** Characters of a swarm worker's task that its record keeps, for the rows that show it. */
const TASK_KEEP = 2_000;
export const shownTask = (task: string): string => (task.length > TASK_KEEP ? `${ownCopy(task.slice(0, TASK_KEEP))}… (the start of ${task.length} characters)` : task);
const isUserMessage = (message: unknown): boolean => (message as { role?: string }).role === "user";

/** Resolves after `ms`, or at once when `signal` aborts. */
const pause = (ms: number, signal?: AbortSignal): Promise<void> => delay(ms, undefined, signal ? { signal } : {}).catch(() => undefined);

export class Team implements HostTeam {
	private readonly records = new Map<string, AgentRecord>();
	private readonly sessions: OpenSessions;
	private readonly opening = new Set<Promise<ChildHandle | null>>();
	private readonly questions: OpenQuestions;
	private readonly waiters = new Map<string, Array<(record: AgentRecord) => void>>();
	private readonly listeners = new Set<Listener>();
	private readonly slots: Slots;
	/**
	 * Stops between marking the record stopped and handing its report up, with
	 * the launch number each stop gave its child: a stop whose abort ends after
	 * a relaunch and a newer stop leaves the newer stop's mark alone.
	 */
	private readonly ending = new Map<string, number>();
	private readonly answers = new MainAnswers();
	private closed = false;
	private closing: Promise<void> | undefined;
	private readonly resumePrompts = new ResumePrompts();
	/** Each child's latest launch: a launch or run from before a stop and a relaunch is stale, and ends quietly. */
	private readonly launches = new Map<string, number>();
	/** Stopped by their own parent, which already knows; no report goes up. With the launch number of that stop, as `ending`. */
	private readonly stoppedByParent = new Map<string, number>();
	/** Runs going on in a new session, on a fallback model or after a swap, with what they had used of their budget: the same run goes on. */
	private readonly continuing = new Map<string, BudgetUse | undefined>();
	/** Runs that waited on their subagents or an answer and relaunch to go on, with what they had used: a launch that fails is a failed resume. */
	private readonly woken = new Map<string, BudgetUse | undefined>();
	/** Askers whose answers came, until they have a slot to go on in. */
	private readonly answered = new Map<string, Promise<void>>();
	/** Children whose bash call sleeps, with their slots lent out (bash-rest.ts). */
	private readonly resting = new Set<string>();
	/** Replies of each run so far, for its `maxTurns`; a run that goes on (a fallback, a swap) keeps its count. */
	private readonly turns = new Map<string, number>();
	/** Long tasks of swarm workers, whole, until the worker ended with its work or stopped, since a relaunch can send it again: its record keeps only the start, since each change writes every record. */
	private readonly longTasks = new Map<string, string>();
	private readonly swaps = new TurnSwaps();
	private readonly checks = new RunChecks({
		get: (name) => this.records.get(name), patch: (name, patch) => this.patch(name, patch), under: (name, ancestor) => this.under(name, ancestor),
		gone: (name) => this.gone(name), now: () => this.now(), known: () => this.knownNames(),
	});
	private readonly budgets: RunBudgets;
	private readonly wrapUps: RunWrapUps;
	private readonly planWaits: PlanWaits;
	private readonly locks = new EditLocks(this);
	private readonly workTrees = new WorkTrees();
	private readonly routing: Routing;
	private readonly handUpHost: HandUpHost;
	/** The checkout of main's working directory, looked up at the first need; undefined without one. */
	private mainCheckout: { value: string | undefined } | undefined;
	private readonly now: () => number;
	private readonly options: TeamOptions;

	constructor(options: TeamOptions) {
		this.options = options;
		this.now = options.now ?? Date.now;
		// An asking agent frees its slot for a queued one.
		this.questions = new OpenQuestions({ replyTimeoutMs: options.replyTimeoutMs, changed: (asker, waitingOn) => { this.showAsking(asker, waitingOn); this.pump(); } });
		this.slots = new Slots({ maxConcurrent: options.maxConcurrent, closed: () => this.closed, list: () => this.list(), get: this.lookup, resting: (name) => this.resting.has(name), start: (name) => void this.start(name) });
		this.wrapUps = new RunWrapUps({ get: this.lookup, list: () => this.list(), patch: (name, patch) => this.patch(name, patch), handle: (name) => this.sessions.get(name), runMessages: (name) => this.sessions.runMessages(name),
			stop: (name, how) => this.stop(name, how), warn: (message) => (this.options.warn ?? console.warn)(message), abortCheck: (name) => void this.checks.abort(name), ended: (name, reason) => this.endAtBudget(name, reason), failed: (name, error) => this.turnedAwayAtBudget(name, error) }, options.budgetTimes);
		// A note steered during the check would come back as a prompt of its own once the check ends; the run goes without it.
		this.budgets = new RunBudgets({ now: this.now, over: (name, reason) => this.wrapUps.begin(name, reason), notes: options.budgetTimes ?? {},
			near: (name, text) => { if (!this.checks.busy(name)) this.sessions.get(name)?.steer(text); } });
		this.sessions = new OpenSessions({
			launcher: options.launcher,
			idle: (name) => this.records.get(name)?.state === "idle",
			warn: options.warn ?? console.warn,
			onReleaseDrained: () => {
				if (this.closed) return;
				for (const listener of this.listeners) listener(null);
			},
			...(options.idleReleaseMs !== undefined ? { idleReleaseMs: options.idleReleaseMs } : {}),
		});
		this.planWaits = new PlanWaits(options.planTimer ?? REAL_TIMER, (name) => this.endPlanWait(name));
		this.routing = this.router();
		this.handUpHost = { questions: this.questions, routing: this.routing, list: () => this.list(), get: this.lookup, deliverToMain: (delivery) => options.deliverToMain(delivery), now: () => this.now(),
			panelDone: (names) => { for (const name of names) this.patch(name, { panelDone: true }); } };
	}

	/** Routing's view of the team (routing.ts). */
	private router(): Routing {
		const { options } = this;
		return new Routing({
			questions: this.questions, answers: this.answers, sessions: this.sessions, checks: this.checks,
			closed: () => this.closed, get: this.lookup, list: () => this.list(), patch: (name, patch) => this.patch(name, patch),
			under: (name, ancestor) => this.under(name, ancestor), now: () => this.now(), known: () => this.knownNames(),
			deliverToMain: (delivery) => options.deliverToMain(delivery),
			...(options.prepareResume ? { prepareResume: (record: AgentRecord) => { const prepared = options.prepareResume!(record); return { ...prepared, thinking: this.thinkingOn(record, prepared.model) }; } } : {}),
			resumeWith: (name, note, message) => { this.resumePrompts.set(name, { note, message }); },
			goOn: (name) => { this.woken.set(name, this.budgets.used(name)); },
			forgetAnswer: (name) => this.forgetAnswer(name), takeInbox: (name) => this.takeInbox(name),
			enqueue: (name) => { this.slots.enqueue(name); this.pump(); },
			run: (name, text) => this.runWhenFree(name, text),
			planWaiting: (name) => this.planWaits.waiting(name),
			endPlanWait: (name) => this.endPlanWait(name),
		});
	}

	get(name: string): AgentRecord | undefined {
		return this.records.get(name);
	}

	private readonly lookup = (name: string): AgentRecord | undefined => this.records.get(name);

	list(): AgentRecord[] {
		return [...this.records.values()];
	}

	live(): AgentRecord[] {
		return this.list().filter((record) => LIVE_STATES.has(record.state));
	}

	onChange(listener: Listener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** Restored records reserve names without starting work or replaying reports; what they were steered and never read waits for their next run. */
	restore(records: readonly AgentRecord[]): void {
		for (const record of records) {
			if (this.records.has(record.name)) continue;
			const unread = record.unread?.length ? unreadToInbox(record, messagesSince(this.options.messagesFor?.(record) ?? [], record.startedAt)) : {};
			// A checkout follows where the child works: its worktree, its own cwd, or main's directory now,
			// where one without a cwd resumes (child.ts) even when main moved since it was saved.
			const checkout = record.worktree?.path ?? (record.cwd ? record.checkout ?? checkoutOf(record.cwd) : this.sessionCheckout());
			this.put({ ...record, blocking: false, usage: { ...record.usage }, ...unread, ...(checkout ? { checkout } : {}) });
		}
		// A panel whose last live member ended before the restart (or was interrupted by it) sends its reports now, not never.
		for (const record of this.list()) {
			if (heldForPanel(record) && this.records.get(record.name)?.panelDone !== true && !panelBusy(panelOf(record, this.list()), record.name) && !LIVE_STATES.has(record.state)) panelUp(this.handUpHost, record);
		}
	}

	/** A panel that did not start: its members' ends report one by one, to no one waiting for a panel message. */
	abandonPanel(names: readonly string[]): void {
		for (const name of names) if (this.records.get(name)?.panel !== undefined) this.patch(name, { panelDone: true });
	}

	markRecovery(name: string, patch: Partial<AgentRecord>): void { this.patch(name, patch); }

	/**
	 * Main's next message to `name`, which is paused, waits in its inbox instead
	 * of resuming it: main is answering what it asked before an interruption,
	 * and the policy leaves resuming to the user (host-state.ts).
	 */
	holdAnswer(name: string): void { if (this.records.get(name)?.state === "interrupted") this.patch(name, { answerHeld: true }); }

	/** Validates depth, names the child, and starts or queues it. */
	spawn(request: SpawnRequest): { ok: true; record: AgentRecord } | { ok: false; error: string } {
		if (this.closed) return { ok: false, error: "The session is shutting down." };
		const parent = request.parent === MAIN ? null : this.records.get(request.parent);
		if (request.parent !== MAIN && !parent) return { ok: false, error: `Unknown parent ${request.parent}.` };
		// A tool call still in flight when its agent stopped: a subagent it started now would outlive the stop.
		if (parent && (this.ending.has(parent.name) || parent.state === "stopped")) return { ok: false, error: `${parent.name} is stopping; it can't start subagents now.` };
		if (parent && this.wrapUps.active(parent.name)) return { ok: false, error: `${parent.name} is wrapping up at its budget; it can't start subagents now.` };
		const depth = (parent?.depth ?? 0) + 1;
		if (depth > this.options.maxDepth) return { ok: false, error: `Subagents cannot start subagents here (depth limit ${this.options.maxDepth}).` };
		const name = nameFor(request.name, request.task, (candidate) => this.records.has(candidate) && !this.reusableName(candidate));
		if (request.isolation !== undefined && request.isolation !== "shared" && request.isolation !== "worktree") return { ok: false, error: "Unknown isolation. Use shared or worktree." };
		if (request.maxTurns !== undefined && !(Number.isInteger(request.maxTurns) && request.maxTurns >= 1)) return { ok: false, error: "maxTurns must be a whole number of 1 or more." };
		const badBudget = budgetError("maxMinutes", request.maxMinutes) ?? budgetError("maxCost", request.maxCost)
			?? (request.maxWindowPct !== undefined && !(Number.isFinite(request.maxWindowPct) && request.maxWindowPct >= 1 && request.maxWindowPct <= 100) ? "maxWindowPct must be a number from 1 to 100." : undefined);
		if (badBudget) return { ok: false, error: badBudget };
		const badAfter = request.after?.length ? afterError({ ...request, after: request.after }, this.list(), () => this.knownNames()) : undefined;
		if (badAfter) return { ok: false, error: badAfter };
		if (request.afterReports !== undefined && !request.after?.length) return { ok: false, error: "afterReports goes with after: it says whether the agents named in after pass on their reports." };
		const after = request.after?.length ? [...new Set(request.after)] : undefined;
		if (request.readOnlyShell && parent?.readOnly && !parent.readOnlyShell) return { ok: false, error: "A read-only subagent without a shell can't start one with readOnlyShell." };
		const badCheck = request.check ? checkError(request.check, { readOnly: request.readOnly || request.readOnlyShell === true || parent?.readOnly === true }) : undefined;
		if (badCheck) return { ok: false, error: badCheck };
		const { minutes: maxMinutes, cost: maxCost } = this.limits(request);
		const placed = placeChild(request, parent ?? null, name, { ...(this.options.cwd ? { cwd: this.options.cwd } : {}), checkout: () => this.sessionCheckout() });
		if (!placed.ok) return placed;
		const { worktree, cwd: startsIn, checkout } = placed.place;
		const sessionFile = this.options.sessionFileFor?.(name);
		// A read-only agent can't get write tools through a subagent of its own: its subagents are read-only too.
		const record: AgentRecord = {
			name, parent: request.parent, depth, task: request.swarm === undefined ? request.task : shownTask(request.task), model: request.model, readOnly: request.readOnly || request.readOnlyShell === true || parent?.readOnly === true,
			...(request.readOnlyShell ? { readOnlyShell: true } : {}),
			...(request.fullInstructions ? { fullInstructions: true } : {}),
			fork: request.fork, blocking: request.blocking, state: "queued", createdAt: this.now(), activity: "queued",
			toolCalls: 0, usage: NO_USAGE, runs: 0, autoResumeAttempts: 0, ...(request.thinking ? { thinking: request.thinking } : {}),
			...(sessionFile ? { sessionFile } : {}),
			...(request.group ? { group: request.group } : {}),
			...(request.tools ? { tools: [...request.tools] } : {}),
			...(worktree ? { worktree: { ...worktree } } : {}),
			...(worktree && request.isolation !== "worktree" ? { sharesWorktree: true } : {}),
			...(startsIn ? { cwd: startsIn } : {}),
			...(checkout ? { checkout } : {}),
			...(maxMinutes !== undefined ? { maxMinutes } : {}),
			...(maxCost !== undefined ? { maxCost } : {}),
			...(after ? { after } : {}),
			...(after && request.afterReports === false ? { afterReports: false } : {}),
			...(request.panel ? { panel: request.panel } : {}),
			...(request.maxWindowPct !== undefined ? { maxWindowPct: request.maxWindowPct } : {}),
			...(request.check ? { check: mergeCheck(request.check) } : {}),
			...(request.swarm !== undefined ? { swarm: request.swarm } : {}),
			...(request.swarm !== undefined && request.swarmWeb === true ? { swarmWeb: true } : {}),
			...(request.swarm !== undefined && request.swarmShell === true ? { swarmShell: true } : {}),
			...(request.swarm !== undefined && request.swarmRead ? { swarmRead: [...request.swarmRead] } : {}),
			...(request.swarm !== undefined && request.swarmBoard !== undefined ? { swarmBoard: request.swarmBoard } : {}),
			...(request.maxTurns !== undefined ? { maxTurns: request.maxTurns } : {}),
		};
		this.put(record);
		if (record.task !== request.task) this.longTasks.set(name, request.task);
		// A subagent its parent blocks on runs in the parent's slot (slots.ts), so it goes ahead of the line.
		this.slots.enqueue(name, request.blocking && parent !== null);
		this.pump();
		return { ok: true, record: this.records.get(name)! };
	}

	/** The limit store has a new reading: each running child with a window limit checks it. */
	windowsChanged(): void {
		for (const record of this.list()) if (record.maxWindowPct !== undefined) this.checkWindow(record.name);
	}

	/**
	 * A running child whose window reached its limit wraps up as at its
	 * budget. Only while it runs: the window can't grow from its own work while
	 * it waits, and a stop there would end a wait its subagents still serve.
	 */
	private checkWindow(name: string): void {
		const record = this.records.get(name);
		if (record?.maxWindowPct === undefined || record.state !== "running") return;
		const reading = this.options.windowUse?.(record.model);
		if (reading && reading.pct >= record.maxWindowPct) this.wrapUps.begin(name, windowReason(record.maxWindowPct, reading));
	}

	budgetClock(name: string): { usedMs: number; minutes: number } | undefined {
		const clock = this.budgets.clock(name);
		return clock ? { usedMs: clock.usedMs, minutes: clock.minutes } : undefined;
	}

	/**
	 * A name a new spawn may take over: its agent was cancelled before it ever
	 * ran, so it has no session, report or spend to keep under that name. Not
	 * while a live spawn waits for it with `after`: that one would then wait for
	 * the newcomer instead.
	 */
	private reusableName(name: string): boolean {
		const record = this.records.get(name);
		// A panel member's name stays its own, as do names in any `after`: a new agent would take their place in the panel message, or in what that agent may read.
		if (!record || record.state !== "stopped" || !neverStarted(record) || this.ending.has(name) || record.panel !== undefined) return false;
		return !this.list().some((other) => other.after?.includes(name));
	}

	/** Before a child's `edit` or `write` of the absolute `target`: takes the lock of its work tree, or says who holds it (edit-lock.ts). */
	claimEdit(name: string, target?: string): string | undefined {
		const refused = this.locks.claim(name, target === undefined ? undefined : this.workTrees.topOf(target));
		if (refused === undefined) this.changed(name);
		return refused;
	}

	/** Whether `name` may edit in the work tree `root` now without taking its lock; its bash calls there are not checked then. */
	mayEdit(name: string, root?: string): boolean {
		return this.locks.holds(name, root);
	}

	/** After `name`'s bash call changed `paths` in the work tree `root`: takes its lock as an edit would, or warns and returns a note for the call's result. */
	bashChanged(name: string, paths: readonly string[], root: string): string | undefined {
		this.changed(name);
		return this.locks.bashChanged(name, paths, root, this.options.warn ?? console.warn);
	}

	/**
	 * `name`'s run changed files, so without a check its report says so
	 * (checks.ts `unchecked`). A change is an `edit` or `write` call the lock
	 * let through, even one that then failed, and a bash call that bash-guard.ts
	 * saw change files in a git work tree. Bash is not counted by its name: a
	 * run that only ran tests would be flagged. So a bash change goes unseen
	 * outside git, while another agent's bash call runs in the same work tree,
	 * and while an agent above it holds that work tree's lock. Its own lock
	 * comes from a change this run, already counted. A subagent's change is not
	 * its parent's: the subagent's own report carries the flag.
	 */
	private changed(name: string): void {
		const record = this.records.get(name);
		if (record && record.changedRun !== record.runs) this.patch(name, { changedRun: record.runs });
	}

	/** Resolves once the child reaches idle, failed or stopped. */
	whenDone(name: string): Promise<AgentRecord> {
		const record = this.records.get(name);
		if (!record) return Promise.reject(new Error(`Unknown agent ${name}.`));
		if (!LIVE_STATES.has(record.state)) return Promise.resolve(record);
		return new Promise((resolve) => this.waiters.set(name, [...(this.waiters.get(name) ?? []), resolve]));
	}

	/**
	 * A parent whose wait: true subagent no longer blocks it goes on only when
	 * that leaves a slot free: the subagent may have left their shared slot to
	 * another agent (slots.ts). Resolves when it may go on.
	 */
	afterWait(name: string): Promise<void> {
		const record = this.records.get(name);
		if (!record || !ACTIVE_STATES.has(record.state) || this.slots.fits()) return Promise.resolve();
		return this.goOnWhenFree(name, () => this.patch(name, { state: "running", ...WAITING_FOR_MODEL }));
	}

	/** Detach a blocking parent: its report now arrives as a message instead. */
	detach(name: string): void {
		const record = this.records.get(name);
		if (record?.blocking) this.patch(name, { blocking: false });
	}

	async send(from: string, to: string, text: string, options: SendOptions = {}): Promise<SendResult> {
		const refused = this.swarmRefusal(from, to, options);
		if (refused) return { ok: false, error: refused };
		const result = await this.routing.send(from, to, text, options);
		// An asker that got its answer goes on only once a slot is free.
		const slot = this.answered.get(from);
		this.answered.delete(from);
		await slot;
		return result;
	}

	/**
	 * A swarm worker's result is untrusted data for its run (lib/swarm), so it
	 * talks to no one: only its run may send it a message, such as a request
	 * to reply again with valid JSON, or the posts of its board (swarm/board.ts).
	 */
	private swarmRefusal(from: string, to: string, options: SendOptions): string | undefined {
		const sender = this.records.get(from)?.swarm;
		if (sender !== undefined) return `You are a worker of the swarm run ${sender}: you message no one. Put everything in your reply; your run reads it.`;
		const target = this.records.get(to)?.swarm;
		if (target !== undefined && options.swarmRuntime !== true) return `${to} is a worker of the swarm run ${target}, which alone talks to it. Its result goes into that run's report.`;
		return undefined;
	}

	/** Asks a running agent to end with its result as at its budget: tools blocked, then its reply. One with no session at work stops. */
	wrapUp(name: string, reason: string): void {
		const record = this.records.get(name);
		if (record && LIVE_STATES.has(record.state)) this.wrapUps.begin(name, reason);
	}

	/** One more reply of `name`'s run; at its `maxTurns` it wraps up. */
	private countTurn(name: string): void {
		const record = this.records.get(name);
		if (record?.maxTurns === undefined || record.state !== "running") return;
		const turns = (this.turns.get(name) ?? 0) + 1;
		this.turns.set(name, turns);
		if (turns >= record.maxTurns) this.wrapUps.begin(name, `at its ${record.maxTurns}-turn limit`);
	}

	/** The child's messages so far; empty before it starts. */
	messages(name: string): readonly unknown[] {
		const record = this.records.get(name);
		return this.sessions.get(name)?.messages() ?? (record ? this.options.messagesFor?.(record) ?? [] : []);
	}

	/** The reply a live child is writing now; none for a child with no session in this process. */
	streaming(name: string): unknown {
		return this.sessions.get(name)?.streaming?.();
	}

	/** A live child's own definition of one of its tools. */
	tool(name: string, toolName: string): object | undefined {
		return this.sessions.get(name)?.tool?.(toolName);
	}

	/**
	 * Stops a child and everything under it, and returns it as it ended;
	 * undefined when it had already ended. Stopped `by` its own parent, no
	 * report goes up: the parent asked for it and has the record. A `reason`
	 * (a run over its budget) goes into that report.
	 */
	async stop(name: string, options: { by?: string; reason?: string } = {}): Promise<AgentRecord | undefined> {
		const record = this.records.get(name);
		// A child that a stop still aborts is stopped, so a second stop ends here; one that a message relaunched meanwhile works and is stopped again.
		if (!record || (!LIVE_STATES.has(record.state) && record.state !== "interrupted")) return undefined;
		// A new number: the run and launch from before the stop are stale from now on, even when a message queues a relaunch.
		const launch = (this.launches.get(name) ?? 0) + 1;
		if (options.by !== undefined && options.by === record.parent) this.stoppedByParent.set(name, launch);
		// Ending before its subagents stop: it can't start another meanwhile.
		this.ending.set(name, launch);
		this.wrapUps.end(name);
		this.planWaits.end(name);
		this.longTasks.delete(name);
		this.slots.remove(name);
		this.parkResume(name);
		for (const question of this.questions.of(name)) question.reject(new Error("stopped"));
		const checkGone = this.checks.abort(name);
		const handle = this.sessions.get(name);
		this.launches.set(name, launch);
		// An interrupted child has no run in this process, and one that waits for a plan reset let its session go; its last report stays.
		const kept = record.state === "interrupted" || record.planWait?.pausedAt !== undefined;
		const report = () => this.sessions.runText(name) ?? (kept ? record.report : undefined);
		this.patch(name, { state: "stopped", endedAt: this.now(), activity: null, stopReason: options.reason, report: report(), ...this.unreadLeft(name), ...endWait(record, this.now()) });
		for (const child of stopOrder(this.list().filter((entry) => entry.parent === name))) await this.stop(child.name, { by: name });
		await handle?.abort().catch(() => undefined);
		await checkGone;
		// A message relaunched it during the abort (queued, or launched already): the new run is what its parent hears of.
		if (this.launches.get(name) !== launch || this.records.get(name)?.state !== "stopped") {
			// A newer stop of the relaunched child owns the marks now.
			if (this.ending.get(name) === launch) this.ending.delete(name);
			if (this.stoppedByParent.get(name) === launch) this.stoppedByParent.delete(name);
			this.pump();
			return this.records.get(name);
		}
		this.patch(name, { report: report() });
		this.finish(name);
		return this.records.get(name);
	}

	/** Whether a stop is still aborting a child whose report has not been handed up yet. */
	stopping(): boolean {
		return this.ending.size > 0;
	}

	/**
	 * No child works, starts, stops or waits on an answer, so closing the team
	 * would interrupt no one. What the team holds beside its records (owed
	 * answers, peer runs, budgets) belongs to live runs, so the index keeps all
	 * that is left.
	 */
	quiet(): boolean {
		return !this.closed && this.live().length === 0 && this.opening.size === 0 && this.ending.size === 0 && this.questions.size === 0 && !this.sessions.hasReleasing();
	}

	/** Whether `name` is `ancestor` or sits anywhere under it. */
	under(name: string, ancestor: string): boolean {
		for (let current = this.records.get(name); current; current = this.records.get(current.parent)) {
			if (current.parent === ancestor) return true;
		}
		return false;
	}

	/** Freeze records before aborting, so SDK cancellation cannot turn shutdown into a failure. */
	interrupt(reason: AgentRecord["interruptedBy"] = "quit", owner?: string): void {
		this.closed = true;
		this.wrapUps.clear();
		// A record that waited keeps its wait, so a restore can say so (recovery.ts).
		this.planWaits.clear();
		for (const name of this.resumePrompts.names()) this.parkResume(name);
		for (const record of this.live()) this.patch(record.name, { state: "interrupted", endedAt: this.now(), blocking: false,
			interruptedBy: reason, interruptionId: randomUUID(), interruptedOwner: owner, interruptionAnnounced: false,
			autoResumeAttempts: record.autoResumeAttempts ?? 0 });
		this.slots.clear();
		this.questions.rejectAll(new Error("interrupted"));
		for (const [name, waiters] of this.waiters) for (const resolve of waiters) resolve(this.records.get(name)!);
		this.waiters.clear();
	}

	/** Releases sessions without sending misleading stopped reports to the old parent. */
	close(reason: AgentRecord["interruptedBy"] = "quit", owner?: string): Promise<void> {
		if (this.closing) return this.closing;
		this.interrupt(reason, owner);
		this.budgets.clear();
		const checksGone = this.checks.abort();
		this.sessions.stopTimers();
		return this.closing = (async () => {
			const liveHandles = this.sessions.all();
			this.sessions.clear();
			await Promise.all([
				checksGone,
				Promise.allSettled(liveHandles.map(async (handle) => {
					try { await handle.abort(); } finally { await handle.dispose(); }
				})),
				Promise.allSettled([...this.opening]),
				this.sessions.drainReleases(),
			]);
			await this.sessions.drainReleases();
		})();
	}

	private put(next: AgentRecord): void {
		// A held answer is for the paused child that asked; once anything resumes it, main's messages work as usual.
		const record = next.answerHeld && next.state !== "interrupted" ? { ...next, answerHeld: undefined } : next;
		this.records.set(record.name, record);
		this.budgets.follow(record.name, record.state);
		// An agent blocked on a run that waits for a plan reset does no work meanwhile, so its clock stops too.
		this.budgets.hold(blockedOnWait(this.list()), (name) => this.records.get(name)?.state);
		this.locks.follow(record);
		for (const listener of this.listeners) listener(record);
	}

	private patch(name: string, patch: Partial<AgentRecord>): void {
		const current = this.records.get(name);
		if (current) this.put({ ...current, ...patch });
	}

	private pump(): void {
		this.slots.pump();
		this.showWaits();
	}

	/**
	 * `name` goes on in the session it holds with `go` once a slot is free, so
	 * maxConcurrent holds (slots.ts); resolves when it goes on, or when a stop
	 * or close takes it out of line.
	 */
	private goOnWhenFree(name: string, go: () => void): Promise<void> {
		if (this.slots.free()) { go(); return Promise.resolve(); }
		// Waiting on its subagents, its clock paused; the same run goes on (run()).
		if (this.records.get(name)?.state === "waiting") this.woken.set(name, this.budgets.used(name));
		this.patch(name, { state: "queued", activity: "waiting for a free slot" });
		const waited = new Promise<void>((resolve) => this.slots.goOn(name, () => { go(); resolve(); }, resolve));
		this.showWaits();
		return waited;
	}

	/** A run on the session `name` holds, which a message started; while it waits for a slot, the message waits in its inbox. */
	private runWhenFree(name: string, text: string): void {
		if (this.slots.free()) return void this.run(name, text);
		this.patch(name, { inbox: [text, ...(this.records.get(name)?.inbox ?? [])] });
		void this.goOnWhenFree(name, () => void this.run(name, this.takeInbox(name).join("\n\n")));
	}

	/** Each queued agent says which after agents it still waits for, or its place in line for a slot, as the widget shows it. */
	private showWaits(): void {
		let place = 0;
		for (const record of this.slots.queued().map(this.lookup)) {
			if (record?.state !== "queued") continue;
			if (waitingFor(record, this.lookup).length === 0) place++;
			const activity = queuedActivity(record, this.lookup, place);
			if (activity !== record.activity) this.patch(record.name, { activity });
		}
	}

	/**
	 * A child's bash call sleeps for `ms` (bash-rest.ts): its slot goes to the
	 * next in line meanwhile. After the sleep it goes on when a slot is free,
	 * ahead of spawns that have not started, as any child that goes on does.
	 * False when an abort, a stop or a close ends it first.
	 */
	private async rest(name: string, ms: number, signal?: AbortSignal): Promise<boolean> {
		const wait = this.options.pause ?? pause;
		const before = this.records.get(name);
		// A second rest at once can't happen (bash-rest.ts lends only for a lone call); it would hold no slot of its own.
		if (before?.state !== "running" || this.resting.has(name)) { await wait(ms, signal); return !signal?.aborted; }
		const { activity } = before;
		this.resting.add(name);
		try {
			// The command stays in view, so a restore notice still says what it ran.
			this.patch(name, { activity: `${activity ?? `sleeping ${ms < 60_000 ? `${Math.round(ms / 1000)}s` : minutesAndUp(ms / 1000)}`} (slot lent)` });
			this.pump();
			await wait(ms, signal);
		} finally { this.resting.delete(name); }
		const state = this.records.get(name)?.state;
		// A stop wrote its own activity; an abort or a close leaves the row as the command left it.
		if (state === "running" || state === "interrupted") this.restoreActivity(name, activity);
		if (signal?.aborted || state !== "running") return false;
		return this.slots.fits() || this.slotAfterRest(name, activity, signal);
	}

	/** A wrap-up that began meanwhile keeps saying so. */
	private restoreActivity(name: string, activity: string | null, patch: Partial<AgentRecord> = {}): void {
		this.patch(name, { ...patch, activity, ...this.wrapUps.shown(name, { activity }) });
	}

	/** After a rest, `name` waits in line for a slot; mail that came meanwhile reaches it as steering when it goes on, as it would have while it ran. */
	private async slotAfterRest(name: string, activity: string | null, signal?: AbortSignal): Promise<boolean> {
		let went = false;
		// Its bash call ends at once: the run winds down as an aborted call leaves it, in the state it had.
		const leave = () => this.slots.remove(name);
		signal?.addEventListener("abort", leave, { once: true });
		await this.goOnWhenFree(name, () => {
			went = true;
			this.restoreActivity(name, activity, { state: "running" });
			this.steerInbox(name);
		});
		signal?.removeEventListener("abort", leave);
		if (!went && this.records.get(name)?.state === "queued") this.restoreActivity(name, activity, { state: "running" });
		return went;
	}

	private steerInbox(name: string): void {
		const handle = this.sessions.get(name);
		if (!handle) return;
		const inbox = this.takeInbox(name);
		for (const text of inbox) handle.steer(text);
		if (inbox.length > 0) this.patch(name, { unread: [...(this.records.get(name)?.unread ?? []), ...inbox] });
	}

	private async start(name: string): Promise<void> {
		const startedAt = this.continuing.has(name) ? this.records.get(name)?.startedAt : undefined;
		// The same run going on keeps saying why it moves: a fallback model, or a swap.
		const reason = this.records.get(name)?.activity;
		this.patch(name, { state: "starting", startedAt: startedAt ?? this.now(), activity: startedAt !== undefined && reason && !isLinePlace(reason) ? reason : "starting" });
		const launch = (this.launches.get(name) ?? 0) + 1;
		this.launches.set(name, launch);
		const opening = this.open(name, launch);
		this.opening.add(opening);
		let handle: ChildHandle | null;
		try { handle = await opening; }
		catch (error) {
			if (!this.gone(name, launch)) {
				// A fallback model that can't launch is one more model that can't serve the run.
				if (this.continuing.has(name)) this.failOrFallBack(name, error);
				else if (this.resumePrompts.has(name)) this.resumeFailed(name, error);
				else this.fail(name, error);
			}
			return;
		} finally { this.opening.delete(opening); }
		if (!handle || this.gone(name, launch)) return;
		this.patch(name, handle.sessionFile ? { sessionFile: handle.sessionFile } : {});
		const inbox = this.takeInbox(name);
		const saved = this.records.get(name)!;
		const resumed = this.resumePrompts.take(name);
		const unstarted = saved.runs === 0 || !handle.messages().some(isUserMessage);
		const after = saved.runs === 0 && saved.after?.length ? `\n\n${afterBlock(saved, this.lookup)}` : "";
		await this.run(name, launchPrompt({ ...(!resumed || unstarted ? this.taskOf(saved) : {}), after, ...(resumed ? { resumed } : {}), inbox }));
	}

	/** The task as the child reads it: whole, or not at all once only the start of it is left. */
	private taskOf(record: AgentRecord): { task?: string } {
		const task = this.longTasks.get(record.name) ?? (record.swarm !== undefined && record.task.length > TASK_KEEP ? undefined : record.task);
		return task === undefined ? {} : { task };
	}

	/** `record`'s thinking level on `model`: one that was only its last model's usual one becomes the new model's; one the call chose stays. */
	private thinkingOn(record: AgentRecord, model: string): AgentRecord["thinking"] {
		const usual = this.options.defaultThinking;
		return usual && record.thinking === usual(record.model) ? usual(model) : record.thinking;
	}

	/** Launch failures are not completed child runs and must not publish over a prior report. */
	private resumeFailed(name: string, error: unknown): void {
		const message = error instanceof Error ? error.message : String(error);
		const previous = this.records.get(name)!;
		this.parkResume(name);
		this.woken.delete(name);
		this.checks.end(name);
		this.swaps.end(name);
		this.sessions.endRun(name);
		const { owedMain } = this.routing.ended(name);
		this.forgetAnswer(name);
		this.patch(name, { state: "interrupted", error: message, restoreError: message, launchError: message,
			launchFailures: (previous.launchFailures ?? 0) + 1, endedAt: this.now(), activity: `resume launch failed: ${message}`,
			interruptedBy: "quit", interruptionId: randomUUID(), interruptionAnnounced: false });
		const record = this.records.get(name)!;
		// As in finish: a parent waits for one run's report, so a later run reports as a message.
		// The kept record has no flag; the run log, the waiters and the failure report get this run's record, with it.
		if (record.blocking) this.patch(name, { blocking: false });
		this.settleWaiters(name, record);
		const failure = { ...record, reportFile: undefined,
			report: `Resume launch failed: ${message}. The child remains interrupted; fix the problem and resume it again.` };
		handUpFailure(this.handUpHost, failure, owedMain);
		this.pump();
	}

	/** Shutdown must wait for launchers too, or they can write into a newly reopened transcript. */
	private async open(name: string, launch: number): Promise<ChildHandle | null> {
		if (this.sessions.isReleasing(name)) {
			await this.sessions.waitReleased(name);
			if (this.gone(name, launch)) return null;
		}
		const handle = await this.options.launcher.launch(this.records.get(name)!, {
			// An older session's late events belong to a run that has ended.
			turnEnded: () => this.launches.get(name) === launch && this.turnEnded(name),
			toolCalled: (tool) => { if (this.launches.get(name) === launch) this.checks.called(name, tool); },
			wrapUp: () => (this.launches.get(name) === launch ? this.wrapUps.blocked(name) : undefined),
			rest: (ms, signal) => (this.launches.get(name) === launch ? this.rest(name, ms, signal) : (this.options.pause ?? pause)(ms, signal).then(() => !signal?.aborted)),
			update: (patch) => {
				const record = this.records.get(name);
				if (!record) return;
				// The request a stop aborts still says what it used; the stop gave the child the number after that launch's.
				const aborted = record.state === "stopped" && this.ending.has(name) && launch === (this.launches.get(name) ?? 0) - 1;
				if (aborted && patch.usage) return this.patch(name, { usage: patch.usage, turns: patch.turns ?? record.turns, airtimeMs: patch.airtimeMs ?? record.airtimeMs, shares: patch.shares ?? record.shares });
				if (this.launches.get(name) !== launch || !LIVE_STATES.has(record.state)) return;
				this.patch(name, { ...patch, ...this.wrapUps.shown(name, patch), lastActivityAt: this.now(), ...(this.answers.workedSince(name, patch.toolCalls) ? { answeredMain: undefined } : {}) });
				if (patch.usage) {
					this.budgets.spent(name, patch.usage.cost);
					this.checkWindow(name);
					// A request that failed is no turn.
					if ((patch.turns ?? 0) > (record.turns ?? 0)) this.countTurn(name);
				}
				this.forgetRead(name);
			},
		});
		if (this.gone(name, launch)) {
			await handle.dispose();
			return null;
		}
		this.sessions.hold(name, handle);
		return handle;
	}

	private async run(name: string, text: string): Promise<void> {
		const handle = this.sessions.get(name);
		if (!handle) return;
		this.sessions.startRun(name, handle);
		const launch = this.launches.get(name);
		const record = this.records.get(name)!;
		// A run woken from waiting on its subagents or an answer goes on, with the budget it has left (budget.ts).
		const waking = record.state === "waiting";
		const used = this.continuing.get(name) ?? this.woken.get(name) ?? (waking ? this.budgets.used(name) : undefined);
		const continued = [this.continuing.delete(name), this.woken.delete(name), waking].some(Boolean);
		// A spawn group gathers its first runs' reports (deliver.ts); a later run reports on its own.
		const leavesGroup = !continued && record.runs > 0 && record.group !== undefined;
		// Started before the state changes, so a run woken from a wait gets its clock in this prompt, not as a note steered
		// into a session that is not working.
		this.budgets.start(name, this.limits(record), record.usage.cost, used);
		if (!continued) this.turns.delete(name);
		this.patch(name, { state: "running", ...WAITING_FOR_MODEL, runs: continued ? record.runs : record.runs + 1, endedAt: undefined, ...endWait(record, this.now()),
			...(continued ? {} : { runCost: record.usage.cost, runStart: { usage: { ...record.usage }, toolCalls: record.toolCalls }, budgetEnd: undefined }), ...(leavesGroup ? { group: undefined } : {}) });
		try {
			let next: string | null = this.withClock(name, text, continued);
			while (next !== null) {
				if (!(await this.work(name, handle, next, launch))) return;
				// Mail steered in the microtasks since work() last looked would wait in an idle session's queue, which a
				// quiet-spell release drops. A steer still in the input handlers lands first; then the queue and the inbox
				// are taken in the same step as settle below, so none can come in between.
				for (let landing = handle.steering?.(); landing; landing = handle.steering?.()) await landing;
				if (this.gone(name, launch)) return;
				// As work() does before each prompt: a run at its budget wraps up, and a session due to move moves first.
				if (this.wrapUps.active(name)) return void (await this.wrapUps.finish(name, handle, () => this.gone(name, launch)));
				next = this.late(name, handle);
				if (next !== null && this.swapBefore(name, next)) return;
			}
		} catch (error) {
			// A run at its budget gets no fallback model (wrap-up.ts).
			if (!this.gone(name, launch)) void (this.wrapUps.active(name) ? this.wrapUps.broke(name, error) : this.failOrFallBack(name, error));
			return;
		}
		this.settle(name, this.sessions.runText(name));
	}

	/**
	 * Prompts until the run has read everything sent to it and, when it would
	 * end idle, its check passed or used its fix rounds (checks.ts). False when
	 * it was stopped, relaunched or the team closed meanwhile.
	 */
	private async work(name: string, handle: ChildHandle, text: string, launch: number | undefined): Promise<boolean> {
		let next: string | null = text;
		while (next !== null) {
			await handle.prompt(next);
			if (this.gone(name, launch)) return false;
			if (this.wrapUps.active(name)) return this.wrapUps.finish(name, handle, () => this.gone(name, launch));
			// Its session ended the prompt at a turn boundary to move; what it had not read goes along. Should Pi have
			// gone on after the end (to compact) to an answer, the run ends here instead, and its session goes at the end.
			const causes = this.swaps.take(name);
			if (causes && this.sessions.lastCalls(name).length > 0) return this.swap(name, causes, SWAP_NOTE, false);
			next = this.late(name, handle);
			if (next !== null && this.swapBefore(name, next)) return false;
			if (next !== null || this.waitsFor(name)) continue;
			const fix = await this.checks.run(name, handle);
			// Mail steered during the check may still wait in the child's input handlers; it lands before late() looks.
			const landing = handle.steering?.();
			if (landing) await landing;
			if (this.gone(name, launch)) return false;
			if (this.wrapUps.active(name)) return this.wrapUps.finish(name, handle, () => this.gone(name, launch));
			// Mail that came during the check goes first, with a fix round's prompt; the check runs again after it.
			const late = this.late(name, handle);
			next = late !== null && fix !== null ? `${late}\n\n${fix}` : late ?? fix;
			if (next !== null && this.swapBefore(name, next)) return false;
		}
		return true;
	}

	/**
	 * At a turn boundary of `name`'s run (child.ts): whether it ends there to
	 * move to a new session (swap.ts). Pi waits on this, so it never throws.
	 */
	private turnEnded(name: string): boolean {
		// A run that wraps up at its budget does not move: it ends where its report is due (wrap-up.ts).
		if (this.wrapUps.active(name)) return this.wrapUps.turnEnded(name) === true;
		if (this.swaps.ending(name)) return true;
		const record = this.records.get(name);
		const handle = this.sessions.get(name);
		if (!record || !handle) return false;
		try {
			const causes = staleCauses(handle.stamp, !this.sessions.stale(name), this.sessions.newCode(name));
			if (!swapDue({ enabled: this.options.swapAtTurn !== false, state: record.state, asking: this.questions.of(name).length > 0,
				blocked: this.list().some((entry) => entry.parent === name && entry.blocking && LIVE_STATES.has(entry.state)),
				ending: this.closed || this.ending.has(name), launchable: record.swarm !== undefined || (this.options.modelAllowed?.(record.model) ?? true),
				causes, handled: this.swaps.done(name) })) return false;
			this.swaps.request(name, causes);
			this.patch(name, { activity: swapActivity(causes), work: "model" });
			return true;
		} catch (error) {
			(this.options.warn ?? console.warn)(`subagents: could not tell whether ${name} should move to a new session: ${(error as Error).message}`);
			return false;
		}
	}

	/** Before the run's next prompt, a stale session moves too, and the new one gets that prompt. */
	private swapBefore(name: string, prompt: string): boolean {
		if (!this.turnEnded(name)) return false;
		this.swap(name, this.swaps.take(name)!, prompt, true);
		return true;
	}

	/**
	 * Moves the run to a new session from its session file, on current code and
	 * settings, the way a fallback model goes on: the same run with its budget,
	 * check rounds, mail and edit lock, and the slot it holds. `prompt` comes
	 * first; steering the old session had not read follows, unless the prompt
	 * already carries it.
	 */
	private swap(name: string, causes: readonly string[], prompt: string, carriesUnread: boolean): false {
		this.swaps.swapped(name, causes);
		this.options.log?.(`${name}: run ${this.records.get(name)!.runs} moved to a new session at a turn boundary (${causeWords(causes)})`);
		// Read before the state change in start() ends the clock.
		this.continuing.set(name, this.continuing.get(name) ?? this.budgets.used(name));
		// A prompt that carries mail or a fix round is a message, which a launch that can't go keeps.
		this.resumePrompts.set(name, carriesUnread ? { note: "", message: prompt } : { note: prompt });
		// A prompt that carries the unread mail holds it now: still listed as unread, a launch that can't go would add it again.
		this.patch(name, { ...(carriesUnread ? { unread: undefined } : this.unreadLeft(name)), activity: swapActivity(causes) });
		void this.sessions.release(name);
		void this.start(name);
		return false;
	}

	/** Whether the team closed, `name` was stopped, or a later launch than `launch` took its place. */
	private gone(name: string, launch?: number): boolean {
		return this.closed || this.records.get(name)?.state === "stopped" || (launch !== undefined && this.launches.get(name) !== launch);
	}

	/** Steering that came too late for the prompt that just ended, and the inbox, as the run's next prompt. */
	private late(name: string, handle: ChildHandle): string | null {
		const late = [...handle.takeQueued(), ...this.takeInbox(name)];
		return late.length > 0 ? late.join("\n\n") : null;
	}

	/** The fallback models now: a host reads them from the live scope (host-state.ts). */
	private fallbackChain(): readonly string[] {
		const chain = this.options.fallbackModels;
		return typeof chain === "function" ? chain() : chain ?? [];
	}

	/**
	 * A run its model can't serve goes on from its session on the next fallback
	 * model, the way a resume does, and stays the same run; one that a /reload cut
	 * off on Antigravity goes on there. Any other failure, or one with no fallback left, ends it.
	 */
	private failOrFallBack(name: string, error: unknown): void {
		if (agyCutOff(error)) {
			this.swaps.take(name);
			return void this.swap(name, ["code@reload"], AGY_CUT_OFF_NOTE, false);
		}
		const record = this.records.get(name)!;
		const plan = planFallback(record, error instanceof Error ? error.message : String(error), this.fallbackChain(), this.now());
		if (!plan.ok) {
			const held = this.holdForPlan(name, plan.error);
			if (held === true) return;
			this.continuing.delete(name);
			this.parkResume(name);
			return this.fail(name, held);
		}
		const { step } = plan;
		const thinking = this.thinkingOn(record, step.to);
		this.swaps.take(name);
		// Read before the state change below ends the clock; a launch that failed has none left to read.
		this.continuing.set(name, this.continuing.get(name) ?? this.budgets.used(name));
		this.resumePrompts.set(name, { note: fallbackNote(step), message: this.resumePrompts.message(name) });
		this.patch(name, { ...this.unreadLeft(name), state: "queued", model: step.to, thinking, fallbacks: [...(record.fallbacks ?? []), step], activity: `switching to ${step.to}` });
		void this.sessions.release(name);
		this.slots.enqueue(name);
		this.pump();
	}

	/**
	 * A run that met a ChatGPT plan limit waits for the reset (plan-wait.ts): it
	 * lets its session and slot go, its clock stops, and a timer ends the wait.
	 * True when it waits; else the error the run fails with.
	 */
	private holdForPlan(name: string, error: string): true | string {
		const record = this.records.get(name);
		// A swarm waits as a whole (swarm/model-holds.ts): a worker that waited here would keep its slot, and others would start into the same limit.
		if (!record || record.swarm !== undefined) return error;
		let config: RecoveryConfig | undefined;
		try { config = this.options.planWait?.(); }
		catch (failure) { (this.options.warn ?? console.warn)(`subagents: could not read rateLimitRecovery settings: ${failure instanceof Error ? failure.message : String(failure)}`); }
		const plan = decidePlanWait(record, this.sessions.get(name)?.planLimit?.(), error, config, this.now(), this.runningAbove(record));
		if (!plan.ok) return plan.error;
		this.swaps.take(name);
		// The released session's hooks belong to a launch that ended: a late update must not touch the waiting record.
		this.launches.set(name, (this.launches.get(name) ?? 0) + 1);
		// Read before the state change below stops the clock: the run goes on with what it had used.
		this.continuing.set(name, this.continuing.get(name) ?? this.budgets.used(name));
		// Its session goes, so its report so far stays on the record for a stop during the wait.
		this.patch(name, { ...this.unreadLeft(name), state: "queued", report: this.sessions.runText(name), planWait: plan.wait, activity: planWaitActivity(plan.wait) });
		void this.sessions.release(name);
		this.planWaits.arm(name, plan.delayMs);
		this.pump();
		return true;
	}

	/** The ancestors of `record` whose work clocks go on while it waits: all but those blocked on it (plan-wait.ts `blockedOnWait`). */
	private runningAbove(record: AgentRecord): RunningClock[] {
		const blocked = blockedOnWait(this.list(), (entry) => entry.name === record.name);
		const clocks: RunningClock[] = [];
		for (let parent = this.records.get(record.parent); parent; parent = this.records.get(parent.parent)) {
			const clock = this.budgets.clock(parent.name);
			if (parent.state === "running" && clock && !blocked.has(parent.name)) clocks.push({ name: parent.name, leftMs: clock.minutes * 60_000 - clock.usedMs });
		}
		return clocks;
	}

	/** The wait ends, at its timer or at once for a message: the run goes on, the same run on the same model, when a slot is free. */
	private endPlanWait(name: string): void {
		this.planWaits.end(name);
		const record = this.records.get(name);
		const wait = record?.planWait;
		if (this.closed || record?.state !== "queued" || wait?.pausedAt === undefined) return;
		const now = this.now();
		this.resumePrompts.set(name, { note: planWaitNote(wait, now), message: this.resumePrompts.message(name) });
		this.patch(name, { ...endWait(record, now), activity: "resuming after the ChatGPT plan wait" });
		this.slots.enqueue(name);
		this.pump();
	}

	/**
	 * A run with a time budget starts with its clock (format.ts): a new run with
	 * its start and end, and a run that goes on (after a wait, a fallback or a
	 * move to a new session) with the work minutes it used and has left.
	 */
	private withClock(name: string, text: string, continued: boolean): string {
		const clock = this.budgets.clock(name);
		if (!clock) return text;
		const now = this.now();
		const head = continued ? clockNote({ now, usedMs: clock.usedMs, minutes: clock.minutes }) : runClockHead({ now, minutes: clock.minutes, notes: clock.shares.length > 0 });
		return `${head}\n\n${text}`;
	}

	/** Limits fixed at spawn; records saved before budgets existed get today's defaults. A swarm worker's time is its swarm's to limit (swarm.workerMaxMinutes). */
	private limits({ maxMinutes, maxCost, swarm }: Pick<AgentRecord, "maxMinutes" | "maxCost" | "swarm">): RunLimits {
		return { minutes: maxMinutes ?? (swarm === undefined ? this.options.runBudget?.minutes : undefined), cost: maxCost ?? this.options.runBudget?.cost };
	}

	/**
	 * What a run that ends now would still wait for: its live subagents, or
	 * answers it is owed by agents that still run; undefined when nothing. One
	 * that ended or is paused can't answer until something resumes it.
	 */
	private waitsFor(name: string): string | undefined {
		if (this.list().some((entry) => entry.parent === name && LIVE_STATES.has(entry.state))) return "waiting on its subagents";
		const owing = (this.records.get(name)?.owed ?? []).filter((other) => LIVE_STATES.has(this.records.get(other)?.state ?? "idle"));
		return owing.length > 0 ? `waiting for ${owing.join(", ")} to answer` : undefined;
	}

	/** A run that ended normally read everything steered into it, or took it as its last prompt. */
	private settle(name: string, report: string | undefined): void {
		const activity = this.waitsFor(name);
		if (activity) {
			// Its report waits for what it is still owed; that arrival resumes it.
			this.patch(name, { state: "waiting", activity, report, unread: undefined });
			this.pump();
			return;
		}
		this.patch(name, { state: "idle", endedAt: this.now(), activity: null, report, unread: undefined });
		this.longTasks.delete(name);
		this.finish(name);
	}

	private fail(name: string, error: unknown): void {
		const message = error instanceof Error ? error.message : String(error);
		// A failure after an answer is news main has not heard.
		this.patch(name, { state: "failed", endedAt: this.now(), activity: null, error: message, answeredMain: undefined, report: this.sessions.runText(name), ...this.unreadLeft(name) });
		// Its subagents stop as a stop's would, but each report goes on up (hand-up.ts), since this one can't read it.
		// Their stops start before finish() frees the slot, so a queued one is not launched only to be stopped.
		for (const child of stopOrder(this.list().filter((entry) => entry.parent === name))) void this.stop(child.name, { reason: `because its parent ${name} failed` });
		this.finish(name);
	}

	/** Drops from `unread` what the child has now read. */
	private forgetRead(name: string): void {
		const unread = this.records.get(name)?.unread;
		if (!unread?.length) return;
		const left = stillUnread(unread, this.sessions.runMessages(name));
		if (left.length < unread.length) this.patch(name, { unread: left.length > 0 ? left : undefined });
	}

	/** For a run that ends early: its session's queue goes with it, so what it never read waits in its inbox. */
	private unreadLeft(name: string): Partial<AgentRecord> {
		const record = this.records.get(name);
		return record ? unreadToInbox(record, this.sessions.runMessages(name)) : {};
	}

	/** Anything delivered to a child (steering, a note, a subagent's report, a resume) is new work its report must tell main about. */
	private forgetAnswer(name: string): void {
		this.answers.forget(name);
		if (this.records.get(name)?.answeredMain) this.patch(name, { answeredMain: undefined });
	}

	/** A run that wrote its report at its budget ends idle and resumable, owed no answer; mail it held is unread, so it waits in the inbox (wrap-up.ts). */
	/** A swarm worker whose provider turned it away while it wrapped up fails with that, so its swarm lets it go on later with a new budget. */
	private turnedAwayAtBudget(name: string, error: unknown): boolean {
		const failure = classifyFailure(error instanceof Error ? error.message : String(error));
		if (this.records.get(name)?.swarm === undefined || !failure || !turnsAway(failure.kind)) return false;
		this.fail(name, error);
		return true;
	}

	private endAtBudget(name: string, reason: string): void {
		this.longTasks.delete(name);
		this.sessions.get(name)?.takeQueued();
		this.patch(name, { state: "idle", endedAt: this.now(), activity: null, report: this.sessions.runText(name), budgetEnd: reason, answeredMain: undefined, ...this.unreadLeft(name) });
		this.finish(name);
	}

	/** Hands the report up and frees the slot. */
	private finish(name: string): void {
		this.ending.delete(name);
		this.wrapUps.end(name);
		this.continuing.delete(name);
		this.woken.delete(name);
		this.checks.end(name);
		this.swaps.end(name);
		// Answers still owed to it die with its run; a message resumes it to ask again.
		const record = saveReport({ ...this.records.get(name)!, owed: undefined }, this.options.warn ?? console.warn);
		this.sessions.endRun(name);
		// A parent waits for one run's report: a later run, which a message starts, reports as a message.
		// The kept record has no flag; the waiters and handUp get this run's record, with it.
		this.put(record.blocking ? { ...record, blocking: false } : record);
		this.answers.forget(name);
		this.settleWaiters(name, record);
		// Silent only for the stop of this launch: a run that a message started after an earlier stop by the parent reports.
		const mark = this.stoppedByParent.get(name);
		const silent = mark !== undefined && mark === this.launches.get(name);
		this.stoppedByParent.delete(name);
		handUp(this.handUpHost, record, silent);
		this.sessions.ended(name, record.state);
		this.pump();
	}

	/** Ends the waits of `whenDone(name)` with the record of the run that ended. */
	private settleWaiters(name: string, record: AgentRecord): void {
		for (const resolve of this.waiters.get(name) ?? []) resolve(record);
		this.waiters.delete(name);
	}

	/** An asker's state follows its open questions. */
	private showAsking(name: string, waitingOn: readonly string[]): void {
		const current = this.records.get(name);
		if (!current) return;
		if (waitingOn.length > 0) {
			this.patch(name, { state: "asking", askingWho: waitingOn.join(", "), activity: `asking ${waitingOn.join(", ")}` });
		} else if (current.state === "asking" && !this.ending.has(name) && !this.closed) {
			// Its slot went to another while it asked; the answer reaches it once one is free (send()).
			this.answered.set(name, this.goOnWhenFree(name, () => this.patch(name, { state: "running", askingWho: undefined, ...WAITING_FOR_MODEL })));
		}
	}

	/** A launch that will not go keeps the message that asked for it in the child's inbox, for its next run (resume-prompts.ts). */
	private parkResume(name: string): void {
		const message = this.resumePrompts.park(name);
		const record = this.records.get(name);
		// It came before anything that waits behind it in the inbox.
		if (message !== undefined && record) this.patch(name, { inbox: [message, ...(record.inbox ?? [])] });
	}

	private takeInbox(name: string): string[] {
		const inbox = this.records.get(name)?.inbox ?? [];
		if (inbox.length > 0) this.patch(name, { inbox: undefined });
		return inbox;
	}

	private sessionCheckout(): string | undefined {
		this.mainCheckout ??= { value: this.options.cwd ? checkoutOf(this.options.cwd) : undefined };
		return this.mainCheckout.value;
	}

	private knownNames(): string {
		const names = this.list().map((record) => record.name);
		return names.length > 0 ? `Agents: ${[MAIN, ...names].join(", ")}.` : "There are no subagents.";
	}
}

