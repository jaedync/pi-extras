/** One helper process: its answer, its limits and its end. */
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { user } from "./support/session-files.ts";
import { errorOf, helperPlace, rowsOf } from "./support/session-log-place.ts";

const ENDLESS = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT count(*) FROM n";

test("the first query of a small collection makes the index and answers; its files are the user's alone", async (t) => {
	const log = helperPlace(t);
	assert.deepEqual(rowsOf(await log.query("SELECT session, seq, role, text FROM messages WHERE session = 's1' ORDER BY seq")), [
		{ session: "s1", seq: 1, role: "user", text: "question 1 about web-host" }, { session: "s1", seq: 2, role: "assistant", text: "answer 1" },
	]);
	const folder = join(log.place.index, "..");
	if (process.platform !== "win32") {
		assert.equal(statSync(folder).mode & 0o777, 0o700);
		for (const name of readdirSync(folder)) assert.equal(statSync(join(folder, name)).mode & 0o777, 0o600, name);
	}
	assert.ok(!existsSync(`${log.place.index}.lock`), "the lock is given back");
	log.append("--work-app--/2026_s1.jsonl", `{"type":"message","broken private words\n${user("u9", 90, "one more")}`);
	assert.deepEqual(rowsOf(await log.query("SELECT text FROM messages WHERE session = 's1' AND seq = 3")), [{ text: "one more" }], "the next query sees what is new");
});

test("a query that never ends is stopped, and an abort stops one at once; no process stays", async (t) => {
	const log = helperPlace(t);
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
	const log = helperPlace(t);
	await log.query("SELECT 1");
	const big = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT hex(randomblob(500)) AS h FROM n ORDER BY h";
	assert.match(errorOf(await log.query(big, { limits: { memoryMb: 250, queryMs: 50_000 } })), /more than 250 MB of memory/);
});

test("the helper ends when Pi is killed in the middle of a query", { skip: process.platform === "win32" }, async (t) => {
	const log = helperPlace(t);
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

test("parseHelperAnswer rejects malformed stdout instead of crashing", async () => {
	const { parseHelperAnswer } = await import("../lib/session-log/client.ts");
	assert.throws(() => parseHelperAnswer("not-json\n"), SyntaxError);
	assert.deepEqual(parseHelperAnswer('{"kind":"error","message":"ok"}\n'), { kind: "error", message: "ok" });
});

