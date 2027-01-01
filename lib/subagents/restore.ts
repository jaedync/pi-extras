/** Durable roster separate from Pi's transcript, which may not contain a spawn result yet. */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, openSync, fsyncSync, closeSync } from "node:fs";
import { open } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { timedSync } from "../sync-ops.ts";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isReserved, nameFor } from "./names.ts";
import { isThinking } from "./models.ts";
import { latestReportFile, reportFilePath, reportRun } from "./reports.ts";
import { LIVE_STATES, MAX_DEPTH, NO_USAGE, type AgentRecord, type CheckResult, type CheckSpec, type FallbackStep, type PlanWaitState } from "./types.ts";
import { checkError } from "./checks.ts";
import { validWorktree } from "./worktree.ts";
import { CONTROL } from "./checkout.ts";
import { type HeldMail, type MailDetails, MESSAGE_TYPE, REPORT_TYPE } from "./contract.ts";

const STATES = new Set([...LIVE_STATES, "idle", "failed", "stopped", "interrupted"]);
const DIRECTORY_WARNING_LIMIT = 64;
const warnedDirectories = new Set<string>();

function directoryWarning(dir: string, error: unknown, warn: (message: string) => void): void {
	if (warnedDirectories.has(dir)) return;
	warnedDirectories.add(dir);
	if (warnedDirectories.size > DIRECTORY_WARNING_LIMIT) warnedDirectories.delete(warnedDirectories.values().next().value!);
	warn(`subagents: could not inspect ${dir}: ${(error as Error).message}. Using saved child records and run counts.`);
}

function directoryFiles(dir: string, warn: (message: string) => void): string[] {
	try { return readdirSync(dir); }
	catch (error) { directoryWarning(dir, error, warn); return []; }
}

interface Part { type?: string; text?: string; id?: string; name?: string; arguments?: Record<string, unknown> }
interface Message {
	role?: string; stopReason?: string; content?: string | Part[]; provider?: string; model?: string;
	toolCallId?: string; toolName?: string; details?: Record<string, unknown>;
}
interface Entry { type?: string; timestamp?: string; provider?: string; modelId?: string; message?: Message }

const textContent = (content: Message["content"]): string => typeof content === "string" ? content
	: Array.isArray(content) ? content.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n") : "";

interface IndexData {
	version: 1;
	parentSession: string;
	cwd: string;
	records: AgentRecord[];
	shutdown?: string;
	shutdownOwner?: string;
	workspaceNotice?: string;
	/** Mail a closing host could not hand to main; the next start posts it once (host-state.ts). */
	mail?: HeldMail[];
	/** When the last of it was kept. */
	mailAt?: number;
}

/** Every kind of mail main gets (`MailDetails`). */
const MAIL_KINDS: Readonly<Record<MailDetails["kind"], true>> = { note: true, question: true, reply: true, relay: true, report: true, reminder: true };

/** Held mail as a closing host saved it; anything else is left out, since it would reach main's context. */
function validMail(value: unknown): value is HeldMail {
	const item = value as HeldMail | null;
	const message = item?.message;
	const details = message?.details as { id?: unknown; kind?: unknown; reports?: unknown } | undefined;
	return !!item && typeof item.wakes === "boolean" && !!message && (message.customType === MESSAGE_TYPE || message.customType === REPORT_TYPE)
		&& typeof message.content === "string" && typeof message.display === "boolean"
		&& typeof details?.id === "string" && typeof details.kind === "string" && Object.hasOwn(MAIL_KINDS, details.kind)
		// The report renderer reads its summaries.
		&& (details.kind !== "report" || Array.isArray(details.reports));
}

/** Saved paths are used as tool and git arguments and shown in prompts, never as shell input. */
const usableSize = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

/** A saved context size or compaction count is only drawn, so one that is not a positive number is dropped, not the child. */
function usableContext(record: AgentRecord): AgentRecord {
	const { contextTokens, contextWindow, compactAt, compactions, ...rest } = record;
	return {
		...rest, ...(usableSize(contextTokens) ? { contextTokens } : {}), ...(usableSize(contextWindow) ? { contextWindow } : {}),
		...(usableSize(compactAt) ? { compactAt } : {}), ...(Number.isInteger(compactions) && (compactions as number) > 0 ? { compactions } : {}),
	};
}

