/**
 * The Go window guard in the caps (M4): a Go start asks the run's gate, a
 * refusal stops the run as a spend cap does, and the gate hears of every
 * live Go agent and every unit. Runs of several sessions that share one
 * ledger never push the window past its limit, under any order of starts,
 * spends, ends, readings, crashes and time.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CapLimits, type GoGate, RunCaps } from "../lib/swarm/caps.ts";
import { GoLedger } from "../lib/swarm/go-ledger.ts";
import { type GoReading, RunGoGate } from "../lib/swarm/go-guard.ts";
import { Scheduler } from "../lib/swarm/scheduler.ts";

const T0 = Date.UTC(2026, 11, 17, 5, 0, 0);
const GO = { kind: "go" as const, provider: "opencode-go" };
const HAIKU = { kind: "window" as const, provider: "anthropic" };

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

function fakeGate(refuse: () => string | undefined) {
	const calls = { refusal: 0, live: [] as number[], spent: [] as number[] };
	const gate: GoGate = { refusal: () => { calls.refusal++; return refuse(); }, live: (count) => { calls.live.push(count); }, spent: (units) => { calls.spent.push(units); } };
	return { gate, calls };
}

const limits = (goGate: GoGate, more: Partial<CapLimits> = {}): CapLimits => ({ maxAgents: 10, maxConcurrent: 2, deadline: Number.POSITIVE_INFINITY, windowRise: 50, windowMax: 90, local: () => ({ max: 2, open: () => true }), goGate, ...more });

test("a Go start that the gate refuses stops the run with the gate's words; other kinds never ask it", () => {
	let why: string | undefined;
	const { gate, calls } = fakeGate(() => why);
	const caps = new RunCaps(limits(gate));
	assert.deepEqual(caps.admit(HAIKU, T0), { verdict: "start" });
	assert.equal(calls.refusal, 0);
	assert.deepEqual(caps.admit(GO, T0), { verdict: "start" });
	assert.equal(calls.refusal, 1);
	why = "the OpenCode Go 5-hour window would pass 90%";
	assert.deepEqual(caps.admit(GO, T0), { verdict: "stopped", reason: why });
	assert.equal(caps.stopped, why);
	assert.deepEqual(caps.admit(HAIKU, T0), { verdict: "stopped", reason: why });
});

test("a Go start that waits for a free place does not ask the gate", () => {
	const { gate, calls } = fakeGate(() => "full");
	const caps = new RunCaps(limits(gate, { maxConcurrent: 1 }));
	caps.start(1, HAIKU, 0);
	assert.deepEqual(caps.admit(GO, T0), { verdict: "wait" });
	assert.equal(calls.refusal, 0);
});

test("the gate hears the run's live Go agents at each start and end, and each Go unit", () => {
	const { gate, calls } = fakeGate(() => undefined);
	const caps = new RunCaps(limits(gate, { maxConcurrent: 5 }));
	caps.start(1, GO, 0);
	caps.start(2, HAIKU, 0);
	caps.start(3, GO, 0);
	caps.end(1);
	caps.end(2);
	caps.end(3);
	assert.deepEqual(calls.live, [1, 2, 1, 0]);
	caps.addUnits(0.25, T0);
	caps.addUnits(0, T0);
	caps.addUnits(Number.NaN, T0);
	assert.deepEqual(calls.spent, [0.25]);
});

interface Agent { run: number; spent: number; settle: (value: string) => void }

/** Runs of several sessions over one ledger folder; returns the first time the window passed its limit, if one. */
async function walk(seed: number, dir: string, floor: boolean): Promise<string | undefined> {
	const next = random(seed);
	const W = 1, MAX = 90, PER = 0.05, BASE = 20 + Math.floor(next() * 60);
	let now = T0;
	let spent = 0;
	const truePct = () => BASE + (100 * spent) / W;
	const measured = () => (floor ? Math.floor(truePct() + 1e-9) : truePct());
	let reading: GoReading = { pct: measured(), atMs: now, resetMs: now + 5 * 3_600_000, source: "test" };
	const dead = new Set<number>();
	const live: Agent[] = [];
	const runs = [0, 1, 2].map((index) => {
		const ledger = new GoLedger(dir, { pid: 1000 + index, start: "1", alive: (owner) => !dead.has(owner.pid) });
		const gate = new RunGoGate({ run: `r${index}`, ledger, reading: () => reading, windowUnits: W, maxPct: MAX, perAgent: PER, now: () => now, warn: () => undefined });
		const caps = new RunCaps(limits(gate, { maxAgents: 40, maxConcurrent: 3 }));
		const scheduler = new Scheduler<string>(caps, { now: () => now, onStop: () => undefined });
		return { index, caps, scheduler };
	});
	const allowed = MAX + (floor ? 1 : 0) + 1e-9;
	for (let step = 0; step < 160; step++) {
		const roll = next();
		const run = runs[Math.floor(next() * runs.length)];
		if (!run) break;
		if (roll < 0.35 && !dead.has(1000 + run.index)) {
			void run.scheduler.submit(GO, () => new Promise<string>((settle) => live.push({ run: run.index, spent: 0, settle })));
		} else if (roll < 0.65 && live.length > 0) {
			const agent = live[Math.floor(next() * live.length)];
			if (agent) {
				const units = (PER - agent.spent) * next();
				agent.spent += units;
				spent += units;
				runs[agent.run]?.caps.addUnits(units, now);
			}
		} else if (roll < 0.8 && live.length > 0) {
			const at = Math.floor(next() * live.length);
			const [agent] = live.splice(at, 1);
			agent?.settle("done");
		} else if (roll < 0.9) {
			reading = { pct: measured(), atMs: now, resetMs: T0 + 5 * 3_600_000, source: "test" };
		} else if (roll < 0.93) {
			// A session ends with its workers: they spend no more, and its reserve no longer counts.
			dead.add(1000 + run.index);
			for (let index = live.length - 1; index >= 0; index--) if (live[index]?.run === run.index) live.splice(index, 1);
		} else {
			now += Math.floor(next() * 60_000);
		}
		await Promise.resolve();
		if (truePct() > allowed) return `seed ${seed} step ${step}: window at ${truePct().toFixed(2)}% (base ${BASE}%)`;
	}
	return undefined;
}

