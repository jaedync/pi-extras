/** What Pi asks of the helper process, and what comes back: one line of JSON each way. */
import type { Source } from "./refresh.ts";
import type { Cell } from "./rows.ts";

/** An error that the agent gets as it is: it says what to do, and quotes no session. */
export class PlainError extends Error {}

interface Place {
	readonly index: string;
	readonly source: Source;
}

export type Job = Place & (
	| { readonly op: "query"; readonly sql: string }
	| { readonly op: "search"; readonly words: string }
	| { readonly op: "build" | "status" | "delete" }
);

export interface Limits {
	/** For the agent's own SQL. */
	readonly queryMs: number;
	/** For bringing the index up to date before it. */
	readonly refreshMs: number;
	/** The helper's memory; SQLite in Node has no limit of its own that works (it is built with SQLITE_DEFAULT_MEMSTATUS=0). */
	readonly memoryMb: number;
	/** With more than this to read, the refresh goes to the background. */
	readonly quickBytes: number;
	/** The same for messages to take out, at about 2 ms each. */
	readonly quickMessages: number;
	/** How long to wait for another process that refreshes. */
	readonly lockMs: number;
}

export const LIMITS: Limits = { queryMs: 10_000, refreshMs: 30_000, memoryMb: 768, quickBytes: 64 * 1024 * 1024, quickMessages: 2_000, lockMs: 3_000 };

export interface Request {
	readonly job: Job;
	readonly limits: Limits;
}

/** How far a build is. */
export interface BuildProgress {
	readonly since: number;
	readonly now: number;
	readonly files: number;
	readonly ofFiles: number;
	readonly bytes: number;
	readonly ofBytes: number;
	/** Messages taken out. */
	readonly out: number;
	readonly ofOut: number;
}

export interface Status {
	readonly kind: "status";
	readonly bytes: number;
	readonly messages: number;
	readonly sessions: number;
	readonly complete: boolean;
	readonly refreshed?: string;
	/** What the files have and the index has not, the messages that it has and must not have, and if the file still has words of those that were taken out. */
	readonly behind: { readonly files: number; readonly bytes: number; readonly messages: number; readonly isDirty: boolean };
	/** Another process, or this Pi's own build, works on it now. */
	readonly busy: boolean;
	readonly progress?: BuildProgress;
}

export type Answer =
	/** `build`: there is work left that should go on in the background: too much is new for this call, and the rows are from the index as it is, or removed text is still in the file. */
	| { readonly kind: "rows"; readonly text: string; readonly rows: readonly Readonly<Record<string, Cell>>[]; readonly note?: string; readonly build: boolean }
	/** There is no complete index yet, or it still has messages that must go, so nothing was searched. */
	| { readonly kind: "building"; readonly progress?: BuildProgress }
	| Status
	| { readonly kind: "done" }
	| { readonly kind: "error"; readonly message: string };

/** The worker thread's messages to the helper's main thread. */
export type FromWorker = { readonly phase: "query" } | { readonly answer: Answer };