const validRunStart = (value: unknown): boolean => {
	const start = value as AgentRecord["runStart"] | null;
	return !!start && Number.isInteger(start.toolCalls) && start.toolCalls >= 0 && !!start.usage
		&& [start.usage.input, start.usage.output, start.usage.cacheRead, start.usage.cacheWrite, start.usage.cost].every((n) => Number.isFinite(n) && n >= 0);
};

const savedPath = (value: unknown): boolean => typeof value === "string" && isAbsolute(value) && !CONTROL.test(value);

const strings = (value: unknown): boolean => value === undefined || (Array.isArray(value) && value.every((item) => typeof item === "string"));

const validSteps = (value: unknown): boolean => value === undefined || (Array.isArray(value) && value.every((step) => {
	const s = step as FallbackStep | null;
	return !!s && Number.isInteger(s.run) && typeof s.from === "string" && typeof s.to === "string" && typeof s.kind === "string"
		&& typeof s.reason === "string" && Number.isFinite(s.at);
}));

/** A saved check runs again on the next run, so it must be one a spawn could have set. */
const validCheck = (value: unknown): boolean => {
	const check = value as CheckSpec | null;
	return !!check && typeof check === "object" && checkError(check, { readOnly: false }) === undefined && Number.isInteger(check.fixUntilPass);
};

const validChecked = (value: unknown): boolean => {
	const c = value as CheckResult | null;
	return !!c && Number.isInteger(c.run) && typeof c.command === "string" && (c.exitCode === null || Number.isInteger(c.exitCode))
		&& Number.isFinite(c.durationMs) && typeof c.tail === "string" && Number.isInteger(c.attempt) && Number.isInteger(c.attempts)
		&& (c.timedOut === undefined || typeof c.timedOut === "boolean");
};

function validRecord(value: unknown): value is AgentRecord {
	if (!value || typeof value !== "object") return false;
	const r = value as AgentRecord;
	return typeof r.name === "string" && /^[a-z0-9][a-z0-9-]*$/.test(r.name) && !isReserved(r.name)
		&& typeof r.parent === "string" && Number.isInteger(r.depth) && r.depth >= 1 && r.depth <= MAX_DEPTH
		&& typeof r.task === "string" && typeof r.model === "string" && STATES.has(r.state)
		&& (r.activity === null || typeof r.activity === "string")
		&& typeof r.readOnly === "boolean" && (r.readOnlyShell === undefined || (r.readOnlyShell === true && r.readOnly === true)) && typeof r.fork === "boolean" && typeof r.blocking === "boolean"
		&& (r.fullInstructions === undefined || r.fullInstructions === true)
		&& Number.isFinite(r.createdAt) && Number.isInteger(r.runs) && r.runs >= 0
		&& Number.isInteger(r.toolCalls) && r.toolCalls >= 0 && !!r.usage
		&& [r.usage.input, r.usage.output, r.usage.cacheRead, r.usage.cacheWrite, r.usage.cost].every((value) => Number.isFinite(value) && value >= 0)
		&& (r.startedAt === undefined || Number.isFinite(r.startedAt)) && (r.endedAt === undefined || Number.isFinite(r.endedAt))
		&& (r.sessionFile === undefined || typeof r.sessionFile === "string")
		&& (r.worktree === undefined || validWorktree(r.worktree))
		&& (r.cwd === undefined || savedPath(r.cwd)) && (r.checkout === undefined || savedPath(r.checkout))
		&& (r.worktreeReport === undefined || typeof r.worktreeReport === "string")
		&& (r.sharesWorktree === undefined || typeof r.sharesWorktree === "boolean")
		&& (r.thinking === undefined || isThinking(r.thinking))
		&& (r.interruptedBy === undefined || ["reload", "signal", "quit"].includes(r.interruptedBy))
		&& (r.interruptionId === undefined || typeof r.interruptionId === "string")
		&& (r.interruptedOwner === undefined || typeof r.interruptedOwner === "string")
		&& (r.interruptionAnnounced === undefined || typeof r.interruptionAnnounced === "boolean")
		&& (r.autoResumeAttempts === undefined || (Number.isInteger(r.autoResumeAttempts) && r.autoResumeAttempts >= 0))
		&& (r.answerHeld === undefined || typeof r.answerHeld === "boolean")
		&& (r.lastActivityAt === undefined || Number.isFinite(r.lastActivityAt))
		&& (r.restoreError === undefined || typeof r.restoreError === "string")
		&& (r.launchFailures === undefined || (Number.isInteger(r.launchFailures) && r.launchFailures >= 0))
		&& (r.launchError === undefined || typeof r.launchError === "string")
		&& [r.maxMinutes, r.maxCost].every((limit) => limit === undefined || (typeof limit === "number" && Number.isFinite(limit) && limit > 0))
		&& (r.stopReason === undefined || typeof r.stopReason === "string") && (r.budgetEnd === undefined || typeof r.budgetEnd === "string")
		&& strings(r.inbox) && strings(r.owed) && strings(r.unread) && strings(r.tools) && validSteps(r.fallbacks) && strings(r.after)
		&& (r.afterReports === undefined || typeof r.afterReports === "boolean")
		&& (r.maxWindowPct === undefined || (typeof r.maxWindowPct === "number" && r.maxWindowPct >= 1 && r.maxWindowPct <= 100))
		&& (r.panel === undefined || typeof r.panel === "string") && (r.panelDone === undefined || typeof r.panelDone === "boolean")
		&& (r.check === undefined || validCheck(r.check)) && (r.checked === undefined || validChecked(r.checked))
		&& (r.runCost === undefined || (Number.isFinite(r.runCost) && r.runCost >= 0))
		&& (r.runStart === undefined || validRunStart(r.runStart))
		&& (r.checkSkipped === undefined || (Number.isInteger(r.checkSkipped) && r.checkSkipped >= 0))
		&& (r.changedRun === undefined || (Number.isInteger(r.changedRun) && r.changedRun >= 0))
		&& (r.planWait === undefined || validPlanWait(r.planWait));
}

