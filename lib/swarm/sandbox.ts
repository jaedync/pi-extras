/**
 * Runs a swarm script outside Pi: a child Node process holds a vm context
 * with only the swarm API (worker-source.ts). The process runs under Node's
 * permission model with no grant, so even code that escaped the context can't
 * read or write files, start processes or workers, load addons or open the
 * network, and it compiles no code from strings. A script that loops forever
 * or runs out of memory costs that process, never Pi, and a stop kills it.
 * Only lines of text cross between the two.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { MAX_CALL_JSON, MAX_IN_FLIGHT, MAX_LIST, MAX_LIVE_JSON, MAX_LOGS, MAX_PHASES, MAX_RESULT_JSON, MAX_VOTERS, SCRIPT_PROCESS_SOURCE } from "./worker-source.ts";

export { MAX_CALL_JSON, MAX_IN_FLIGHT, MAX_LIST, MAX_RESULT_JSON };

/** What the script asks the host for. */
export interface ScriptHost {
	/** One agent() call; resolves to the JSON-safe result, or rejects for a call the runtime refuses. `site` is its seq as the script's process sent it (M3): data to check. */
	agent(request: { prompt: string; options: Record<string, unknown>; site?: unknown }): Promise<unknown>;
	vote(request: { n: number; prompt: string; options: Record<string, unknown>; site?: unknown }): Promise<unknown>;
	phase(title: string): void;
	log(text: string): void;
}

export type ScriptOutcome = { ok: true; value: unknown } | { ok: false; error: string };

export interface ScriptRun {
	readonly done: Promise<ScriptOutcome>;
	/** The script's process. */
	readonly pid: number | undefined;
	/** Gives the script a post of one of its boards (board.ts), for its posts(); `at` is its place there. */
	post(post: { board: string; at: number; from: string; to: string | null; text: string }): void;
	/** Ends the process now; `done` resolves with `why` as the error, unless the script already ended. */
	stop(why: string): Promise<void>;
}

export interface ScriptOptions {
	/** The process's heap limit. */
	readonly memoryMb?: number;
	/** The process's code in place of SCRIPT_PROCESS_SOURCE: tests use it to send lines that escaped code could write. */
	readonly source?: string;
}

export const DEFAULT_MEMORY_MB = 256;
/** The longest line Pi reads from the script's process before it stops it. */
const MAX_LINE = Math.max(MAX_CALL_JSON, MAX_RESULT_JSON) + 64;
/** Tasks (processes and threads) in the script's cgroup: Node runs about a dozen threads, and escaped code can start no process. */
export const SCRIPT_TASKS_MAX = 64;
/** The cgroup's memory limit: twice the heap, so V8's own out-of-memory error comes first, and memory outside the heap (buffers that escaped code makes) meets this one. */
export const cgroupMemoryMb = (memoryMb: number): number => memoryMb * 2;

/**
 * Programs that wrap the script's process, where the host has them: `unshare`
 * only where it can make namespaces, `systemdRun` only where the user's
 * systemd puts a process in a cgroup scope with a memory limit it enforces.
 */
export interface HostPrograms {
	readonly setpriv?: string;
	readonly sh?: string;
	readonly env?: string;
	readonly unshare?: string;
	readonly systemdRun?: string;
	/** The folder of the user's bus, the one setting systemd-run needs; `env -i` clears it before the script's process starts. */
	readonly runtimeDir?: string;
}
const found = (paths: readonly string[]): string | undefined => paths.find((path) => existsSync(path));
const NAMESPACES = ["--user", "--net", "--pid", "--fork", "--kill-child"];
/** The longest each one-time host probe may take on Pi's main thread; a probe that takes longer counts as a missing part. */
const PROBE_MS = 5_000;
let hostPrograms: HostPrograms | undefined;

