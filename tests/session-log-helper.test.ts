/** The helper process: its limits, its read-only connection, and several of them on one index. */
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, openSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync, writeSync, closeSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { tryLock } from "../lib/file-lock.ts";
import { ask, type AskOptions, startBuild, stopBuild } from "../lib/session-log/client.ts";
import type { Answer, Job } from "../lib/session-log/protocol.ts";
import { openForReading } from "../lib/session-log/query.ts";
import { refresh } from "../lib/session-log/refresh.ts";
import { closeIndex, openIndex } from "../lib/session-log/store.ts";
import { assistant, header, type SessionPlace, sessionPlace, user } from "./support/session-files.ts";

const ENDLESS = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT count(*) FROM n";

interface Place extends SessionPlace {
	readonly place: Pick<Job, "index" | "source">;
	query(sql: string, options?: AskOptions): Promise<Answer>;
	op(op: "build" | "status" | "delete", options?: AskOptions): Promise<Answer>;
}

function setup(t: { after(done: () => Promise<void>): void }, files = 3): Place {
	const world = sessionPlace();
	const place = { index: join(world.dir, "cache", "session-log", "index.db"), source: { root: world.root, exclude: [] } };
	for (let i = 0; i < files; i++) world.write(`--work-app--/2026_s${i}.jsonl`, header(`s${i}`, i) + user(`u${i}`, 10 + i, `question ${i} about op01-host`) + assistant(`a${i}`, 20 + i, `answer ${i}`));
	t.after(async () => { await stopBuild(place.index); world.done(); });
	return { ...world, place, query: (sql, options) => ask({ ...place, op: "query", sql }, options), op: (op, options) => ask({ ...place, op }, options) };
}

function rowsOf(answer: Answer) {
	if (answer.kind !== "rows") return assert.fail(JSON.stringify(answer));
	return answer.rows;
}
const errorOf = (answer: Answer): string => (answer.kind === "error" ? answer.message : assert.fail(JSON.stringify(answer)));

/** Asks until the build in the background is done. */
async function untilRows(work: () => Promise<Answer>): Promise<Answer> {
	for (;;) {
		const answer = await work();
		if (answer.kind !== "building") return answer;
	}
}

test("the first query of a small collection makes the index and answers; its files are the user's alone", async (t) => {
	const log = setup(t);
	assert.deepEqual(rowsOf(await log.query("SELECT session, seq, role, text FROM messages WHERE session = 's1' ORDER BY seq")), [
		{ session: "s1", seq: 1, role: "user", text: "question 1 about op01-host" }, { session: "s1", seq: 2, role: "assistant", text: "answer 1" },
	]);
	const folder = join(log.place.index, "..");
	if (process.platform !== "win32") {
		assert.equal(statSync(folder).mode & 0o777, 0o700);
		for (const name of readdirSync(folder)) assert.equal(statSync(join(folder, name)).mode & 0o777, 0o600, name);
	}
	assert.ok(!existsSync(`${log.place.index}.lock`), "the lock is given back");
	log.append("--work-app--/2026_s1.jsonl", user("u9", 90, "one more"));
	assert.deepEqual(rowsOf(await log.query("SELECT text FROM messages WHERE session = 's1' AND seq = 3")), [{ text: "one more" }], "the next query sees what is new");
});

test("SQLite itself refuses every write on the connection of a query, and loads no extension", (t) => {
	const log = setup(t);
	const db = openIndex(log.place.index);
	refresh(db, log.place.source);
	closeIndex(db);
	const reader = openForReading(log.place.index);
	t.after(async () => reader.close());
	for (const sql of ["DELETE FROM msg", "INSERT INTO meta VALUES('a', 'b')", "UPDATE msg SET text = ''", "DROP TABLE msg", "CREATE TABLE x(a)", "PRAGMA user_version = 7", "INSERT INTO messages_fts(messages_fts) VALUES('rebuild')"]) {
		assert.throws(() => reader.exec(sql), /readonly|read-only|not authorized|query_only/i, sql);
	}
	assert.throws(() => reader.exec("SELECT load_extension('/tmp/x.so')"), /not authorized|no such function/);
	assert.throws(() => reader.exec(`ATTACH '${join(log.dir, "new.db")}' AS x; CREATE TABLE x.t(a)`));
	assert.ok(!existsSync(join(log.dir, "new.db")));
});

