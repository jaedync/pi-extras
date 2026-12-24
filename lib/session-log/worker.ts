/**
 * The helper's working thread: brings the index up to date and runs the query.
 * SQLite holds its thread until a statement ends, so the limits are kept by
 * the helper's main thread (helper.ts).
 *
 * One process at a time writes, the one with the lock file; the others read,
 * which SQLite's write-ahead log lets them do meanwhile.
 */
import { existsSync, rmSync, statSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { acquireLock, type FileLock, isLockHeld } from "../file-lock.ts";
import { indexFiles } from "./place.ts";
import type { Answer, BuildProgress, FromWorker, Job, Limits, Request } from "./protocol.ts";
import { isDamage, openForReading, QueryError, runSearch, runSql } from "./query.ts";
import { type Progress, refresh, type Survey, survey } from "./refresh.ts";
import { closeIndex, makeFolder, openIndex, readMeta } from "./store.ts";

/** Far more than one commit takes; the holder touches the lock after each. */
const STALE_MS = 120_000;
const lockPath = (index: string): string => `${index}.lock`;

function readProgress(db: DatabaseSync): BuildProgress | undefined {
	const text = readMeta(db, "progress");
	return text === undefined ? undefined : JSON.parse(text);
}

/** Runs `work` on the open index, and closes it. Undefined when there is no index, or none that SQLite can read. */
function reading<T>(index: string, work: (db: DatabaseSync) => T): T | undefined {
	if (!existsSync(index)) return undefined;
	try {
		const db = openForReading(index);
		try {
			return work(db);
		} finally {
			db.close();
		}
	} catch (error) {
		// Made this moment by another process, with no tables yet; or damaged, and then the next writer replaces it.
		if (isDamage(error) || (error instanceof Error && /^(?:no such table|unable to open database file)/.test(error.message))) return undefined;
		throw error;
	}
}

const removeIndex = (index: string): void => { for (const file of indexFiles(index)) rmSync(file, { force: true }); };

/** Runs `work` on the index opened for writing. A damaged one is made anew: all that it held is in the session files. */
function writing<T>(index: string, work: (db: DatabaseSync) => T): T {
	const attempt = (): T => {
		const db = openIndex(index);
		try {
			return work(db);
		} finally {
			closeIndex(db);
		}
	};
	try {
		return attempt();
	} catch (error) {
		if (!isDamage(error)) throw error;
		removeIndex(index);
		return attempt();
	}
}

/** Another process took the lock over, for example after this machine slept. */
class LockLost extends Error {}

async function locked<T>(index: string, waitMs: number, work: (lock: FileLock) => T): Promise<T | undefined> {
	makeFolder(index);
	const lock = await acquireLock(lockPath(index), waitMs, { staleMs: STALE_MS });
	if (!lock) return undefined;
	try {
		return work(lock);
	} finally {
		lock.release();
	}
}

const keepLock = (lock: FileLock) => (_progress: Progress): void => { if (!lock.touch()) throw new LockLost("Another process took over."); };

/** The index is ready for the query as it is now ("fresh", or "behind" the files), or it can't answer yet. */
type Readiness = { readonly state: "fresh" } | { readonly state: "behind"; readonly found: Survey; readonly build: boolean } | { readonly state: "none" };

async function prepare({ index, source }: Job, limits: Limits): Promise<Readiness> {
	const look = (): Survey | undefined => reading(index, (db) => survey(db, source));
	const found = look();
	if (found && !found.stale) return { state: "fresh" };
	const isQuick = !found || found.bytes <= limits.quickBytes;
	const refreshed = isQuick ? await locked(index, limits.lockMs, (lock) => writing(index, (db) => refresh(db, source, { maxBytes: limits.quickBytes, onCommit: keepLock(lock) })) !== undefined) : false;
	if (refreshed) return { state: "fresh" };
	const now = look();
	if (!now?.complete) return { state: "none" };
	return now.stale ? { state: "behind", found: now, build: now.bytes > limits.quickBytes } : { state: "fresh" };
}

const megabytes = (bytes: number): string => `${Math.max(1, Math.round(bytes / 1e6)).toLocaleString("en-US")} MB`;

async function answerQuery(job: Extract<Job, { op: "query" | "search" }>, limits: Limits, send: (message: FromWorker) => void): Promise<Answer> {
	const readiness = await prepare(job, limits);
	const building = (): Answer => ({ kind: "building", ...reading(job.index, (db) => ({ progress: readProgress(db) })) });
	if (readiness.state === "none") return building();
	send({ phase: "query" });
	const result = reading(job.index, (db) => (job.op === "query" ? runSql(db, job.sql) : runSearch(db, job.words)));
	if (!result) {
		// Deleted this moment, or damaged where only this query looks: a new index is the cure for both.
		await locked(job.index, limits.lockMs, () => removeIndex(job.index));
		return building();
	}
	if (readiness.state === "fresh") return { kind: "rows", ...result, build: false };
	const { changed, bytes } = readiness.found;
	const behind = `The index is behind by ${changed.length} session files (${megabytes(bytes)}), so new messages can be missing.`;
	return { kind: "rows", rows: result.rows, text: `${result.text}\n(${behind})`, note: [result.note, behind].filter(Boolean).join(" "), build: readiness.build };
}

function answerStatus({ index, source }: Job): Answer {
	const bytes = indexFiles(index).reduce((sum, file) => sum + (statSync(file, { throwIfNoEntry: false })?.size ?? 0), 0);
	const busy = isLockHeld(lockPath(index), { staleMs: STALE_MS });
	const known = reading(index, (db): Omit<Extract<Answer, { kind: "status" }>, "kind" | "bytes" | "busy"> => {
		const count = (table: string): number => Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n);
		const { changed, bytes: left, complete } = survey(db, source);
		const refreshed = readMeta(db, "refreshed"), progress = readProgress(db);
		return { messages: count("msg"), sessions: count("sessions"), complete, behind: { files: changed.length, bytes: left }, ...(refreshed ? { refreshed } : {}), ...(progress ? { progress } : {}) };
	});
	return { kind: "status", bytes, busy, ...(known ?? { messages: 0, sessions: 0, complete: false, behind: { files: 0, bytes: 0 } }) };
}

