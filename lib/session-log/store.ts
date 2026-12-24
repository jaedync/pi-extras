/**
 * The index: one SQLite file with the text of every session, and an FTS5
 * table over it. The agent reads the views `messages` and `sessions` and the
 * table `messages_fts`; the tables `file` and `msg` are the index's own.
 *
 * A fork repeats the entries of the session that it came from. All of them
 * stay in `messages`, so that a fork can be read whole, and only one of each,
 * that of the oldest session, is in `messages_fts`, so that a search finds it
 * once (`settle`). Which one it is depends only on the files, not on the order
 * in which they were read.
 */
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

/** After a change here, raise INDEX_VERSION in place.ts. */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS file(
	id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE,
	ino TEXT NOT NULL, size INTEGER NOT NULL, ctime TEXT NOT NULL, "offset" INTEGER NOT NULL, tail TEXT NOT NULL,
	session TEXT NOT NULL, kind TEXT NOT NULL, parent TEXT, origin TEXT, cwd TEXT NOT NULL, name TEXT, started TEXT NOT NULL,
	seq INTEGER NOT NULL, skipped INTEGER NOT NULL, excluded INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS file_session ON file(session);
CREATE TABLE IF NOT EXISTS msg(
	id INTEGER PRIMARY KEY, file INTEGER NOT NULL, seq INTEGER NOT NULL, time TEXT NOT NULL, role TEXT NOT NULL,
	copy INTEGER NOT NULL, key TEXT NOT NULL, text TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS msg_place ON msg(file, seq);
CREATE INDEX IF NOT EXISTS msg_key ON msg(key);
CREATE INDEX IF NOT EXISTS msg_time ON msg(time);
CREATE VIEW IF NOT EXISTS searched AS SELECT id, text FROM msg WHERE copy = 0;
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(text, content='searched', content_rowid='id');
CREATE VIEW IF NOT EXISTS messages AS
	SELECT msg.id AS id, file.session AS session, msg.seq AS seq, msg.time AS time, file.kind AS kind, msg.role AS role, file.cwd AS project, msg.text AS text, msg.copy AS copy
	FROM msg JOIN file ON file.id = msg.file;
CREATE VIEW IF NOT EXISTS sessions AS
	SELECT session, kind, parent, cwd AS project, name, started, path AS file FROM file WHERE excluded = 0;
`;

/** How long a statement waits for another process's commit. */
const BUSY_MS = 5_000;

/** The folder of the index and its lock, for the user alone. */
export function makeFolder(index: string): void {
	const folder = dirname(index);
	mkdirSync(folder, { recursive: true, mode: 0o700 });
	chmodSync(folder, 0o700);
}

/** The index at `path`, made when it is missing, for the one process that holds the lock (worker.ts). */
export function openIndex(path: string): DatabaseSync {
	makeFolder(path);
	const db = new DatabaseSync(path);
	try {
		// SQLite gives the files beside it (-wal, -shm) the mode of this one.
		chmodSync(path, 0o600);
		// What a removed session said is overwritten, and not only unlinked; in the full-text index that is done by `merge`.
		db.exec(`PRAGMA busy_timeout = ${BUSY_MS}; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA secure_delete = ON; PRAGMA cache_size = -65536;`);
		db.exec(SCHEMA);
		return db;
	} catch (error) {
		db.close();
		throw error;
	}
}

/** Moves everything into the one file and closes it. A reader that is still at work is not waited for: the next close does it. */
export function closeIndex(db: DatabaseSync): void {
	if (!db.isOpen) return;
	db.exec("PRAGMA busy_timeout = 0; PRAGMA wal_checkpoint(TRUNCATE)");
	db.close();
}

/** What the index knows of a session file. */
export interface FileRow {
	readonly path: string;
	readonly ino: string;
	readonly size: number;
	readonly ctime: string;
	/** After the last line that is in the index. */
	readonly offset: number;
	/** A hash of the bytes before `offset`. */
	readonly tail: string;
	readonly session: string;
	readonly kind: "main" | "subagent";
	/** The id of the main session of a subagent, or of the session that a fork came from. */
	readonly parent: string | null;
	/** The path of the session that a fork came from, as its header has it. */
	readonly origin: string | null;
	readonly cwd: string;
	readonly name: string | null;
	readonly started: string;
	/** The number of its last message: how many messages of it are here. */
	readonly seq: number;
	/** Its messages that were too long to read. */
	readonly skipped: number;
	/** It is kept out (exclusion.ts), so it has no messages here. */
	readonly excluded: boolean;
}

export type KnownFile = FileRow & { readonly id: number };

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const number = (value: unknown): number => (typeof value === "number" ? value : 0);
const nullable = (value: unknown): string | null => (typeof value === "string" ? value : null);

function knownFile(row: Record<string, unknown>): KnownFile {
	return {
		id: number(row.id), path: text(row.path), ino: text(row.ino), size: number(row.size), ctime: text(row.ctime), offset: number(row.offset), tail: text(row.tail),
		session: text(row.session), kind: row.kind === "subagent" ? "subagent" : "main", parent: nullable(row.parent), origin: nullable(row.origin), cwd: text(row.cwd), name: nullable(row.name), started: text(row.started),
		seq: number(row.seq), skipped: number(row.skipped), excluded: row.excluded === 1,
	};
}

export const knownFiles = (db: DatabaseSync): KnownFile[] => db.prepare("SELECT * FROM file").all().map(knownFile);

export function readMeta(db: DatabaseSync, key: string): string | undefined {
	const value = db.prepare("SELECT value FROM meta WHERE key = ?").get(key)?.value;
	return typeof value === "string" ? value : undefined;
}

export function writeMeta(db: DatabaseSync, key: string, value: string): void {
	db.prepare("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

export interface NewMessage {
	/** The entry's id in its session file, the same in a fork. */
	readonly id: string;
	readonly time: string;
	readonly role: string;
	readonly text: string;
}

const keyOf = ({ id, time, role, text: said }: NewMessage): string => createHash("sha256").update(JSON.stringify([id, time, role, said])).digest("hex").slice(0, 24);

/** Changes the index, inside a transaction that its caller opened. */
export class IndexWriter {
	/** Messages that more than one file has, or had, whose copies `settle` looks at again. */
	private readonly unsettled = new Set<string>();
	private readonly statements: Readonly<Record<"saveFile" | "dropFile" | "twin" | "add" | "index" | "unindex" | "ofFile" | "remove" | "shrink" | "twins" | "mark" | "merge" | "changes", StatementSync>>;

	constructor(db: DatabaseSync) {
		this.statements = {
			saveFile: db.prepare(`INSERT INTO file(path, ino, size, ctime, "offset", tail, session, kind, parent, origin, cwd, name, started, seq, skipped, excluded)
				VALUES(:path, :ino, :size, :ctime, :offset, :tail, :session, :kind, :parent, :origin, :cwd, :name, :started, :seq, :skipped, :excluded)
				ON CONFLICT(path) DO UPDATE SET ino = excluded.ino, size = excluded.size, ctime = excluded.ctime, "offset" = excluded."offset", tail = excluded.tail, session = excluded.session,
				kind = excluded.kind, parent = excluded.parent, origin = excluded.origin, cwd = excluded.cwd, name = excluded.name, started = excluded.started, seq = excluded.seq, skipped = excluded.skipped, excluded = excluded.excluded
				RETURNING id`),
			dropFile: db.prepare("DELETE FROM file WHERE id = ?"),
			twin: db.prepare("SELECT 1 FROM msg WHERE key = ? LIMIT 1"),
			add: db.prepare("INSERT INTO msg(file, seq, time, role, copy, key, text) VALUES(?, ?, ?, ?, ?, ?, ?)"),
			index: db.prepare("INSERT INTO messages_fts(rowid, text) VALUES(?, ?)"),
			unindex: db.prepare("INSERT INTO messages_fts(messages_fts, rowid, text) VALUES('delete', ?, ?)"),
			ofFile: db.prepare("SELECT id, key, copy, text FROM msg WHERE file = ? LIMIT ?"),
			remove: db.prepare("DELETE FROM msg WHERE id = ?"),
			// With no offset, and a size that no file has, what is left can't be taken for the whole.
			shrink: db.prepare("UPDATE file SET seq = seq - ?, size = -1, \"offset\" = 0, tail = '' WHERE id = ?"),
			twins: db.prepare("SELECT msg.id, msg.copy, msg.text FROM msg JOIN file ON file.id = msg.file WHERE msg.key = ? ORDER BY file.started, file.path, msg.seq"),
			mark: db.prepare("UPDATE msg SET copy = ? WHERE id = ?"),
			// Below 0: until one segment is left, which has no removed words.
			merge: db.prepare("INSERT INTO messages_fts(messages_fts, rank) VALUES('merge', -?)"),
			changes: db.prepare("SELECT total_changes() AS n"),
		};
	}

	/** Returns the row's id. */
	saveFile(row: FileRow): number {
		const { path, ino, size, ctime, offset, tail, session, kind, parent, origin, cwd, name, started, seq, skipped, excluded } = row;
		return number(this.statements.saveFile.get({ path, ino, size, ctime, offset, tail, session, kind, parent, origin, cwd, name, started, seq, skipped, excluded: excluded ? 1 : 0 })?.id);
	}

	add(file: number, seq: number, message: NewMessage): void {
		const key = keyOf(message);
		const twin = this.statements.twin.get(key) !== undefined;
		const { lastInsertRowid } = this.statements.add.run(file, seq, message.time, message.role, twin ? 1 : 0, key, message.text);
		if (twin) this.unsettled.add(key);
		else this.statements.index.run(lastInsertRowid, message.text);
	}

	/** Removes up to `max` messages of a file, and returns how many. With fewer than `max`, the file is forgotten; until then its row says how many are left. */
	takeOut(file: number, max: number): number {
		const ids: number[] = [];
		for (const { id, key, copy, text: said } of this.statements.ofFile.iterate(file, max)) {
			ids.push(number(id));
			if (copy !== 0) continue;
			this.statements.unindex.run(number(id), text(said));
			this.unsettled.add(text(key));
		}
		for (const id of ids) this.statements.remove.run(id);
		if (ids.length < max) this.statements.dropFile.run(file);
		else this.statements.shrink.run(ids.length, file);
		return ids.length;
	}

	/**
	 * One step of the work that overwrites the words of removed messages in the
	 * full-text index, which until then holds them with a mark: it writes about
	 * `pages` pages. False when all of it is done. (FTS5's own `secure-delete` does that at once, but takes
	 * 20 to 40 ms for a message of 400 words, and this takes 2 ms.)
	 */
	merge(pages: number): boolean {
		const changes = (): number => number(this.statements.changes.get()?.n);
		const before = changes();
		this.statements.merge.run(pages);
		return changes() - before >= 2;
	}

	/** Puts the oldest of each repeated message into the full-text index, and takes its copies out. Before each commit. */
	settle(): void {
		for (const key of this.unsettled) {
			this.statements.twins.all(key).forEach(({ id, copy, text: said }, index) => {
				const now = index === 0 ? 0 : 1;
				if (copy === now) return;
				this.statements[now === 0 ? "index" : "unindex"].run(number(id), text(said));
				this.statements.mark.run(now, number(id));
			});
		}
		this.unsettled.clear();
	}
}
