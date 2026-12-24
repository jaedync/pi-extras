/**
 * The helper's working thread: brings the index up to date and runs the query.
 * SQLite holds its thread until a statement ends, so the limits are kept by
 * the helper's main thread (helper.ts).
 *
 * One process at a time writes, the one with the lock file; the others read,
 * which SQLite's write-ahead log lets them do meanwhile.
 */
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { acquireLock, type FileLock, isLockHeld } from "../file-lock.ts";
import { indexFiles } from "./place.ts";
import { MAX_LINE_MB } from "./lines.ts";
import { type Answer, type BuildProgress, type FromWorker, type Job, type Limits, PlainError, type Request } from "./protocol.ts";
import { isDamage, openForReading, runSearch, runSql } from "./query.ts";
import { refresh, type Survey, survey, type Unread } from "./refresh.ts";
import { closeIndex, makeFolder, openIndex, readMeta } from "./store.ts";

/** Far more than one commit takes; the holder touches the lock after each. */
const STALE_MS = 120_000;
const lockPath = (index: string): string => `${index}.lock`;

/** How far the build that is at work is, or undefined when the last one has ended. */
function readProgress(db: DatabaseSync): BuildProgress | undefined {
	const text = readMeta(db, "progress");
	const progress: BuildProgress | undefined = text === undefined ? undefined : JSON.parse(text);
	return progress && (progress.files < progress.ofFiles || progress.out < progress.ofOut) ? progress : undefined;
}

/** An error of SQLite or of the file system. */
const isOfSystem = (error: unknown): boolean => error instanceof Error && ("errcode" in error || "syscall" in error);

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

const keepLock = (lock: FileLock) => (): void => { if (!lock.touch()) throw new LockLost("Another process took over."); };

/** What a call found. */
interface Readiness {
	readonly unread: Unread;
	/** What is new and not here yet. */
	readonly behind?: string;
	/** There is work left for the background. */
	readonly build: boolean;
}

/** Undefined when the index can't answer yet. */
async function prepare({ index, source }: Job, limits: Limits): Promise<Readiness | undefined> {
	const look = (): Survey | undefined => reading(index, (db) => survey(db, source));
	const before = look();
	if (before && !before.stale) return { unread: before.unread, build: before.isDirty };
	const quick = { bytes: limits.quickBytes, messages: limits.quickMessages };
	// What must go is taken out in this call also when there is too much to read.
	const isTooMuch = before !== undefined && (before.messagesOut > quick.messages || (before.out.length === 0 && before.bytes > quick.bytes));
	const held = isTooMuch ? undefined : await locked(index, limits.lockMs, (lock) => ({ done: writing(index, (db) => refresh(db, source, { quick, onCommit: keepLock(lock) })) }));
	if (held?.done) return { unread: held.done.unread, build: held.done.isDirty };
	const now = look();
	if (!now?.complete || now.out.length > 0) return undefined;
	return { unread: now.unread, ...(now.stale ? { behind: behindText(now) } : {}), build: isTooMuch || held !== undefined || now.isDirty };
}

const megabytes = (bytes: number): string => `${Math.max(1, Math.round(bytes / 1e6)).toLocaleString("en-US")} MB`;

const count = (n: number, one: string, more = `${one}s`): string => `${n.toLocaleString("en-US")} ${n === 1 ? one : more}`;

const behindText = ({ changed, bytes }: Survey): string => `The index is behind by ${count(changed.length, "session file")} (${megabytes(bytes)}), so new messages can be missing.`;

/** What no refresh can read, or undefined for nothing. */
function unreadText({ closed, links }: Unread, skipped: number): string | undefined {
	const parts = [
		closed > 0 ? `${count(closed, "file or folder", "files or folders")} that can't be read` : undefined, links > 0 ? count(links, "link") : undefined,
		skipped > 0 ? `${count(skipped, "message")} over ${MAX_LINE_MB} MB` : undefined,
	].filter((part) => part !== undefined);
	return parts.length > 0 ? `Not searched: ${parts.join(", ")}.` : undefined;
}

/** Moves what a refresh wrote into the index file, when a reader was in the way then: until that, the file still has the text that was taken out. */
async function tidy(index: string): Promise<void> {
	if (!statSync(`${index}-wal`, { throwIfNoEntry: false })?.size) return;
	try {
		await locked(index, 0, () => writing(index, () => undefined));
	} catch (error) {
		// Such as a full disk. The rows are there already, and the next call tries again.
		if (!isOfSystem(error)) throw error;
	}
}

