/** The agent's SQL and words on the index itself, without a helper process: what is refused, what mistakes say, and the description's own examples. */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import test from "node:test";
import { DESCRIPTION } from "../lib/session-log/index.ts";
import { PlainError } from "../lib/session-log/protocol.ts";
import { openForReading, runSearch, runSql } from "../lib/session-log/query.ts";
import { refresh } from "../lib/session-log/refresh.ts";
import { closeIndex, openIndex } from "../lib/session-log/store.ts";
import { assistant, header, sessionPlace, user } from "./support/session-files.ts";

function setup(t: { after(done: () => void): void }): { dir: string; db: DatabaseSync } {
	const { dir, root, write, done } = sessionPlace();
	write("--work-app--/2026_s1.jsonl", header("s1") + user("a", 1, 'We hit the "rate limit" on op01-host again.') + assistant("b", 2, "Then we retry with a longer pause.") + user("c", 3, "No, the rate limit is per key; retries make it worse."));
	const index = join(dir, "index.db"), writer = openIndex(index);
	refresh(writer, { root, exclude: [] });
	closeIndex(writer);
	const db = openForReading(index);
	t.after(() => { db.close(); done(); });
	return { dir, db };
}

test("SQLite itself refuses every write on the connection of a query, and loads no extension", (t) => {
	const { dir, db } = setup(t);
	for (const sql of ["DELETE FROM msg", "INSERT INTO meta VALUES('a', 'b')", "UPDATE msg SET text = ''", "DROP TABLE msg", "CREATE TABLE x(a)", "PRAGMA user_version = 7", "INSERT INTO messages_fts(messages_fts) VALUES('rebuild')"]) {
		assert.throws(() => db.exec(sql), /readonly|read-only|not authorized|query_only/i, sql);
	}
	assert.throws(() => db.exec("SELECT load_extension('/tmp/x.so')"), /not authorized|no such function/);
	assert.throws(() => db.exec(`ATTACH '${join(dir, "new.db")}' AS x; CREATE TABLE x.t(a)`));
	assert.ok(!existsSync(join(dir, "new.db")));
	assert.throws(() => runSql(db, "SELECT 1; DELETE FROM msg"), /Only one statement/);
});

test("the examples in the description run, and their results carry time, session and role", (t) => {
	const { db } = setup(t);
	const find = /^Find: (SELECT .+ LIMIT 20)$/m.exec(DESCRIPTION)?.[1] ?? assert.fail("no example");
	const around = /^Read around a hit: (SELECT .+ ORDER BY seq)$/m.exec(DESCRIPTION)?.[1] ?? assert.fail("no example");
	const found = runSql(db, find);
	assert.deepEqual(found.rows, [{ time: "2026-01-01T00:00:03.000Z", session: "s1", seq: 3, role: "user", hit: "No, the [rate limit] is per key; [retries] make it worse." }]);
	assert.equal(found.text.split("\n")[0], '["time","session","seq","role","hit"]');
	assert.deepEqual(runSql(db, around.replace("'…'", "'s1'").replace("40 AND 50", "1 AND 3")).rows.map((row) => row.role), ["user", "assistant", "user"]);
});

test("the tables of the description are those of the index", (t) => {
	const { db } = setup(t);
	const tables = [...DESCRIPTION.matchAll(/^(messages|sessions|messages_fts)\(([^)]+)\)/gm)];
	assert.equal(tables.length, 3);
	for (const [, table, columns] of tables) assert.deepEqual(runSql(db, `SELECT name FROM pragma_table_info('${table}')`).rows.map((row) => row.name), columns?.split(", "), table);
});

test("mistakes in the SQL say what to do", (t) => {
	const { db } = setup(t);
	const mistake = (sql: string, reason: RegExp): void => assert.throws(() => runSql(db, sql), (error) => error instanceof PlainError && reason.test(error.message), sql);
	const match = (terms: string) => `SELECT rowid FROM messages_fts WHERE messages_fts MATCH '${terms}'`;
	mistake(match("op01-host"), /MATCH '"op01-host" AND retr\*'/);
	mistake(match("AND ("), /double quotes/);
	mistake("SELECT body FROM messages", /no such column: body.*description/);
	mistake("SELECT * FROM events", /no such table: events.*description/);
	assert.equal(runSql(db, match('"op01-host"')).rows.length, 1);
});

test("plain words find the messages that have all of them", (t) => {
	const { db } = setup(t);
	assert.deepEqual(runSearch(db, '"rate limit" retr*').rows.map((row) => row.seq), [3]);
	assert.match(String(runSearch(db, "op01-host").rows[0]?.hit), /\[op01-host\]/);
	assert.match(runSearch(db, "rate zebra").text, /all of these words/);
	assert.throws(() => runSearch(db, "-"), /no word/);
});

test("a long text can be read to its end with the substr that the note names", (t) => {
	const { db } = setup(t);
	const whole = `${"😀".repeat(9_000)}END${"x".repeat(50_000)}ünï 😀 LAST`;
	const writer = new DatabaseSync(":memory:");
	t.after(() => writer.close());
	writer.exec("CREATE TABLE messages(text TEXT)");
	writer.prepare("INSERT INTO messages VALUES(?)").run(whole);
	let read = "", at = 0;
	for (;;) {
		const { rows, note } = runSql(writer, `SELECT substr(text, ${at} + 1) AS text FROM messages`);
		const [, part = "", more] = /^([^]*?)(?:…\[\+(\d+) characters\])?$/.exec(String(rows[0]?.text)) ?? [];
		read += part;
		if (more === undefined) break;
		const offset = Number(/substr\(text, (\d+) \+ 1\)/.exec(note ?? "")?.[1]);
		assert.equal(offset + Number(more) + at, [...whole].length, "what is cut is counted from the whole text");
		at += offset;
	}
	assert.equal(read, whole);
	assert.equal(runSql(db, "SELECT 1 AS a").note, undefined);
});
