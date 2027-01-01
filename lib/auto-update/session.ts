/**
 * Auto-update inside one Pi process: the lease, the timers that start a
 * cycle, the status line, and adoption (reload or restart when idle). All
 * Pi access goes through `SessionHost`, so tests drive it with fakes.
 */
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { changeText, decide, fingerprint, idleFor, ONLY_REMOVALS, packagesDiffer, piDiffers, type Decision, type IdleSignals, type OwnSet } from "./adopt.ts";
import { isLockHeld } from "../file-lock.ts";
import { readConfig, type AutoUpdateConfig } from "./config.ts";
import { LOCK_STALE_MS } from "./cycle.ts";
import { processStart, removeLease, writeLease } from "./leases.ts";
import { OWED_TURN_MS, type SessionEntry, turnOwed } from "./owed-turn.ts";
import { loadedEntries } from "./own-set.ts";
import { replayArgs } from "./replay.ts";
import { isInside, type StorePaths } from "./paths.ts";
import { readSettingsPackages, settingsFile } from "./settings.ts";
import { classify, entrySource } from "./sources.ts";
import { readState, type UpdateSet, type UpdateState } from "./state.ts";
import { clearRestart, markRestart } from "../restart-intent.ts";
import { piCurrentMatches, settingsMatch } from "./switch.ts";

export const UPDATE_ENTRY = "pi-extras-update";
export const APPLY_COMMAND = "pi-extras-update-apply";
export const STATUS_KEY = "auto-update";
export const POLL_MS = 15_000;
/**
 * A reload that has not ended after this long is stuck: Pi awaits each
 * extension's session_shutdown handler with no time limit, so one handler that
 * never ends holds the reload (and the "Reloading" box) forever.
 */
export const RELOAD_STUCK_MS = 60_000;
/** After the watchdog asked Pi to quit: a Pi still alive this long later is stuck in its own quit. */
export const SHUTDOWN_STUCK_MS = 30_000;
const STUCK_RESTART = `The update reload did not finish in ${RELOAD_STUCK_MS / 1000} s. An extension's shutdown step does not end. Pi restarts with this session.`;
const STUCK_QUIT = `The update reload did not finish in ${RELOAD_STUCK_MS / 1000} s. An extension's shutdown step does not end. Quit Pi and start it again.`;
export const LAUNCHER_WARNING = "auto-update: ~/.local/bin/pi was replaced; run enable again, or disable";
/** An activity older than this belongs to a cycle that stopped without clearing it. */
const ACTIVITY_MAX_AGE_MS = 15 * 60_000;
/** A ready move that waits this long for idle tells the user, who can move by hand. */
export const LONG_WAIT_MS = 30 * 60_000;
const BY_HAND = { reload: "/reload", restart: "restart" } as const;
const longWaitText = (kind: keyof typeof BY_HAND, hold: string | undefined) => `update ready: waits for ${hold ?? "idle"} (${BY_HAND[kind]} to use it)`;
/** A session that froze for this long in this window, on an old version, is worth a message: a newer version can have the fix. */
export const FROZEN_MS = 20_000;
export const FROZEN_WINDOW_MS = 10 * 60_000;
const JITTER = 0.2;

export interface UpdateEntryData {
	readonly phase: "start" | "done";
	readonly target: string;
	readonly text: string;
	/** For "start": what to say once the session runs the target. */
	readonly after?: string;
	/** For "start": the pi-extras version that made the move. */
	readonly from?: string;
	/** For "done": the pi-extras versions whose notes the entry shows when expanded. */
	readonly extras?: { readonly from: string; readonly to: string };
}

/** "Updating pi-extras 0.29.0 -> 0.30.0: ..." from pi-extras 0.31.1 and older, which wrote no `from`. */
const OLD_FROM = /pi-extras (\d+\.\d+\.\d+) (?:->|→) /;