async function answerQuery(job: Extract<Job, { op: "query" | "search" }>, limits: Limits, send: (message: FromWorker) => void): Promise<Answer> {
	const readiness = await prepare(job, limits);
	const building = (): Answer => {
		const progress = reading(job.index, readProgress);
		return { kind: "building", ...(progress ? { progress } : {}) };
	};
	if (!readiness) return building();
	send({ phase: "query" });
	const read = reading(job.index, (db) => ({ result: job.op === "query" ? runSql(db, job.sql) : runSearch(db, job.words), skipped: Number(db.prepare("SELECT total(skipped) AS n FROM file").get()?.n) }));
	if (!read) {
		// Deleted this moment, or damaged where only this query looks: a new index is the cure for both.
		await locked(job.index, limits.lockMs, () => removeIndex(job.index));
		return building();
	}
	await tidy(job.index);
	const { result, skipped } = read;
	const { unread, behind, build } = readiness;
	const missing = [behind, unreadText(unread, skipped)].filter((part) => part !== undefined);
	const note = [result.note, ...missing].filter((part) => part !== undefined).join(" ");
	return { kind: "rows", rows: result.rows, text: [result.text, ...missing.map((part) => `(${part})`)].join("\n"), ...(note ? { note } : {}), build };
}

function answerStatus({ index, source }: Job): Answer {
	const bytes = indexFiles(index).reduce((sum, file) => sum + (statSync(file, { throwIfNoEntry: false })?.size ?? 0), 0);
	const busy = isLockHeld(lockPath(index), { staleMs: STALE_MS });
	const known = reading(index, (db): Omit<Extract<Answer, { kind: "status" }>, "kind" | "bytes" | "busy"> => {
		const countOf = (table: string): number => Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n);
		const { changed, bytes: left, messagesOut, isDirty, complete } = survey(db, source);
		const refreshed = readMeta(db, "refreshed"), progress = readProgress(db);
		return { messages: countOf("msg"), sessions: countOf("sessions"), complete, behind: { files: changed.length, bytes: left, messages: messagesOut, isDirty }, ...(refreshed ? { refreshed } : {}), ...(progress ? { progress } : {}) };
	});
	return { kind: "status", bytes, busy, ...(known ?? { messages: 0, sessions: 0, complete: false, behind: { files: 0, bytes: 0, messages: 0, isDirty: false } }) };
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

/** Another agent folder, and a project with a `sessionDir` of its own, have an index each, and so had an older version of this package. */
const allIndexes = (folder: string): string[] =>
	existsSync(folder) ? [...new Set(readdirSync(folder).flatMap((name) => /^(.+\.db)(?:-wal|-shm)?$/.exec(name)?.[1] ?? []))].map((name) => join(folder, name)) : [];

/** False while another process builds. */
async function deleteInTurn(index: string, waitMs: number): Promise<boolean> {
	try {
		return await locked(index, waitMs, () => { deleteIndex(index); return true; }) ?? false;
	} catch (error) {
		// On a full disk there is no room for the lock either, and this makes some.
		if (!isOfSystem(error)) throw error;
		removeIndex(index);
		return true;
	}
}

async function run({ job, limits }: Request, send: (message: FromWorker) => void): Promise<Answer> {
	switch (job.op) {
		case "query": case "search": return answerQuery(job, limits, send);
		case "status": return answerStatus(job);
		case "build":
			// Held: another process builds.
			await locked(job.index, 0, (lock) => writing(job.index, (db) => refresh(db, job.source, { onCommit: keepLock(lock) })));
			return { kind: "done" };
		case "delete":
			for (const index of allIndexes(dirname(job.index))) if (!await deleteInTurn(index, limits.lockMs)) return { kind: "error", message: "Another Pi session is building an index now. Try again in a minute." };
			return { kind: "done" };
	}
}

/** Only what can't quote a session: SQLite's and the system's own messages, never those of a JSON parser. */
function safeMessage(error: unknown): string {
	if (error instanceof PlainError || error instanceof LockLost) return error.message;
	if (!(error instanceof Error)) return "The index failed.";
	if (/no such module: fts5/.test(error.message)) return `session_log needs SQLite with FTS5, and Node ${process.version} here has none.`;
	if (isOfSystem(error)) return `The index failed: ${error.message}`;
	return `The index failed (${error.name}).`;
}

const port = parentPort;
if (port) {
	const send = (message: FromWorker): void => port.postMessage(message);
	const request: Request = workerData;
	run(request, send).then((answer) => send({ answer }), (error: unknown) => send({ answer: { kind: "error", message: safeMessage(error) } }));
}