/** Leaves the write-ahead log first, so that a reader that still has the old files open can't touch those of the next index. */
function deleteIndex(index: string): void {
	try {
		writing(index, (db) => { db.exec("PRAGMA journal_mode = DELETE"); });
	} catch (error) {
		// A reader is at work. Its files go all the same: the user asked for that.
		if (!(error instanceof Error) || !("errcode" in error)) throw error;
	}
	removeIndex(index);
}

async function run({ job, limits }: Request, send: (message: FromWorker) => void): Promise<Answer> {
	switch (job.op) {
		case "query": case "search": return answerQuery(job, limits, send);
		case "status": return answerStatus(job);
		case "build":
			// Held: another process builds.
			await locked(job.index, 0, (lock) => writing(job.index, (db) => refresh(db, job.source, { onCommit: keepLock(lock) })));
			return { kind: "done" };
		case "delete": {
			const deleted = !indexFiles(job.index).some((file) => existsSync(file)) || await locked(job.index, limits.lockMs, () => { deleteIndex(job.index); return true; });
			return deleted ? { kind: "done" } : { kind: "error", message: "Another Pi session is building the index now. Try again in a minute." };
		}
	}
}

/** Only what can't quote a session: SQLite's and the system's own messages, never those of a JSON parser. */
function safeMessage(error: unknown): string {
	if (error instanceof QueryError || error instanceof LockLost) return error.message;
	if (!(error instanceof Error)) return "The index failed.";
	if (/no such module: fts5/.test(error.message)) return `session_log needs SQLite with FTS5, and Node ${process.version} here has none.`;
	if ("errcode" in error || "syscall" in error) return `The index failed: ${error.message}`;
	return `The index failed (${error.name}).`;
}

const port = parentPort;
if (port) {
	const send = (message: FromWorker): void => port.postMessage(message);
	const request: Request = workerData;
	run(request, send).then((answer) => send({ answer }), (error: unknown) => send({ answer: { kind: "error", message: safeMessage(error) } }));
}