/** The systemd-run arguments that put the command after them in a new cgroup scope of the user's systemd, with limits. */
export function scopeArgs(memoryMb: number, tasks = SCRIPT_TASKS_MAX): string[] {
	return ["--user", "--scope", "--quiet", "--collect", "-p", `MemoryMax=${memoryMb}M`, "-p", "MemorySwapMax=0", "-p", `TasksMax=${tasks}`, "--"];
}

/** The user's bus folder: `XDG_RUNTIME_DIR`, else `/run/user/<uid>` when it holds the bus. */
function runtimeDir(): string | undefined {
	const named = process.env.XDG_RUNTIME_DIR;
	if (named && existsSync(join(named, "bus"))) return named;
	const uid = process.getuid?.();
	const guess = uid === undefined ? undefined : `/run/user/${uid}`;
	return guess && existsSync(join(guess, "bus")) ? guess : undefined;
}

/** Whether systemd-run makes a scope here whose memory limit the kernel enforces: the memory controller must be delegated to the user. */
function cgroupWorks(systemdRun: string, sh: string, dir: string): boolean {
	const probe = 'test "$(cat "/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)/memory.max")" = 67108864';
	return spawnSync(systemdRun, [...scopeArgs(64, 16), sh, "-c", probe], { env: { XDG_RUNTIME_DIR: dir }, stdio: "ignore", timeout: PROBE_MS }).status === 0;
}

/** The wrappers this host has, checked once: unprivileged user namespaces can be off (for example by an AppArmor rule), and a host may have no user systemd. */
export function scriptIsolation(platform: string = process.platform): HostPrograms {
	if (hostPrograms) return hostPrograms;
	const linux = platform === "linux";
	const unshare = linux ? found(["/usr/bin/unshare", "/bin/unshare"]) : undefined;
	// A bound wait (review M2 round 1, L6): unshare's --kill-child ends the node it forked when the timeout kills unshare, and stdio holds no pipe.
	const works = unshare !== undefined && spawnSync(unshare, [...NAMESPACES, "--", process.execPath, "-e", "0"], { env: {}, stdio: "ignore", timeout: PROBE_MS }).status === 0;
	const sh = found(["/bin/sh"]);
	const systemdRun = linux ? found(["/usr/bin/systemd-run", "/bin/systemd-run"]) : undefined;
	const dir = systemdRun && sh ? runtimeDir() : undefined;
	const cgroup = systemdRun !== undefined && sh !== undefined && dir !== undefined && cgroupWorks(systemdRun, sh, dir);
	hostPrograms = {
		setpriv: found(["/usr/bin/setpriv", "/bin/setpriv"]), sh, env: found(["/usr/bin/env", "/bin/env"]),
		...(works ? { unshare } : {}), ...(cgroup ? { systemdRun, runtimeDir: dir } : {}),
	};
	return hostPrograms;
}

/** The command for the script's process, and the environment its first program gets. */
export interface ScriptCommand { readonly command: string; readonly args: string[]; readonly env: Record<string, string> }

/**
 * The command for the script's process: Node's permission model with no grant
 * (Node 25.3 and later also refuse the network), no code from strings, and a
 * heap limit. On Linux, new user, network and process namespaces leave it no
 * network and no other process to signal, setpriv makes it die with Pi, also
 * when Pi is killed while the script loops, and a cgroup scope of the user's
 * systemd caps its memory (buffers outside the heap too) and its tasks.
 * `env -i` gives it no environment. A core limit of 0 keeps a script that
 * ran out of memory from writing a core file, which took 11 s.
 */
