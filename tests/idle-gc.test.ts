import { test } from "node:test";
import assert from "node:assert/strict";
import idleGcExtension from "../extensions/idle-gc.ts";
import { IDLE_MS, MIN_GAP_MS, MIN_GROWTH_BYTES, holdBusy, idleGc, lastResortCollector, processBusy } from "../lib/idle-gc.ts";

const MB = 1024 * 1024;

/** A clock and timers the test moves by hand. */
function fakeTime() {
	let now = 1_000_000;
	let next = 1;
	const pending = new Map<number, { at: number; fn: () => void }>();
	return {
		now: () => now,
		timers: {
			setTimeout: (fn: () => void, ms: number) => { const id = next++; pending.set(id, { at: now + ms, fn }); return id; },
			clearTimeout: (id: unknown) => { pending.delete(id as number); },
		},
		pending: () => pending.size,
		advance(ms: number) {
			const end = now + ms;
			for (;;) {
				const due = [...pending.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
				if (!due) break;
				pending.delete(due[0]);
				now = due[1].at;
				due[1].fn();
			}
			now = end;
		},
	};
}

function setup(rss = () => 200 * MB) {
	const time = fakeTime();
	const collected: number[] = [];
	const errors: unknown[] = [];
	const gc = idleGc({ collect: () => collected.push(time.now()), rss, now: time.now, timers: time.timers, onError: (error) => errors.push(error) });
	return { time, collected, errors, gc };
}

test("an idle session collects once, after it has been idle for a while", () => {
	const { time, collected, gc } = setup();
	gc.idle();
	time.advance(IDLE_MS - 1);
	assert.equal(collected.length, 0);
	time.advance(1);
	assert.equal(collected.length, 1);
	time.advance(10 * MIN_GAP_MS);
	assert.equal(collected.length, 1, "no repeat without a new idle period");
});

test("work that starts before the wait ends cancels the collection", () => {
	const { time, collected, gc } = setup();
	gc.idle();
	time.advance(IDLE_MS / 2);
	gc.busy();
	time.advance(IDLE_MS * 2);
	assert.equal(collected.length, 0);
	assert.equal(time.pending(), 0);
});

test("collections keep a minimum gap, and wait for the session to grow", () => {
	let rss = 200 * MB;
	const { time, collected, gc } = setup(() => rss);
	gc.idle();
	time.advance(IDLE_MS);
	assert.equal(collected.length, 1);
	rss += MIN_GROWTH_BYTES * 2;
	gc.idle();
	time.advance(IDLE_MS);
	assert.equal(collected.length, 1, "too soon after the last one");
	time.advance(MIN_GAP_MS);
	assert.equal(collected.length, 2, "runs once the gap has passed");
	gc.idle();
	time.advance(MIN_GAP_MS + IDLE_MS);
	assert.equal(collected.length, 2, "skipped: the process did not grow since");
});

test("while any session in the process works, the collection waits", () => {
	const { time, collected, gc } = setup();
	const release = holdBusy();
	try {
		assert.equal(processBusy(), true);
		gc.idle();
		time.advance(IDLE_MS * 3);
		assert.equal(collected.length, 0);
	} finally {
		release();
	}
	release();
	assert.equal(processBusy(), false, "a second release changes nothing");
	time.advance(IDLE_MS);
	assert.equal(collected.length, 1);
});

test("a collector that fails stops the feature for the session and reports once", () => {
	const time = fakeTime();
	const errors: unknown[] = [];
	let calls = 0;
	const gc = idleGc({ collect: () => { calls++; throw new Error("no gc"); }, rss: () => 0, now: time.now, timers: time.timers, onError: (error) => errors.push(error) });
	gc.idle();
	time.advance(IDLE_MS);
	gc.idle();
	time.advance(MIN_GAP_MS + IDLE_MS);
	assert.equal(calls, 1);
	assert.equal(errors.length, 1);
});

test("a stopped watcher ignores later idle periods", () => {
	const { time, collected, gc } = setup();
	gc.idle();
	gc.stop();
	gc.idle();
	time.advance(IDLE_MS * 3);
	assert.equal(collected.length, 0);
	assert.equal(time.pending(), 0);
});

test("the last-resort collector runs without leaving gc on the global object", () => {
	const hadGc = typeof (globalThis as { gc?: unknown }).gc === "function";
	const collect = lastResortCollector();
	assert.equal(typeof collect, "function");
	collect!();
	assert.equal(typeof (globalThis as { gc?: unknown }).gc === "function", hadGc);
});

type Handler = (...args: unknown[]) => unknown;

function install(env: string | undefined): Map<string, Handler> {
	const previous = process.env.PI_IDLE_GC;
	if (env === undefined) delete process.env.PI_IDLE_GC;
	else process.env.PI_IDLE_GC = env;
	const handlers = new Map<string, Handler>();
	try {
		idleGcExtension({ on: (name: string, fn: Handler) => { handlers.set(name, fn); } } as never);
	} finally {
		if (previous === undefined) delete process.env.PI_IDLE_GC;
		else process.env.PI_IDLE_GC = previous;
	}
	return handlers;
}

test("PI_IDLE_GC=off leaves the session alone; otherwise it follows the agent's runs", () => {
	for (const off of ["off", "0", "false"]) assert.equal(install(off).size, 0, off);
	const handlers = install(undefined);
	assert.deepEqual([...handlers.keys()].sort(), ["agent_end", "agent_start", "session_shutdown", "session_start"]);
	// The real timer is unref'd, so a session that ends during the wait exits at once.
	handlers.get("session_start")!({}, {});
	handlers.get("session_shutdown")!({}, {});
});

test("idleGc runs registered cache cleanups before collect, and ledger refuses release while unsaved or pending", async () => {
	const { registerIdleCleanup } = await import("../lib/idle-gc.ts");
	const { createSpendLedger } = await import("../lib/usage-dollars/ledger.ts");
	const { IDLE_RELEASE_MS } = await import("../lib/subagents/sessions.ts");
	assert.ok(IDLE_RELEASE_MS >= 45_000 && IDLE_RELEASE_MS <= 60_000, `IDLE_RELEASE_MS=${IDLE_RELEASE_MS}`);

	const order: string[] = [];
	const time = fakeTime();
	const unregister = registerIdleCleanup(() => order.push("cleanup"));
	try {
		const gc = idleGc({ collect: () => order.push("collect"), rss: () => 200 * MB, now: time.now, timers: time.timers, onError: () => {} });
		gc.idle();
		time.advance(IDLE_MS);
		assert.deepEqual(order, ["cleanup", "collect"]);
	} finally {
		unregister();
	}

	// Verify ledger.release() never drops state while unsaved or while a refresh is pending.
	const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const dir = mkdtempSync(join(tmpdir(), "ledger-release-"));
	try {
		const sessions = join(dir, "sessions");
		const { mkdirSync } = await import("node:fs");
		mkdirSync(sessions, { recursive: true });
		const indexFile = join(dir, "index.json");
		const now = 1_750_000_000_000;
		const line = JSON.stringify({ type: "message", id: "m1", timestamp: new Date(now).toISOString(), message: { role: "assistant", provider: "anthropic", model: "m", timestamp: now, usage: { cost: { total: 1.5 } }, content: [] } });
		writeFileSync(join(sessions, "s1.jsonl"), `${line}\n`);
		// Hold the lock so refresh leaves unsaved=true.
		writeFileSync(`${indexFile}.lock`, String(process.pid));
		const ledger = createSpendLedger({ root: sessions, maxAgeMs: 86_400_000, minRefreshMs: 0, indexFile, lockWaitMs: 20 });
		await ledger.refresh(now);
		assert.equal(ledger.release(), false, "must not clear while unsaved is true");
		assert.equal(ledger.byProvider(now - 1000, now + 1000).anthropic, 1.5);
		// Release lock and save cleanly; now release() succeeds.
		rmSync(`${indexFile}.lock`);
		await ledger.refresh(now + 10);
		assert.equal(ledger.release(), true, "clears once saved and idle");
		// While pending, release() must refuse.
		let resume!: () => void;
		let entered!: () => void;
		const inFlightEntered = new Promise<void>((r) => { entered = r; });
		const gate = new Promise<void>((r) => { resume = r; });
		const slow = createSpendLedger({ root: sessions, maxAgeMs: 86_400_000, minRefreshMs: 0, indexFile, testing: { afterFile: () => { entered(); return gate; } } });
		writeFileSync(join(sessions, "s2.jsonl"), `${line.replace("m1", "m2")}\n`);
		const inflight = slow.refresh(now + 20);
		await inFlightEntered;
		assert.equal(slow.release(), false, "must not clear while pending");
		resume();
		await inflight;
		assert.equal(slow.release(), true, "clears after refresh finishes");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
