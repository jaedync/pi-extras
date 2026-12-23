/**
 * Starts a swarm run's agents in the order the script asked for them, as its
 * caps allow (caps.ts). An agent that must wait stays in line and does not
 * hold up the ones behind it that may start. Once the run reaches a cap,
 * every agent still in line, and every one asked for later, ends "not run",
 * and `onStop` tells the run to wrap up the agents that are live. An agent
 * that started before and goes on stays in line at the agent cap.
 */
import { type AgentSlot, heldAs, type RunCaps } from "./caps.ts";

/** done: the agent ran and its launch resolved. failed: its launch rejected. not-run: a cap or a refusal kept it from starting. */
export type JobResult<T> =
	| { readonly status: "done"; readonly value: T }
	| { readonly status: "failed"; readonly reason: string }
	| { readonly status: "not-run"; readonly reason: string };

export interface SchedulerHost {
	now(): number;
	/** The run reached a cap or was stopped: wrap up the live agents. Called once. */
	onStop(reason: string): void;
	/** An agent waits for what another session holds (a machine local slot): pump again later. */
	retry?(): void;
}

/** Starts the agent; the job ends when this settles. A rejection is an agent that ran and failed. */
export type Launch<T> = (id: number) => Promise<T>;

interface Waiting<T> {
	readonly id: number;
	readonly slot: AgentSlot;
	/** When it came in line. */
	readonly asked: number;
	readonly launch: Launch<T>;
	readonly resolve: (result: JobResult<T>) => void;
	readonly reject: (error: unknown) => void;
}

export class Scheduler<T> {
	private line: Waiting<T>[] = [];
	private nextId = 0;
	private told = false;
	/** A pause: no agent starts, the line keeps its order, and live agents go on (M2). */
	private held = false;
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
		return this.submitJob(slot, launch).result;
	}

	/** `submit`, with the job's id, which `cancel` takes while it waits. */
	submitJob(slot: AgentSlot, launch: Launch<T>): { id: number; result: Promise<JobResult<T>> } {
		const id = ++this.nextId;
		const result = new Promise<JobResult<T>>((resolve, reject) => {
			this.line.splice(this.placeFor(slot), 0, { id, slot, asked: this.host.now(), launch, resolve, reject });
			this.pump();
		});
		return { id, result };
	}

	/** An agent that goes on is ahead of those that never started, so its work is not lost at a cap. */
	private placeFor(slot: AgentSlot): number {
		const fresh = slot.again ? this.line.findIndex((job) => !job.slot.again) : -1;
		return fresh < 0 ? this.line.length : fresh;
	}

	/** Who takes the turn of `job`: when it was refused as the last one that tried its model, one there that did not try yet, since the trouble may be its own. */
	private turnOf(job: Waiting<T>): Waiting<T> {
		return (job.slot.last && this.line.find(({ slot }) => !slot.last && heldAs(slot) === heldAs(job.slot))) || job;
	}

	/** `model` answers again: those that tried it take their own turns again; then starts what may start. */
	answers(model: string): void {
		this.line = this.line.map((job) => (heldAs(job.slot) === model ? { ...job, slot: { ...job.slot, last: false } } : job));
		this.pump();
	}

	/** Takes a waiting job out of line, not run for `reason`; false when it is not waiting. */
	cancel(id: number, reason: string): boolean {
		const index = this.line.findIndex((job) => job.id === id);
		const job = this.line[index];
		if (!job) return false;
		this.line.splice(index, 1);
		this.caps.drop(job.id);
		job.resolve({ status: "not-run", reason });
		return true;
	}

	get paused(): boolean {
		return this.held;
	}

	/**
	 * Holds new starts (`true`) or lets them go again; a cap still ends the
	 * line while held. A hold gives back the machine claims of waiting local
	 * agents, so a paused run keeps no other session from the local slots; the
	 * next pump claims again (review M2 round 1, M1).
	 */
	hold(on: boolean): void {
		const resumes = this.held && !on;
		this.held = on;
		if (on) { for (const job of this.line) this.caps.drop(job.id); return; }
		// Nobody could try a refusing model meanwhile, so that time says nothing about it.
		if (resumes) this.line = this.line.map((job) => ({ ...job, asked: this.host.now() }));
		this.pump();
	}

	/** Starts what the caps allow, in order; after a cap, ends the line. */
	pump(): void {
		if (this.held) return this.recheck();
		let retry = false;
		for (let index = 0; index < this.line.length;) {
			const first = this.line[index];
			if (!first) break;
			const job = this.turnOf(first);
			// A local agent that claimed a machine slot before another one took its turn would keep that one, and other sessions, from it.
			if (job !== first) this.caps.drop(first.id);
			const admission = this.caps.admit(job.slot, this.host.now(), job.id);
			// Those left in line then are agents that go on, past the agent cap.
			if (admission.verdict === "stopped") { this.drain(admission.reason); index = 0; continue; }
			if (admission.verdict === "wait") { retry ||= admission.retry === true; index++; continue; }
			this.line.splice(this.line.indexOf(job), 1);
			if (admission.verdict === "start") { this.begin(job); continue; }
			// A local agent that claimed a machine slot while its hours were open, refused once they closed (property test, M2).
			this.caps.drop(job.id);
			job.resolve({ status: "not-run", reason: admission.reason });
		}
		if (retry) this.host.retry?.();
	}

	/** A cap may have been crossed outside a start (units, a reading, the clock): end the line now if so. */
	recheck(): void {
		const reason = this.caps.check(this.host.now());
		if (reason) this.drain(reason);
	}

	/** Starts no more agents, for `reason`; one that its provider turned away still goes on. */
	finish(reason: string): void {
		this.caps.finish(reason);
		this.drain(this.caps.stopped ?? reason);
	}

	/** Stops the run for `reason`: nothing starts after this. */
	stop(reason: string): void {
		this.caps.stop(reason);
		this.drain(this.caps.stopped ?? reason);
	}

	private begin(job: Waiting<T>): void {
		const others = this.line.filter(({ slot }) => heldAs(slot) === heldAs(job.slot));
		this.caps.start(job.id, job.slot, Math.min(job.asked, ...others.map(({ asked }) => asked)), this.host.now());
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
		const line = this.line.splice(0);
		const ends = this.caps.stopsAgain(this.host.now());
		const goesOn = (job: Waiting<T>): boolean => job.slot.again === true && ends === undefined;
		this.line.push(...line.filter(goesOn));
		for (const job of line.filter((each) => !goesOn(each))) {
			this.caps.drop(job.id);
			job.resolve({ status: "not-run", reason: job.slot.again ? ends ?? reason : reason });
		}
		if (this.told) return;
		this.told = true;
		this.host.onStop(reason);
	}
}
