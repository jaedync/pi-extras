/** The agent's SQL on a connection that can't write, with errors that say what to do. */
import { DatabaseSync } from "node:sqlite";
import { cutCell, fitRows, type Fitted, MAX_CHARS, MAX_ROWS, plainCell } from "./rows.ts";
import { searchMatch, sqlProblem } from "./sql.ts";

/** A mistake in the call, told to the agent as it is. */
export class QueryError extends Error {}

const SEARCH_ROWS = 20;
const SEARCH = `SELECT m.time, m.session, m.seq, m.kind, m.role, snippet(messages_fts, 0, '[', ']', '…', 24) AS hit
FROM messages_fts JOIN messages m ON m.id = messages_fts.rowid WHERE messages_fts MATCH ? ORDER BY rank LIMIT ${SEARCH_ROWS}`;

/** Opens the index for reading only: SQLite itself refuses a write, whatever the SQL says. */
export function openForReading(index: string): DatabaseSync {
	const db = new DatabaseSync(index, { readOnly: true, allowExtension: false });
	// A big sort stays in memory, which the helper limits, and does not write the user's text to /tmp. The mapping makes a
	// scan of an index that is not in the page cache about three times as fast; it counts as memory of the helper too.
	db.exec("PRAGMA query_only = ON; PRAGMA temp_store = MEMORY; PRAGMA busy_timeout = 5000; PRAGMA mmap_size = 268435456;");
	return db;
}

/** What SQLite's message leaves unsaid. */
function hint(message: string, sql: string): string {
	// FTS5 takes `op01-host` for a column and a word, and then says that there is no such column.
	if (/^fts5: |^unterminated string/.test(message) || (/^no such column/.test(message) && /\bMATCH\b/i.test(sql))) {
		return "In MATCH, put a term with punctuation in double quotes inside the single quotes: MATCH '\"op01-host\" AND retr*'. Text values take single quotes.";
	}
	return /^no such (?:table|column)/.test(message) ? "The tables are messages, sessions and messages_fts; the tool's description has their columns." : "";
}

function read(db: DatabaseSync, sql: string, values: readonly string[]): Fitted {
	try {
		const statement = db.prepare(sql);
		statement.setReadBigInts(true);
		statement.setReturnArrays(true);
		const columns = statement.columns().map(({ name }) => name);
		const rows = [];
		// iterate, so that a query with no end is left as soon as there are enough rows.
		for (const row of statement.iterate(...values)) {
			if (rows.length === MAX_ROWS) return fitRows({ columns, rows, more: true });
			rows.push(Object.values(row).map((cell) => cutCell(plainCell(cell), MAX_CHARS)));
		}
		return fitRows({ columns, rows, more: false });
	} catch (error) {
		if (!(error instanceof Error) || !("errcode" in error) || isDamage(error)) throw error;
		throw new QueryError([`SQLite: ${error.message}.`, hint(error.message, sql)].filter(Boolean).join(" "));
	}
}

/** SQLITE_CORRUPT and SQLITE_NOTADB: the file is no index any more, and only a new one helps. */
export const isDamage = (error: unknown): boolean => error instanceof Error && "errcode" in error && typeof error.errcode === "number" && [11, 26].includes(error.errcode & 0xff);

export function runSql(db: DatabaseSync, sql: string): Fitted {
	const problem = sqlProblem(sql);
	if (problem) throw new QueryError(problem);
	return read(db, sql, []);
}

export function runSearch(db: DatabaseSync, words: string): Fitted {
	const match = searchMatch(words);
	if (!match) throw new QueryError("search has no word to look for.");
	const found = read(db, SEARCH, [match]);
	if (found.rows.length === 0) return { ...found, text: "No message has all of these words. Try fewer words, a prefix such as retr*, or sql with OR." };
	if (found.rows.length < SEARCH_ROWS) return found;
	const note = `The best ${SEARCH_ROWS}. Add words, or use sql for a filter by time, kind, role or project.`;
	return { ...found, text: `${found.text}\n(${note})`, note };
}