/** A saved plan wait (plan-wait.ts): counts, and the times of the wait under way. */
const validPlanWait = (value: unknown): boolean => {
	const w = value as PlanWaitState | null;
	return !!w && typeof w === "object" && Number.isInteger(w.run) && w.run >= 0 && Number.isInteger(w.waits) && w.waits >= 0 && Number.isFinite(w.waitedMs) && w.waitedMs >= 0
		&& [w.pausedAt, w.resetAt, w.resumeAt].every((at) => at === undefined || Number.isFinite(at)) && (w.window === undefined || typeof w.window === "string");
};

/**
 * A checkout is only where a child's edit lock lives, and a restore looks it
 * up again (team.ts `restore`). One with a control character, as main's
 * directory with a tab in its name gives, is left out, not the whole index.
 */
function trustedCheckout<T>(record: T): T {
	const checkout = (record as { checkout?: unknown } | null)?.checkout;
	if (typeof checkout !== "string" || !isAbsolute(checkout) || !CONTROL.test(checkout)) return record;
	const { checkout: _checkout, ...rest } = record as { checkout?: unknown };
	return rest as T;
}

/**
 * A child's transcript is always in its parent's index folder, but the index keeps the whole path, so a session
 * moved to another folder or machine (the Mac's /Users/<name> is /home/<name> on Linux) keeps paths to where it
 * was. The file name finds the transcript again. A path without a session file name is still refused, so an
 * index can't point a child outside its folder.
 */
function placeSessions(dir: string, records: readonly AgentRecord[], warn: (message: string) => void): AgentRecord[] {
	const placed = records.map((r) => {
		if (!r.sessionFile || dirname(resolve(r.sessionFile)) === resolve(dir)) return r;
		const name = basename(r.sessionFile);
		if (!name.endsWith(".jsonl") || name === ".jsonl") throw new Error("Invalid child session path.");
		return { ...r, sessionFile: join(dir, name) };
	});
	const moved = placed.filter((r, i) => r !== records[i]).length;
	if (moved > 0) warn(`subagents: ${moved} saved child session path${moved === 1 ? "" : "s"} pointed to another folder, as after a move. ${moved === 1 ? "It now points" : "They now point"} into ${dir}.`);
	return placed;
}

/** The slow half of an index write: the data reaches the disk. Tests replace it to try every order of events. */
export interface IndexIO {
	writeDurable(file: string, text: string): Promise<void>;
	/** Optional synchronous durable write for `save()`; defaults to writeFileSync + fsyncSync. */
	writeDurableSync?(file: string, text: string): void;
}

