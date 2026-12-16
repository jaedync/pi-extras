/**
 * The swarm's caps under every order of events: a seeded random walk over
 * thousands of runs, and every sequence of up to six events from a small
 * alphabet. After each event, and at each start, no run exceeds its agent,
 * concurrency, local or allowance caps, and no agent starts once a cap is
 * crossed. At the end every agent asked for has one result.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { type CapLimits, RunCaps } from "../lib/swarm/caps.ts";
import type { ProviderKind } from "../lib/swarm/models.ts";
import { type JobResult, Scheduler } from "../lib/swarm/scheduler.ts";

/** mulberry32: a small seeded generator, so a failing seed can be replayed. */
function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const SLOTS: Record<ProviderKind, { kind: ProviderKind; provider: string }> = {
	go: { kind: "go", provider: "opencode-go" },
	window: { kind: "window", provider: "anthropic" },
	local: { kind: "local", provider: "fw01" },
};

interface Live { id: number; kind: ProviderKind; settle(ok: boolean): void }

/** One run under test: caps, a scheduler, a clock, and the agents it started, which end when the walk says. */
function world(limits: Partial<CapLimits> & { openFrom?: number; openTo?: number } = {}) {
	let now = 0;
	const { openFrom = 0, openTo = Number.POSITIVE_INFINITY, ...rest } = limits;
	const caps = new RunCaps({ maxAgents: 6, maxConcurrent: 3, deadline: 1_000, goUnits: 1, windowRise: 50, windowMax: 90, localMax: 2,
		localOpen: (at) => at >= openFrom && at < openTo, ...rest });
	const live: Live[] = [];
	const results: Array<JobResult<string> | "pending"> = [];
	let stopped = 0;
	let stoppedAt: number | undefined;
	let launches = 0;
	const violations: string[] = [];
	const scheduler = new Scheduler<string>(caps, {
		now: () => now,
		onStop: () => { stopped++; stoppedAt ??= launches; },
	});
	const launch = (slot: { kind: ProviderKind; provider: string }) => (id: number): Promise<string> => {
		{
			launches++;
			// At each start: the caps that a start must respect hold, counting this one.
			if (caps.startedCount > caps.limits.maxAgents) violations.push(`start ${id}: ${caps.startedCount} agents started`);
			if (caps.liveCount > caps.limits.maxConcurrent) violations.push(`start ${id}: ${caps.liveCount} live`);
			if (caps.liveOf("local") > caps.limits.localMax) violations.push(`start ${id}: ${caps.liveOf("local")} local live`);
			if (caps.limits.goUnits !== undefined && caps.units >= caps.limits.goUnits) violations.push(`start ${id}: units ${caps.units} at cap`);
			if (now >= caps.limits.deadline) violations.push(`start ${id}: after the deadline`);
			if (slot.kind === "local" && !caps.limits.localOpen(now)) violations.push(`start ${id}: local outside its hours`);
			if (stoppedAt !== undefined) violations.push(`start ${id}: after the run stopped`);
			const win = caps.window("anthropic");
			if (slot.kind === "window" && win.now !== undefined && (win.now >= 90 || win.now - (win.start ?? win.now) >= 50)) violations.push(`start ${id}: window over its cap`);
			return new Promise<string>((resolve, reject) => live.push({ id, kind: slot.kind, settle: (ok) => (ok ? resolve(`agent ${id}`) : reject(new Error("model error"))) }));
		}
	};
	const submit = (kind: ProviderKind) => {
		const index = results.push("pending") - 1;
		void scheduler.submit(SLOTS[kind], launch(SLOTS[kind])).then((result) => {
			if (results[index] !== "pending") violations.push(`job ${index} resolved twice`);
			results[index] = result;
		});
	};
	const settle = async (pick: number, ok: boolean) => {
		const agent = live.splice(pick % Math.max(1, live.length), 1)[0];
		agent?.settle(ok);
		await flush();
	};
	return {
		caps, scheduler, live, results, violations, submit, settle,
		get stopped() { return stopped; },
		advance: (ms: number) => { now += ms; scheduler.recheck(); },
		units: (n: number) => { caps.addUnits(n, now); scheduler.recheck(); },
		reading: (pct: number) => { caps.reading("anthropic", pct, now); scheduler.recheck(); },
		stop: () => scheduler.stop("stopped by the user"),
		invariants() {
			if (caps.startedCount > caps.limits.maxAgents) violations.push(`${caps.startedCount} started`);
			if (caps.liveCount > caps.limits.maxConcurrent) violations.push(`${caps.liveCount} live`);
			if (caps.liveOf("local") > caps.limits.localMax) violations.push(`${caps.liveOf("local")} local live`);
			if (live.length !== caps.liveCount) violations.push(`${live.length} running but caps count ${caps.liveCount}`);
			if (stopped > 1) violations.push(`onStop called ${stopped} times`);
			if (caps.stopped && scheduler.queued > 0) violations.push(`${scheduler.queued} still queued after the stop`);
		},
	};
}

