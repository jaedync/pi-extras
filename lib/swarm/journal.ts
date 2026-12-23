/**
 * A swarm run's journal on disk: written at most once per interval while
 * the run works, and once at its end, so a run of many agents does not
 * rewrite it on Pi's main thread for each one (review round 1, H3).
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { writeTextAtomic } from "../json-file.ts";
import { type SaveResult, saveJournal } from "./report.ts";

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

/** Characters the journal's writes average at most for each millisecond of the run's work: a run with long results writes it less often. */
const CHARS_PER_MS = 1_000;

/** What live workers spend is written at most this late, so a crash loses no more than that of it. */
export const SPEND_MS = 60_000;

/** The file for a run's whole result, beside its journal. Its name has a dot where a run id can't, so it is never taken for a journal. */
export const resultPath = (journalFile: string, kind: "md" | "json"): string => `${journalFile.replace(/\.json$/, "")}.result.${kind}`;

/** Saves a result that main's report has to shorten. */
export function resultSaver(journalFile: string | undefined, warn: (message: string) => void = () => undefined): SaveResult | undefined {
	if (!journalFile) return undefined;
	return (text, kind) => {
		const file = resultPath(journalFile, kind);
		try {
			mkdirSync(dirname(file), { recursive: true });
			writeTextAtomic(file, `${text}\n`);
			return file;
		} catch (error) {
			warn(`swarm: could not save the result ${file}: ${error instanceof Error ? error.message : String(error)}`);
			return undefined;
		}
	};
}

export class JournalWriter {
	/** The writes that wait, by their delay: the first to come serves them all. */
	private readonly waits = new Map<number, unknown>();
	private closed = false;
	/** The length of the last write. */
	private size = 0;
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

	/** Writes once `ms` pass, unless a write comes before that. */
	later(ms = JOURNAL_MS): void {
		if (!this.file || this.closed || this.waits.has(ms)) return;
		this.waits.set(ms, this.timers.set(() => this.write(), Math.max(ms, this.size / CHARS_PER_MS)));
	}

	/** Writes at once, in place of a write that waits (M3: a run that Pi interrupts as it ends). */
	now(): void {
		if (this.closed) return;
		this.write();
	}

	/** The last write, at the run's end: nothing waits after it. */
	close(): void {
		this.closed = true;
		this.write();
	}

	private write(): void {
		for (const handle of this.waits.values()) this.timers.clear(handle);
		this.waits.clear();
		if (this.file) this.size = saveJournal(this.file, this.build(), this.warn) ?? this.size;
	}
}
