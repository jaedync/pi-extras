import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { linuxSleeps, parseEtime, sleepArgsMs, SleepWatch, RUN_VARIABLE, type SleepProcess } from "../lib/sleep-watch.ts";

test("a sleep's arguments give its length, as GNU sleep adds them", () => {
	assert.equal(sleepArgsMs(["sleep", "30"]), 30_000);
	assert.equal(sleepArgsMs(["/usr/bin/sleep", "1m", "30s"]), 90_000);
	assert.equal(sleepArgsMs(["sleep", "0.5"]), 500);
	for (const argv of [["sleep"], ["sleep", "infinity"], ["sleep", "0"], ["sleep", "--help"], ["sleepy", "3"]]) assert.equal(sleepArgsMs(argv), undefined, argv.join(" "));
});

test("ps's elapsed time reads as ms", () => {
	assert.equal(parseEtime("00:07"), 7_000);
	assert.equal(parseEtime("01:02:03"), 3_723_000);
	assert.equal(parseEtime("2-01:00:00"), 176_400_000);
	assert.equal(parseEtime("soon"), undefined);
});

test("a fake /proc reads as sleeps with their group, start, length and run", () => {
	const proc = mkdtempSync(join(tmpdir(), "proc-"));
	try {
		writeFileSync(join(proc, "stat"), "cpu 1 2 3\nbtime 1000\n");
		const add = (pid: number, comm: string, argv: string[], pgid: number, ticks: number, env: string[]) => {
			mkdirSync(join(proc, String(pid)));
			writeFileSync(join(proc, String(pid), "comm"), `${comm}\n`);
			writeFileSync(join(proc, String(pid), "cmdline"), argv.join("\0") + "\0");
			writeFileSync(join(proc, String(pid), "stat"), `${pid} (${comm}) S 1 ${pgid} ${pgid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${ticks} 0 0`);
			writeFileSync(join(proc, String(pid), "environ"), env.join("\0") + "\0");
		};
		add(40, "sleep", ["sleep", "30"], 39, 250, ["HOME=/h", `${RUN_VARIABLE}=abc`]);
		add(41, "bash", ["bash", "-c", "sleep 30"], 39, 200, []);
		add(42, "sleep", ["sleep", "infinity"], 39, 260, []);
		assert.deepEqual(linuxSleeps(proc), [{ pid: 40, pgid: 39, startedAt: 1_002_500, ms: 30_000, run: "abc" }]);
	} finally {
		rmSync(proc, { recursive: true, force: true });
	}
});

test("a scan of the real /proc reuses one buffer, so it leaves no array buffers for the collector", { skip: process.platform !== "linux" }, () => {
	let grown = 0;
	let found: SleepProcess[] = [];
	// The most one of a few scans adds: a collection in the middle of one scan can only hide its growth, not make it.
	for (let scan = 0; scan < 4; scan++) {
		const before = process.memoryUsage().arrayBuffers;
		found = linuxSleeps();
		grown = Math.max(grown, process.memoryUsage().arrayBuffers - before);
	}
	// Node reads a file of unknown size, as /proc files are, into a new buffer each time: about 10 KB a process.
	assert.ok(grown < 200_000, `a scan left ${(grown / 1e6).toFixed(2)} MB of array buffers`);
	assert.ok(Array.isArray(found));
});

test("a /proc file longer than the shared buffer is still read whole", () => {
	const proc = mkdtempSync(join(tmpdir(), "proc-"));
	try {
		writeFileSync(join(proc, "stat"), "cpu 1 2 3\nbtime 1000\n");
		mkdirSync(join(proc, "40"));
		writeFileSync(join(proc, "40", "comm"), "sleep\n");
		writeFileSync(join(proc, "40", "cmdline"), "sleep\u000030\u0000");
		writeFileSync(join(proc, "40", "stat"), "40 (sleep) S 1 39 39 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 250 0 0");
		writeFileSync(join(proc, "40", "environ"), [...Array.from({ length: 4_000 }, (_, i) => `FILLER_${i}=${"x".repeat(40)}`), `${RUN_VARIABLE}=late`].join("\0") + "\0");
		assert.equal(linuxSleeps(proc)[0]?.run, "late");
	} finally {
		rmSync(proc, { recursive: true, force: true });
	}
});