/**
 * Runs in libuv's thread pool, not on Pi's main thread. On a disk under heavy
 * writes one fdatasync took 9.6 s, and a synchronous one froze the whole TUI
 * for that long.
 */
const ASYNC_IO: IndexIO = {
	async writeDurable(file, text) {
		const handle = await open(file, "wx", 0o600);
		try { await handle.writeFile(text); await handle.datasync(); }
		finally { await handle.close(); }
	},
};

const THROTTLE_MS = 5_000;
/** With this many records, a look at them all takes milliseconds: the next one waits this many times as long as the last one took. */
const MANY_RECORDS = 500, REST_TIMES = 9;
/** Characters of a swarm worker's report in the index: its run's journal has the whole of it. */
const REPORT_KEEP = 2_000;

/**
 * Write order for each index file, shared by every ChildIndex in the process:
 * a /reload makes a new ChildIndex for the same file (and a new copy of this
 * module), while a write of the old one may still be in flight.
 */
interface FileWrites {
	/** The generation of the newest write started for each file, sync or async. */
	readonly generations: Map<string, number>;
	/** Temporary files of async writes in flight; a load must not remove them. */
	readonly inFlight: Set<string>;
}

const WRITES = Symbol.for("pi-extras.subagents.index-writes.v1");

function fileWrites(): FileWrites {
	const slot = globalThis as { [WRITES]?: FileWrites };
	slot[WRITES] ??= { generations: new Map(), inFlight: new Set() };
	return slot[WRITES];
}

/** Starts a write of `file` and returns its generation; any older write in flight must not rename. */
function nextGeneration(file: string): number {
	const { generations } = fileWrites();
	const generation = (generations.get(file) ?? 0) + 1;
	generations.set(file, generation);
	return generation;
}

const newestGeneration = (file: string): number | undefined => fileWrites().generations.get(file);

export class ChildIndex {
	readonly file: string;
	private data: IndexData;
	private timer: ReturnType<typeof setTimeout> | undefined;
	/** The records the throttle timer will write. */
	private scheduled: { records: readonly AgentRecord[]; onError: (error: unknown) => void } | undefined;
	private lastWrite = 0;
	private signature = "";
	/** The one async write in flight; it never rejects. */
	private writing: Promise<void> | undefined;
	/** The newest records given while a write was in flight; written when it ends. */
	private pending: { records: readonly AgentRecord[]; onError: (error: unknown) => void } | undefined;
	/** The newest records given while the index rests, and when it looks again. */
	private resting: { records: readonly AgentRecord[]; onError: (error: unknown) => void } | undefined;
	private restTimer: ReturnType<typeof setTimeout> | undefined;
	private restUntil = 0;

	readonly dir: string;
	readonly parentSession: string;
	private readonly io: IndexIO;

	constructor(dir: string, parentSession: string, cwd: string, io: IndexIO = ASYNC_IO) {
		this.dir = dir;
		this.parentSession = parentSession;
		this.file = join(dir, "index.json");
		this.data = { version: 1, parentSession, cwd, records: [] };
		this.io = io;
	}

	load(warn: (message: string) => void): AgentRecord[] {
		if (existsSync(this.dir)) for (const file of directoryFiles(this.dir, warn)) {
			// A crash leaves these; the one of this process's write in flight is still being written.
			if (file.startsWith("index.json.") && file.endsWith(".tmp") && !fileWrites().inFlight.has(join(this.dir, file))) rmSync(join(this.dir, file), { force: true });
		}
		if (!existsSync(this.file)) return [];
		const read = JSON.parse(readFileSync(this.file, "utf8")) as IndexData;
		if (read.parentSession !== this.parentSession) throw new Error("Child index belongs to another parent session.");
		const data: IndexData = Array.isArray(read.records) ? { ...read, records: read.records.map(trustedCheckout) } : read;
		if (data.version !== 1 || typeof data.cwd !== "string" || !Array.isArray(data.records) || !data.records.every(validRecord)
			|| new Set(data.records.map((r) => r.name)).size !== data.records.length) throw new Error("Invalid child index.");
		const byName = new Map(data.records.map((r) => [r.name, r]));
		if (data.records.some((r) => r.parent === "main" ? r.depth !== 1 : byName.get(r.parent)?.depth !== r.depth - 1)) throw new Error("Invalid child parent or depth.");
		const records = placeSessions(this.dir, data.records, warn);
		const saved: unknown = data.mail;
		const mail = Array.isArray(saved) ? saved.filter(validMail) : [];
		if (saved !== undefined && (!Array.isArray(saved) || mail.length !== saved.length)) warn(`subagents: ${this.file} holds mail for main that can't be read; it is left out.`);
		this.data = { ...data, records, mail: mail.length > 0 ? mail : undefined };
		return records.map((r) => ({ ...usableContext(r), usage: { ...r.usage } }));
	}

