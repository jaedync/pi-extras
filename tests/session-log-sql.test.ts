import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { searchMatch, sqlProblem } from "../lib/session-log/sql.ts";

test("one SELECT or WITH statement passes, whatever its case, comments and end", () => {
	for (const sql of [
		"SELECT 1",
		"  select time from messages;  ",
		"-- newest first\nSELECT 1 /* ; */ ; -- done",
		"WITH hits AS (SELECT 1 AS a) SELECT a FROM hits",
		"with recursive n(i) as (select 1 union all select i + 1 from n where i < 3) select i from n",
		"SELECT ';' AS a, \"delete\" FROM (SELECT 1 AS \"delete\")",
		"SELECT replace(text, 'a', 'b') FROM messages",
		"WITH a AS (SELECT 1) SELECT replace('delete', 'x', 'y') FROM a",
		"SELECT 'it''s; DROP TABLE x'",
		"SELECT text FROM messages WHERE text LIKE '%ATTACH%' OR text = 'PRAGMA'",
	]) assert.equal(sqlProblem(sql), undefined, sql);
});

test("anything else is refused before SQLite sees it", () => {
	const refused: Array<[string, RegExp]> = [
		["", /empty/],
		[" -- only a comment", /empty/],
		["ATTACH 'x.db' AS x", /one SELECT/],
		["PRAGMA query_only = 0", /one SELECT/],
		["DELETE FROM msg", /one SELECT/],
		["EXPLAIN SELECT 1", /one SELECT/],
		["VACUUM INTO 'copy.db'", /one SELECT/],
		["SELECT 1; ATTACH 'x.db' AS x", /one statement/],
		["SELECT 1;;SELECT 2", /one statement/],
		["SELECT 1 /* a */; /* b */ PRAGMA user_version = 3", /one statement/],
		["WITH a AS (SELECT 1) DELETE FROM msg", /DELETE/],
		["WITH a AS (SELECT 1) INSERT INTO msg SELECT 1", /INSERT/],
		["WITH a AS (SELECT 1) UPDATE msg SET text = ''", /UPDATE/],
		["WITH a AS (SELECT 1) REPLACE INTO msg SELECT 1", /REPLACE/],
		["SELECT load_extension('/tmp/x.so')", /load_extension/],
		["SELECT \"LOAD_extension\"('/tmp/x.so')", /load_extension/],
		["SELECT [load_extension]('/tmp/x.so')", /load_extension/],
		["SELECT 1 \0; ATTACH 'x' AS y", /NUL/],
		["SELECT 'open", /not closed/],
		["SELECT 1 /* open", /not closed/],
	];
	for (const [sql, reason] of refused) assert.match(sqlProblem(sql) ?? "(allowed)", reason, sql);
});

test("plain search words become a safe FTS5 query: all words, phrases and prefixes", () => {
	assert.equal(searchMatch("rate limit"), '"rate" "limit"');
	assert.equal(searchMatch('  "rate limit"  retry* '), '"rate limit" "retry"*');
	assert.equal(searchMatch("op01-host foo.ts:12 don't"), '"op01-host" "foo.ts:12" "don\'t"');
	assert.equal(searchMatch('5" screen'), '"5" "screen"');
	assert.equal(searchMatch("AND NOT ( - *"), '"AND" "NOT"', "operators are words, and marks alone are dropped");
	assert.equal(searchMatch(" - * "), undefined);
	assert.equal(searchMatch(""), undefined);
});

test("SQLite accepts every query that searchMatch makes", () => {
	const db = new DatabaseSync(":memory:");
	db.exec("CREATE VIRTUAL TABLE t USING fts5(text); INSERT INTO t VALUES ('we set the rate limit in op01-host for don''t')");
	const count = (words: string) => db.prepare("SELECT count(*) AS n FROM t WHERE t MATCH ?").get(searchMatch(words) ?? "")?.n;
	assert.equal(count("op01-host rate"), 1);
	assert.equal(count('"rate limit" ho*'), 1);
	assert.equal(count("limit rate"), 1);
	assert.equal(count('"limit rate"'), 0);
	for (const odd of ['"', '""', 'a"b"c', "^x", "a:b", "{a}", "NEAR(a b)", "\u0000x", "日本語 é", "x*y*"]) if (searchMatch(odd)) assert.equal(typeof count(odd), "number", odd);
	db.close();
});