function harness(list: SleepProcess[][]) {
	let now = 0;
	let tick: (() => void) | undefined;
	let scans = 0;
	const watch = new SleepWatch({
		list: () => list[Math.min(scans++, list.length - 1)] ?? [],
		now: () => now,
		timers: { setInterval: (fn) => { tick = fn; return 1; }, clearInterval: () => { tick = undefined; } },
	});
	return { watch, advance: async (ms: number) => { now += ms; tick?.(); await new Promise((resolve) => setImmediate(resolve)); }, ticking: () => tick !== undefined };
}

test("a watched run collects its sleeps in order, and which one runs now", async () => {
	const a = { pid: 10, pgid: 9, startedAt: 100, ms: 5_000, run: "r1" };
	const b = { pid: 11, pgid: 9, startedAt: 6_000, ms: 5_000, run: "r1" };
	const other = { pid: 20, pgid: 19, startedAt: 100, ms: 9_000, run: "r2" };
	const h = harness([[a, other], [a, other], [], [b]]);
	const stop = h.watch.watch({ run: "r1" });
	assert.equal(h.ticking(), true);
	await h.advance(500);
	assert.deepEqual(h.watch.sleeps({ run: "r1" }), { count: 1, first: [{ index: 0, startedAt: 100, ms: 5_000 }], recent: [{ index: 0, startedAt: 100, ms: 5_000 }], running: { index: 0, startedAt: 100, ms: 5_000 } });
	await h.advance(500);
	await h.advance(500);
	assert.equal(h.watch.sleeps({ run: "r1" })?.running, undefined, "between sleeps nothing runs");
	await h.advance(500);
	const seen = h.watch.sleeps({ run: "r1" })!;
	assert.equal(seen.count, 2);
	assert.deepEqual(seen.running, { index: 1, startedAt: 6_000, ms: 5_000 });
	stop();
	assert.equal(h.ticking(), false, "nothing watched, no scans");
});

test("a job is watched by its process group while something asks, then let go", async () => {
	const s = { pid: 30, pgid: 29, startedAt: 0, ms: 60_000 };
	const h = harness([[s]]);
	assert.equal(h.watch.sleeps({ pgid: 29 }), undefined, "the first ask starts the watch");
	await h.advance(500);
	assert.equal(h.watch.sleeps({ pgid: 29 })?.count, 1);
	for (let index = 0; index < 30; index++) await h.advance(500);
	assert.equal(h.ticking(), false, "no one asked for a while: the watch stops");
});

test("where the system hides environments, a run is never watched", () => {
	let started = 0;
	const watch = new SleepWatch({ list: () => [], seesRuns: false, timers: { setInterval: () => { started++; return 1; }, clearInterval: () => {} } });
	watch.watch({ run: "r" })();
	assert.equal(watch.sleeps({ run: "r" }), undefined);
	assert.equal(started, 0, "no scan for what can't be seen");
	watch.sleeps({ pgid: 7 });
	assert.equal(started, 1, "a job's group still is");
});

test("a real sleep is found by its run variable", { skip: process.platform !== "linux" }, async () => {
	const child = spawn("sleep", ["7"], { env: { ...process.env, [RUN_VARIABLE]: "live-test" }, stdio: "ignore" });
	try {
		await new Promise((resolve) => setTimeout(resolve, 150));
		const found = linuxSleeps().find((sleep) => sleep.pid === child.pid);
		assert.ok(found, "the sleep is listed");
		assert.equal(found.run, "live-test");
		assert.equal(found.ms, 7_000);
		assert.ok(Math.abs(found.startedAt - Date.now()) < 2_000, `${found.startedAt} is near now`);
	} finally {
		child.kill();
	}
});

