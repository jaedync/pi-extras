import assert from "node:assert/strict";
import { test } from "node:test";
import { dropOldResumes, IDLE_CHECK_MS, LOCAL_RESUME_TYPE, LocalIdleWait, openWait, RESTORE_MAX_AGE_MS, resumeText, type LocalWaitEntry } from "../lib/rate-limit-recovery/idle-wait.ts";
import { FALLBACK_RESEND_MS } from "../lib/rate-limit-recovery/local.ts";
import { clearRestart, markRestart } from "../lib/restart-intent.ts";

function fixture(answers: boolean[] = [true], fault: "ui" | "tick" | undefined = undefined) {
	let clock = 1_000_000;
	const records: LocalWaitEntry[] = [];
	const resumed: string[] = [];
	const ended: string[] = [];
	const lines: string[] = [];
	let cancelFromUi: (() => void) | undefined;
	let release: (() => void) | undefined;
	let held = false;
	const idle = new LocalIdleWait({
		resume: (content) => resumed.push(content),
		record: (entry) => records.push(entry),
		probe: async () => answers.shift() ?? true,
		// The real wait calls tick on each second, and a throw there rejects the wait.
		wait: async (ms, signal, tick) => {
			tick?.();
			if (held) await new Promise<void>((resolve) => { release = resolve; signal.addEventListener("abort", () => resolve(), { once: true }); });
			if (signal.aborted) return false;
			clock += ms;
			return true;
		},
		now: () => clock,
		ui: (_ctx, who, since, cancel) => {
			if (fault === "ui") throw new Error("synthetic UI failure");
			cancelFromUi = cancel; lines.push(`${who} since ${since}`);
			return { tick() { if (fault === "tick") throw new Error("synthetic tick failure"); }, close() { lines.push("closed"); } };
		},
		ended: (who, end) => ended.push(`${who}:${end}`),
	});
	const settle = () => new Promise((resolve) => setImmediate(resolve));
	return { idle, records, resumed, ended, lines, settle, hold: () => { held = true; }, release: () => release?.(), esc: () => cancelFromUi?.(), now: () => clock };
}
const ctx = {} as never;
const WAIT = { who: "fw01/qwen", baseUrl: "http://fw01:8000/v1", delayMs: 5_000, sinceMs: 900_000 };

test("the wait records an open entry, checks the server while idle, and starts the run again when it answers", async () => {
	const f = fixture([false, false, true]);
	f.idle.start(ctx, WAIT);
	assert.equal(f.records[0].state, "open", "the entry is written first, so a reload finds it");
	assert.equal(f.idle.waiting, true);
	for (let i = 0; i < 10 && !f.resumed.length; i++) await f.settle();
	assert.deepEqual(f.resumed, [resumeText("fw01/qwen")]);
	assert.deepEqual(f.ended, ["fw01/qwen:answered"]);
	assert.equal(f.records.at(-1)!.state, "closed");
	assert.equal(f.records.at(-1)!.end, "answered");
	assert.deepEqual(f.lines, ["fw01/qwen since 900000", "closed"]);
	assert.equal(f.idle.waiting, false);
});

test("Esc ends the wait: no run starts, and the entry is closed", async () => {
	const f = fixture();
	f.hold();
	f.idle.start(ctx, WAIT);
	await f.settle();
	f.esc();
	for (let i = 0; i < 5; i++) await f.settle();
	assert.deepEqual(f.resumed, []);
	assert.equal(f.records.at(-1)!.end, "cancelled");
	assert.equal(f.idle.waiting, false);
});

test("a stop (reload or shutdown) leaves the entry open for the next module and starts nothing", async () => {
	const f = fixture();
	f.hold();
	f.idle.start(ctx, WAIT);
	await f.settle();
	f.idle.stop();
	for (let i = 0; i < 5; i++) await f.settle();
	assert.deepEqual(f.resumed, []);
	assert.deepEqual(f.records.map((r) => r.state), ["open"]);
});

