/**
 * A local server's wait while the session is idle. The failed run ends, so auto-update can
 * reload or restart Pi, shell jobs report, and the user can type; when the server answers, one
 * custom message starts the run again. The open wait is a session entry, so a reload or an
 * update restart picks it up where it stopped.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { restartPending } from "../restart-intent.ts";
import { waitUntilAnswering, type LocalWaitEnd, type Probe } from "./local.ts";
import type { Wait } from "./wait.ts";

/** The custom message that starts the run again; before_agent_start keeps the outage for it. */
export const LOCAL_RESUME_TYPE = "rate-limit-recovery-local-resume";
// A session opened days later must not start a run on its own.
export const RESTORE_MAX_AGE_MS = 48 * 3600_000;
/**
 * A new process (an update restart, or `pi --continue`) goes on with the wait only this soon after
 * the old one stopped: an update restart takes seconds, and a user who quit and comes back later
 * must not find a run that started on its own.
 */
export const RESTART_RESTORE_MAX_AGE_MS = 10 * 60_000;
/** How often a wait whose server answered checks again that Pi is idle. */
export const IDLE_CHECK_MS = 1_000;

export interface IdleLocalWait {
	readonly who: string;
	readonly baseUrl: string;
	readonly delayMs: number;
	/** When the server stopped answering, for the live line. */
	readonly sinceMs: number;
}

export interface LocalWaitEntry {
	readonly kind: "local-wait";
	readonly state: "open" | "closed";
	readonly who: string;
	readonly baseUrl: string;
	readonly sinceMs: number;
	readonly at: number;
	readonly end?: LocalWaitEnd;
}

type Ui = { tick(): void; close(): void } | undefined;

export interface IdleWaitDeps {
	/** Starts the run again: pi.sendMessage(..., { triggerTurn: true }). */
	readonly resume: (content: string, details: LocalWaitEntry) => void;
	readonly record: (entry: LocalWaitEntry) => void;
	readonly probe: Probe;
	readonly wait: Wait;
	readonly now: () => number;
	readonly ui?: (ctx: ExtensionContext, who: string, sinceMs: number, cancel: () => void) => Ui;
	/** The backoff's bookkeeping: an answered check counts toward its limit of failures in a row. */
	readonly ended?: (who: string, end: LocalWaitEnd, ranMs: number) => void;
	readonly onFailure?: (error: unknown) => void;
}

type BranchEntry = { type: string; customType?: string; data?: unknown };

/** The last local-wait entry on the branch, open or closed, at any age. */
function lastWait(entries: ReadonlyArray<BranchEntry>, type: string): Partial<LocalWaitEntry> | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry?.type !== "custom" || entry.customType !== type) continue;
		const data = entry.data as Partial<LocalWaitEntry> | undefined;
		if (data?.kind === "local-wait") return data;
	}
	return undefined;
}

/** The last local-wait entry on the branch when it is still open and recent enough to go on. */
export function openWait(entries: ReadonlyArray<BranchEntry>, type: string, now: number, maxAgeMs = RESTORE_MAX_AGE_MS): LocalWaitEntry | undefined {
	const data = lastWait(entries, type);
	const valid = data?.state === "open" && typeof data.who === "string" && typeof data.baseUrl === "string"
		&& typeof data.sinceMs === "number" && typeof data.at === "number" && now - data.at < maxAgeMs;
	return valid ? data as LocalWaitEntry : undefined;
}

const SWITCHED_TEXT = "The model changed during the wait for the local server. Continue the task from where it stopped.";

export function resumeText(who: string, end: LocalWaitEnd = "answered"): string {
	return end === "timer"
		? `The local model server ${who} still does not answer after 10 min of checks. Pi tries the request again; continue the task from where it stopped.`
		: `The local model server ${who} answers again. Continue the task from where it stopped.`;
}

/**
 * Keeps only the last resume message in the model's context. Each one is true only for the run it
 * started, and an outage of hours would otherwise leave dozens of them in the context.
 */
export function dropOldResumes<T>(messages: readonly T[]): T[] | undefined {
	const isResume = (message: T) => (message as { role?: string; customType?: string }).role === "custom" && (message as { customType?: string }).customType === LOCAL_RESUME_TYPE;
	const last = messages.findLastIndex(isResume);
	if (last < 0 || !messages.slice(0, last).some(isResume)) return undefined;
	return messages.filter((message, i) => i === last || !isResume(message));
}

