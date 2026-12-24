/**
 * Brings the index up to the session files as they are now. `survey` compares
 * the two and changes nothing. `refresh` first takes out what must go, then
 * reads what is new: only the new bytes of a file that grew, and the whole of
 * one that is new or was written again. The result is the same as that of a
 * build from nothing (tests/session-log-property.test.ts), whatever happened to
 * the files between.
 *
 * Not seen: a change in the middle of a file that keeps its length, when the
 * file also grows before the next refresh. Pi never writes so.
 */
import { accessSync, closeSync, constants, type Dirent, fstatSync, openSync, readdirSync, statSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { errorCode } from "../real-path.ts";
import { excludedFiles, type Placed, within } from "./exclusion.ts";
import { type Entry, entryOf, firstLine, hashTail, NO_BYTES, readLines, readTail } from "./lines.ts";
import { PlainError } from "./protocol.ts";
import { type FileRow, IndexWriter, type KnownFile, knownFiles, readMeta, writeMeta } from "./store.ts";

export interface Source {
	/** The real path of the folder of sessions in Pi's agent folder. Subagents have theirs in it. */
	readonly root: string;
	/** The real path of another folder that Pi keeps the main sessions in. */
	readonly sessionDir?: string;
	/** Absolute paths, and the real ones of those that are links (exclusion.ts). */
	readonly exclude: readonly string[];
}

/** Where subagents.ts keeps its sessions: `subagents/<main session's id>/`. */
const SUBAGENTS = "subagents";

type Stamp = Pick<FileRow, "ino" | "size" | "ctime">;
interface Change { readonly path: string; readonly bytes: number }

/** Places in the folder of sessions that were not looked into. */
export interface Unread {
	readonly links: number;
	/** The user can't read them. */
	readonly closed: number;
}

export interface Survey {
	/** Files to read. */
	readonly changed: readonly Change[];
	/** Files with nothing that may stay: they are gone, excluded now or written again. While there are any, the index may not answer. */
	readonly out: readonly KnownFile[];
	/** About how much there is to read. */
	readonly bytes: number;
	/** The messages of `out`. */
	readonly messagesOut: number;
	readonly unread: Unread;
	/** Words of messages that were taken out are still in the file. The index itself remembers that, from the same commit on. */
	readonly isDirty: boolean;
	/** The index once held all sessions, less those excluded now. */
	readonly complete: boolean;
	/** It differs from the files. */
	readonly stale: boolean;
}

/** Gone meanwhile: such a file has nothing to say. */
const GONE = ["ENOENT", "ENOTDIR"];
const CLOSED = ["EACCES", "EPERM", "ELOOP"];

function reached<T>(work: () => T, onClosed?: () => void): T | undefined {
	try {
		return work();
	} catch (error) {
		const code = errorCode(error) ?? "";
		if (CLOSED.includes(code)) onClosed?.();
		else if (!GONE.includes(code)) throw error;
		return undefined;
	}
}

const stampOf = (file: { ino: bigint; size: bigint; ctimeNs: bigint }): Stamp => ({ ino: String(file.ino), size: Number(file.size), ctime: String(file.ctimeNs) });

/** Every session file, by its path. Links are not followed: they could lead out, or around. */
function sessionFiles({ root, sessionDir }: Source): { files: ReadonlyMap<string, Stamp>; unread: Unread } {
	const files = new Map<string, Stamp>();
	let links = 0, closed = 0;
	const reach = <T>(work: () => T): T | undefined => reached(work, () => { closed++; });
	const look = (folder: string): boolean => {
		const entries: Dirent[] | undefined = reach(() => readdirSync(folder, { withFileTypes: true }));
		for (const entry of entries ?? []) {
			const path = join(folder, entry.name), isSession = entry.name.endsWith(".jsonl");
			if (entry.isDirectory()) look(path);
			else if (entry.isSymbolicLink()) {
				if (isSession || reached(() => statSync(path))?.isDirectory()) links++;
			} else if (entry.isFile() && isSession) {
				const stats = reach(() => { accessSync(path, constants.R_OK); return statSync(path, { bigint: true }); });
				if (stats) files.set(path, stampOf(stats));
			}
		}
		return entries !== undefined;
	};
	const main = sessionDir ?? root;
	if (!look(main)) throw new PlainError(`Nothing was searched: there is no folder of sessions at ${main}, or it can't be read.`);
	// Pi makes it for the first subagent.
	if (!within(root, main)) look(root);
	return { files, unread: { links, closed } };
}

const isSame = (row: FileRow, stamp: Stamp): boolean => row.ino === stamp.ino && row.size === stamp.size && row.ctime === stamp.ctime;
/** It can hold more of the same: the same file, not shorter than what was read, and not another text of the same length. With no line read yet, the header is still to come. */
const mayHaveGrown = (row: FileRow, stamp: Stamp): boolean => row.offset > 0 && row.ino === stamp.ino && stamp.size >= row.offset && (stamp.size !== row.size || row.ctime === stamp.ctime);

const exclusionKey = (source: Source): string => JSON.stringify([...source.exclude].sort());
const isDirty = (db: DatabaseSync): boolean => readMeta(db, "dirty") === "yes";
const messagesOf = (rows: readonly FileRow[]): number => rows.reduce((sum, { seq }) => sum + seq, 0);

export function survey(db: DatabaseSync, source: Source): Survey {
	const { files, unread } = sessionFiles(source);
	const known = knownFiles(db);
	const rows = new Map(known.map((row) => [row.path, row]));
	const excluded = excludedFiles(source.exclude, known.filter(({ path }) => files.has(path)), (path) => readHeader(source, path));
	/** Those whose messages here are still in the file. */
	const good = new Set(known.filter((row) => {
		const stamp = files.get(row.path);
		return stamp && (isSame(row, stamp) || (mayHaveGrown(row, stamp) && withFile(row.path, (fd, now) => sameTail(fd, row, now) !== undefined)));
	}).map(({ path }) => path));
	const out = known.filter(({ path, seq, excluded: was }) => !files.has(path) || (excluded.has(path) ? seq > 0 || !was : seq > 0 && !good.has(path)));
	const changed = [...files].flatMap(([path, stamp]): Change[] => {
		const row = rows.get(path), isOut = excluded.has(path);
		if (row && isSame(row, stamp) && isOut === row.excluded) return [];
		return [{ path, bytes: isOut ? 0 : row && good.has(path) ? stamp.size - row.offset : stamp.size }];
	});
	const complete = readMeta(db, "complete") === exclusionKey(source);
	return {
		changed, out, unread, complete, isDirty: isDirty(db), bytes: changed.reduce((sum, { bytes }) => sum + bytes, 0), messagesOut: messagesOf(out),
		stale: !complete || changed.length > 0 || out.length > 0,
	};
}

export interface Refreshed {
	readonly files: number;
	/** Messages taken out. */
	readonly out: number;
	/** What was read. */
	readonly bytes: number;
	readonly unread: Unread;
	/** As in `Survey`, now. */
	readonly isDirty: boolean;
}

export interface RefreshOptions {
	/** After each commit; what was done before a throw stays. */
	readonly onCommit?: (done: Refreshed) => void;
	/** Files in one transaction. */
	readonly commitEvery?: number;
	/** Messages taken out in one transaction. */
	readonly commitMessages?: number;
	/** Pages of the full-text index that one transaction writes to overwrite what was taken out. */
	readonly commitPages?: number;
	/** For a call that waits: with more than `bytes` to read or `messages` to take out, that is not done, and what was taken out is not overwritten yet. */
	readonly quick?: { readonly bytes: number; readonly messages: number };
}

const COMMIT_FILES = 200;
const COMMIT_BYTES = 64 * 1024 * 1024;
const COMMIT_MESSAGES = 1_000;
const COMMIT_PAGES = 2_000;

/** Runs `work` in one transaction, which a throw undoes. */
function atomically<T>(db: DatabaseSync, work: () => T): T {
	db.exec("BEGIN IMMEDIATE");
	try {
		const result = work();
		db.exec("COMMIT");
		return result;
	} catch (error) {
		if (db.isTransaction) db.exec("ROLLBACK");
		throw error;
	}
}

const toRead = (row: FileRow): number => row.size - row.offset;

/** The files to read, in the parts that one transaction takes. */
function batches(rows: readonly FileRow[], files: number): FileRow[][] {
	const all: FileRow[][] = [];
	let bytes = 0;
	for (const row of rows) {
		const last = all.at(-1);
		if (!last || last.length >= files || bytes >= COMMIT_BYTES) {
			all.push([row]);
			bytes = toRead(row);
		} else {
			last.push(row);
			bytes += toRead(row);
		}
	}
	return all;
}

/** One refresh, in steps that each end with a commit, so that one that was stopped goes on where it was. */
class Refresh {
	private readonly since = Date.now();
	private readonly db: DatabaseSync;
	private readonly source: Source;
	private readonly found: Survey;
	private readonly options: RefreshOptions;
	private readonly writer: IndexWriter;
	private files = 0;
	private bytes = 0;
	private out = 0;
	private ofOut: number;

	constructor(db: DatabaseSync, source: Source, found: Survey, options: RefreshOptions) {
		this.db = db;
		this.source = source;
		this.found = found;
		this.options = options;
		this.writer = new IndexWriter(db);
		this.ofOut = found.messagesOut;
	}

	done(): Refreshed {
		const { files, out, bytes, found: { unread } } = this;
		return { files, out, bytes, unread, isDirty: isDirty(this.db) };
	}

	/** Until all of it follows the exclusions of now, it answers nobody, also not one who sets the old ones again. */
	begin(): void {
		this.save(() => { if (!this.found.complete) writeMeta(this.db, "complete", ""); });
	}

	end(): void {
		this.save(() => {
			writeMeta(this.db, "complete", exclusionKey(this.source));
			writeMeta(this.db, "refreshed", new Date().toISOString());
		});
	}

	takeOut(rows: readonly KnownFile[]): void {
		const { commitMessages = COMMIT_MESSAGES } = this.options;
		const left = [...rows];
		while (left.length > 0) this.commit(() => {
			for (let room = commitMessages; room > 0 && left[0];) {
				const taken = this.writer.takeOut(left[0].id, room);
				if (taken < room) left.shift();
				this.out += taken;
				room -= Math.max(1, taken);
			}
			writeMeta(this.db, "dirty", "yes");
		});
	}

	/** Reads what is new. The headers come first, since what stays out can depend on any other session. */
	bringIn(): void {
		const { db, source, writer } = this;
		const known = new Map(knownFiles(db).map((row) => [row.path, row]));
		const placed = new Map<string, FileRow>();
		const place = (path: string): void => {
			const row = placeFile(source, path, known.get(path));
			if (row) placed.set(path, row);
		};
		for (const { path } of this.found.changed) place(path);
		const excluded = excludedFiles(source.exclude, new Map<string, FileRow>([...known, ...placed]).values(), (path) => readHeader(source, path));
		for (const { path, excluded: was } of known.values()) if (!placed.has(path) && excluded.has(path) !== was) place(path);
		const again = [...known.values()].filter(({ path, seq }) => seq > 0 && (excluded.has(path) || placed.get(path)?.offset === 0));
		this.ofOut += messagesOf(again);
		this.takeOut(again);
		const rows = [...placed.values()], outside = rows.filter(({ path }) => excluded.has(path));
		if (outside.length > 0) this.commit(() => {
			for (const row of outside) writer.saveFile({ ...row, offset: 0, tail: "", seq: 0, skipped: 0, name: null, excluded: true });
			this.files += outside.length;
		});
		for (const batch of batches(rows.filter(({ path }) => !excluded.has(path)), this.options.commitEvery ?? COMMIT_FILES)) this.commit(() => {
			for (const row of batch) this.bytes += readFile(writer, source, row);
			this.files += batch.length;
		});
	}

	/** Overwrites the words of what was taken out. */
	clean(): void {
		const { commitPages = COMMIT_PAGES } = this.options;
		for (let isMore = true; isMore;) this.commit(() => {
			isMore = this.writer.merge(commitPages);
			if (!isMore) writeMeta(this.db, "dirty", "");
		});
	}

	private save(work: () => void): void {
		atomically(this.db, () => {
			work();
			this.writer.settle();
			const { since, found, files, bytes, out, ofOut } = this;
			writeMeta(this.db, "progress", JSON.stringify({ since, now: Date.now(), files, ofFiles: found.changed.length, bytes, ofBytes: found.bytes, out, ofOut }));
		});
	}

	private commit(work: () => void): void {
		this.save(work);
		this.options.onCommit?.(this.done());
	}
}

/** Makes the index equal to the files, for the one process that holds the lock. Undefined when that is more than `quick` allows. */
export function refresh(db: DatabaseSync, source: Source, options: RefreshOptions = {}): Refreshed | undefined {
	const { quick } = options;
	const found = survey(db, source), work = new Refresh(db, source, found, options);
	const isTooMuch = quick !== undefined && found.bytes > quick.bytes;
	if (quick && (found.messagesOut > quick.messages || (isTooMuch && found.out.length === 0))) return undefined;
	if (found.stale) {
		work.begin();
		work.takeOut(found.out);
		if (isTooMuch) return undefined;
		work.bringIn();
		work.end();
	}
	if (!quick && isDirty(db)) work.clean();
	return work.done();
}

/** The session that a file name of Pi carries: `<time>_<id>.jsonl`. */
const idInName = (path: string): string => basename(path, ".jsonl").replace(/^[^_]*_/, "");

/** The row of a file of which nothing is read yet but its first line, which is its header, or not. */
function newRow({ root }: Source, path: string, stamp: Stamp, first: Entry | undefined): FileRow {
	const subagents = join(root, SUBAGENTS), isSubagent = within(path, subagents);
	const header = first?.type === "header" ? first : undefined;
	const origin = header?.parentSession ?? null;
	return {
		...stamp, path, kind: isSubagent ? "subagent" : "main", parent: isSubagent ? relative(subagents, path).split(sep)[0] ?? null : origin && idInName(origin.replaceAll("\\", "/")), origin,
		session: header?.session || idInName(path), started: header?.started ?? "", cwd: header?.cwd ?? "", name: null, offset: 0, tail: "", seq: 0, skipped: 0, excluded: false,
	};
}

/** Opens the file for `work`, or returns undefined when it is gone. */
function withFile<T>(path: string, work: (fd: number, stamp: Stamp) => T): T | undefined {
	const fd = reached(() => openSync(path, "r"));
	if (fd === undefined) return undefined;
	try {
		return work(fd, stampOf(fstatSync(fd, { bigint: true })));
	} finally {
		closeSync(fd);
	}
}

/** The tail that `row` was read to, when the file still has it. */
function sameTail(fd: number, row: FileRow, stamp: Stamp): Buffer | undefined {
	const tail = mayHaveGrown(row, stamp) ? readTail(fd, row.offset) : undefined;
	return tail && hashTail(tail) === row.tail ? tail : undefined;
}

function readFirst(source: Source, path: string, fd: number, stamp: Stamp): FileRow {
	const line = firstLine(fd, stamp.size);
	return newRow(source, path, stamp, line && entryOf(line));
}

/** The header of a session outside the folders of sessions, which another names. One that is there and can't be read counts as one that does not say where it ran. */
function readHeader(source: Source, path: string): Placed | undefined {
	let isClosed = false;
	const isFile = reached(() => { const stats = statSync(path); accessSync(path, constants.R_OK); return stats.isFile(); }, () => { isClosed = true; });
	if (isClosed) return { path, session: idInName(path), kind: "main", cwd: "", parent: null, origin: null };
	return isFile ? withFile(path, (fd, stamp) => readFirst(source, path, fd, stamp)) : undefined;
}

/** Where the reading of a file starts: at the end of what `known` has of it, or at its beginning. */
const placeFile = (source: Source, path: string, known: FileRow | undefined): FileRow | undefined =>
	withFile(path, (fd, stamp) => (known && sameTail(fd, known, stamp) ? { ...known, ...stamp } : readFirst(source, path, fd, stamp)));

/** Reads what is new in a file into the index, and returns how many bytes that was. A file that was written again since `placeFile` is left to the next refresh. */
const readFile = (writer: IndexWriter, source: Source, from: FileRow): number => withFile(from.path, (fd, stamp) => {
	const before = from.offset > 0 ? sameTail(fd, from, stamp) : NO_BYTES;
	if (!before) return 0;
	let row: FileRow = { ...from, excluded: false }, isFirst = from.offset === 0, isOther = false;
	// Its id is needed below. The size is that of no file until all of it is read.
	const file = writer.saveFile({ ...row, size: -1 });
	const { end, tail } = readLines(fd, from.offset, stamp.size, before, (line) => {
		const entry = entryOf(line);
		if (isFirst) {
			const now = newRow(source, from.path, stamp, entry);
			isOther = now.session !== from.session || now.cwd !== from.cwd || now.parent !== from.parent || now.started !== from.started;
			isFirst = false;
			if (isOther) return false;
		}
		if (entry?.type === "name") row = { ...row, name: entry.name || null };
		else if (entry?.type === "skipped") row = { ...row, skipped: row.skipped + 1 };
		else if (entry?.type === "message") {
			row = { ...row, seq: row.seq + 1 };
			writer.add(file, row.seq, entry);
		}
		return true;
	});
	if (isOther) return 0;
	writer.saveFile({ ...row, ...stamp, offset: end, tail: hashTail(tail) });
	return stamp.size - from.offset;
}) ?? 0;