test("a restored wait checks at once and resumes; an old, closed or foreign entry is not restored", async () => {
	const f = fixture([true]);
	const open: LocalWaitEntry = { kind: "local-wait", state: "open", who: "fw01/qwen", baseUrl: "http://fw01:8000/v1", sinceMs: 1, at: f.now() - 60_000 };
	const entry = (data: unknown, customType = "rate-limit-recovery") => ({ type: "custom", customType, data });
	assert.deepEqual(openWait([entry(open)], "rate-limit-recovery", f.now()), open);
	assert.equal(openWait([entry(open), entry({ ...open, state: "closed" })], "rate-limit-recovery", f.now()), undefined);
	assert.equal(openWait([entry({ ...open, at: f.now() - RESTORE_MAX_AGE_MS })], "rate-limit-recovery", f.now()), undefined);
	assert.equal(openWait([entry(open, "other")], "rate-limit-recovery", f.now()), undefined);
	// Other kinds of entry of the same type do not hide the wait.
	assert.deepEqual(openWait([entry(open), entry({ kind: "connection-failure" })], "rate-limit-recovery", f.now()), open);
	f.idle.restore(ctx, open);
	for (let i = 0; i < 10 && !f.resumed.length; i++) await f.settle();
	assert.equal(f.resumed.length, 1);
});

test("a check that never answers still starts the run after the fallback time", async () => {
	const f = fixture(Array(200).fill(false));
	f.idle.start(ctx, WAIT);
	for (let i = 0; i < 400 && !f.resumed.length; i++) await f.settle();
	assert.equal(f.resumed.length, 1);
	assert.match(f.resumed[0], /still does not answer after 10 min/, "the text must not claim that the server answers");
	assert.doesNotMatch(f.resumed[0], /answers again/);
	assert.deepEqual(f.ended, ["fw01/qwen:timer"]);
	assert.ok(f.now() - 1_000_000 >= FALLBACK_RESEND_MS);
});

test("a second start replaces the first wait, which then starts nothing", async () => {
	const f = fixture();
	f.hold();
	f.idle.start(ctx, WAIT);
	await f.settle();
	f.idle.start(ctx, { ...WAIT, who: "fw01/other" });
	f.release();
	for (let i = 0; i < 10; i++) { f.release(); await f.settle(); }
	assert.ok(f.resumed.every((text) => text.includes("fw01/other")));
});

test("a restored wait writes a fresh open entry, so a long outage with reloads stays under the age limit", async () => {
	const f = fixture([false, true]);
	const old: LocalWaitEntry = { kind: "local-wait", state: "open", who: "fw01/qwen", baseUrl: "http://fw01:8000/v1", sinceMs: 1, at: f.now() - 47 * 3600_000 };
	f.idle.restore(ctx, old);
	assert.equal(f.records[0].state, "open");
	assert.equal(f.records[0].at, f.now());
	assert.equal(f.records[0].sinceMs, 1, "the outage clock goes on");
});

test("a stop for a shutdown writes the stop time; a plain stop writes nothing", async () => {
	const f = fixture();
	f.hold();
	f.idle.start(ctx, WAIT);
	await f.settle();
	f.idle.stop(true);
	assert.deepEqual(f.records.map((r) => r.state), ["open", "open"]);
	assert.equal(f.records[1].at, f.now());
	f.idle.stop(true);
	assert.equal(f.records.length, 2, "no wait, no entry");
});

for (const fault of ["ui", "tick"] as const) {
	test(`a failure of the live line (${fault}) does not stop the wait: the run still starts again`, async () => {
		const f = fixture([false, false, true], fault);
		f.idle.start(ctx, WAIT);
		for (let i = 0; i < 20 && !f.resumed.length; i++) await f.settle();
		assert.deepEqual(f.resumed, [resumeText("fw01/qwen")]);
		assert.equal(f.records.at(-1)!.state, "closed");
	});
}

test("only the last resume message stays in the model's context", () => {
	const resume = (n: number) => ({ role: "custom", customType: LOCAL_RESUME_TYPE, content: `r${n}` });
	const user = { role: "user", content: "task" };
	const other = { role: "custom", customType: "other", content: "x" };
	assert.equal(dropOldResumes([user, resume(1), other]), undefined, "one resume: nothing to drop");
	assert.equal(dropOldResumes([user, other]), undefined);
	assert.deepEqual(dropOldResumes([user, resume(1), other, resume(2), resume(3)]), [user, other, resume(3)]);
});

