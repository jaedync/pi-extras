/**
 * Runs a swarm script off the main thread: a worker thread holds a vm
 * context with only the swarm API (worker-source.ts). A script that loops
 * forever or runs out of memory costs the worker, never Pi, and a stop ends
 * the worker at once. Only strings cross between the threads.
 */
import { Worker } from "node:worker_threads";
import { WORKER_SOURCE } from "./worker-source.ts";

/** What the script asks the host for. */
export interface ScriptHost {
	/** One agent() call; resolves to the JSON-safe result, or rejects for a call the runtime refuses. */
	agent(request: { prompt: string; options: Record<string, unknown> }): Promise<unknown>;
	vote(request: { n: number; prompt: string; options: Record<string, unknown> }): Promise<unknown>;
	phase(title: string): void;
	log(text: string): void;
}

export type ScriptOutcome = { ok: true; value: unknown } | { ok: false; error: string };

export interface ScriptRun {
	readonly done: Promise<ScriptOutcome>;
	/** Ends the worker now; `done` resolves with `why` as the error, unless the script already ended. */
	stop(why: string): Promise<void>;
}

export interface ScriptOptions {
	/** The worker's heap limit. */
	readonly memoryMb?: number;
}

const DEFAULT_MEMORY_MB = 256;

interface FromWorker { kind: string; id: number; json?: string }

/** Messages larger than this, or nested deeper, are refused: Pi's main thread parses them, and a deep value breaks its JSON printing (review round 2, H-A). */
export const MAX_JSON_CHARS = 2_000_000;
export const MAX_DEPTH = 256;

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

function parsed(json: string | undefined): unknown {
	if (json === undefined) return undefined;
	if (json.length > MAX_JSON_CHARS) throw new RangeError(`The script sent data larger than ${MAX_JSON_CHARS} characters as JSON.`);
	if (jsonDepth(json) > MAX_DEPTH) throw new RangeError(`The script sent a value nested deeper than ${MAX_DEPTH} levels.`);
	return JSON.parse(json);
}
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Starts `body` (the script without its meta block) with `args` as its global. */
export function runScript(body: string, args: unknown, host: ScriptHost, options: ScriptOptions = {}): ScriptRun {
	const argsJson = args === undefined ? undefined : JSON.stringify(args);
	const worker = new Worker(WORKER_SOURCE, {
		eval: true, workerData: { body, args: argsJson }, env: {}, execArgv: [], argv: [], stdout: true, stderr: true,
		resourceLimits: { maxOldGenerationSizeMb: options.memoryMb ?? DEFAULT_MEMORY_MB },
	});
	let finish: (outcome: ScriptOutcome) => void = () => undefined;
	let ended = false;
	const done = new Promise<ScriptOutcome>((resolve) => {
		finish = (outcome) => {
			if (ended) return;
			ended = true;
			resolve(outcome);
			void worker.terminate();
		};
	});
	const reply = (id: number, call: () => Promise<unknown>) => {
		let promise: Promise<unknown>;
		// A bad message fails its call, not the run.
		try { promise = call(); } catch (error) { promise = Promise.reject(error); }
		promise.then(
			(value) => { if (!ended) worker.postMessage({ id, ok: true, json: value === undefined ? undefined : JSON.stringify(value) }); },
			(error: unknown) => { if (!ended) worker.postMessage({ id, ok: false, json: errorText(error) }); },
		);
	};
	worker.on("message", (message: FromWorker) => handle(message, host, reply, finish));
	worker.on("error", (error) => finish({ ok: false, error: workerError(error) }));
	worker.on("exit", (code) => finish({ ok: false, error: `The script's worker ended (exit code ${code}).` }));
	return {
		done,
		async stop(why) {
			finish({ ok: false, error: why });
			await worker.terminate();
		},
	};
}

function doneOutcome(json: string | undefined): ScriptOutcome {
	try {
		return { ok: true, value: parsed(json) };
	} catch (error) {
		return { ok: false, error: `The script's result can't be used: ${errorText(error)}` };
	}
}

function workerError(error: Error): string {
	const code = (error as { code?: unknown }).code;
	return code === "ERR_WORKER_OUT_OF_MEMORY" ? "The script ran out of memory." : error.message;
}

type Reply = (id: number, call: () => Promise<unknown>) => void;

function handle(message: FromWorker, host: ScriptHost, reply: Reply, finish: (outcome: ScriptOutcome) => void): void {
	try {
		switch (message.kind) {
			case "agent": return reply(message.id, () => host.agent(parsed(message.json) as { prompt: string; options: Record<string, unknown> }));
			case "vote": return reply(message.id, () => host.vote(parsed(message.json) as { n: number; prompt: string; options: Record<string, unknown> }));
			case "phase": return host.phase(String(parsed(message.json)));
			case "log": return host.log(String(parsed(message.json)));
			case "done": return finish(doneOutcome(message.json));
			case "error": return finish({ ok: false, error: String(parsed(message.json)) });
			default: return undefined;
		}
	} catch (error) {
		finish({ ok: false, error: `The script runtime failed: ${errorText(error)}` });
	}
}
