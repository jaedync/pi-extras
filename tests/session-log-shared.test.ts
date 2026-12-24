/** Several helper processes on one index: a build in the background, a lock that another process holds, and an index that is deleted or damaged. */
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { closeSync, openSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { tryLock } from "../lib/file-lock.ts";
import { ask, startBuild } from "../lib/session-log/client.ts";
import { refresh } from "../lib/session-log/refresh.ts";
import { openIndex } from "../lib/session-log/store.ts";
import { user } from "./support/session-files.ts";
import { errorOf, helperPlace, rowsOf, untilRows } from "./support/session-log-place.ts";

test("a large first build runs in the background; until it is done nothing is searched, and it says how far it is", async (t) => {
	const log = helperPlace(t, 30);
	const limits = { quickBytes: 100 };
	assert.deepEqual(await log.query("SELECT 1", { limits }), { kind: "building" });
	startBuild(log.place);
	startBuild(log.place);
	assert.deepEqual(rowsOf(await untilRows(() => log.query("SELECT count(*) AS n FROM messages", { limits }))), [{ n: 60 }]);
	log.append("--work-app--/2026_s1.jsonl", user("u9", 90, "more than the limit ".repeat(20)));
	const behind = await log.query("SELECT count(*) AS n FROM messages", { limits });
	assert.ok(behind.kind === "rows" && behind.build, "the old index answers");
	assert.match(behind.note ?? "", /behind by 1 session file \(1 MB\)/);
	const status = await log.op("status");
	assert.ok(status.kind === "status" && status.complete && status.messages === 60 && status.sessions === 30 && status.behind.files === 1 && status.bytes > 0);
});

test("many helpers at once, while sessions grow and a build is killed, leave the index that a fresh build makes", async (t) => {
	const log = helperPlace(t, 12);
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
	const log = helperPlace(t);
	const limits = { lockMs: 50 };
	const hold = () => tryLock(`${log.place.index}.lock`) ?? assert.fail("the lock is taken");
	await log.op("build");
	const lock = hold();
	log.append("--work-app--/2026_s1.jsonl", user("u9", 90, "new"));
	const answer = await log.query("SELECT count(*) AS n FROM messages", { limits });
	assert.deepEqual(rowsOf(answer), [{ n: 6 }]);
	assert.ok(answer.kind === "rows" && !answer.build && /behind by 1/.test(answer.note ?? ""));
	assert.match(errorOf(await log.op("delete", { limits })), /Another Pi session is building an index/);
	lock.release();
	assert.deepEqual(await log.op("delete"), { kind: "done" });
	const again = hold();
	assert.deepEqual(await log.query("SELECT 1", { limits }), { kind: "building" });
	again.release();
});

test("delete removes every file of the index", async (t) => {
	const log = helperPlace(t);
	assert.deepEqual(await log.op("delete"), { kind: "done" }, "there is none yet");
	await log.query("SELECT 1");
	// The index of a project with a `sessionDir` of its own has the same sessions too.
	await ask({ index: join(log.place.index, "..", "other.db"), source: { ...log.place.source, sessionDir: log.root }, op: "build" });
	assert.deepEqual(await log.op("delete"), { kind: "done" });
	assert.deepEqual(readdirSync(join(log.place.index, "..")), []);
	assert.equal(rowsOf(await log.query("SELECT text FROM messages")).length, 6, "the next call makes a new one");
});

test("a damaged index is made anew", async (t) => {
	const log = helperPlace(t);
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