export function scriptProcessCommand(memoryMb: number, source: string, platform: string = process.platform, programs: HostPrograms = scriptIsolation(platform)): ScriptCommand {
	let argv = [process.execPath, "--permission", "--disallow-code-generation-from-strings", `--max-old-space-size=${memoryMb}`, "-e", source];
	const linux = platform === "linux";
	if (linux && programs.unshare) argv = [programs.unshare, ...NAMESPACES, "--", ...argv];
	if (platform !== "win32" && programs.env) argv = [programs.env, "-i", ...argv];
	const scope = linux && programs.systemdRun !== undefined && programs.runtimeDir !== undefined ? { run: programs.systemdRun, dir: programs.runtimeDir } : undefined;
	if (scope) argv = [scope.run, ...scopeArgs(cgroupMemoryMb(memoryMb)), ...argv];
	if (linux && programs.setpriv) argv = [programs.setpriv, "--pdeathsig", "SIGKILL", "--", ...argv];
	if (platform !== "win32" && programs.sh) argv = [programs.sh, "-c", "ulimit -c 0 && exec \"$@\"", "swarm-script", ...argv];
	return { command: argv[0] ?? process.execPath, args: argv.slice(1), env: scope ? { XDG_RUNTIME_DIR: scope.dir } : {} };
}

/** The script's process gets the file system root as its folder, so it learns no path of Pi's; `env -i` clears the one setting systemd-run needs. */
export const SCRIPT_PROCESS_OPTIONS = { cwd: process.platform === "win32" ? undefined : "/", windowsHide: true } as const;

/** Live script processes, killed when Pi exits. */
const live = new Set<ChildProcess>();
let exitHook = false;
function track(child: ChildProcess): void {
	live.add(child);
	child.once("close", () => live.delete(child));
	if (exitHook) return;
	exitHook = true;
	process.once("exit", () => { for (const each of live) each.kill("SIGKILL"); });
}

interface FromScript { kind: string; id: number; json?: string }

/** Values nested deeper than this are refused: a deep value breaks Pi's JSON printing (review round 2, H-A). */
export const MAX_DEPTH = 256;
/** The most each kind of message may hold, as JSON, before Pi's main thread parses it (review round 3, H1). */
const MESSAGE_JSON: Readonly<Record<string, number>> = { agent: MAX_CALL_JSON, vote: MAX_CALL_JSON, done: MAX_RESULT_JSON, error: 100_000, log: 10_000, phase: 10_000 };

/** How deep brackets nest in `json`, outside strings: one pass. */
export function jsonDepth(json: string): number {
	let depth = 0;
	let deepest = 0;
	let quoted = false;
	for (let index = 0; index < json.length; index++) {
		const char = json[index];
		if (quoted) {
			if (char === "\\") index++;
			else if (char === '"') quoted = false;
		} else if (char === '"') quoted = true;
		else if (char === "[" || char === "{") deepest = Math.max(deepest, ++depth);
		else if (char === "]" || char === "}") depth--;
	}
	return deepest;
}

function parsed(json: string | undefined, kind: string): unknown {
	if (json === undefined) return undefined;
	const max = MESSAGE_JSON[kind] ?? 0;
	if (json.length > max) throw new RangeError(`The script sent a ${kind} message larger than ${max} characters as JSON.`);
	if (jsonDepth(json) > MAX_DEPTH) throw new RangeError(`The script sent a value nested deeper than ${MAX_DEPTH} levels.`);
	return JSON.parse(json);
}
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Starts `body` (the script without its meta block) with `args` as its global. */
export function runScript(body: string, args: unknown, host: ScriptHost, options: ScriptOptions = {}): ScriptRun {
	const argsJson = args === undefined ? undefined : JSON.stringify(args);
	const memoryMb = options.memoryMb ?? DEFAULT_MEMORY_MB;
	const { child, limit } = startProcess(memoryMb, options.source ?? SCRIPT_PROCESS_SOURCE);
	let finish: (outcome: ScriptOutcome) => void = () => undefined;
	let ended = false;
	let stderr = "";
	const { terminate, killed } = killer(child);
	const done = new Promise<ScriptOutcome>((resolve) => {
		finish = (outcome) => {
			if (ended) return;
			ended = true;
			resolve(outcome);
			void terminate();
		};
	});
	const write = (line: string) => { if (!ended && child.stdin?.writable) child.stdin.write(`${line}\n`); };
	const counts = newCounts();
	const reply = replier(counts, write);
	// Lines still in the pipe after the end are not parsed: a flood must not keep Pi's main thread busy (review round 3, H1).
	const read = lineReader(MAX_LINE, (line) => {
		if (ended) return;
		const message = splitLine(line);
		const broken = overLimit(counts, message);
		if (broken) finish({ ok: false, error: `The script's process broke the bridge's limits: ${broken}.` });
		else handle(message, host, reply, finish);
	},
		() => finish({ ok: false, error: `The script sent a line longer than ${MAX_LINE} characters.` }));
	child.stdout?.setEncoding("utf8");
	child.stdout?.on("data", (chunk: string) => { if (!ended) read(chunk); });
	child.stderr?.setEncoding("utf8");
	child.stderr?.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4000); });
	child.stdin?.on("error", (error) => finish({ ok: false, error: `The script's process stopped reading: ${error.message}` }));
	child.on("error", (error) => finish({ ok: false, error: `The script's process could not start: ${error.message}` }));
	child.on("close", (code, signal) => finish({ ok: false, error: exitError(code, signal, stderr, killed() ? undefined : limit) }));
	write(JSON.stringify({ body, args: argsJson }));
	return {
		done,
		pid: child.pid,
		// Calls count from 1, so the line of id 0 answers none.
		post: (post) => write(`0 1 ${JSON.stringify(post)}`),
		async stop(why) {
			finish({ ok: false, error: why });
			await terminate();
		},
	};
}

