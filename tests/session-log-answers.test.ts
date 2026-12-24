/** What an answer leaves out, and that it says so: deleted and excluded sessions, places that were not read, and calls that end early. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { tryLock } from "../lib/file-lock.ts";
import { ask, startBuild } from "../lib/session-log/client.ts";
import { type Answer, type Job, LIMITS } from "../lib/session-log/protocol.ts";
import { closeIndex, openIndex } from "../lib/session-log/store.ts";
import { openForReading } from "../lib/session-log/query.ts";
import { assistant, header, user } from "./support/session-files.ts";
import { errorOf, helperPlace, rowsOf, untilRows } from "./support/session-log-place.ts";

const TEXTS = "SELECT text FROM messages WHERE role = 'user' ORDER BY session, seq";
const many = (id: string, count: number, text: string): string => header(id) + Array.from({ length: count }, (_, i) => user(`${id}-${i}`, i, `${text} ${i}`)).join("");

test("more messages to take out than a call has time for go in the background, and no call answers before", async (t) => {
	const log = helperPlace(t);
	const limits = { quickMessages: 5 };
	log.write("--old--/2026_big.jsonl", many("big", 20, "zanzibar"));
	assert.equal(rowsOf(await log.query(TEXTS)).length, 23);
	rmSync(join(log.root, "--old--"), { recursive: true });
	const status = await log.op("status");
	assert.ok(status.kind === "status" && status.behind.messages === 20, JSON.stringify(status));
	assert.deepEqual(await log.query(TEXTS, { limits }), { kind: "building" }, "the progress of the last build is not that of the next");
	startBuild(log.place);
	assert.equal(rowsOf(await untilRows(() => log.query(TEXTS, { limits }))).length, 3);
});

test("a deleted or excluded session does not answer, also when much is new", async (t) => {
	const log = helperPlace(t);
	const limits = { quickBytes: 2_000 };
	await log.op("build");
	rmSync(join(log.root, "--work-app--/2026_s1.jsonl"));
	log.write("--work-app--/2026_new.jsonl", header("new") + user("n", 1, "new ".repeat(1_000)));
	const answer = await log.query(TEXTS, { limits });
	assert.deepEqual(rowsOf(answer), [{ text: "question 0 about op01-host" }, { text: "question 2 about op01-host" }]);
	assert.ok(answer.kind === "rows" && answer.build && /behind by 1 session file/.test(answer.note ?? ""));
});

test("while another process holds the lock, a deleted session does not answer", async (t) => {
	const log = helperPlace(t);
	const limits = { lockMs: 50 };
	await log.op("build");
	rmSync(join(log.root, "--work-app--/2026_s1.jsonl"));
	const lock = tryLock(`${log.place.index}.lock`) ?? assert.fail("the lock is taken");
	assert.equal((await log.query(TEXTS, { limits })).kind, "building");
	lock.release();
	assert.equal(rowsOf(await log.query(TEXTS, { limits })).length, 2);
});

test("no folder of sessions is an error, not a search without a hit", async (t) => {
	const log = helperPlace(t);
	await log.query("SELECT 1");
	renameSync(log.root, `${log.root}.away`);
	assert.match(errorOf(await ask({ ...log.place, op: "search", words: "question" })), /no folder of sessions at .+sessions/);
	renameSync(`${log.root}.away`, log.root);
	assert.equal(rowsOf(await log.query(TEXTS)).length, 3);
});

test("the answer counts the places and messages that were not searched", { skip: process.getuid?.() === 0 || process.platform === "win32" }, async (t) => {
	const log = helperPlace(t);
	const search = () => ask({ ...log.place, op: "search", words: "zebra" });
	const note = async (): Promise<string | undefined> => { const answer = await search(); return answer.kind === "rows" ? answer.note : assert.fail(JSON.stringify(answer)); };
	assert.equal(await note(), undefined);
	log.write("--closed--/2026_c.jsonl", header("c") + user("c", 1, "zebra"));
	mkdirSync(join(log.dir, "outside"));
	symlinkSync(join(log.dir, "outside"), join(log.root, "--link--"));
	symlinkSync(log.write("--closed-file--/2026_d.jsonl", header("d") + user("d", 1, "zebra")), join(log.root, "2026_link.jsonl"));
	chmodSync(join(log.root, "--closed--"), 0);
	chmodSync(join(log.root, "--closed-file--/2026_d.jsonl"), 0);
	log.write("--work-app--/2026_long.jsonl", header("long") + user("e", 1, `zebra ${"x".repeat(33 * 1024 * 1024)}`));
	assert.equal(await note(), "Not searched: 2 files or folders that can't be read, 2 links, 1 message over 32 MB.");
	const answer = await search();
	assert.ok(answer.kind === "rows" && /^No message has all of these words.*\n\(Not searched: /.test(answer.text));
	chmodSync(join(log.root, "--closed--"), 0o700);
});

test("the words of removed messages leave the file in the background, also when that is killed on its way", { skip: process.platform === "win32" }, async (t) => {
	const log = helperPlace(t);
	// The full-text index leaves out what a word has in common with the one before it, so these differ from the start.
	const wordsOf = (id: string): string[] => Array.from({ length: 4_000 }, (_, i) => createHash("sha256").update(id + i).digest("hex").slice(0, 24));
	const words = wordsOf("old"), kept = wordsOf("kept");
	const inTens = (all: readonly string[]): string[] => Array.from({ length: all.length / 10 }, (_, i) => all.slice(i * 10, i * 10 + 10).join(" "));
	log.write("--old--/2026_big.jsonl", header("big") + inTens(words).map((text, i) => user(`w${i}`, i, `${text} plans`)).join(""));
	log.write("--work-app--/2026_kept.jsonl", header("kept") + inTens(kept).map((text, i) => assistant(`k${i}`, i, text)).join(""));
	await log.op("build");
	const db = openIndex(log.place.index);
	// Now and then FTS5 does such work of its own accord, which would leave none for this test.
	db.exec("INSERT INTO messages_fts(messages_fts, rank) VALUES('automerge', 0)");
	closeIndex(db);
	const left = (): string[] => {
		const bytes = [log.place.index, `${log.place.index}-wal`].filter((path) => existsSync(path)).map((path) => readFileSync(path, "latin1")).join("");
		return words.filter((word) => bytes.includes(word.slice(8)));
	};
	const isDirty = async (): Promise<boolean> => { const status = await log.op("status"); return status.kind === "status" ? status.behind.isDirty : assert.fail(JSON.stringify(status)); };
	rmSync(join(log.root, "--old--"), { recursive: true });
	const answer = await log.query(TEXTS);
	assert.ok(rowsOf(answer).length === 3 && answer.kind === "rows" && answer.build, "the call is done, and leaves work for the background");
	assert.ok(left().length > 0 && await isDirty());

	const [refreshFile, storeFile] = ["refresh.ts", "store.ts"].map((name) => JSON.stringify(new URL(`../lib/session-log/${name}`, import.meta.url)));
	const script = `import { refresh } from ${refreshFile}; import { openIndex } from ${storeFile};
		let commits = 0;
		refresh(openIndex(${JSON.stringify(log.place.index)}), ${JSON.stringify(log.place.source)}, { commitPages: 1, onCommit: () => { if (++commits === 5) process.kill(process.pid, "SIGKILL"); } });`;
	const [, signal] = await once(spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", script], { stdio: "inherit" }), "close");
	assert.equal(signal, "SIGKILL", "it was still at work");
	assert.ok(left().length > 0 && await isDirty());

	const again = await log.query(TEXTS);
	assert.ok(again.kind === "rows" && again.build, "the next call asks for the rest");
	await log.op("build");
	assert.deepEqual(left(), []);
	assert.equal(await isDirty(), false);
	const after = await log.query(TEXTS);
	assert.ok(rowsOf(after).length === 3 && after.kind === "rows" && !after.build);
	db.open();
	db.exec("INSERT INTO messages_fts(messages_fts, rank) VALUES('integrity-check', 1); CREATE VIRTUAL TABLE temp.word USING fts5vocab(main, messages_fts, 'row')");
	assert.deepEqual(db.prepare("SELECT term FROM temp.word WHERE term IN ('plans', 'question') ORDER BY term").all().map(({ term }) => term), ["question"]);
	closeIndex(db);
});

test("removed text leaves the file at the next call after the reader that kept it there", async (t) => {
	const log = helperPlace(t);
	log.write("--old--/2026_big.jsonl", many("big", 50, "zanzibar"));
	await log.query("SELECT 1");
	const isIn = (): boolean => readFileSync(log.place.index, "latin1").includes("zanzibar");
	const reader = openForReading(log.place.index), rows = reader.prepare("SELECT text FROM messages").iterate();
	rows.next();
	rmSync(join(log.root, "--old--"), { recursive: true });
	assert.equal(rowsOf(await log.query(TEXTS)).length, 3);
	await log.op("build");
	assert.ok(isIn(), "the reader still needs it");
	rows.return?.();
	reader.close();
	await log.query("SELECT 1");
	assert.ok(!isIn());
	assert.equal(statSync(`${log.place.index}-wal`, { throwIfNoEntry: false })?.size ?? 0, 0);
});

test("an abort ends a call that still waits for its turn", async (t) => {
	const log = helperPlace(t);
	await log.query("SELECT 1");
	const endless = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT count(*) FROM n";
	const stop = new AbortController(), leave = new AbortController();
	const order: string[] = [];
	const busy = [1, 2].map(() => log.query(endless, { signal: stop.signal, limits: { queryMs: 60_000 } }).catch(() => order.push("busy")));
	const waits = log.query("SELECT 1", { signal: leave.signal, onStart: () => order.push("started") }).catch(() => order.push("left"));
	leave.abort();
	await waits;
	stop.abort();
	await Promise.all(busy);
	assert.deepEqual(order, ["left", "busy", "busy"]);
	assert.deepEqual(rowsOf(await log.query("SELECT 1 AS a")), [{ a: 1 }], "the turns are given back");
});

test("on a full disk a query still answers, and delete works", { skip: process.platform === "win32" }, async (t) => {
	const log = helperPlace(t);
	await log.query("SELECT 1");
	// What a reader was in the way of moving into the index file.
	const writer = new DatabaseSync(log.place.index);
	t.after(() => writer.close());
	writer.exec("INSERT INTO meta VALUES('test', 'test')");
	assert.ok(statSync(`${log.place.index}-wal`).size > 0);
	const helper = fileURLToPath(new URL("../lib/session-log/helper.ts", import.meta.url));
	// No file may grow, as on a full disk.
	const ask = async (job: Job): Promise<Answer> => {
		const child = spawn("sh", ["-c", 'ulimit -f 0; exec "$0" --disable-warning=ExperimentalWarning "$1"', process.execPath, helper], { stdio: ["pipe", "pipe", "ignore"] });
		child.stdin.write(`${JSON.stringify({ job, limits: LIMITS })}\n`);
		const [line] = await once(child.stdout.setEncoding("utf8"), "data");
		return JSON.parse(line);
	};
	assert.equal(rowsOf(await ask({ ...log.place, op: "query", sql: TEXTS })).length, 3);
	assert.deepEqual(await ask({ ...log.place, op: "delete" }), { kind: "done" });
	assert.ok(!existsSync(log.place.index));
	assert.deepEqual(readdirSync(dirname(log.place.index)), []);
});
