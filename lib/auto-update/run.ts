/**
 * External commands for the updater: argument arrays only (no shell), no
 * stdin, a time limit, and git set to never ask for a password. Output stays
 * in memory; only `firstLine` (sanitized) may reach a log or the state file,
 * because raw output can hold credential URLs.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { redactSecrets } from "../secret-redact.ts";

export interface RunOptions {
	readonly cwd?: string;
	readonly timeoutMs: number;
	readonly env?: Readonly<Record<string, string | undefined>>;
	/** Stops the command and all that it started. */
	readonly signal?: AbortSignal;
}

export interface RunResult {
	readonly code: number | null;
	readonly stdout: string;
	readonly stderr: string;
	readonly timedOut: boolean;
	readonly error?: string;
}

export type Runner = (command: string, args: readonly string[], options: RunOptions) => Promise<RunResult>;

/** Enough for `npm view`, `git ls-remote` of a big repository, and an install's error text. */
const OUTPUT_MAX = 4 * 1024 * 1024;
const LINE_MAX = 200;
const KILL_GRACE_MS = 2_000;

/** Set for every command: never ask on a terminal, never wait on a host key or a password. */
export const QUIET_ENV: Readonly<Record<string, string>> = {
	GIT_TERMINAL_PROMPT: "0",
	GIT_SSH_COMMAND: "ssh -o BatchMode=yes -o ConnectTimeout=10",
	npm_config_audit: "false",
	npm_config_fund: "false",
	npm_config_update_notifier: "false",
};

export function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
	if (pid === undefined) return;
	try {
		// The command runs in its own group, so npm's and git's children stop with it.
		process.kill(-pid, signal);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
	}
}

/** Commands that run now, by pid; `group` when the command leads its own process group. */
const running = new Map<number, { readonly group: boolean }>();

/** Registers a child so `killRunning` can stop it; it leaves the list when it closes. */
export function trackChild(child: ChildProcess, group: boolean): void {
	if (child.pid === undefined) return;
	const pid = child.pid;
	running.set(pid, { group });
	child.once("close", () => running.delete(pid));
}

/** Stops every tracked command with SIGKILL: for the hard cycle limit, just before the process ends. */
export function killRunning(): void {
	for (const [pid, { group }] of running) {
		try {
			process.kill(group ? -pid : pid, "SIGKILL");
		} catch {
			// Gone already.
		}
	}
}

export const runCommand: Runner = (command, args, options) =>
	new Promise((resolveResult) => {
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		const child = spawn(command, [...args], {
			cwd: options.cwd,
			env: { ...process.env, ...options.env, ...QUIET_ENV },
			stdio: ["ignore", "pipe", "pipe"],
			detached: process.platform !== "win32",
		});
		trackChild(child, process.platform !== "win32");
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		const stop = (): void => {
			killGroup(child.pid, "SIGTERM");
			if (!killTimer) {
				killTimer = setTimeout(() => killGroup(child.pid, "SIGKILL"), KILL_GRACE_MS);
				killTimer.unref();
			}
		};
		const timer = setTimeout(() => {
			timedOut = true;
			stop();
		}, options.timeoutMs);
		const settle = (): void => {
			clearTimeout(timer);
			clearTimeout(killTimer);
			options.signal?.removeEventListener("abort", stop);
		};
		if (options.signal?.aborted) stop();
		else options.signal?.addEventListener("abort", stop, { once: true });
		child.stdout.on("data", (chunk: Buffer) => {
			if (stdout.length < OUTPUT_MAX) stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk: Buffer) => {
			if (stderr.length < OUTPUT_MAX) stderr += chunk.toString("utf8");
		});
		child.on("error", (error) => {
			settle();
			resolveResult({ code: null, stdout, stderr, timedOut, error: `${(error as NodeJS.ErrnoException).code ?? "error"}: ${sanitize(error.message)}` });
		});
		child.on("close", (code, signal) => {
			settle();
			resolveResult({ code: code ?? (signal ? 128 : 1), stdout, stderr, timedOut });
		});
	});

/**
 * `runner` with `folder` as the working folder of each command that names
 * none. The cycle runs npm and git in the store root, so that the .npmrc or
 * the Git config of the project where a session started has no effect.
 */
export function inFolder(runner: Runner, folder: string): Runner {
	return (command, args, options) => runner(command, args, { ...options, cwd: options.cwd ?? folder });
}

/** Removes credentials from text that may reach a log or the state file. */
export function sanitize(text: string): string {
	return redactSecrets(text).text;
}

/** One sanitized line of a command's output: the first that names an error, else the last. */
export function firstLine(text: string): string {
	const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
	const line = lines.find((candidate) => /\b(error|fatal|failed|ERR!)/i.test(candidate)) ?? lines.at(-1) ?? "";
	return sanitize(line).slice(0, LINE_MAX);
}

/** "exit 1: npm error code E404", for the log and `lastError`. */
export function describeFailure(result: RunResult): string {
	if (result.timedOut) return "timed out";
	if (result.error) return result.error.slice(0, LINE_MAX);
	return `exit ${result.code}: ${firstLine(result.stderr) || firstLine(result.stdout)}`;
}