test("closeStale closes only an open last entry, and only with no wait going on", async () => {
	const custom = (data: unknown) => ({ type: "custom", customType: "rate-limit-recovery", data });
	const open: LocalWaitEntry = { kind: "local-wait", state: "open", who: WAIT.who, baseUrl: WAIT.baseUrl, sinceMs: WAIT.sinceMs, at: 1 };
	const closed: LocalWaitEntry = { ...open, state: "closed", end: "answered", at: 2 };
	const f = fixture();
	// The last local-wait entry decides; other entries in between do not.
	f.idle.closeStale([custom(open), custom({ kind: "paused" }), { type: "message" }], "rate-limit-recovery");
	assert.deepEqual(f.records, [{ ...open, state: "closed", end: "cancelled", at: f.now() }]);
	f.idle.closeStale([custom(open), custom(closed)], "rate-limit-recovery");
	f.idle.closeStale([], "rate-limit-recovery");
	f.idle.closeStale([{ type: "custom", customType: "other-extension", data: open }], "rate-limit-recovery");
	assert.equal(f.records.length, 1, "a closed last entry, no entry, or another extension's entry writes nothing");
	// A wait that goes on owns its open entry.
	f.hold();
	f.idle.start(ctx, WAIT);
	await f.settle();
	const before = f.records.length;
	f.idle.closeStale([custom(f.records.at(-1))], "rate-limit-recovery");
	assert.equal(f.records.length, before);
	assert.equal(f.idle.waiting, true);
	f.idle.cancel();
});

/** A wait that ends on the next macrotask, as a timer does, so a loop of checks cannot starve the event loop. */
function busyFixture() {
	const records: LocalWaitEntry[] = [];
	const resumed: string[] = [];
	const idle = new LocalIdleWait({
		resume: (content) => resumed.push(content), record: (entry) => records.push(entry), probe: async () => true,
		wait: (_ms, signal) => new Promise<boolean>((resolve) => setImmediate(() => resolve(!signal.aborted))),
		now: () => 1_000_000,
	});
	const settle = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve)); };
	return { idle, records, resumed, settle };
}

test("a server that answers while Pi is busy (a /tree summary) resumes only when Pi is idle", async () => {
	const f = busyFixture();
	let idle = false;
	f.idle.start({ isIdle: () => idle } as never, WAIT);
	await f.settle();
	assert.deepEqual(f.resumed, [], "no resume while Pi is busy");
	assert.equal(f.idle.waiting, true, "the wait goes on, so session_tree or a new run can end it");
	assert.equal(f.records.at(-1)!.state, "open");
	idle = true;
	await f.settle();
	assert.deepEqual(f.resumed, [resumeText("fw01/qwen")]);
	assert.equal(f.records.at(-1)!.state, "closed");
	assert.equal(f.idle.waiting, false);
});

test("a server that answers while Pi restarts for an update starts the run in the next Pi, once", async (t) => {
	t.after(clearRestart);
	const old = fixture([true]);
	// Asked just before the wait for idle: hold that one, as its second is a real one in use.
	const session = { isIdle: () => true, sessionManager: { getSessionFile: () => { old.hold(); return "/sessions/a.jsonl"; } } } as never;
	markRestart("/sessions/a.jsonl");
	old.idle.start(session, WAIT);
	for (let i = 0; i < 10; i++) await old.settle();
	assert.deepEqual(old.resumed, [], "the process that ends starts no run");
	old.idle.stop(true);
	for (let i = 0; i < 10; i++) await old.settle();
	assert.deepEqual(old.resumed, []);
	const open = openWait(old.records.map((data) => ({ type: "custom", customType: "rate-limit-recovery", data })), "rate-limit-recovery", old.now());
	assert.ok(open, "the next Pi finds the wait open");
	clearRestart();
	const next = fixture([true]);
	next.idle.restore(session, open);
	for (let i = 0; i < 10; i++) await next.settle();
	assert.equal(next.resumed.length, 1);
});

test("a cancel while the wait waits for Pi to be idle starts nothing", async () => {
	const f = busyFixture();
	f.idle.start({ isIdle: () => false } as never, WAIT);
	await f.settle();
	f.idle.cancel();
	await f.settle();
	assert.deepEqual(f.resumed, []);
	assert.equal(f.records.at(-1)!.state, "closed");
	assert.equal(f.idle.waiting, false);
});

test("a failed wait while Pi is busy closes the entry and starts nothing", async () => {
	const records: LocalWaitEntry[] = [];
	const resumed: string[] = [];
	const failures: unknown[] = [];
	let calls = 0;
	const idle = new LocalIdleWait({
		resume: (content) => resumed.push(content), record: (entry) => records.push(entry), probe: async () => true,
		// The first wait is the check delay; the next one, the check that Pi is idle, fails.
		wait: async () => { if (++calls > 1) throw new Error("synthetic timer failure"); return true; },
		now: () => 1_000_000, onFailure: (error) => failures.push(error),
	});
	idle.start({ isIdle: () => false } as never, WAIT);
	for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(resumed, []);
	assert.equal(records.at(-1)!.state, "closed");
	assert.equal(idle.waiting, false);
	assert.equal(failures.length, 1);
});