test("a query that never ends is stopped, and an abort stops one at once; no process stays", async (t) => {
	const log = setup(t);
	const children: ChildProcess[] = [];
	const onStart = (child: ChildProcess): void => { children.push(child); };
	await log.query("SELECT 1");
	assert.match(errorOf(await log.query(ENDLESS, { limits: { queryMs: 300 }, onStart })), /stopped after 0\.3 seconds.*messages_fts MATCH/);
	const abort = new AbortController();
	const asked = log.query(ENDLESS, { signal: abort.signal, onStart: (child) => { onStart(child); abort.abort(); } });
	await assert.rejects(asked, { name: "AbortError" });
	assert.equal(children.length, 2);
	assert.ok(children.every((child) => child.exitCode !== null || child.signalCode !== null));
	assert.deepEqual(rowsOf(await log.query("SELECT 1 AS a")), [{ a: 1 }], "the index is whole");
});

test("a query that takes too much memory is stopped", async (t) => {
	const log = setup(t);
	await log.query("SELECT 1");
	const big = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT hex(randomblob(500)) AS h FROM n ORDER BY h";
	assert.match(errorOf(await log.query(big, { limits: { memoryMb: 400, queryMs: 50_000 } })), /more than 400 MB of memory/);
});

test("the helper ends when Pi is killed in the middle of a query", { skip: process.platform === "win32" }, async (t) => {
	const log = setup(t);
	await log.query("SELECT 1");
	const client = fileURLToPath(new URL("../lib/session-log/client.ts", import.meta.url));
	const script = `import { ask } from ${JSON.stringify(client)};
		ask(${JSON.stringify({ ...log.place, op: "query", sql: ENDLESS })}, { limits: { queryMs: 600_000 }, onStart: (child) => console.log(child.pid) });`;
	const pi = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
	const [line] = await once(pi.stdout.setEncoding("utf8"), "data");
	const helper = Number(line);
	assert.ok(helper > 0);
	pi.kill("SIGKILL");
	await once(pi, "close");
	const isAlive = (): boolean => {
		try {
			return process.kill(helper, 0);
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
			throw error;
		}
	};
	while (isAlive()) await new Promise((resolve) => { setImmediate(resolve); });
});

test("mistakes in the SQL say what to do, and never quote a session", async (t) => {
	const log = setup(t);
	log.append("--work-app--/2026_s0.jsonl", '{"type":"message","broken private words\n');
	const match = (terms: string) => `SELECT rowid FROM messages_fts WHERE messages_fts MATCH '${terms}'`;
	assert.match(errorOf(await log.query(match("op01-host"))), /MATCH '"op01-host" AND retr\*'/);
	assert.match(errorOf(await log.query(match("AND ("))), /double quotes/);
	assert.match(errorOf(await log.query("SELECT body FROM messages")), /no such column: body.*description/);
	assert.match(errorOf(await log.query("SELECT 1; DELETE FROM msg")), /Only one statement/);
	assert.equal(rowsOf(await log.query(match('"op01-host"'))).length, 3);
	const hits = await ask({ ...log.place, op: "search", words: "op01-host question" });
	assert.equal(rowsOf(hits).length, 3);
	assert.match(JSON.stringify(rowsOf(hits)[0]), /\[op01-host\]/);
	const none = await ask({ ...log.place, op: "search", words: "question zebra" });
	assert.ok(none.kind === "rows" && /all of these words/.test(none.text));
});

test("a large first build runs in the background; until it is done nothing is searched, and it says how far it is", async (t) => {
	const log = setup(t, 30);
	const limits = { quickBytes: 100 };
	assert.deepEqual(await log.query("SELECT 1", { limits }), { kind: "building" });
	startBuild(log.place);
	startBuild(log.place);
	assert.deepEqual(rowsOf(await untilRows(() => log.query("SELECT count(*) AS n FROM messages", { limits }))), [{ n: 60 }]);
	log.append("--work-app--/2026_s1.jsonl", user("u9", 90, "more than the limit ".repeat(20)));
	const behind = await log.query("SELECT count(*) AS n FROM messages", { limits });
	assert.ok(behind.kind === "rows" && behind.build, "the old index answers");
	assert.match(behind.note ?? "", /behind by 1 session files \(1 MB\)/);
	const status = await log.op("status");
	assert.ok(status.kind === "status" && status.complete && status.messages === 60 && status.sessions === 30 && status.behind.files === 1 && status.bytes > 0);
});