/** What the controller needs from Pi and the machine. */
export interface SessionHost {
	readonly mode: string;
	readonly paths: StorePaths;
	readonly agentDir: string;
	readonly piVersion: string;
	readonly piDir: string;
	readonly extrasDir: string;
	/** The version of the pi-extras code that runs this controller. */
	readonly extrasVersion: string;
	readonly sessionFile: () => string | undefined;
	/** Pi's own arguments (process.argv after the script): a restart repeats the safe ones. */
	readonly argv: readonly string[];
	/** From the launcher: how often in a row it restarted Pi for `target` (PI_EXTRAS_RESTART_COUNT and _TARGET). */
	readonly restarted: { readonly count: number; readonly target: string } | undefined;
	/** Real paths of the code this process loaded: pi-extras itself and the sources of tools and commands. */
	readonly loadedPaths: () => readonly string[];
	/**
	 * Every store release this process loaded, across reloads. Old code keeps
	 * running after a reload (parked runtimes, timers, late imports), so the
	 * lease names all of them until the process quits.
	 */
	readonly history: Set<string>;
	readonly branch: () => readonly SessionEntry[];
	/** When this process started, in ms: entries from before are of the process that a restart ended. */
	readonly startedAt: number;
	/** Starts the turn that a restart owes (owed-turn.ts). */
	readonly startOwedTurn: () => void;
	readonly appendEntry: (data: UpdateEntryData) => void;
	readonly notify: (text: string, level: "info" | "warning") => void;
	readonly setStatus: (text: string | undefined) => void;
	readonly signals: () => Omit<IdleSignals, "now" | "lastActivityAt">;
	readonly dispatchApply: () => void;
	readonly spawnCycle: (force: boolean) => void;
	readonly restartToken: string | undefined;
	/**
	 * The "Updated" line the launcher passes to a Pi that it started again
	 * (`PI_EXTRAS_UPDATE_DONE`). Pi writes a session file only after the first
	 * reply, so a restarted new session has no "start" entry to read it from.
	 */
	readonly updateNote: string | undefined;
	/** True when the launcher is this process's parent. */
	readonly launchedByLauncher: boolean;
	readonly now: () => number;
	readonly random: () => number;
	/** A repeating, unref'd timer; returns its stop. */
	readonly setTimer: (fn: () => void, ms: number) => () => void;
	/** A one-shot, unref'd timer; returns its stop. */
	readonly setOnce: (fn: () => void, ms: number) => () => void;
	/** One line in update.log. */
	readonly log: (line: string) => void;
	/** Ends the process at once (process.exit): the last step when Pi's own quit hangs. */
	readonly exit: (code: number) => void;
	/** Files of the packages this process loaded that changed on disk after it started (in-place.ts). */
	readonly changedOnDisk: () => readonly string[];
	/** Opens or extends the window in which an unhandled rejection is caught, not fatal (reload-guard.ts). */
	readonly armReloadGuard: () => void;
}