test("a model switch while Pi is busy resumes with the new model only when Pi is idle", async () => {
	const records: LocalWaitEntry[] = [];
	const resumed: string[] = [];
	let idle = false;
	const wait = new LocalIdleWait({
		resume: (content) => resumed.push(content), record: (entry) => records.push(entry), probe: async () => false,
		// The server checks never end on their own; the checks that Pi is idle end on the next macrotask.
		wait: (ms, signal) => new Promise<boolean>((resolve) => {
			if (ms === IDLE_CHECK_MS) { setImmediate(() => resolve(!signal.aborted)); return; }
			signal.addEventListener("abort", () => resolve(false), { once: true });
		}),
		now: () => 1_000_000,
	});
	const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve)); };
	wait.start({ isIdle: () => idle } as never, WAIT);
	await settle();
	wait.skip("fw01/other");
	await settle();
	assert.deepEqual(resumed, [], "no resume while Pi is busy");
	assert.equal(wait.waiting, true, "session_tree or a new run can still end the wait");
	assert.equal(records.at(-1)!.state, "open");
	idle = true;
	await settle();
	assert.equal(resumed.length, 1);
	assert.match(resumed[0]!, /model changed/);
	assert.equal(records.at(-1)!.state, "closed");
	assert.equal(wait.waiting, false);
});

test("a context whose isIdle fails is reported and counts as idle, so the owed resume still comes", async () => {
	const resumed: string[] = [];
	const failures: unknown[] = [];
	const idle = new LocalIdleWait({
		resume: (content) => resumed.push(content), record: () => {}, probe: async () => true,
		wait: async () => true, now: () => 1_000_000, onFailure: (error) => failures.push(error),
	});
	idle.start({ isIdle: () => { throw new Error("stale context"); } } as never, WAIT);
	for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(resumed, [resumeText("fw01/qwen")]);
	assert.equal(failures.length, 1);
	assert.match(String(failures[0]), /stale context/);
});

test("a wait that starts in a run resumes only after settled(); settled(true) ends it with no resume", async () => {
	const f = busyFixture();
	f.idle.start({ isIdle: () => true } as never, WAIT, true);
	await f.settle();
	assert.deepEqual(f.resumed, [], "Pi looks idle, but the run has not settled for us");
	assert.equal(f.idle.waiting, true);
	f.idle.settled(false);
	await f.settle();
	assert.deepEqual(f.resumed, [resumeText("fw01/qwen")]);

	const g = busyFixture();
	g.idle.start({ isIdle: () => true } as never, WAIT, true);
	await g.settle();
	g.idle.settled(true);
	await g.settle();
	assert.deepEqual(g.resumed, [], "an aborted run ends the wait");
	assert.equal(g.records.at(-1)!.state, "closed");
	assert.equal(g.idle.waiting, false);
});

test("a switch away and back to the waited-for model during a deferred resume checks the server again", async () => {
	const records: LocalWaitEntry[] = [];
	const resumed: string[] = [];
	let probes = 0;
	let idle = false;
	const wait = new LocalIdleWait({
		resume: (content) => resumed.push(content), record: (entry) => records.push(entry),
		probe: async () => { probes++; return false; },
		// The checks that Pi is idle and a zero delay end on the next macrotask; other waits never end on their own.
		wait: (ms, signal) => new Promise<boolean>((resolve) => {
			if (ms === IDLE_CHECK_MS || ms === 0) { setImmediate(() => resolve(!signal.aborted)); return; }
			signal.addEventListener("abort", () => resolve(false), { once: true });
		}),
		now: () => 1_000_000,
	});
	const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve)); };
	wait.start({ isIdle: () => idle } as never, WAIT);
	await settle();
	wait.skip("fw01/other");
	await settle();
	const before = probes;
	wait.skip("fw01/qwen");
	await settle();
	idle = true;
	await settle();
	assert.deepEqual(resumed, [], "no 'model changed' resume to a server that no check saw answer");
	assert.equal(wait.waiting, true);
	assert.equal(records.at(-1)!.state, "open");
	assert.ok(probes > before, "the server checks run again");
});