test("comm matching accepts only exact sleep\\n and ignores near matches and errors", () => {
	const proc = mkdtempSync(join(tmpdir(), "proc-comm-"));
	const unreadable = join(proc, "48", "comm");
	try {
		writeFileSync(join(proc, "stat"), "cpu 1 2 3\nbtime 1000\n");
		const addFull = (pid: number, commBytes: string) => {
			mkdirSync(join(proc, String(pid)));
			writeFileSync(join(proc, String(pid), "comm"), commBytes);
			writeFileSync(join(proc, String(pid), "cmdline"), "sleep\0" + "15\0");
			writeFileSync(join(proc, String(pid), "stat"), `${pid} (sleep) S 1 39 39 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 250 0 0`);
			writeFileSync(join(proc, String(pid), "environ"), `${RUN_VARIABLE}=exact\0`);
		};
		addFull(40, "sleep\n");
		addFull(41, "sleepy\n");
		addFull(42, "slee\n");
		addFull(43, "sleep");
		addFull(44, "sleep\nextra");
		addFull(45, "SLEEP\n");
		addFull(46, "");
		// Missing comm file (ENOENT)
		mkdirSync(join(proc, "47"));
		// Unreadable comm file (EACCES when non-root)
		mkdirSync(join(proc, "48"));
		writeFileSync(unreadable, "sleep\n");
		chmodSync(unreadable, 0o000);
		// Directory named comm (openSync succeeds, readSync fails with EISDIR)
		mkdirSync(join(proc, "49", "comm"), { recursive: true });
		// Non-numeric entry ignored
		mkdirSync(join(proc, "40a"));
		writeFileSync(join(proc, "40a", "comm"), "sleep\n");

		const found = linuxSleeps(proc);
		const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
		const pids = found.map((sleep) => sleep.pid);
		assert.deepEqual(pids, isRoot ? [40, 48] : [40]);

		// Fake /proc paths never activate the real-/proc UID or sleep caches: mutating
		// a PID's comm or cmdline in place is reflected immediately on the next scan.
		writeFileSync(join(proc, "41", "comm"), "sleep\n");
		writeFileSync(join(proc, "40", "cmdline"), "sleep\0" + "25\0");
		const updated = linuxSleeps(proc);
		const byPid = new Map(updated.map((sleep) => [sleep.pid, sleep.ms]));
		assert.equal(byPid.get(40), 25_000);
		assert.equal(byPid.get(41), 15_000);

		// A missing /proc root returns an empty list cleanly.
		assert.deepEqual(linuxSleeps(join(proc, "does-not-exist")), []);
	} finally {
		try {
			chmodSync(unreadable, 0o600);
		} catch (error) {
			if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "ENOENT") throw error;
		}
		rmSync(proc, { recursive: true, force: true });
	}
});

test("repeated scans over error paths leak no file descriptors", { skip: process.platform !== "linux" }, () => {
	const proc = mkdtempSync(join(tmpdir(), "proc-fd-"));
	const unreadable = join(proc, "102", "comm");
	try {
		writeFileSync(join(proc, "stat"), "cpu 1 2 3\nbtime 1000\n");
		// ENOENT comm
		mkdirSync(join(proc, "101"));
		// EACCES comm
		mkdirSync(join(proc, "102"));
		writeFileSync(unreadable, "sleep\n");
		chmodSync(unreadable, 0o000);
		// EISDIR comm (openSync succeeds, readSync throws)
		mkdirSync(join(proc, "103", "comm"), { recursive: true });
		// Valid sleep comm with EISDIR cmdline (openSync succeeds, readSync throws in readText)
		mkdirSync(join(proc, "104", "cmdline"), { recursive: true });
		writeFileSync(join(proc, "104", "comm"), "sleep\n");
		// Normal non-sleep
		mkdirSync(join(proc, "105"));
		writeFileSync(join(proc, "105", "comm"), "node\n");

		// Warm one scan before measuring open fds
		linuxSleeps(proc);
		const before = readdirSync("/proc/self/fd").length;
		for (let i = 0; i < 60; i++) linuxSleeps(proc);
		const after = readdirSync("/proc/self/fd").length;
		assert.ok(after <= before, `open fd count grew from ${before} to ${after}`);
	} finally {
		chmodSync(unreadable, 0o600);
		rmSync(proc, { recursive: true, force: true });
	}
});

function adaptiveHarness(list: SleepProcess[][], options?: { scanMs?: number; activeScanMs?: number; idleScanMs?: number }) {
	let now = 0;
	let tick: (() => void) | undefined;
	let currentMs: number | undefined;
	const scheduled: number[] = [];
	let clears = 0;
	let scans = 0;
	let nextHandle = 1;
	const watch = new SleepWatch({
		list: () => list[Math.min(scans++, list.length - 1)] ?? [],
		now: () => now,
		timers: {
			setInterval: (fn, ms) => {
				tick = fn;
				currentMs = ms;
				scheduled.push(ms);
				return nextHandle++;
			},
			clearInterval: () => {
				clears++;
				tick = undefined;
				currentMs = undefined;
			},
		},
		...options,
	});
	return {
		watch,
		scheduled,
		clears: () => clears,
		currentMs: () => currentMs,
		ticking: () => tick !== undefined,
		advance: async (ms: number) => {
			now += ms;
			tick?.();
			await new Promise((resolve) => setImmediate(resolve));
		},
	};
}