export class LocalIdleWait {
	private readonly deps: IdleWaitDeps;
	private active: { readonly controller: AbortController; readonly entry: LocalWaitEntry; readonly ctx: ExtensionContext } | undefined;

	constructor(deps: IdleWaitDeps) { this.deps = deps; }

	// A wait that starts in a run resumes only after our agent_settled handler for that run: Pi
	// makes isIdle() true before it awaits the agent_settled handlers, so an aborted run can look
	// idle while a handler of an extension that loads before this one still runs.
	private pendingSettle = false;
	// skip() gave the resume to resumeWhenIdle: the server checks stopped.
	private deferredSkip = false;

	get waiting(): boolean { return this.active !== undefined; }

	/**
	 * Wait for the server while idle. The open entry is written first, so a reload finds it.
	 * `inRun`: the wait starts in a run, so the resume also waits for `settled()`.
	 */
	start(ctx: ExtensionContext, wait: IdleLocalWait, inRun = false): void {
		this.stop();
		const entry: LocalWaitEntry = { kind: "local-wait", state: "open", who: wait.who, baseUrl: wait.baseUrl, sinceMs: wait.sinceMs, at: this.deps.now() };
		this.safe(() => this.deps.record(entry));
		this.pendingSettle = inRun;
		void this.run(ctx, entry, wait.delayMs);
	}

	/** Our agent_settled handler ran: an aborted run ends the wait, any other end lets it resume. */
	settled(aborted: boolean): void {
		this.pendingSettle = false;
		if (aborted) this.cancel();
	}

	/** After a reload or an update restart: go on with an open wait from the branch. */
	restore(ctx: ExtensionContext, entry: LocalWaitEntry): void {
		this.stop();
		// A new entry keeps the wait fresh: a long outage with reloads stays under the age limits.
		const fresh: LocalWaitEntry = { ...entry, state: "open", at: this.deps.now() };
		this.safe(() => this.deps.record(fresh));
		this.pendingSettle = false;
		void this.run(ctx, fresh, 0);
	}

	/**
	 * With no wait going on, close the branch's last local-wait entry when it is still open: a fork,
	 * a late return or a move in the tree gives the failure up, and a later reload must not start a
	 * run from that entry.
	 */
	closeStale(entries: ReadonlyArray<BranchEntry>, type: string): void {
		if (this.active) return;
		const last = lastWait(entries, type);
		if (last?.state !== "open") return;
		this.safe(() => this.deps.record({ ...last, state: "closed", end: "cancelled", at: this.deps.now() } as LocalWaitEntry));
	}

	/** Another run (a shell job report, a subagent report) took over: it carries the task on. */
	yieldToRun(): void { this.cancel(); }

	/** The user ends the wait (Esc, a new message, another model): no run starts. */
	cancel(): void {
		const active = this.active;
		if (!active) return;
		this.active = undefined;
		this.safe(() => this.deps.record({ ...active.entry, state: "closed", end: "cancelled", at: this.deps.now() }));
		active.controller.abort();
	}

	/** The user switched to another model: the run goes on at once with it, or as soon as Pi is idle. */
	skip(model: string): void {
		const active = this.active;
		if (!active) return;
		if (active.entry.who === model) {
			// Back to the waited-for model before the deferred resume: check its server again.
			if (this.deferredSkip) { active.controller.abort(); void this.run(active.ctx, active.entry, 0); }
			return;
		}
		if (!this.readyToResume(active.ctx)) {
			// The checks end now; the resume waits for the end of the run or of a /tree summary, as in run().
			active.controller.abort();
			const controller = new AbortController();
			this.active = { controller, entry: active.entry, ctx: active.ctx };
			this.deferredSkip = true;
			void this.resumeWhenIdle(active.ctx, active.entry, controller, "cancelled", SWITCHED_TEXT);
			return;
		}
		this.active = undefined;
		const closed: LocalWaitEntry = { ...active.entry, state: "closed", end: "cancelled", at: this.deps.now() };
		this.safe(() => this.deps.record(closed));
		active.controller.abort();
		this.safe(() => this.deps.resume(SWITCHED_TEXT, closed));
	}

	/**
	 * Shutdown or reload: the wait stops here, and its entry stays open for the next module.
	 * `suspend` writes the stop time, so the next process can tell an update restart from a late return.
	 */
	stop(suspend = false): void {
		const active = this.active;
		this.active = undefined;
		if (active && suspend) this.safe(() => this.deps.record({ ...active.entry, state: "open", at: this.deps.now() }));
		active?.controller.abort();
	}

