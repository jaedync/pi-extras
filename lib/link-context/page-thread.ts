/**
 * Reads an HTML page on a worker thread. The parse of a page of a few hundred
 * KB runs for a large part of a second without a pause, and on Pi's one thread
 * neither the TUI nor the other agents of the process run meanwhile.
 */
import { Worker } from "node:worker_threads";
import { webFromHtml } from "./page-text.ts";
import type { Pulled } from "./types.ts";

export interface PageJob {
	readonly html: string;
	readonly url: string;
	/** Goes under the heading, for example to say how the page was read. */
	readonly note?: string;
}

type Outcome = { readonly value: Pulled } | { readonly reason: unknown };
type Answer = { readonly ready: true } | { readonly value: Pulled } | { readonly error: string };

interface Waiting {
	readonly job: PageJob;
	readonly signal?: AbortSignal;
	settle(outcome: Outcome): void;
}

/** A smaller page is read where it is: a worker's start costs more than it saves. */
const OFF_THREAD_CHARS = 32 * 1024;
/** An unused worker ends after this and gives back its memory. */
const IDLE_MS = 30_000;
/** No page needs this long; one made to hold up a parser would keep all others waiting. */
const READ_MS = 60_000;

const readHere = ({ html, url, note }: PageJob): Pulled => webFromHtml(html, url, note);

/**
 * One worker and the pages that wait for it. An abort during a read ends the
 * worker, since nothing else stops a parser; the next page starts a new one.
 */
export class PageThread {
	private readonly entry: URL;
	private readonly queue: Waiting[] = [];
	private worker?: Worker;
	private current?: Waiting;
	private readonly limitMs: number;
	/** Runs out for the current page, or for a worker without one. */
	private timer?: ReturnType<typeof setTimeout>;
	/** The worker cannot run here (a bundle without its file, say), so pages are read on this thread. */
	private unusable = false;

	constructor(entry: URL, limitMs = READ_MS) {
		this.entry = entry;
		this.limitMs = limitMs;
	}

	async read(job: PageJob, signal?: AbortSignal): Promise<Pulled> {
		signal?.throwIfAborted();
		if (this.unusable) return readHere(job);
		return new Promise((resolve, reject) => {
			const onAbort = () => this.abort(waiting);
			const waiting: Waiting = {
				job,
				signal,
				settle(outcome) {
					signal?.removeEventListener("abort", onAbort);
					if ("value" in outcome) resolve(outcome.value);
					else reject(outcome.reason);
				},
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			this.queue.push(waiting);
			this.next();
		});
	}

	private next(): void {
		if (this.current) return;
		clearTimeout(this.timer);
		this.current = this.queue.shift();
		if (this.current) this.begin(this.current);
		else if (this.worker) {
			this.worker.unref();
			this.timer = setTimeout(() => this.stop(), IDLE_MS);
			this.timer.unref();
		}
	}

	private begin({ job }: Waiting): void {
		try {
			this.worker ??= this.start();
		} catch {
			// The system has no thread left, or Node may start none. The next page tries again.
			this.readAllHere();
			return;
		}
		this.worker.ref();
		this.worker.postMessage(job);
		this.timer = setTimeout(() => {
			this.stop();
			this.finish({ reason: new Error(`The page took more than ${this.limitMs / 1000} seconds to read, so the reading was stopped`) });
		}, this.limitMs);
	}

	private start(): Worker {
		const worker = new Worker(this.entry, { execArgv: [] });
		let ready = false;
		let failure: unknown;
		worker.on("message", (answer: Answer) => {
			if (worker !== this.worker) return;
			if ("ready" in answer) ready = true;
			else this.finish("value" in answer ? answer : { reason: new Error(answer.error) });
		});
		worker.on("error", (error) => {
			failure = error;
		});
		worker.on("exit", (code) => {
			if (worker !== this.worker) return;
			this.worker = undefined;
			if (ready) this.finish({ reason: failure ?? new Error(`The page reader stopped (exit code ${code})`) });
			else {
				this.unusable = true;
				this.readAllHere();
			}
		});
		return worker;
	}

	private finish(outcome: Outcome): void {
		const done = this.current;
		this.current = undefined;
		done?.settle(outcome);
		this.next();
	}

	private abort(waiting: Waiting): void {
		const reason: unknown = waiting.signal?.reason;
		if (waiting === this.current) {
			this.stop();
			this.finish({ reason });
			return;
		}
		const index = this.queue.indexOf(waiting);
		if (index < 0) return;
		this.queue.splice(index, 1);
		waiting.settle({ reason });
	}

	private stop(): void {
		const worker = this.worker;
		this.worker = undefined;
		void worker?.terminate();
	}

	private readAllHere(): void {
		clearTimeout(this.timer);
		const waiting = [...(this.current ? [this.current] : []), ...this.queue.splice(0)];
		this.current = undefined;
		for (const item of waiting) {
			try {
				item.settle({ value: readHere(item.job) });
			} catch (error) {
				item.settle({ reason: error });
			}
		}
	}
}

const WORKER = new URL("./page-worker.mjs", import.meta.url);
const SLOT = Symbol.for("pi-extras.link-context.page-threads.v1");

/** One worker for all copies of this module: Pi loads the extensions anew for each session of a process. */
function sharedThread(): PageThread {
	const slot = globalThis as { [SLOT]?: Map<string, PageThread> };
	const threads = (slot[SLOT] ??= new Map());
	let thread = threads.get(WORKER.href);
	if (!thread) threads.set(WORKER.href, (thread = new PageThread(WORKER)));
	return thread;
}

/** Rejects with the signal's reason once `signal` aborts, also while the page is being read. */
export async function readPage(job: PageJob, signal?: AbortSignal): Promise<Pulled> {
	signal?.throwIfAborted();
	return job.html.length < OFF_THREAD_CHARS ? readHere(job) : sharedThread().read(job, signal);
}
