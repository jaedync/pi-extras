/**
 * External commands for the updater: argument arrays only (no shell), no
 * stdin, a time limit, and git set to never ask for a password. Output stays
 * in memory; only `firstLine` (sanitized) may reach a log or the state file,
 * because raw output can hold credential URLs.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactSecrets } from "../secret-redact.ts";

export interface RunOptions {
	readonly cwd?: string;
	readonly timeoutMs: number;
	readonly env?: Readonly<Record<string, string | undefined>>;
	/** When true, runs with `env` alone (plus `QUIET_ENV`) instead of merging `process.env`. */
	readonly isolateEnv?: boolean;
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

/** Disables hooks, fsmonitor, ext:: helpers, and submodule recursion on untrusted remotes or clones. */
export const SAFE_GIT_FLAGS = [
	"-c", "core.hooksPath=/dev/null",
	"-c", "core.fsmonitor=false",
	"-c", "protocol.ext.allow=never",
	"-c", "submodule.recurse=false",
] as const;

const SAFE_ENV_KEYS = new Set([
	"PATH",
	"LANG",
	"TERM",
	"TZ",
	"TMPDIR",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"NO_PROXY",
	"http_proxy",
	"https_proxy",
	"no_proxy",
	"ALL_PROXY",
	"all_proxy",
	// Test harness fixtures for tests/fixtures/fake-npm.mjs (never set in production).
	"FAKE_NPM_LOG",
	"FAKE_NPM_REGISTRY",
	"FAKE_NPM_MIN_AGE_DAYS",
	"FAKE_NPM_SHAPE",
	"FAKE_NPM_DELAY_MS",
	"FAKE_PI_CLI",
]);

const SAFE_GIT_INSTEAD_OF_KEY = /^url\.file:\/\/[^@\s]+\.insteadOf$/i;
const SAFE_GIT_INSTEAD_OF_VALUE = /^https?:\/\/[^@\s]+$/i;
const SAFE_MIN_RELEASE_AGE = /^\d+(?:\.\d+)?$/;
const EXPECTED_KILL_ERRORS = new Set(["ESRCH", "EPERM", "EINVAL"]);

function errnoCode(error: unknown): string | undefined {
	return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

export interface SanitizedEnvOptions {
	/** Resolved npm min-release-age in days (from ~/.npmrc or env), forwarded into isolated package installs. */
	readonly npmMinReleaseAgeDays?: number;
}

/**
 * Minimal environment for untrusted package fetches and installs: copies only
 * allowlisted system/proxy keys and points HOME, npm cache, and git config at
 * a private scratch folder so ambient secrets and user config hooks never leak.
 */
export function sanitizedInstallEnv(
	scratchHome: string,
	baseEnv: NodeJS.ProcessEnv = process.env,
	options: SanitizedEnvOptions = {},
): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(baseEnv)) {
		if (typeof value !== "string") continue;
		if (SAFE_ENV_KEYS.has(key) || key.startsWith("LC_")) env[key] = value;
	}
	if (options.npmMinReleaseAgeDays !== undefined) {
		if (Number.isFinite(options.npmMinReleaseAgeDays) && options.npmMinReleaseAgeDays > 0) {
			env.npm_config_min_release_age = String(options.npmMinReleaseAgeDays);
		}
	} else {
		const minAge = baseEnv.npm_config_min_release_age;
		if (typeof minAge === "string" && SAFE_MIN_RELEASE_AGE.test(minAge)) env.npm_config_min_release_age = minAge;
	}
	// Preserve only local file:// insteadOf and protocol.file.allow used by offline git test fixtures.
	const rawCount = Number.parseInt(baseEnv.GIT_CONFIG_COUNT ?? "", 10);
	if (Number.isSafeInteger(rawCount) && rawCount > 0 && rawCount <= 16) {
		let kept = 0;
		for (let i = 0; i < rawCount; i++) {
			const key = baseEnv[`GIT_CONFIG_KEY_${i}`];
			const value = baseEnv[`GIT_CONFIG_VALUE_${i}`];
			if (typeof key !== "string" || typeof value !== "string") continue;
			const isFileAllow = key === "protocol.file.allow" && (value === "always" || value === "user");
			const isLocalInsteadOf = SAFE_GIT_INSTEAD_OF_KEY.test(key) && SAFE_GIT_INSTEAD_OF_VALUE.test(value);
			if (!isFileAllow && !isLocalInsteadOf) continue;
			env[`GIT_CONFIG_KEY_${kept}`] = key;
			env[`GIT_CONFIG_VALUE_${kept}`] = value;
			kept++;
		}
		if (kept > 0) env.GIT_CONFIG_COUNT = String(kept);
	}
	env.HOME = scratchHome;
	env.XDG_CONFIG_HOME = join(scratchHome, ".config");
	env.XDG_CACHE_HOME = join(scratchHome, ".cache");
	env.npm_config_cache = join(scratchHome, "npm-cache");
	env.npm_config_logs_dir = join(scratchHome, "npm-logs");
	env.npm_config_userconfig = join(scratchHome, ".npmrc");
	env.npm_config_globalconfig = "/dev/null";
	env.npm_config_git = "git";
	env.npm_config_allow_git = "none";
	env.npm_config_global = "false";
	env.GIT_CONFIG_NOSYSTEM = "1";
	env.GIT_CONFIG_GLOBAL = "/dev/null";
	return env;
}

/** Runs `work` with a private 0700 temp folder as HOME, removed once `work` settles. */
export async function withScratchHome<T>(work: (scratchHome: string) => Promise<T>): Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), "pi-extras-fetch-"));
	chmodSync(dir, 0o700);
	try {
		return await work(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

export function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
	if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) return;
	try {
		// The command runs in its own group, so npm's and git's children stop with it.
		process.kill(-pid, signal);
	} catch (error) {
		const code = errnoCode(error);
		if (code !== undefined && EXPECTED_KILL_ERRORS.has(code)) return;
		throw error;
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
			env: options.isolateEnv ? { ...options.env, ...QUIET_ENV } : { ...process.env, ...options.env, ...QUIET_ENV },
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
			resolveResult({ code: null, stdout, stderr, timedOut, error: `${errnoCode(error) ?? "error"}: ${sanitize(error.message)}` });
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