	/**
	 * The hot path: called on every team change. A state change writes at once,
	 * activity at most every 5 s, and the disk part never runs on the main
	 * thread. One write is in flight at a time; changes during it merge into one
	 * next write of the newest records.
	 */
	update(records: readonly AgentRecord[], onError: (error: unknown) => void): void {
		if (this.writing) {
			this.pending = { records, onError };
			return;
		}
		if (this.resting || performance.now() < this.restUntil) return this.rest(records, onError);
		const began = performance.now();
		const signature = this.stateSignature(records);
		if (signature !== this.signature || Date.now() - this.lastWrite >= THROTTLE_MS) {
			this.startWrite(records, signature, onError);
			return this.worked(records, began);
		}
		this.worked(records, began);
		this.clearTimer();
		this.scheduled = { records, onError };
		this.timer = setTimeout(() => this.runScheduled(), THROTTLE_MS - (Date.now() - this.lastWrite));
		this.timer.unref?.();
	}

	/** After a look at very many records, the next one waits: a swarm of thousands changes many times a second, and each look reads them all. */
	private worked(records: readonly AgentRecord[], began: number): void {
		if (records.length >= MANY_RECORDS) this.restUntil = performance.now() + REST_TIMES * (performance.now() - began);
	}

	private rest(records: readonly AgentRecord[], onError: (error: unknown) => void): void {
		const waits = this.resting !== undefined;
		this.resting = { records, onError };
		if (waits) return;
		this.restTimer = setTimeout(() => this.wake(), Math.max(1, this.restUntil - performance.now()));
		this.restTimer.unref?.();
	}

	/** Ends the rest, if any, and looks at the records that came during it. */
	private wake(): void {
		const next = this.resting;
		this.clearRest();
		if (!next) return;
		try { this.update(next.records, next.onError); }
		catch (error) { report(next.onError, error); }
	}

	private clearRest(): void {
		if (this.restTimer) clearTimeout(this.restTimer);
		this.restTimer = undefined;
		this.resting = undefined;
		this.restUntil = 0;
	}

	/** Resolves once every change given so far is on disk (or its write failed and was reported). */
	async flush(): Promise<void> {
		for (;;) {
			if (!this.writing) this.wake();
			if (this.scheduled && !this.writing) this.runScheduled();
			if (!this.writing) return;
			await this.writing;
		}
	}

	private clearTimer(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		this.scheduled = undefined;
	}

	private runScheduled(): void {
		const scheduled = this.scheduled;
		this.clearTimer();
		if (!scheduled) return;
		if (this.writing) { this.pending = scheduled; return; }
		try { this.startWrite(scheduled.records, this.stateSignature(scheduled.records), scheduled.onError); }
		catch (error) { report(scheduled.onError, error); }
	}

	private startWrite(records: readonly AgentRecord[], signature: string, onError: (error: unknown) => void): void {
		this.clearTimer();
		const data = this.snapshot(records);
		const text = `${JSON.stringify(data)}\n`;
		mkdirSync(this.dir, { recursive: true });
		const temporary = this.temporaryFile();
		const generation = nextGeneration(this.file);
		// Later keepMail and markWorkspaceNotice build on this, as they would on a finished save.
		this.data = data;
		fileWrites().inFlight.add(temporary);
		this.writing = this.io.writeDurable(temporary, text).then(() => {
			// A write that started later, here or in another ChildIndex for this file, holds newer records.
			if (generation !== newestGeneration(this.file)) return;
			// A rename is metadata only; it stays synchronous so no save can land between the check and it.
			renameSync(temporary, this.file);
			this.signature = signature;
			this.lastWrite = Date.now();
		}).catch((error: unknown) => report(onError, error)).finally(() => {
			fileWrites().inFlight.delete(temporary);
			try { rmSync(temporary, { force: true }); }
			catch (error) { report(onError, error); }
			this.writing = undefined;
			const next = this.pending;
			this.pending = undefined;
			if (!next) return;
			try { this.update(next.records, next.onError); }
			catch (error) { report(next.onError, error); }
		});
	}

