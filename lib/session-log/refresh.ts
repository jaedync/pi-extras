/**
 * Brings the index up to the session files as they are now. `survey` compares
 * the two and changes nothing; `refresh` reads what the survey found: only the
 * new bytes of a file that grew, and the whole of one that is new or was
 * written again. The result is the same as that of a build from nothing
 * (tests/session-log-property.test.ts), whatever happened to the files between.
 *
 * Not seen: a change in the middle of a file that keeps its length, when the
 * file also grows before the next refresh. Pi never writes so.
 */
import { closeSync, type Dirent, fstatSync, openSync, readdirSync, statSync } from "node:fs";
import { basename, join, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { type Entry, entryOf, hashTail, NO_BYTES, readLines, readTail } from "./lines.ts";
import { type FileRow, IndexWriter, type KnownFile, knownFiles, readMeta, writeMeta } from "./store.ts";

export interface Source {
	/** The real path of the folder of sessions. */
	readonly root: string;
	/** Real paths: a session that ran in one of them, or whose file lies in one, stays out. */
	readonly exclude: readonly string[];
}

/** Where subagents.ts keeps its sessions: `subagents/<main session's id>/`. */
const SUBAGENTS = "subagents";

type Stamp = Pick<FileRow, "ino" | "size" | "ctime">;
interface Change { readonly path: string; readonly bytes: number }

export interface Survey {
	/** Files to read, main sessions first. */
	readonly changed: readonly Change[];
	readonly removed: readonly KnownFile[];
	/** About how much there is to read. */
	readonly bytes: number;
	/** The index once held all sessions, less those excluded now: it may answer. */
	readonly complete: boolean;
	/** It differs from the files. */
	readonly stale: boolean;
}

const errorCode = (error: unknown): unknown => (error instanceof Error && "code" in error ? error.code : undefined);
/** Gone meanwhile, or closed to the user: such a file has nothing to say. */
const isOutOfReach = (error: unknown): boolean => ["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes(String(errorCode(error)));

function reached<T>(work: () => T): T | undefined {
	try {
		return work();
	} catch (error) {
		if (isOutOfReach(error)) return undefined;
		throw error;
	}
}

const stampOf = (file: { ino: bigint; size: bigint; ctimeNs: bigint }): Stamp => ({ ino: String(file.ino), size: Number(file.size), ctime: String(file.ctimeNs) });

/** Every session file under `root`, by its path there. Links are not followed: they could lead out, or around. */
function sessionFiles(root: string): Map<string, Stamp> {
	const found = new Map<string, Stamp>();
	const look = (folder: string): void => {
		const entries: Dirent[] | undefined = reached(() => readdirSync(join(root, folder), { withFileTypes: true }));
		for (const entry of entries ?? []) {
			const path = folder ? `${folder}/${entry.name}` : entry.name;
			if (entry.isDirectory()) look(path);
			else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
				const stats = reached(() => statSync(join(root, path), { bigint: true }));
				if (stats) found.set(path, stampOf(stats));
			}
		}
	};
	look("");
	return found;
}

const within = (path: string, folder: string): boolean => path === folder || path.startsWith(folder.endsWith(sep) ? folder : `${folder}${sep}`);
const kindOf = (path: string): FileRow["kind"] => (path.startsWith(`${SUBAGENTS}/`) ? "subagent" : "main");

type Placed = Pick<FileRow, "path" | "cwd" | "kind" | "parent">;

/** Which sessions stay out. A subagent goes with the main session that started it, wherever it worked. */
class Exclusion {
	private readonly source: Source;
	/** The excluded main sessions, by the path of their file: a copied file can have the id of another. */
	private readonly mains = new Map<string, string>();

	constructor(source: Source, known: readonly FileRow[]) {
		this.source = source;
		for (const row of known) this.note(row);
	}

	covers(file: Placed): boolean {
		return this.isNamed(file) || (file.kind === "subagent" && file.parent !== null && [...this.mains.values()].includes(file.parent));
	}

	/** Remembers a main session, for its subagents. */
	note(file: Placed & Pick<FileRow, "session">): void {
		if (file.kind !== "main") return;
		if (this.isNamed(file)) this.mains.set(file.path, file.session);
		else this.mains.delete(file.path);
	}

	forget({ path }: Pick<FileRow, "path">): void {
		this.mains.delete(path);
	}

	private isNamed({ path, cwd }: Placed): boolean {
		return this.source.exclude.some((folder) => (cwd !== "" && within(cwd, folder)) || within(join(this.source.root, path), folder));
	}
}

const isSame = (row: FileRow, stamp: Stamp): boolean => row.ino === stamp.ino && row.size === stamp.size && row.ctime === stamp.ctime;
/** It can hold more of the same: the same file, not shorter than what was read, and not another text of the same length. */
const mayHaveGrown = (row: FileRow, stamp: Stamp): boolean => !row.excluded && row.ino === stamp.ino && stamp.size >= row.offset && (stamp.size !== row.size || row.ctime === stamp.ctime);

const exclusionKey = (source: Source): string => JSON.stringify([...source.exclude].sort());

export function survey(db: DatabaseSync, source: Source): Survey {
	const known = knownFiles(db);
	const rows = new Map(known.map((row) => [row.path, row]));
	const files = sessionFiles(source.root);
	const exclusion = new Exclusion(source, known);
	const changed = [...files].flatMap(([path, stamp]): Change[] => {
		const row = rows.get(path);
		if (!row) return [{ path, bytes: stamp.size }];
		const out = exclusion.covers(row);
		if (isSame(row, stamp) && out === row.excluded) return [];
		return [{ path, bytes: out ? 0 : mayHaveGrown(row, stamp) ? stamp.size - row.offset : stamp.size }];
	});
	const removed = known.filter((row) => !files.has(row.path));
	const complete = readMeta(db, "complete") === exclusionKey(source);
	// Main sessions first, since a subagent's exclusion depends on its main session's.
	changed.sort((a, b) => Number(kindOf(a.path) === "subagent") - Number(kindOf(b.path) === "subagent") || (a.path < b.path ? -1 : 1));
	return { changed, removed, bytes: changed.reduce((sum, { bytes }) => sum + bytes, 0), complete, stale: !complete || changed.length > 0 || removed.length > 0 };
}

export interface Refreshed {
	readonly files: number;
	readonly removed: number;
	/** What was read. */
	readonly bytes: number;
}

export interface Progress extends Refreshed {
	readonly ofFiles: number;
	readonly ofBytes: number;
}

export interface RefreshOptions {
	/** After each commit; what was done before a throw stays. */
	readonly onCommit?: (progress: Progress) => void;
	/** Files in one transaction. */
	readonly commitEvery?: number;
	/** With more than this to read, nothing is done. */
	readonly maxBytes?: number;
}

const COMMIT_FILES = 200;
const COMMIT_BYTES = 64 * 1024 * 1024;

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

/** The files to read, in the parts that one transaction takes. */
function batches(changed: readonly Change[], files: number): Change[][] {
	const all: Change[][] = [];
	let bytes = 0;
	for (const change of changed) {
		const last = all.at(-1);
		if (!last || last.length >= files || bytes >= COMMIT_BYTES) {
			all.push([change]);
			bytes = change.bytes;
		} else {
			last.push(change);
			bytes += change.bytes;
		}
	}
	return all;
}

/** Makes the index equal to the files, for the one process that holds the lock. Undefined when there is more to read than `maxBytes`. */
export function refresh(db: DatabaseSync, source: Source, { onCommit, commitEvery = COMMIT_FILES, maxBytes = Number.POSITIVE_INFINITY }: RefreshOptions = {}): Refreshed | undefined {
	const since = Date.now();
	const found = survey(db, source);
	if (found.bytes > maxBytes) return undefined;
	if (!found.stale) return { files: 0, removed: 0, bytes: 0 };
	const writer = new IndexWriter(db);
	const exclusion = new Exclusion(source, knownFiles(db));
	const read = (path: string): number => readFile(writer, exclusion, source.root, path);
	const note = (files: number, bytes: number): void => writeMeta(db, "progress", JSON.stringify({ since, now: Date.now(), files, ofFiles: found.changed.length, bytes, ofBytes: found.bytes }));
	atomically(db, () => {
		writeMeta(db, "root", source.root);
		note(0, 0);
		// Until all of it follows the exclusions of now, it answers nobody, also not one who sets the old ones again.
		if (!found.complete) writeMeta(db, "complete", "");
		for (const row of found.removed) {
			writer.dropFile(row.id);
			exclusion.forget(row);
		}
		writer.settle();
	});
	let files = 0, bytes = 0;
	const done = (): Refreshed => ({ files, removed: found.removed.length, bytes });
	for (const batch of batches(found.changed, commitEvery)) {
		atomically(db, () => {
			for (const { path } of batch) bytes += read(path);
			files += batch.length;
			writer.settle();
			note(files, bytes);
		});
		onCommit?.({ ...done(), ofFiles: found.changed.length, ofBytes: found.bytes });
	}
	atomically(db, () => {
		// A main session that came, went or moved can change where its subagents belong.
		for (const row of knownFiles(db)) if (row.excluded !== exclusion.covers(row)) bytes += read(row.path);
		writer.settle();
		writeMeta(db, "complete", exclusionKey(source));
		writeMeta(db, "refreshed", new Date().toISOString());
	});
	return done();
}

/** The session that a file name of Pi carries: `<time>_<id>.jsonl`. */
const idInName = (path: string): string => basename(path, ".jsonl").replace(/^[^_]*_/, "");

/** A file that nothing is known of yet but its path. */
function newRow(path: string, stamp: Stamp): FileRow {
	const kind = kindOf(path);
	return { ...stamp, path, kind, offset: 0, tail: "", session: idInName(path), parent: kind === "subagent" ? path.split("/")[1] ?? null : null, cwd: "", name: null, started: "", seq: 0, excluded: false };
}

function withHeader(row: FileRow, header: Extract<Entry, { type: "header" }>): FileRow {
	return {
		...row, session: header.session || row.session, started: header.started, cwd: header.cwd,
		parent: row.kind === "main" && header.parentSession ? idInName(header.parentSession.replaceAll("\\", "/")) : row.parent,
	};
}

/** Reads what is new in one file into the index, or takes the file out. Returns how many bytes it read. */
function readFile(writer: IndexWriter, exclusion: Exclusion, root: string, path: string): number {
	const known = writer.file(path);
	const fd = reached(() => openSync(join(root, path), "r"));
	if (fd === undefined) {
		if (known) writer.dropFile(known.id);
		return 0;
	}
	try {
		return readOpenFile(writer, exclusion, fd, path, known);
	} finally {
		closeSync(fd);
	}
}

function readOpenFile(writer: IndexWriter, exclusion: Exclusion, fd: number, path: string, known: KnownFile | undefined): number {
	const stamp = stampOf(fstatSync(fd, { bigint: true }));
	// With no line read yet, the header is still to come.
	const tail = known && known.offset > 0 && mayHaveGrown(known, stamp) ? readTail(fd, known.offset) : undefined;
	const grew = known !== undefined && tail !== undefined && hashTail(tail) === known.tail && !exclusion.covers(known);
	if (known && !grew) {
		writer.clear(known.id);
		exclusion.forget(known);
	}
	let row: FileRow = grew ? { ...known, ...stamp } : newRow(path, stamp);
	let file = 0;
	const place = (next: FileRow): void => {
		row = { ...next, excluded: exclusion.covers(next) };
		exclusion.note(row);
		file = writer.saveFile(row);
	};
	// A file with no line yet, or no header, is placed by its path alone.
	place(row);
	let isFirst = !grew;
	const { end, tail: newTail } = readLines(fd, row.offset, stamp.size, grew ? tail : NO_BYTES, (line) => {
		const entry = entryOf(line);
		if (isFirst && entry?.type === "header") place(withHeader(row, entry));
		isFirst = false;
		if (row.excluded) return false;
		if (entry?.type === "name") row = { ...row, name: entry.name || null };
		else if (entry?.type === "message") {
			row = { ...row, seq: row.seq + 1 };
			writer.add(file, row.seq, entry);
		}
		return true;
	});
	const from = row.offset;
	writer.saveFile(row.excluded ? { ...row, offset: 0, tail: "" } : { ...row, offset: end, tail: hashTail(newTail) });
	return row.excluded ? 0 : stamp.size - from;
}