test("SleepWatch starts at activeScanMs, backs off to idleScanMs when idle, and speeds up when a sleep appears", async () => {
	const a = { pid: 10, pgid: 9, startedAt: 100, ms: 5_000, run: "r1" };
	const unwatched = { pid: 20, pgid: 19, startedAt: 100, ms: 9_000, run: "r2" };
	const b = { pid: 11, pgid: 9, startedAt: 6_000, ms: 5_000, run: "r1" };
	// Scan 0: active sleep for r1 -> stay at 1_000
	// Scan 1: only unwatched r2 -> back off to 2_500
	// Scan 2: empty -> stay at 2_500 (no extra reschedule)
	// Scan 3: sleep b appears for r1 -> speed back up to 1_000
	const h = adaptiveHarness([[a], [unwatched], [], [b]]);
	const stop = h.watch.watch({ run: "r1" });
	assert.equal(h.currentMs(), 1_000, "starts fast at ACTIVE_SCAN_MS");

	await h.advance(1_000);
	assert.equal(h.currentMs(), 1_000, "stays at ACTIVE_SCAN_MS while sleep is active");
	assert.deepEqual(h.scheduled, [1_000]);

	await h.advance(1_000);
	assert.equal(h.currentMs(), 2_500, "backs off to IDLE_SCAN_MS when no watched owner has a sleep");
	assert.deepEqual(h.scheduled, [1_000, 2_500]);

	await h.advance(2_500);
	assert.equal(h.currentMs(), 2_500, "does not churn timers while staying idle");
	assert.deepEqual(h.scheduled, [1_000, 2_500]);

	await h.advance(2_500);
	assert.equal(h.currentMs(), 1_000, "speeds back up to ACTIVE_SCAN_MS when a sleep appears");
	assert.deepEqual(h.scheduled, [1_000, 2_500, 1_000]);

	stop();
	assert.equal(h.ticking(), false);
});

test("SleepWatch reschedules to activeScanMs when a new owner starts while idle and honors option overrides", async () => {
	const h = adaptiveHarness([[], [], []], { activeScanMs: 120, idleScanMs: 600 });
	const stop1 = h.watch.watch({ run: "r1" });
	assert.equal(h.currentMs(), 120);

	// First scan finds no sleep -> backs off to 600
	await h.advance(120);
	assert.equal(h.currentMs(), 600);

	// Asking about existing owner keeps idle interval
	h.watch.sleeps({ run: "r1" });
	assert.equal(h.currentMs(), 600);

	// Starting a brand-new owner speeds back up for its first scan
	const stop2 = h.watch.watch({ run: "r2" });
	assert.equal(h.currentMs(), 120);

	// Next scan still finds no sleep -> backs off to 600 again
	await h.advance(120);
	assert.equal(h.currentMs(), 600);

	stop1();
	stop2();
	assert.equal(h.ticking(), false);

	// Fixed scanMs override applies to both active and idle
	const fixed = adaptiveHarness([[], []], { scanMs: 250 });
	const stopFixed = fixed.watch.watch({ run: "r1" });
	assert.equal(fixed.currentMs(), 250);
	await fixed.advance(250);
	assert.equal(fixed.currentMs(), 250);
	assert.deepEqual(fixed.scheduled, [250]);
	stopFixed();
});

test("SleepWatch does not resurrect timers when the last watch stops during an async scan", async () => {
	let resolveList: ((sleeps: SleepProcess[]) => void) | undefined;
	let tick: (() => void) | undefined;
	const watch = new SleepWatch({
		list: () => new Promise<SleepProcess[]>((resolve) => { resolveList = resolve; }),
		timers: {
			setInterval: (fn) => { tick = fn; return 1; },
			clearInterval: () => { tick = undefined; },
		},
	});
	const stop = watch.watch({ run: "r1" });
	assert.ok(tick);
	tick();
	stop();
	assert.equal(tick, undefined, "stopped immediately when last watch released");
	resolveList?.([{ pid: 10, pgid: 9, startedAt: 100, ms: 5_000, run: "r1" }]);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(tick, undefined, "in-flight scan completion does not restart interval");
});