function realOr(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/** Store entries in settings.json now: the fallback for a package that registers no tool or command. */
function storeEntries(host: SessionHost): string[] {
	let packages: unknown[];
	try {
		packages = readSettingsPackages(settingsFile(host.agentDir));
	} catch {
		// A broken settings.json: Pi itself loaded no packages from it either.
		return [];
	}
	return packages.map(entrySource).filter((source): source is string => source !== undefined && classify(source, host.paths.root).kind === "store");
}

function safeState(paths: StorePaths): UpdateState | undefined {
	try {
		return readState(paths.state);
	} catch {
		// A state this code cannot read: the cycle reports it; sessions keep running as they are.
		return undefined;
	}
}

const STUCK_RESTARTS = Symbol.for("pi-extras.auto-update.stuck-restarts.v1");

function stuckRestarts(): Set<string> {
	const slot = globalThis as { [STUCK_RESTARTS]?: Set<string> };
	return (slot[STUCK_RESTARTS] ??= new Set());
}

const SAFE_RESTART_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function isSafeRestartToken(token: string | undefined): token is string {
	return typeof token === "string" && SAFE_RESTART_TOKEN.test(token) && !token.includes("..");
}

function undoRestart(request: string): void {
	stuckRestarts().delete(request);
	clearRestart();
	rmSync(request, { force: true });
}

export type UpdateSessionPhase =
	| { readonly kind: "active" }
	| { readonly kind: "applying"; readonly mode: "reload" | "restart" }
	| { readonly kind: "restarting_stuck" }
	| { readonly kind: "stopped" };

export class UpdateSession {
	private readonly host: SessionHost;
	private own: OwnSet;
	private lastActivityAt: number;
	private stops: (() => void)[] = [];
	private phase: UpdateSessionPhase = { kind: "active" };
	private lastStatus: string | undefined;
	private launcherNoticeShown = false;
	/** Since when a reload or restart to `target` waits for idle. */
	private waiting: { readonly target: string; readonly since: number } | undefined;
	/** The stalls of the main thread in the last FROZEN_WINDOW_MS. */
	private stalls: readonly { readonly at: number; readonly ms: number }[] = [];
	/** When the stalls last came to FROZEN_MS in one window, and how long they were together. */
	private frozen: { readonly at: number; readonly ms: number } | undefined;
	/** The target that the message about a frozen session named. */
	private frozenToldFor: string | undefined;
	/** The restart left a message with no reply, and no run has started since. */
	private owed = false;
	/** The in-place check for one target: it walks the disk, so once per target. */
	private onDisk: { readonly target: string; readonly files: readonly string[] } | undefined;

	constructor(host: SessionHost) {
		this.host = host;
		this.lastActivityAt = host.now();
		const state = safeState(host.paths);
		const known = [state?.current, state?.previous].flatMap((set) => (set ? Object.values(set.packages) : []));
		const entries = loadedEntries({ storeRoot: host.paths.root, snapshot: storeEntries(host), loadedPaths: host.loadedPaths(), known });
		this.own = { piVersion: host.piVersion, piDir: host.piDir, entries };
	}

	private config(): AutoUpdateConfig {
		return readConfig(this.host.agentDir);
	}

	/** Leases exist only once the store does: a user who never enabled auto-update gets no files. */
	private storeInUse(): boolean {
		return existsSync(this.host.paths.state);
	}

	writeLease(): void {
		if (!this.storeInUse()) return;
		const start = processStart(process.pid);
		if (start === undefined) return;
		const extras = realOr(this.host.extrasDir);
		for (const entry of [...this.own.entries, ...(isInside(extras, this.host.paths.root) ? [extras] : [])]) this.host.history.add(entry);
		const releases = [...this.host.history];
		writeLease(this.host.paths, { pid: process.pid, start, piVersion: this.host.piVersion, piDir: this.host.piDir, releases, extrasDir: extras, mode: this.host.mode, sessionFile: this.host.sessionFile(), updatedAt: this.host.now() });
	}

	removeLease(): void {
		const start = processStart(process.pid);
		if (start !== undefined) removeLease(this.host.paths, { pid: process.pid, start });
	}

	private restartRequestPath(): string | undefined {
		return isSafeRestartToken(this.host.restartToken) ? join(this.host.paths.restart, this.host.restartToken) : undefined;
	}

	/** Session start: the "Updated" line after an adoption, then the timers (TUI and RPC only). */
	start(reason: string): void {
		const pendingStuck = this.restartRequestPath();
		// A stuck reload already asked Pi to quit for a launcher restart: do not adopt or arm timers in the dying reload.
		if (reason === "reload" && pendingStuck !== undefined && stuckRestarts().has(pendingStuck)) {
			this.phase = { kind: "restarting_stuck" };
			return;
		}
		this.writeLease();
		// Before the "done" entry, which ends the restart. A run that goes on already has the message in its context.
		this.owed = reason === "startup" && this.host.restarted !== undefined && this.host.signals().agentIdle && turnOwed(this.host.branch(), UPDATE_ENTRY, this.host.startedAt);
		if (this.owed) this.payOwedTurn();
		this.reportAdoption();
		if (this.host.mode !== "tui" && this.host.mode !== "rpc") return;
		if (!this.config().enabled) return;
		this.stops.push(this.host.setTimer(() => this.poll(), POLL_MS));
		this.scheduleCycle();
		if (reason === "startup") this.maybeSpawn();
		this.poll();
	}

	stop(reason: string): void {
		this.phase = { kind: "stopped" };
		for (const stop of this.stops.splice(0)) stop();
		if (reason === "quit") {
			const pendingStuck = this.restartRequestPath();
			if (pendingStuck !== undefined) stuckRestarts().delete(pendingStuck);
			this.removeLease();
			this.host.history.clear();
		}
		this.status(undefined);
	}

	activity(): void {
		this.lastActivityAt = this.host.now();
	}

	/** A run started: it reads all that is in the session, so nothing is owed. */
	runStarted(): void {
		this.owed = false;
	}

	private payOwedTurn(): void {
		this.stops.push(this.host.setOnce(() => {
			if (!this.owed) return;
			if (!this.host.signals().agentIdle) return this.payOwedTurn();
			this.owed = false;
			this.host.startOwedTurn();
		}, OWED_TURN_MS));
	}

	private status(text: string | undefined): void {
		if (text === this.lastStatus) return;
		this.lastStatus = text;
		this.host.setStatus(text);
	}

	private scheduleCycle(): void {
		const interval = this.config().intervalMinutes * 60_000;
		const delay = interval * (1 - JITTER + 2 * JITTER * this.host.random());
		this.stops.push(this.host.setTimer(() => {
			this.maybeSpawn();
		}, delay));
	}

	/** Starts a detached cycle when the last check is older than the interval and no cycle runs. */
	maybeSpawn(): void {
		const config = this.config();
		const state = safeState(this.host.paths);
		if (!config.enabled || config.paused || !state?.current) return;
		if (state.lastCheck !== undefined && this.host.now() - state.lastCheck < config.intervalMinutes * 60_000) return;
		if (isLockHeld(this.host.paths.lock, { staleMs: LOCK_STALE_MS })) return;
		this.host.spawnCycle(false);
	}

	/** Reloads or restarts this session made for `target`, counted back from the end of the branch. */
	private attempts(target: string): number {
		// A new session has no file and no entries yet; then only the launcher's count shows a loop.
		const launcher = this.host.restarted?.target === target ? this.host.restarted.count : 0;
		return Math.max(launcher, this.branchAttempts(target));
	}

	private branchAttempts(target: string): number {
		let count = 0;
		for (const entry of [...this.host.branch()].reverse()) {
			if (entry.type !== "custom" || entry.customType !== UPDATE_ENTRY) continue;
			const data = entry.data as UpdateEntryData | undefined;
			if (data?.phase !== "start" || data.target !== target) break;
			count++;
		}
		return count;
	}

	private ready(state: UpdateState): boolean {
		const set = state.current;
		if (!set) return false;
		try {
			return piCurrentMatches(this.host.paths, set) && settingsMatch(readSettingsPackages(settingsFile(this.host.agentDir)), set, this.host.paths.root);
		} catch {
			return false;
		}
	}

	/** The launcher started this process, and the request file can name the session and the options line by line. */
	private canRestart(): boolean {
		const file = this.host.sessionFile();
		return isSafeRestartToken(this.host.restartToken) && this.host.launchedByLauncher && file !== undefined && !/[\r\n]/.test(file) && replayArgs(this.host.argv).ok;
	}

	decision(state = safeState(this.host.paths)): Decision {
		if (!state?.current) return { kind: "none" };
		const target = fingerprint(state.current);
		const input = {
			own: this.own, state, storeRoot: this.host.paths.root, adopt: this.config().adopt, mode: this.host.mode,
			canRestart: this.canRestart(),
			ready: this.ready(state), attempts: this.attempts(target),
		};
		const plain = decide(input);
		if (plain.kind !== "reload" && !(plain.kind === "notice" && plain.by === "reload")) return plain;
		return decide({ ...input, changedOnDisk: this.changedOnDisk(target) });
	}

	/** What the user must do to get the update now. A session that Pi can't restart on its own waits for a reload, also when that would mix old and new modules. */
	private byHand(decision: Exclude<Decision, { kind: "none" | "wait" }>): "reload" | "restart" {
		if (decision.kind === "notice") return decision.by;
		return decision.kind === "restart" || this.changedOnDisk(decision.target).length > 0 ? "restart" : "reload";
	}

	private changedOnDisk(target: string): readonly string[] {
		if (this.onDisk?.target === target) return this.onDisk.files;
		let files: readonly string[];
		try {
			files = this.host.changedOnDisk();
		} catch (error) {
			// The reload guard still covers the reload.
			this.host.log(`could not check loaded packages for changes on disk: ${error instanceof Error ? error.message : String(error)}`);
			files = [];
		}
		this.onDisk = { target, files };
		if (files.length > 0) this.host.log(`loaded packages changed on disk since this process started (a reload would mix old and new modules): ${files.join(", ")}`);
		return files;
	}

	private idle(kind: "reload" | "restart"): boolean {
		return idleFor(kind, { ...this.host.signals(), now: this.host.now(), lastActivityAt: this.lastActivityAt });
	}

	/** Pi's main thread stood still for `ms` (extensions/loop-stall.ts). */
	stalled(ms: number): void {
		const at = this.host.now();
		this.stalls = [...this.stalls.filter((stall) => stall.at > at - FROZEN_WINDOW_MS), { at, ms }];
		const sum = this.stalls.reduce((total, stall) => total + stall.ms, 0);
		if (sum >= FROZEN_MS) this.frozen = { at, ms: sum };
	}

	/**
	 * A long wait for idle, or `adopt: notice`, can leave a slow session on another version for days: say it once, in the chat.
	 * True when it spoke: it looked at the files on disk again, so the decision can be another one now.
	 */
	private tellWhenFrozen(by: "reload" | "restart", set: UpdateSet, state: UpdateState): boolean {
		const target = fingerprint(set);
		// Only the terminal UI has /reload.
		if (!this.frozen || this.host.mode !== "tui" || this.frozenToldFor === target || this.host.now() - this.frozen.at > FROZEN_WINDOW_MS) return false;
		const change = changeText(this.own, state, set, this.host.paths.root);
		if (change === ONLY_REMOVALS) return false;
		const seconds = Math.round(this.frozen.ms / 1000);
		this.frozenToldFor = target;
		this.frozen = undefined;
		this.stalls = [];
		let restart = by === "restart";
		if (!restart) {
			// Files can have changed since the last check, and /reload would then mix old and new modules.
			this.onDisk = undefined;
			restart = this.changedOnDisk(target).length > 0;
		}
		const how = !restart ? "Use /reload to get it." : this.host.sessionFile() ? "Quit Pi and open this session again to get it." : "Restart Pi to get it when you are done here: this session is not saved.";
		this.host.notify(`This session froze for ${seconds} s within ${FROZEN_WINDOW_MS / 60_000} minutes. Another version is installed: ${change}. ${how}`, "warning");
		return true;
	}

	/** Every 15 s: the status line, and a move to the current set when the session is idle. */
	poll(): void {
		if (this.phase.kind !== "active") return;
		const state = safeState(this.host.paths);
		const first = this.decision(state);
		const told = state?.current && first.kind !== "none" && first.kind !== "wait"
			&& this.tellWhenFrozen(this.byHand(first), state.current, state);
		const decision = told ? this.decision(state) : first;
		const activity = state?.activity && this.host.now() - state.activity.since < ACTIVITY_MAX_AGE_MS ? `updating: ${state.activity.text}` : undefined;
		if (state?.launcherProblem && !this.launcherNoticeShown) {
			this.launcherNoticeShown = true;
			this.host.notify(state.launcherProblem.message, "warning");
		}
		const warning = state?.launcherProblem ? LAUNCHER_WARNING : undefined;
		const moves = decision.kind === "reload" || decision.kind === "restart";
		if (!moves) this.waiting = undefined;
		else if (this.waiting?.target !== decision.target) this.waiting = { target: decision.target, since: this.host.now() };
		const long = moves && this.host.now() - this.waiting!.since >= LONG_WAIT_MS ? longWaitText(this.byHand(decision), this.host.signals().hold) : undefined;
		this.status(activity ?? warning ?? (decision.kind === "notice" ? decision.text : long));
		if (!moves) return;
		if (!this.idle(decision.kind)) return;
		this.host.dispatchApply();
	}

	/** The apply command: checks again, then reloads or restarts. Runs as a command, where `reload` is safe. */
	async apply(actions: { readonly reload: () => Promise<void>; readonly shutdown: () => void }): Promise<void> {
		if (this.phase.kind !== "active") return;
		const state = safeState(this.host.paths);
		// A package can change on disk while the move waits for idle: check again before acting.
		this.onDisk = undefined;
		const decision = this.decision(state);
		if ((decision.kind !== "reload" && decision.kind !== "restart") || !this.idle(decision.kind) || !state?.current) return;
		const after = `Updated ${decision.change}`;
		if (decision.kind === "reload") {
			this.phase = { kind: "applying", mode: "reload" };
			try {
				this.announce({ phase: "start", target: decision.target, text: decision.text, after, from: this.host.extrasVersion });
				await this.watchedReload(actions, decision.target, after);
			} finally {
				if (this.phase.kind === "applying") this.phase = { kind: "active" };
			}
			return;
		}
		// Stage and validate the restart request before appending phase:"start" so a refused restart burns no attempt.
		const request = this.requestRestart(decision.target, after);
		if (request === undefined) return;
		this.phase = { kind: "applying", mode: "restart" };
		try {
			this.announce({ phase: "start", target: decision.target, text: decision.text, after, from: this.host.extrasVersion });
			actions.shutdown();
		} catch (error) {
			undoRestart(request);
			if (this.phase.kind === "applying") this.phase = { kind: "active" };
			throw error;
		}
	}

	/**
	 * Writes the launcher's restart request and the restart intent; returns the
	 * request file, or undefined when this session cannot restart.
	 */
	private requestRestart(target: string, after: string): string | undefined {
		const file = this.host.sessionFile();
		const replay = replayArgs(this.host.argv);
		if (!file || !isSafeRestartToken(this.host.restartToken) || !replay.ok || !this.canRestart()) return undefined;
		if (lstatSync(this.host.paths.restart, { throwIfNoEntry: false })?.isSymbolicLink()) {
			throw new Error(`refusing to write restart request through symlink: ${this.host.paths.restart}`);
		}
		mkdirSync(this.host.paths.restart, { recursive: true, mode: 0o700 });
		if (lstatSync(this.host.paths.restart).isSymbolicLink()) {
			throw new Error(`refusing to write restart request through symlink: ${this.host.paths.restart}`);
		}
		const request = join(this.host.paths.restart, this.host.restartToken);
		if (lstatSync(request, { throwIfNoEntry: false })?.isSymbolicLink()) {
			throw new Error(`refusing to overwrite symlinked restart request: ${request}`);
		}
		// Line 1: the session to resume. Line 2: what the restarted Pi says when the session has no file yet.
		// Line 3: the target, for the launcher's count. Then one launch option per line (none holds a line break).
		const lines = [file, after.replace(/[\r\n]+/g, " "), target.replace(/[\r\n]+/g, " ")];
		// The launcher restarts on any request file it finds, so a request appears whole or not at all.
		const temp = `${request}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
		try {
			writeFileSync(temp, [...lines, ...replay.args].map((line) => `${line}\n`).join(""), { mode: 0o600, flag: "wx" });
			renameSync(temp, request);
		} catch (error) {
			rmSync(temp, { force: true });
			throw error;
		}
		// Pi reports this shutdown as a plain quit; the intent tells shell-jobs to hand its jobs to the next Pi.
		markRestart(file);
		return request;
	}

	/**
	 * A reload with a watchdog. The timers belong to this call, not to `stops`:
	 * the old module's session_shutdown runs `stop` during the reload, and a
	 * stuck reload is exactly when the watchdog must still run.
	 */
	private async watchedReload(actions: { readonly reload: () => Promise<void>; readonly shutdown: () => void }, target: string, after: string): Promise<void> {
		let stuckRequest: string | undefined;
		let stopExit: (() => void) | undefined;
		const stopWatch = this.host.setOnce(() => {
			stuckRequest = this.reloadStuck(actions, target, after);
			if (stuckRequest !== undefined) {
				const request = stuckRequest;
				this.phase = { kind: "restarting_stuck" };
				stopExit = this.host.setOnce(() => {
					stuckRestarts().delete(request);
					this.host.log(`Pi did not quit ${SHUTDOWN_STUCK_MS / 1000} s after the stuck reload to ${target}: exit for the launcher's restart`);
					this.host.exit(0);
				}, SHUTDOWN_STUCK_MS);
			}
		}, RELOAD_STUCK_MS);
		this.host.armReloadGuard();
		try {
			await actions.reload();
		} finally {
			// The window runs on from the end of the reload: an extension's async start fails after it.
			this.host.armReloadGuard();
			stopWatch();
			// After a shutdown() that worked, Pi has stopped its TUI and quits whatever the reload does now.
			// The exit timer stays: if that quit hangs, the process would live on with no screen, and the
			// launcher, with the restart request on disk, waits for it to end.
			if (stuckRequest === undefined) stopExit?.();
		}
	}

	/** The watchdog fired: restart through the launcher when possible, else tell the user. Returns the request path when Pi was asked to quit. */
	private reloadStuck(actions: { readonly shutdown: () => void }, target: string, after: string): string | undefined {
		this.host.log(`reload to ${target} did not finish in ${RELOAD_STUCK_MS / 1000} s: an extension's session_shutdown handler does not end`);
		let request: string | undefined;
		try {
			request = this.host.mode === "tui" ? this.requestRestart(target, after) : undefined;
		} catch (error) {
			clearRestart();
			this.host.log(`could not write the restart request: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (request === undefined) {
			this.warn(STUCK_QUIT);
			return undefined;
		}
		this.warn(STUCK_RESTART);
		// Record before shutdown() so synchronous stop("quit") inside shutdown() cleans it up in order.
		stuckRestarts().add(request);
		try {
			actions.shutdown();
			this.host.log("asked Pi to quit; the launcher restarts the session");
			return request;
		} catch (error) {
			// A stale context: the old extensions were already let go, so the hang is later in the reload.
			undoRestart(request);
			this.host.log(`could not ask Pi to quit: ${error instanceof Error ? error.message : String(error)}`);
			this.warn(STUCK_QUIT);
			return undefined;
		}
	}

	/** A notice from a timer: a context that went stale must not stop the steps after it. */
	private warn(text: string): void {
		try {
			this.host.notify(text, "warning");
		} catch {
			// The log has the line.
		}
	}

	private announce(data: UpdateEntryData): void {
		this.host.appendEntry(data);
		// The terminal draws the entry; an RPC client gets a notice.
		if (this.host.mode !== "tui") this.host.notify(data.text, "info");
	}

	/** After a reload or restart: say that the update happened, once. */
	private reportAdoption(): void {
		const state = safeState(this.host.paths);
		if (!state?.current || piDiffers(this.own, state.current) || packagesDiffer(this.own, state.current)) return;
		const target = fingerprint(state.current);
		const last = [...this.host.branch()].reverse().find((entry) => entry.type === "custom" && entry.customType === UPDATE_ENTRY);
		const data = last?.data as UpdateEntryData | undefined;
		if (data?.phase === "start" && data.target === target) {
			const from = data.from ?? OLD_FROM.exec(data.text)?.[1];
			const to = this.host.extrasVersion;
			this.announce({ phase: "done", target, text: data.after ?? "Updated.", ...(from && from !== to ? { extras: { from, to } } : {}) });
		}
		else if (data === undefined && this.host.updateNote) this.announce({ phase: "done", target, text: this.host.updateNote });
	}
}