	private temporaryFile(): string { return `${this.file}.${process.pid}.${randomUUID()}.tmp`; }

	private snapshot(records: readonly AgentRecord[], shutdown?: string, shutdownOwner?: string): IndexData {
		const { shutdown: _previousShutdown, shutdownOwner: _previousOwner, ...previous } = this.data;
		return { ...previous, records: records.map((record) => {
			const { reportFile: _reportFile, ...durable } = record as AgentRecord & { reportFile?: string };
			return trustedCheckout(durable.swarm !== undefined && durable.report ? { ...durable, report: durable.report.slice(0, REPORT_KEEP) } : durable);
		}), ...(shutdown ? { shutdown, shutdownOwner } : {}) };
	}

	/** What tells one state of the records from the next. A swarm worker's task never changes, and of its report the length does: there can be a hundred long ones, and this runs at each change. */
	private stateSignature(records: readonly AgentRecord[]): string {
		return JSON.stringify(records.map(({ activity: _activity, work: _work, lastActivityAt: _at, toolCalls: _calls, usage: _usage, turns: _turns, airtimeMs: _airtime, shares: _shares, allowance: _allowance, contextTokens: _tokens, contextWindow: _window, compactAt: _point, task, report, ...state }) => ({ ...state, ...(state.swarm === undefined ? { task, report } : { report: report?.length }) })));
	}

	/**
	 * Synchronous and durable before it returns: for a signal, a reload hand-over
	 * and a session start, where the next process reads the file. It supersedes
	 * any async write in flight and any change waiting for one.
	 */
	save(records: readonly AgentRecord[], shutdown?: string, shutdownOwner?: string): void {
		const data = this.snapshot(records, shutdown, shutdownOwner);
		mkdirSync(this.dir, { recursive: true });
		const temporary = this.temporaryFile();
		try {
			if (this.io.writeDurableSync) {
				this.io.writeDurableSync(temporary, `${JSON.stringify(data)}\n`);
			} else {
				timedSync("subagents index save", () => {
					const fd = openSync(temporary, "wx", 0o600);
					try { writeFileSync(fd, `${JSON.stringify(data)}\n`); fsyncSync(fd); }
					finally { closeSync(fd); }
				});
			}
			renameSync(temporary, this.file);
			// Only a save that landed supersedes the background work; a failed one leaves it to run.
			// No continuation runs between the rename and this, so no older write can land in between.
			nextGeneration(this.file);
			this.clearTimer();
			this.clearRest();
			this.pending = undefined;
			this.data = data;
			this.signature = this.stateSignature(records);
			this.lastWrite = Date.now();
		} finally { rmSync(temporary, { force: true }); }
	}

	/** Keeps mail for the next start, after any kept before it; written by the next `save`. */
	keepMail(items: readonly HeldMail[]): void {
		if (items.length > 0) this.data = { ...this.data, mail: [...(this.data.mail ?? []), ...items], mailAt: Date.now() };
	}

	/** Takes the kept mail out; the next `save` writes the index without it. */
	takeMail(): HeldMail[] {
		const mail = this.data.mail ?? [];
		if (mail.length > 0) this.data = { ...this.data, mail: undefined };
		return mail;
	}

	markWorkspaceNotice(cwd: string): boolean {
		if (this.data.workspaceNotice === cwd) return false;
		this.data = { ...this.data, workspaceNotice: cwd };
		return true;
	}
	get mailAt(): number | undefined { return this.data.mailAt; }
	get shutdown(): string | undefined { return this.data.shutdown; }
	get shutdownOwner(): string | undefined { return this.data.shutdownOwner; }
	get cwd(): string { return this.data.cwd; }
}

/** An error handler can throw (Pi invalidates UI contexts on reload); the index must keep working. */
function report(onError: (error: unknown) => void, error: unknown): void {
	try { onError(error); }
	catch {
		// Nothing is left to tell: the handler was the way to tell.
	}
}

