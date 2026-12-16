/**
 * Starts a swarm run's agents in the order the script asked for them, as its
 * caps allow (caps.ts). An agent that must wait stays in line and does not
 * hold up the ones behind it that may start. Once the run reaches a cap,
 * every agent still in line, and every one asked for later, ends "not run",
 * and `onStop` tells the run to wrap up the agents that are live.
 */
import type { AgentSlot, RunCaps } from "./caps.ts";

/** done: the agent ran and its launch resolved. failed: its launch rejected. not-run: a cap or a refusal kept it from starting. */
export type JobResult<T> =
	| { readonly status: "done"; readonly value: T }
	| { readonly status: "failed"; readonly reason: string }
	| { readonly status: "not-run"; readonly reason: string };

export interface SchedulerHost {
	now(): number;
	/** The run reached a cap or was stopped: wrap up the live agents. Called once. */
	onStop(reason: string): void;
}

/** Starts the agent; the job ends when this settles. A rejection is an agent that ran and failed. */
export type Launch<T> = (id: number) => Promise<T>;

interface Waiting<T> {
	readonly id: number;
	readonly slot: AgentSlot;
	readonly launch: Launch<T>;
	readonly resolve: (result: JobResult<T>) => void;
	readonly reject: (error: unknown) => void;
}

export class Scheduler<T> {
	private readonly line: Waiting<T>[] = [];
	private nextId = 0;
	private told = false;
	private readonly caps: RunCaps;
	private readonly host: SchedulerHost;

	constructor(caps: RunCaps, host: SchedulerHost) {
		this.caps = caps;
		this.host = host;
	}

	/** Agents waiting in line. */
	get queued(): number {
		return this.line.length;
	}

	/** Asks for one agent on `slot`, which `launch` starts. Resolves once it ran, or with why it did not; rejects only when `launch` threw before it started. */
	submit(slot: AgentSlot, launch: Launch<T>): Promise<JobResult<T>> {
		const id = ++this.nextId;
		return new Promise<JobResult<T>>((resolve, reject) => {
			this.line.push({ id, slot, launch, resolve, reject });
			this.pump();
		});
	}

	/** Starts what the caps allow, in order; after a cap, ends the line. */
	pump(): void {
		for (let index = 0; index < this.line.length;) {
			const job = this.line[index];
			if (!job) break;
			const admission = this.caps.admit(job.slot, this.host.now());
			if (admission.verdict === "stopped") return this.drain(admission.reason);
			if (admission.verdict === "wait") { index++; continue; }
			this.line.splice(index, 1);
			if (admission.verdict === "refuse") job.resolve({ status: "not-run", reason: admission.reason });
			else this.begin(job);
		}
	}

	/** A cap may have been crossed outside a start (units, a reading, the clock): end the line now if so. */
	recheck(): void {
		const reason = this.caps.check(this.host.now());
		if (reason) this.drain(reason);
	}

	/** Stops the run for `reason`: nothing starts after this. */
	stop(reason: string): void {
		this.caps.stop(reason);
		this.drain(this.caps.stopped ?? reason);
	}

	private begin(job: Waiting<T>): void {
		this.caps.start(job.id, job.slot);
		let launched: Promise<T>;
		try { launched = job.launch(job.id); }
		catch (error) {
			this.caps.end(job.id);
			job.reject(error);
			return;
		}
		launched.then(
			(value) => this.ended(job, { status: "done", value }),
			(error: unknown) => this.ended(job, { status: "failed", reason: error instanceof Error ? error.message : String(error) }),
		);
	}

	private ended(job: Waiting<T>, result: JobResult<T>): void {
		this.caps.end(job.id);
		job.resolve(result);
		this.pump();
	}

	private drain(reason: string): void {
		const waiting = this.line.splice(0);
		for (const job of waiting) job.resolve({ status: "not-run", reason });
		if (this.told) return;
		this.told = true;
		this.host.onStop(reason);
	}
}