/** Starts the script's process in its sandbox; `limit` is its cgroup's memory limit, when it has a cgroup. */
function startProcess(memoryMb: number, source: string): { child: ChildProcess; limit: number | undefined } {
	const { command, args, env } = scriptProcessCommand(memoryMb, source);
	const child = spawn(command, args, { ...SCRIPT_PROCESS_OPTIONS, env, stdio: ["pipe", "pipe", "pipe"] });
	track(child);
	return { child, limit: env.XDG_RUNTIME_DIR === undefined ? undefined : cgroupMemoryMb(memoryMb) };
}

/** Kills the process once (a second call only waits), and says whether this side killed it. */
function killer(child: ChildProcess): { terminate(): Promise<void>; killed(): boolean } {
	const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
	let killed = false;
	return {
		async terminate() {
			if (!killed && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			killed = true;
			await closed;
		},
		killed: () => killed,
	};
}

/** Answers call `id` with what `call` resolves to; a bad message fails its call, not the run. */
function replier(counts: Counts, write: (line: string) => void): Reply {
	return (message, call) => {
		const { id } = message;
		const size = heldBy(message);
		const ended = () => { counts.live--; counts.liveJson -= size; };
		let promise: Promise<unknown>;
		try { promise = call(); } catch (error) { promise = Promise.reject(error); }
		promise.then(
			(value) => { ended(); write(`${id} 1 ${value === undefined ? "" : JSON.stringify(value)}`); },
			(error: unknown) => { ended(); write(`${id} 0 ${JSON.stringify(errorText(error))}`); },
		);
	};
}

/** Calls `onLine` for each line of a stream; a line longer than `max` calls `onTooLong` instead. */
export function lineReader(max: number, onLine: (line: string) => void, onTooLong: () => void): (chunk: string) => void {
	let parts: string[] = [];
	let size = 0;
	return (chunk) => {
		let from = 0;
		for (let index = chunk.indexOf("\n"); index >= 0; index = chunk.indexOf("\n", from)) {
			parts.push(chunk.slice(from, index));
			const line = parts.join("");
			parts = [];
			size = 0;
			from = index + 1;
			if (line.length > max) return onTooLong();
			onLine(line);
		}
		if (from < chunk.length) {
			parts.push(chunk.slice(from));
			size += chunk.length - from;
			if (size > max) onTooLong();
		}
	};
}

/** What the script sent so far: the prelude keeps it inside these limits, so a line past one came from code that escaped it. */
interface Counts { live: number; liveJson: number; logs: number; phases: number }
const newCounts = (): Counts => ({ live: 0, liveJson: 0, logs: 0, phases: 0 });

/** Characters that Pi holds while the call waits: each voter of a vote has its prompt. */
const heldBy = ({ kind, json }: FromScript): number => (json?.length ?? 0) * (kind === "vote" ? MAX_VOTERS : 1);

/** The kinds of line the prelude writes; any other line came from escaped code. */
const KINDS: ReadonlySet<string> = new Set(["agent", "vote", "phase", "log", "done", "error"]);

/**
 * Counts one message; past a limit, says which (review round 4). A line of
 * a kind the prelude never writes ends the run at once, so escaped code
 * can't keep Pi's main thread busy with lines that no limit counts (review
 * M2 round 1, M2).
 */
function overLimit(counts: Counts, message: FromScript): string | undefined {
	const { kind } = message;
	if (kind === "bad") return "a line that is not a message";
	if (!KINDS.has(kind)) return `a line of unknown kind ${JSON.stringify(kind.slice(0, 20))}`;
	if (kind === "agent" || kind === "vote") {
		counts.live++;
		counts.liveJson += heldBy(message);
		if (counts.liveJson > MAX_LIVE_JSON) return `more than ${MAX_LIVE_JSON} characters in waiting calls`;
		if (counts.live > MAX_IN_FLIGHT) return `more than ${MAX_IN_FLIGHT} calls at once`;
	}
	if (kind === "log" && ++counts.logs > MAX_LOGS + 1) return `more than ${MAX_LOGS + 1} log lines`;
	if (kind === "phase" && ++counts.phases > MAX_PHASES) return `more than ${MAX_PHASES} phases`;
	return undefined;
}

/** A message line: its kind, its id and its JSON text. */
function splitLine(line: string): FromScript {
	const first = line.indexOf(" ");
	const second = line.indexOf(" ", first + 1);
	if (first < 0 || second < 0) return { kind: "bad", id: 0 };
	const json = line.slice(second + 1);
	return { kind: line.slice(0, first), id: Number(line.slice(first + 1, second)), ...(json === "" ? {} : { json }) };
}

/** Why the process ended; `cgroupMb` is its cgroup's memory limit when a SIGKILL that Pi did not send most likely came from it. */
export function exitError(code: number | null, signal: NodeJS.Signals | null, stderr: string, cgroupMb?: number): string {
	if (/heap out of memory|Allocation failed/i.test(stderr)) return "The script ran out of memory.";
	if (signal === "SIGKILL" && cgroupMb !== undefined) return `The script's process was killed, most likely at its cgroup's memory limit of ${cgroupMb} MB.`;
	return `The script's process ended (${signal ? `signal ${signal}` : `exit code ${code}`}).`;
}

function doneOutcome(json: string | undefined): ScriptOutcome {
	try {
		return { ok: true, value: parsed(json, "done") };
	} catch (error) {
		return { ok: false, error: `The script's result can't be used: ${errorText(error)}` };
	}
}

type Reply = (message: FromScript, call: () => Promise<unknown>) => void;

function handle(message: FromScript, host: ScriptHost, reply: Reply, finish: (outcome: ScriptOutcome) => void): void {
	try {
		switch (message.kind) {
			case "agent": return reply(message, () => host.agent(parsed(message.json, "agent") as { prompt: string; options: Record<string, unknown>; site?: unknown }));
			case "vote": return reply(message, () => host.vote(parsed(message.json, "vote") as { n: number; prompt: string; options: Record<string, unknown>; site?: unknown }));
			case "phase": return host.phase(String(parsed(message.json, "phase")));
			case "log": return host.log(String(parsed(message.json, "log")));
			case "done": return finish(doneOutcome(message.json));
			case "error": return finish({ ok: false, error: String(parsed(message.json, "error")) });
			default: return undefined;
		}
	} catch (error) {
		finish({ ok: false, error: `The script runtime failed: ${errorText(error)}` });
	}
}