/** Reports are immutable per run. Old indexes must not reuse an already-written run number. */
export function reportRunFloor(sessionFile: string | undefined, runs: number, warn: (message: string) => void, latest = latestReportFile): number {
	if (!sessionFile || !existsSync(dirname(sessionFile))) return runs;
	try {
		const file = latest(sessionFile);
		const run = file === undefined ? undefined : reportRun(file);
		return file !== undefined && run !== undefined && Number.isSafeInteger(run) && resolve(file) === resolve(reportFilePath(sessionFile, run)) ? Math.max(runs, run) : runs;
	} catch (error) { directoryWarning(dirname(sessionFile), error, warn); return runs; }
}

/** A team's descendants share one root directory, but retain their immediate parent names. */
export function recoverRoster(known: readonly AgentRecord[], dir: string, readBranch: (file: string) => readonly unknown[], warn: (message: string) => void): AgentRecord[] {
	const records = new Map(known.map((record) => [record.name, record]));
	const processed = new Set<string>();
	for (const record of records.values()) {
		if (!record.sessionFile || !existsSync(record.sessionFile)) {
			records.set(record.name, restoreRecord(record, [], warn));
			continue;
		}
		if (processed.has(record.sessionFile)) continue;
		processed.add(record.sessionFile);
		let entries: readonly unknown[];
		try { entries = readBranch(record.sessionFile); }
		catch (error) { records.set(record.name, { ...restoreRecord(record, [], warn), restoreError: (error as Error).message }); continue; }
		records.set(record.name, restoreRecord({ ...record, restoreError: undefined }, entries, warn));
		if (record.depth >= MAX_DEPTH) continue;
		for (const child of legacyRecords(entries, dir, record.name, record.depth + 1, readBranch, warn)) {
			if (!records.has(child.name)) records.set(child.name, child);
		}
	}
	const restored = [...records.values()].map((record) => ({ ...record, restored: true, runs: reportRunFloor(record.sessionFile, record.runs, warn) }));
	return [...restored, ...discoverOrphans(dir, restored, readBranch, warn)];
}

/** Unindexed transcripts remain inspectable, even when the old parent never wrote a tool result. */
export function discoverOrphans(dir: string, known: readonly AgentRecord[], readBranch: (file: string) => readonly unknown[], warn: (message: string) => void): AgentRecord[] {
	if (!existsSync(dir)) return [];
	const paths = new Set(known.map((r) => r.sessionFile));
	const names = new Set(known.map((r) => r.name));
	return directoryFiles(dir, warn).filter((file) => file.endsWith(".jsonl") && !paths.has(join(dir, file))).sort().flatMap((file) => {
		const sessionFile = join(dir, file);
		let entries: readonly Entry[];
		try { entries = readBranch(sessionFile) as readonly Entry[]; }
		catch { return []; }
		const messages = entries.flatMap((e) => e.type === "message" && e.message ? [e.message] : []);
		const first = messages.find((m) => m.role === "user");
		const task = textContent(first?.content) || "Recovered child session";
		const modelChange = entries.slice().reverse().find((e) => e.type === "model_change");
		const assistant = messages.slice().reverse().find((m) => m.role === "assistant");
		const model = modelChange ? `${modelChange.provider}/${modelChange.modelId}` : assistant?.provider && assistant?.model ? `${assistant.provider}/${assistant.model}` : "unknown/unknown";
		const hint = file.match(/Z_(.+)_[a-f0-9-]+\.jsonl$/)?.[1] ?? file.replace(/\.jsonl$/, "");
		const name = nameFor(hint, task, (candidate) => names.has(candidate));
		names.add(name);
		return restoreRecord({ name, parent: "main", depth: 1, task, model, readOnly: true, fork: false, blocking: false,
			state: "idle", createdAt: Date.parse(entries[0]?.timestamp ?? "") || Date.now(), activity: "recovered from disk",
			toolCalls: 0, usage: NO_USAGE, runs: 1, sessionFile, orphaned: true }, entries, warn);
	});
}