test("many helpers at once, while sessions grow and a build is killed, leave the index that a fresh build makes", async (t) => {
	const log = setup(t, 12);
	const pid = { child: undefined as ChildProcess | undefined };
	const killed = log.op("build", { onStart: (child) => { pid.child = child; } });
	const count = "SELECT count(*) AS n FROM messages";
	const asks = Array.from({ length: 6 }, async (_, i) => {
		log.append(`--work-app--/2026_s${i}.jsonl`, user(`x${i}`, 100 + i, `late ${i}`));
		if (i === 2) pid.child?.kill("SIGKILL");
		return untilRows(() => log.query(count));
	});
	const ended = await Promise.allSettled([killed, ...asks]);
	for (const each of ended.slice(1)) assert.equal(each.status, "fulfilled");
	assert.deepEqual(rowsOf(await log.query(count)), [{ n: 30 }]);
	const fresh = openIndex(join(log.dir, "fresh.db"));
	const steps = openIndex(log.place.index);
	t.after(async () => { fresh.close(); steps.close(); });
	refresh(fresh, log.place.source);
	const all = "SELECT session, seq, time, role, text, copy FROM messages ORDER BY session, seq";
	assert.deepEqual(steps.prepare(all).all(), fresh.prepare(all).all());
	steps.exec("INSERT INTO messages_fts(messages_fts, rank) VALUES('integrity-check', 1)");
});

test("while another process holds the lock, a complete index answers with a note and a missing one waits", async (t) => {
	const log = setup(t);
	const limits = { lockMs: 50 };
	const hold = () => tryLock(`${log.place.index}.lock`) ?? assert.fail("the lock is taken");
	await log.op("build");
	const lock = hold();
	log.append("--work-app--/2026_s1.jsonl", user("u9", 90, "new"));
	const answer = await log.query("SELECT count(*) AS n FROM messages", { limits });
	assert.deepEqual(rowsOf(answer), [{ n: 6 }]);
	assert.ok(answer.kind === "rows" && !answer.build && /behind by 1/.test(answer.note ?? ""));
	assert.match(errorOf(await log.op("delete", { limits })), /Another Pi session is building/);
	lock.release();
	assert.deepEqual(await log.op("delete"), { kind: "done" });
	const again = hold();
	assert.deepEqual(await log.query("SELECT 1", { limits }), { kind: "building" });
	again.release();
});

test("delete removes every file of the index", async (t) => {
	const log = setup(t);
	assert.deepEqual(await log.op("delete"), { kind: "done" }, "there is none yet");
	await log.query("SELECT 1");
	assert.deepEqual(await log.op("delete"), { kind: "done" });
	assert.deepEqual(readdirSync(join(log.place.index, "..")), []);
	assert.equal(rowsOf(await log.query("SELECT text FROM messages")).length, 6, "the next call makes a new one");
});

test("a damaged index is made anew", async (t) => {
	const log = setup(t);
	await log.query("SELECT 1");
	rmSync(`${log.place.index}-wal`, { force: true });
	rmSync(`${log.place.index}-shm`, { force: true });
	writeFileSync(log.place.index, "this is no database, and it is long enough to be read as one. ".repeat(100));
	assert.equal(rowsOf(await untilRows(() => log.query("SELECT text FROM messages"))).length, 6);
	// Damage that only a look at the messages meets.
	await log.op("build");
	const size = statSync(log.place.index).size, fd = openSync(log.place.index, "r+");
	for (let at = 4096 * 2; at < size; at += 4096) writeSync(fd, Buffer.alloc(64, 0xff), 0, 64, at);
	closeSync(fd);
	utimesSync(log.place.index, 1, 1);
	assert.equal(rowsOf(await untilRows(() => log.query("SELECT text FROM messages"))).length, 6);
});