test("runs in three sessions that share the ledger never push the Go window past 90%, with exact readings", async () => {
	for (let seed = 1; seed <= 250; seed++) {
		const dir = mkdtempSync(join(tmpdir(), "swarm-go-walk-"));
		try {
			assert.equal(await walk(seed, dir, false), undefined);
		} finally { rmSync(dir, { recursive: true, force: true }); }
	}
});

test("with OpenCode's whole-percent readings, the window stays within one point of the limit", async () => {
	for (let seed = 1001; seed <= 1150; seed++) {
		const dir = mkdtempSync(join(tmpdir(), "swarm-go-walk-"));
		try {
			assert.equal(await walk(seed, dir, true), undefined);
		} finally { rmSync(dir, { recursive: true, force: true }); }
	}
});

test("a restart of a Go agent asks the guard too, and a refused restart leaves the run going (M4)", () => {
	let why: string | undefined;
	const { gate, calls } = fakeGate(() => why);
	const caps = new RunCaps(limits(gate, { maxAgents: 10 }));
	caps.start(1, GO, 0);
	assert.equal(caps.restart(T0, "go"), undefined);
	why = "the OpenCode Go 5-hour window would pass 90%";
	assert.equal(caps.restart(T0, "go"), `no Go agent starts now: ${why}`);
	assert.equal(caps.restart(T0, "window"), undefined, "a restart of another kind does not ask the guard");
	assert.equal(caps.stopped, undefined, "a refused restart does not stop the run");
	assert.equal(calls.refusal, 2);
	assert.equal(caps.startedCount, 3);
});
