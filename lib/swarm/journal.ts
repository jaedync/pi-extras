/**
 * A swarm run's journal on disk: written at most once per interval while
 * the run works, and once at its end, so a run of many agents does not
 * rewrite it on Pi's main thread for each one (review round 1, H3).
 */
import { saveJournal } from "./report.ts";

export interface Timers {
	set(fn: () => void, ms: number): unknown;
	clear(handle: unknown): void;
}

export const REAL_TIMERS: Timers = {
	set: (fn, ms) => { const timer = setTimeout(fn, ms); timer.unref?.(); return timer; },
	clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** The journal is written at most this often while the run works, and once at its end. */
export const JOURNAL_MS = 2_000;

export class JournalWriter {
	private timer: unknown;
	private closed = false;
	private readonly file: string | undefined;
	private readonly timers: Timers;
	private readonly build: () => unknown;
	private readonly warn: (message: string) => void;

	constructor(file: string | undefined, timers: Timers, build: () => unknown, warn: (message: string) => void = () => undefined) {
		this.file = file;
		this.timers = timers;
		this.build = build;
		this.warn = warn;
	}

	/** Writes once the interval passes, unless a write already waits. */
	later(): void {
		if (!this.file || this.timer !== undefined || this.closed) return;
		this.timer = this.timers.set(() => {
			this.timer = undefined;
			this.write();
		}, JOURNAL_MS);
	}

	/** Writes at once, in place of a write that waits (M3: a run that Pi interrupts as it ends). */
	now(): void {
		if (!this.file || this.closed) return;
		if (this.timer !== undefined) this.timers.clear(this.timer);
		this.timer = undefined;
		this.write();
	}

	/** The last write, at the run's end: nothing waits after it. */
	close(): void {
		this.closed = true;
		if (this.timer !== undefined) this.timers.clear(this.timer);
		this.timer = undefined;
		this.write();
	}

	private write(): void {
		if (this.file) saveJournal(this.file, this.build(), this.warn);
	}
}
