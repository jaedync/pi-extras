/**
 * The session's swarm runs: started at once, listed by the band line
 * and /swarm, stopped one by one or all at once when the session ends or
 * Pi reloads, which marks them interrupted (M3: /swarm resume runs them again).
 */
import type { SwarmRun } from "./run.ts";

/** How long a session end waits for stopped runs to hand their reports to main. */
export const STOP_GRACE_MS = 3_000;

export class SwarmRegistry {
	private readonly runs = new Map<string, SwarmRun>();
	private readonly finished = new Map<string, Promise<void>>();
	private readonly changed: () => void;
	private readonly warn: (message: string) => void;

	constructor(changed: () => void = () => undefined, warn: (message: string) => void = console.warn) {
		this.changed = changed;
		this.warn = warn;
	}

	/** Starts `run`; its report goes to main when it ends. */
	add(run: SwarmRun): void {
		this.runs.set(run.id, run);
		let started: Promise<void>;
		try {
			started = run.start();
		} catch (error) {
			// A run that never started is not kept as running (review round 2, low).
			this.runs.delete(run.id);
			throw error;
		}
		const done = started.then(() => this.changed(), (error: unknown) => {
			this.warn(`swarm ${run.id}: the run failed to end cleanly: ${error instanceof Error ? error.message : String(error)}`);
			this.changed();
		});
		this.finished.set(run.id, done);
		this.changed();
	}

	get(id: string): SwarmRun | undefined {
		return this.runs.get(id);
	}

	/** Resolves when run `id` ended and delivered its report; undefined for a run this registry never started. */
	ended(id: string): Promise<void> | undefined {
		return this.finished.get(id);
	}

	list(): SwarmRun[] {
		return [...this.runs.values()];
	}

	live(): SwarmRun[] {
		return this.list().filter((run) => run.state === "running" || run.state === "stopping");
	}

	/** Stops one run; false when it is not live. */
	async stop(id: string, why: string): Promise<boolean> {
		const run = this.runs.get(id);
		if (!run || (run.state !== "running" && run.state !== "stopping")) return false;
		await run.stop(why);
		return true;
	}

	/** Stops every live run and waits, at most `graceMs`, for their reports to reach main; `interrupt` marks them interrupted, for a reload or the session's end (M3). */
	async stopAll(why: string, graceMs = STOP_GRACE_MS, interrupt = false): Promise<void> {
		const live = this.live();
		if (live.length === 0) return;
		await Promise.all(live.map((run) => (interrupt ? run.interrupt(why) : run.stop(why))));
		let timer: ReturnType<typeof setTimeout> | undefined;
		const grace = new Promise<void>((resolve) => { timer = setTimeout(resolve, graceMs); });
		await Promise.race([Promise.all(live.map((run) => this.finished.get(run.id))), grace]);
		clearTimeout(timer);
	}
}