/** Pi's active branch, not abandoned tool calls, determines whether the last run finished. */
export function restoreRecord(record: AgentRecord, entries: readonly unknown[], warn: (message: string) => void): AgentRecord {
	const messages = entries.flatMap((entry) => (entry as Entry).message ? [(entry as Entry).message!] : []);
	const last = messages.at(-1);
	const assistant = messages.slice().reverse().find((message) => message.role === "assistant");
	const pending = new Set<string | undefined>();
	for (const message of messages) {
		if (message.role === "user") pending.clear();
		if (message.role === "assistant" && Array.isArray(message.content)) for (const part of message.content) if (part?.type === "toolCall") pending.add(part.id);
		if (message.role === "toolResult") pending.delete(message.toolCallId);
	}
	const interrupted = record.state !== "stopped" && record.state !== "failed" && (pending.size > 0 || LIVE_STATES.has(record.state) || record.state === "interrupted" || assistant?.stopReason === "aborted"
		|| (last && last.role !== "assistant") || assistant?.stopReason === "toolUse");
	// A stop or failure saved the run's own report, unset when it said nothing; the session's last answer may be an older run's.
	const ended = record.state === "stopped" || record.state === "failed";
	const report = ended ? record.report : textContent(assistant?.content) || record.report;
	const hardKill = LIVE_STATES.has(record.state);
	const at = [...entries].reverse().map((entry) => Date.parse((entry as Entry).timestamp ?? "")).find(Number.isFinite);
	return { ...record, restored: true, blocking: false, state: interrupted ? "interrupted" : record.state, runs: reportRunFloor(record.sessionFile, record.runs, warn),
		...(report ? { report } : {}), ...(interrupted ? { endedAt: record.endedAt ?? at ?? record.lastActivityAt ?? record.startedAt ?? record.createdAt } : {}),
		...(hardKill && record.autoResumeAttempts !== undefined ? { interruptedBy: "signal", interruptionId: randomUUID(), interruptionAnnounced: false } as const : {}) };
}

/** Only the active parent branch can claim legacy children. Forks must not inherit them. */
export function legacyRecords(entries: readonly unknown[], dir: string, parent: string, depth: number, readBranch: ((file: string) => readonly unknown[]) | undefined, warn: (message: string) => void): AgentRecord[] {
	const calls = new Map<string, Record<string, unknown>>();
	const records: AgentRecord[] = [];
	for (const raw of entries) {
		const entry = raw as Entry;
		const message = entry.message;
		if (entry.type !== "message" || !message) continue;
		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const part of message.content) if (part?.type === "toolCall" && part.name === "subagent" && typeof part.id === "string") calls.set(part.id, part.arguments ?? {});
		}
		if (message.role !== "toolResult" || message.toolName !== "subagent" || typeof message.toolCallId !== "string") continue;
		const args = calls.get(message.toolCallId);
		const details = message.details;
		if (!args || typeof args.task !== "string" || typeof details?.name !== "string" || typeof details.model !== "string"
			|| typeof details.sessionFile !== "string" || dirname(resolve(details.sessionFile)) !== resolve(dir)) continue;
		records.push({ name: details.name, parent, depth, model: details.model, task: args.task, readOnly: args.readOnly === true || args.readOnlyShell === true, ...(args.readOnlyShell === true ? { readOnlyShell: true } : {}),
			...(args.fullInstructions === true ? { fullInstructions: true } : {}),
			fork: args.context === "fork", blocking: false, state: "idle", createdAt: Date.parse(entry.timestamp ?? "") || Date.now(),
			activity: null, runs: 1, toolCalls: 0, usage: NO_USAGE, sessionFile: details.sessionFile,
			...(validWorktree(details.worktree) ? { worktree: { ...details.worktree } } : {}),
			...(isThinking(details.thinking) ? { thinking: details.thinking } : isThinking(args.thinking) ? { thinking: args.thinking } : {}),
		});
		calls.delete(message.toolCallId);
	}
	if (readBranch && calls.size > 0) for (const orphan of discoverOrphans(dir, records, readBranch, warn)) {
		const matches = [...calls.values()].filter((call) => typeof call.task === "string" && (orphan.task === call.task.trim() || orphan.task.startsWith(`${call.task.trim()}\n\n`)));
		if (matches.length !== 1) continue;
		const args = matches[0]!;
		records.push({ ...orphan, parent, depth, task: (args.task as string).trim(), readOnly: args.readOnly === true || args.readOnlyShell === true, ...(args.readOnlyShell === true ? { readOnlyShell: true } : {}),
			...(args.fullInstructions === true ? { fullInstructions: true } : {}), fork: args.context === "fork", orphaned: false,
			...(isThinking(args.thinking) ? { thinking: args.thinking } : {}) });
	}
	return records;
}
