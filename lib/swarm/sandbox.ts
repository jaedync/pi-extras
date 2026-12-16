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

const parsed = (json: string | undefined): unknown => (json === undefined ? undefined : JSON.parse(json));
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
		call().then(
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
			case "done": return finish({ ok: true, value: parsed(message.json) });
			case "error": return finish({ ok: false, error: String(parsed(message.json)) });
			default: return undefined;
		}
	} catch (error) {
		finish({ ok: false, error: `The script runtime failed: ${errorText(error)}` });
	}
}