const flush = async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); };

type Action = (w: ReturnType<typeof world>, pick: number) => Promise<void> | void;

const ACTIONS: Record<string, Action> = {
	go: (w) => w.submit("go"),
	window: (w) => w.submit("window"),
	local: (w) => w.submit("local"),
	done: (w, pick) => w.settle(pick, true),
	fail: (w, pick) => w.settle(pick, false),
	units: (w) => w.units(0.4),
	read: (w, pick) => w.reading((pick * 37) % 100),
	time: (w) => w.advance(300),
	stop: (w) => w.stop(),
};

/** Ends every live agent, so each job must have a result. */
async function finish(w: ReturnType<typeof world>): Promise<void> {
	await flush();
	w.stop();
	while (w.live.length > 0) await w.settle(0, true);
	await flush();
	const pending = w.results.filter((result) => result === "pending").length;
	if (pending > 0) w.violations.push(`${pending} jobs never resolved`);
}

test("a random walk over 3000 runs never breaks a cap", async () => {
	const names = Object.keys(ACTIONS);
	for (let seed = 1; seed <= 3000; seed++) {
		const next = random(seed);
		const w = world({ maxAgents: 2 + Math.floor(next() * 6), maxConcurrent: 1 + Math.floor(next() * 4), goUnits: next() < 0.2 ? undefined : 0.5 + next() * 2, openFrom: 300, openTo: 900 });
		for (let step = 0; step < 40; step++) {
			const name = names[Math.floor(next() * names.length)] ?? "go";
			await ACTIONS[name]?.(w, Math.floor(next() * 100));
			await flush();
			w.invariants();
		}
		await finish(w);
		assert.deepEqual(w.violations, [], `seed ${seed}`);
	}
});

test("every sequence of up to six events keeps the caps", async () => {
	const alphabet = ["go", "local", "done", "units", "read", "time"];
	let runs = 0;
	const walk = async (sequence: string[]): Promise<void> => {
		const w = world({ maxAgents: 3, maxConcurrent: 2, goUnits: 0.8, openFrom: 300, localMax: 1 });
		for (const [index, name] of sequence.entries()) {
			await ACTIONS[name]?.(w, index * 13 + 50);
			await flush();
			w.invariants();
		}
		await finish(w);
		runs++;
		assert.deepEqual(w.violations, [], sequence.join(" "));
		if (sequence.length < 6) for (const name of alphabet) await walk([...sequence, name]);
	};
	await walk([]);
	assert.equal(runs, (6 ** 7 - 1) / 5);
});

test("a run past its allowance starts nothing more, and the line ends not run", async () => {
	const w = world({ maxConcurrent: 1, goUnits: 1 });
	w.submit("go");
	w.submit("go");
	await flush();
	assert.equal(w.live.length, 1);
	w.units(1.2);
	await flush();
	assert.equal(w.stopped, 1);
	assert.deepEqual(w.results[1], { status: "not-run", reason: "it used 1.20 of its 1.00 Go allowance units" });
	await w.settle(0, true);
	w.submit("go");
	await flush();
	assert.equal(w.live.length, 0);
	assert.deepEqual(w.results[2], { status: "not-run", reason: "it used 1.20 of its 1.00 Go allowance units" });
});

test("the agent cap counts every start, and a waiting local agent does not hold up the line", async () => {
	const w = world({ maxAgents: 3, maxConcurrent: 3, localMax: 1 });
	for (const kind of ["local", "local", "go", "go"] as const) w.submit(kind);
	await flush();
	assert.deepEqual(w.live.map((agent) => agent.kind), ["local", "go", "go"]);
	await w.settle(0, true);
	assert.deepEqual(w.results[1], { status: "not-run", reason: "it reached its cap of 3 agents" });
});

test("a local agent outside its hours is refused, and the run goes on", async () => {
	const w = world({ openFrom: 500 });
	w.submit("local");
	w.submit("go");
	await flush();
	assert.deepEqual(w.results[0], { status: "not-run", reason: "the local model runs only in its hours" });
	assert.equal(w.live.length, 1);
	assert.equal(w.caps.stopped, undefined);
});

test("a window that rose 50 points stops the run; a provider it never used does not", async () => {
	const w = world();
	w.reading(20);
	w.submit("go");
	await flush();
	w.reading(75);
	await flush();
	assert.equal(w.caps.stopped, undefined, "the run never used anthropic");
	w.submit("window");
	await flush();
	assert.equal(w.caps.stopped, "the anthropic 5-hour window rose 55 points during the run");
	assert.equal(w.live.length, 1);
});

test("the wall deadline stops the run at the next check", async () => {
	const w = world({ deadline: 500 });
	w.submit("go");
	await flush();
	w.advance(600);
	assert.equal(w.caps.stopped, "it reached its wall-time cap");
	assert.equal(w.stopped, 1);
});
