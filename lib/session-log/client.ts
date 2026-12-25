/**
 * Pi's side of the helper process (helper.ts): starts it, waits for its
 * answer without holding the event loop, and stops it on an abort. A build
 * runs on in the background, one for each index in this Pi, and ends with Pi.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { Socket } from "node:net";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { type Answer, type Job, type Limits, LIMITS, type Request } from "./protocol.ts";

const HELPER = fileURLToPath(new URL("./helper.ts", import.meta.url));
/** A script can ask many questions at once; each has a process, with up to LIMITS.memoryMb of memory. */
const AT_ONCE = 2;
/** The helper keeps its own limits; this one is for a helper that does not answer at all. */
const SPARE_MS = 10_000;

export interface AskOptions {
	readonly signal?: AbortSignal | undefined;
	readonly limits?: Partial<Limits>;
	readonly onStart?: (child: ChildProcess) => void;
}

/** What the helper gets of the environment: no Node options, which are for Pi (a heap size, a debugger). */
function helperEnv(): NodeJS.ProcessEnv {
	const { NODE_OPTIONS: _, ...env } = process.env;
	return env;
}

/** Parses one newline-terminated JSON response from the session_log helper. */
export function parseHelperAnswer(output: string): Answer {
	return JSON.parse(output) as Answer;
}

function launch(request: Request): { child: ChildProcess; answer: Promise<Answer> } {
	// Its stderr is dropped: a crash of Node could show a line of a session there.
	const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", HELPER], { cwd: dirname(HELPER), env: helperEnv(), stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
	let output = "";
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
	// A helper that ended early closes its stdin; its end is told below.
	child.stdin.on("error", () => child.stdin.destroy());
	child.stdin.write(`${JSON.stringify(request)}\n`);
	const answer = new Promise<Answer>((resolve, reject) => {
		child.once("error", reject);
		child.once("close", (code, signal) => {
			if (!output.endsWith("\n")) {
				reject(new Error(`The session_log helper ended without an answer (${signal ?? `code ${code}`}).`));
				return;
			}
			try {
				resolve(parseHelperAnswer(output));
			} catch (error) {
				reject(error);
			}
		});
	});
	return { child, answer };
}

let running = 0;
const waiting: Array<() => void> = [];

/** Waits for a call to end, or for an abort, which leaves the queue. */
const turn = (signal: AbortSignal | undefined): Promise<void> => new Promise((resolve, reject) => {
	const go = (): void => {
		signal?.removeEventListener("abort", leave);
		resolve();
	};
	const leave = (): void => {
		waiting.splice(waiting.indexOf(go), 1);
		reject(signal?.reason);
	};
	waiting.push(go);
	signal?.addEventListener("abort", leave, { once: true });
});

async function inTurn<T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
	signal?.throwIfAborted();
	if (running >= AT_ONCE) await turn(signal);
	else running++;
	try {
		return await work();
	} finally {
		const next = waiting.shift();
		if (next) next();
		else running--;
	}
}

/** Runs one job in a helper of its own. */
export function ask(job: Job, { signal, limits, onStart }: AskOptions = {}): Promise<Answer> {
	return inTurn(signal, async () => {
		signal?.throwIfAborted();
		if (process.versions.bun) return { kind: "error", message: "session_log needs a Pi that runs on Node. This one is a Bun program." };
		const all: Limits = { ...LIMITS, ...limits };
		const { child, answer } = launch({ job, limits: all });
		const stop = (): void => { child.kill("SIGKILL"); };
		const timer = setTimeout(stop, all.refreshMs + all.queryMs + SPARE_MS);
		signal?.addEventListener("abort", stop, { once: true });
		onStart?.(child);
		try {
			return await answer;
		} catch (error) {
			signal?.throwIfAborted();
			throw error;
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", stop);
		}
	});
}

interface Builds {
	/** By index file. */
	readonly running: Map<string, ChildProcess>;
	readonly failed: Map<string, string>;
}
const SLOT = Symbol.for("pi-extras.session-log.builds.v1");

/** On the global object, so that a build from before a /reload is known after it. */
function builds(): Builds {
	const shared = globalThis as { [SLOT]?: Builds };
	shared[SLOT] ??= { running: new Map(), failed: new Map() };
	return shared[SLOT];
}

/** Starts a build in the background unless this Pi has one. It does not hold Pi open, and ends when Pi does. */
export function startBuild({ index, source }: Pick<Job, "index" | "source">): void {
	const { running: active, failed } = builds();
	if (active.has(index) || process.versions.bun) return;
	const { child, answer } = launch({ job: { op: "build", index, source }, limits: LIMITS });
	active.set(index, child);
	child.unref();
	for (const pipe of [child.stdin, child.stdout]) if (pipe instanceof Socket) pipe.unref();
	const end = (problem: string | undefined): void => {
		if (active.get(index) === child) active.delete(index);
		if (problem) failed.set(index, problem);
		else failed.delete(index);
	};
	answer.then((result) => end(result.kind === "error" ? result.message : undefined), (error: unknown) => end(error instanceof Error ? error.message : String(error)));
}

/** Why the last build of this Pi failed, until one succeeds. */
export const buildProblem = (index: string): string | undefined => builds().failed.get(index);

/** Ends this Pi's build, and waits until its process is gone. */
export async function stopBuild(index: string): Promise<void> {
	const child = builds().running.get(index);
	if (!child) return;
	builds().running.delete(index);
	const gone = new Promise<void>((resolve) => { child.once("close", () => resolve()); });
	child.kill("SIGKILL");
	await gone;
}