	private async run(ctx: ExtensionContext, entry: LocalWaitEntry, delayMs: number): Promise<void> {
		const controller = new AbortController();
		this.active = { controller, entry, ctx };
		this.deferredSkip = false;
		const started = this.deps.now();
		let ui: Ui;
		let end: LocalWaitEnd = "cancelled";
		// The wait goes on without its line when the line fails: the run must still start again.
		try { ui = this.deps.ui?.(ctx, entry.who, entry.sinceMs, () => this.cancel()); }
		catch (error) { this.deps.onFailure?.(error); }
		try {
			end = await waitUntilAnswering({
				delayMs, signal: controller.signal, tick: () => this.safe(() => ui?.tick()), now: this.deps.now, wait: this.deps.wait,
				probe: (signal) => this.deps.probe(entry.baseUrl, signal),
			});
		} catch (error) {
			this.deps.onFailure?.(error);
			end = "cancelled";
			// No run starts after an unknown failure, but the entry must not stay open for a reload.
			if (this.active?.controller === controller) {
				this.active = undefined;
				this.safe(() => this.deps.record({ ...entry, state: "closed", end: "cancelled", at: this.deps.now() }));
			}
		} finally {
			this.safe(() => ui?.close());
		}
		// Another start, a stop or a cancel took over: that one decides what happens next.
		if (end === "cancelled" || controller.signal.aborted || this.active?.controller !== controller) return;
		await this.resumeWhenIdle(ctx, entry, controller, end, resumeText(entry.who, end), () => this.deps.ended?.(entry.who, end, this.deps.now() - started));
	}

	/** Close the entry and resume, once Pi is idle and nothing else ended the wait. */
	private async resumeWhenIdle(ctx: ExtensionContext, entry: LocalWaitEntry, controller: AbortController, end: LocalWaitEnd, text: string, onEnd?: () => void): Promise<void> {
		if (!await this.untilIdle(ctx, entry, controller)) return;
		this.active = undefined;
		const closed: LocalWaitEntry = { ...entry, state: "closed", end, at: this.deps.now() };
		if (onEnd) this.safe(onEnd);
		this.safe(() => this.deps.record(closed));
		this.safe(() => this.deps.resume(text, closed));
	}

	/**
	 * During a /tree summary Pi has not moved the leaf yet: a resume now would run on the old branch
	 * and reply on the new one. The move ends this wait through session_tree; a new run ends it too.
	 * False when something else ended the wait.
	 */
	private async untilIdle(ctx: ExtensionContext, entry: LocalWaitEntry, controller: AbortController): Promise<boolean> {
		while (!this.readyToResume(ctx)) {
			let checked = false;
			try { checked = await this.deps.wait(IDLE_CHECK_MS, controller.signal, () => {}); }
			catch (error) {
				this.deps.onFailure?.(error);
				// As after a failed check: no run starts, and the entry must not stay open for a reload.
				if (this.active?.controller === controller) {
					this.active = undefined;
					this.safe(() => this.deps.record({ ...entry, state: "closed", end: "cancelled", at: this.deps.now() }));
				}
				return false;
			}
			if (!checked || controller.signal.aborted || this.active?.controller !== controller) return false;
		}
		return true;
	}

	/**
	 * Whether Pi has no run, compaction or /tree summary in progress. A Pi that ends for an update
	 * restart is not idle: the entry stays open, and the next Pi goes on with the wait. A context that
	 * fails (stale after a session change) is reported and counts as idle, so the wait cannot hang on it.
	 */
	private sessionIdle(ctx: ExtensionContext): boolean {
		const session = ctx as Partial<Pick<ExtensionContext, "isIdle" | "sessionManager">>;
		try { return !restartPending(session.sessionManager?.getSessionFile()) && (session.isIdle?.() ?? true); }
		catch (error) {
			this.deps.onFailure?.(error);
			return true;
		}
	}

	/** Pi is idle, and the run in which the wait started has settled. */
	private readyToResume(ctx: ExtensionContext): boolean {
		return !this.pendingSettle && this.sessionIdle(ctx);
	}

	private safe(fn: () => void): void {
		try { fn(); } catch (error) { this.deps.onFailure?.(error); }
	}
}
