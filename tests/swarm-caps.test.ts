/**
 * The swarm's caps under every order of events: a seeded random walk over
 * thousands of runs, and every sequence of up to six events from a small
 * alphabet. After each event, and at each start, no run exceeds its agent,
 * concurrency, local or allowance caps, and no agent starts once a cap is
 * crossed. At the end every agent asked for has one result.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { capLimits, type CapLimits, RunCaps } from "../lib/swarm/caps.ts";
import { parseSwarmConfig } from "../lib/swarm/config.ts";
import { resolveWorkerModel } from "../lib/swarm/models.ts";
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

const LOCAL_MODEL = "local/one";
const SLOTS: Record<ProviderKind, { kind: ProviderKind; provider: string; model: string }> = {
	go: { kind: "go", provider: "opencode-go", model: "opencode-go/deepseek-v4.1-flash" },
	window: { kind: "window", provider: "anthropic", model: "anthropic/claude-haiku-5-5" },
	local: { kind: "local", provider: "local", model: LOCAL_MODEL },
};

interface Live { id: number; kind: ProviderKind; settle(ok: boolean): void }

/** One run under test: caps, a scheduler, a clock, and the agents it started, which end when the walk says. */
/** The machine's local slots, as another session sees them: `taken` held elsewhere, the rest for this run's claims (M2). */
function machine(size = 2) {
	const held = new Set<number>();
	const asked = new Set<number>();
	return {
		held, asked, taken: 0, size,
		ask(id: number): boolean { asked.add(id); if (held.has(id)) return true; if (held.size + this.taken >= this.size) return false; held.add(id); return true; },
		release(id: number): void { held.delete(id); asked.delete(id); },
	};
}

function world(limits: Partial<CapLimits> & { openFrom?: number; openTo?: number; localMax?: number } = {}) {
	let now = 0;
	const { openFrom = 0, openTo = Number.POSITIVE_INFINITY, localMax = 2, ...rest } = limits;
	const slots = machine();
	const caps = new RunCaps({ maxAgents: 6, maxConcurrent: 3, deadline: 1_000, goUnits: 1, windowRise: 50, windowMax: 90,
		local: () => ({ max: localMax, open: (at) => at >= openFrom && at < openTo }), machine: slots, ...rest });
	const live: Live[] = [];
	const results: Array<JobResult<string> | "pending"> = [];
	let stopped = 0;
	let stoppedAt: number | undefined;
	let launches = 0;
	let cost = 0;
	const jobs: number[] = [];
	const violations: string[] = [];
	let retries = 0;
	const scheduler = new Scheduler<string>(caps, {
		now: () => now,
		onStop: () => { stopped++; stoppedAt ??= launches; },
		retry: () => { retries++; },
	});
	const launch = (slot: { kind: ProviderKind; provider: string; model: string }) => (id: number): Promise<string> => {
		{
			launches++;
			// At each start: the caps that a start must respect hold, counting this one.
			if (caps.startedCount > caps.limits.maxAgents) violations.push(`start ${id}: ${caps.startedCount} agents started`);
			if (caps.liveCount > caps.limits.maxConcurrent) violations.push(`start ${id}: ${caps.liveCount} live`);
			if (caps.liveOf("local") > caps.limits.local(LOCAL_MODEL).max) violations.push(`start ${id}: ${caps.liveOf("local")} local live`);
			if (caps.limits.goUnits !== undefined && caps.units >= caps.limits.goUnits) violations.push(`start ${id}: units ${caps.units} at cap`);
			if (now >= caps.limits.deadline) violations.push(`start ${id}: after the deadline`);
			if (slot.kind === "local" && !caps.limits.local(slot.model).open(now)) violations.push(`start ${id}: local outside its hours`);
			if (slot.kind === "local" && !slots.held.has(id)) violations.push(`start ${id}: local without a machine slot`);
			if (slots.held.size + slots.taken > slots.size) violations.push(`start ${id}: ${slots.held.size + slots.taken} machine slots held`);
			if (stoppedAt !== undefined) violations.push(`start ${id}: after the run stopped`);
			if (scheduler.paused) violations.push(`start ${id}: while new starts are held`);
			const capped = caps.costCaps().find((entry) => entry.provider === slot.provider);
			if (capped && capped.spent >= capped.cap) violations.push(`start ${id}: ${slot.provider} past its list-cost cap`);
			const win = caps.window("anthropic");
			if (slot.kind === "window" && win.now !== undefined && (win.now >= 90 || win.now - (win.start ?? win.now) >= 50)) violations.push(`start ${id}: window over its cap`);
			return new Promise<string>((resolve, reject) => live.push({ id, kind: slot.kind, settle: (ok) => (ok ? resolve(`agent ${id}`) : reject(new Error("model error"))) }));
		}
	};
	const submit = (kind: ProviderKind) => {
		const index = results.push("pending") - 1;
		const job = scheduler.submitJob(SLOTS[kind], launch(SLOTS[kind]));
		jobs.push(job.id);
		void job.result.then((result) => {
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
		caps, scheduler, live, results, violations, submit, settle, slots,
		get retries() { return retries; },
		/** Another session takes a machine slot, or gives one back, and this run's retry timer fires. */
		other: () => { slots.taken = slots.taken === 0 ? slots.size - slots.held.size : slots.taken - 1; scheduler.pump(); },
		get stopped() { return stopped; },
		advance: (ms: number) => { now += ms; scheduler.recheck(); },
		units: (n: number) => { caps.addUnits(n, now); scheduler.recheck(); },
		reading: (pct: number) => { caps.reading("anthropic", pct, now); scheduler.recheck(); },
		stop: () => scheduler.stop("stopped by the user"),
		/** The overlay's p: hold new starts, or let them go. */
		hold: () => scheduler.hold(!scheduler.paused),
		/** The overlay's x on a queued agent. */
		cancel: (pick: number) => { if (jobs.length > 0) scheduler.cancel(jobs[pick % jobs.length] ?? 0, "stopped by the user"); },
		/** The overlay's r on a live agent: one more start in the same slot, or a refusal. */
		restart: () => { if (live.length > 0) caps.restart(now); },
		cost: (usd: number) => { cost += usd; caps.addCost("anthropic", cost, now); scheduler.recheck(); },
		invariants() {
			if (caps.startedCount > caps.limits.maxAgents) violations.push(`${caps.startedCount} started`);
			if (caps.liveCount > caps.limits.maxConcurrent) violations.push(`${caps.liveCount} live`);
			if (caps.liveOf("local") > caps.limits.local(LOCAL_MODEL).max) violations.push(`${caps.liveOf("local")} local live`);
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
	hold: (w) => w.hold(),
	cancel: (w, pick) => w.cancel(pick),
	restart: (w) => w.restart(),
	cost: (w) => w.cost(0.3),
	other: (w) => w.other(),
};

/** Ends every live agent, so each job must have a result. */
async function finish(w: ReturnType<typeof world>): Promise<void> {
	await flush();
	if (w.scheduler.paused) w.hold();
	w.stop();
	while (w.live.length > 0) await w.settle(0, true);
	await flush();
	const pending = w.results.filter((result) => result === "pending").length;
	if (pending > 0) w.violations.push(`${pending} jobs never resolved`);
	if (w.slots.held.size > 0 || w.slots.asked.size > 0) w.violations.push(`machine claims left after the run: ${[...w.slots.held, ...w.slots.asked].join(", ")}`);
}

test("a random walk over 3000 runs never breaks a cap", async () => {
	const names = Object.keys(ACTIONS);
	for (let seed = 1; seed <= 3000; seed++) {
		const next = random(seed);
		const w = world({ maxAgents: 2 + Math.floor(next() * 6), maxConcurrent: 1 + Math.floor(next() * 4), goUnits: next() < 0.2 ? undefined : 0.5 + next() * 2, openFrom: 300, openTo: 900,
			...(next() < 0.5 ? { fallbackCostUsd: 0.5 + next() } : {}) });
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

test("every sequence of up to five events, with other sessions on the machine's local slots, keeps the caps and leaves no claim (M2)", async () => {
	const alphabet = ["local", "local", "done", "other", "cancel", "stop"];
	let runs = 0;
	const walk = async (sequence: string[]): Promise<void> => {
		const w = world({ maxAgents: 4, maxConcurrent: 3 });
		for (const [index, name] of sequence.entries()) {
			await ACTIONS[name]?.(w, index * 13 + 50);
			await flush();
			w.invariants();
		}
		await finish(w);
		runs++;
		assert.deepEqual(w.violations, [], sequence.join(" "));
		if (sequence.length < 5) for (const name of new Set(alphabet)) await walk([...sequence, name]);
	};
	await walk([]);
	assert.equal(runs, (5 ** 6 - 1) / 4);
});

test("a local agent that waits for a machine slot asks for a retry, and holds one claim, not one per queued agent", async () => {
	const w = world({ maxConcurrent: 5 });
	w.slots.taken = 2;
	for (let n = 0; n < 4; n++) w.submit("local");
	await flush();
	assert.equal(w.live.length, 0);
	assert.ok(w.retries > 0);
	assert.ok(w.slots.asked.size <= 2, `${w.slots.asked.size} claims for 4 queued agents`);
	w.slots.taken = 1;
	w.scheduler.pump();
	await flush();
	assert.equal(w.live.length, 1);
	await finish(w);
	assert.deepEqual(w.violations, []);
});

test("every sequence of up to five events, with the overlay's pause, stop and restart, keeps the caps (M2)", async () => {
	const alphabet = ["go", "window", "done", "hold", "cancel", "restart", "cost"];
	let runs = 0;
	const walk = async (sequence: string[]): Promise<void> => {
		const w = world({ maxAgents: 3, maxConcurrent: 2, goUnits: 0.8, fallbackCostUsd: 0.5 });
		for (const [index, name] of sequence.entries()) {
			await ACTIONS[name]?.(w, index * 13 + 50);
			await flush();
			w.invariants();
		}
		await finish(w);
		runs++;
		assert.deepEqual(w.violations, [], sequence.join(" "));
		if (sequence.length < 5) for (const name of alphabet) await walk([...sequence, name]);
	};
	await walk([]);
	assert.equal(runs, (7 ** 6 - 1) / 6);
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
	assert.deepEqual(w.results[0], { status: "not-run", reason: "local/one runs only in its hours" });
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

test("a small Go cap names its units with four decimals (M4)", () => {
	const caps = new RunCaps({ maxAgents: 6, maxConcurrent: 3, deadline: 1_000, goUnits: 0.005, windowRise: 50, windowMax: 90, local: () => ({ max: 2, open: () => true }) });
	assert.equal(caps.addUnits(0.0051, 0), "it used 0.0051 of its 0.0050 Go allowance units");
	const big = new RunCaps({ maxAgents: 6, maxConcurrent: 3, deadline: 1_000, goUnits: 6, windowRise: 50, windowMax: 90, local: () => ({ max: 2, open: () => true }) });
	assert.equal(big.addUnits(6.2, 0), "it used 6.20 of its 6.00 Go allowance units");
});

test("the caps keep the time the run stopped starting agents, for the report and the journal (M4)", () => {
	const caps = new RunCaps({ maxAgents: 6, maxConcurrent: 3, deadline: 1_000, goUnits: 0.005, windowRise: 50, windowMax: 90, local: () => ({ max: 2, open: () => true }) });
	assert.equal(caps.stoppedAt, undefined);
	caps.addUnits(0.004, 100);
	assert.equal(caps.stoppedAt, undefined);
	caps.addUnits(0.002, 250);
	caps.addUnits(0.002, 400);
	assert.equal(caps.stoppedAt, 250);
	const guarded = new RunCaps({ maxAgents: 6, maxConcurrent: 3, deadline: 1_000, windowRise: 50, windowMax: 90, local: () => ({ max: 2, open: () => true }), goGate: { refusal: () => "full", live: () => undefined, spent: () => undefined } });
	guarded.admit({ kind: "go", provider: "opencode-go" }, 70);
	assert.equal(guarded.stoppedAt, 70);
});

test("each local model has its own limit and hours: a full or closed model holds back only its own agents (owner, 2026-12-17)", () => {
	const limits: Record<string, { max: number; open: (now: number) => boolean }> = { "local/a": { max: 1, open: () => true }, "local/b": { max: 1, open: () => true }, "local/night": { max: 2, open: () => false } };
	const asked: Array<[number, string | undefined, number | undefined]> = [];
	const caps = new RunCaps({ maxAgents: 9, maxConcurrent: 9, deadline: Number.POSITIVE_INFINITY, windowRise: 50, windowMax: 90,
		local: (model) => limits[model ?? ""] ?? { max: 0, open: () => false }, machine: { ask: (job, model, max) => { asked.push([job, model, max]); return true; }, release: () => undefined } });
	const slot = (model: string) => ({ kind: "local" as const, provider: "local", model });
	assert.deepEqual(caps.admit(slot("local/a"), 0, 1), { verdict: "start" });
	caps.start(1, slot("local/a"), 0);
	assert.deepEqual(caps.admit(slot("local/a"), 0, 2), { verdict: "wait" }, "local/a is at its limit of 1");
	assert.deepEqual(caps.admit(slot("local/b"), 0, 3), { verdict: "start" }, "local/b has its own limit");
	assert.deepEqual(caps.admit(slot("local/night"), 0, 4), { verdict: "refuse", reason: "local/night runs only in its hours" });
	assert.deepEqual(asked, [[1, "local/a", 1], [3, "local/b", 1]], "the machine's slots are asked for by model, with the model's limit");
	assert.equal(caps.restart(0), undefined);
});

test("a local agent that waits in its model's machine line holds back no agent of another local model (owner, 2026-12-17)", () => {
	const caps = new RunCaps({ maxAgents: 9, maxConcurrent: 9, deadline: Number.POSITIVE_INFINITY, windowRise: 50, windowMax: 90,
		local: () => ({ max: 1, open: () => true }), machine: { ask: (_job, model) => model !== "local/a", release: () => undefined } });
	const slot = (model: string) => ({ kind: "local" as const, provider: "local", model });
	assert.deepEqual(caps.admit(slot("local/a"), 0, 1), { verdict: "wait", retry: true }, "another session holds local/a's line");
	assert.deepEqual(caps.admit(slot("local/b"), 0, 2), { verdict: "start" });
	assert.deepEqual(caps.admit(slot("local/a"), 0, 3), { verdict: "wait" }, "job 1 already claims local/a's one slot for this run");
});

test("main's model with a swarm.localModels entry that can't be read never runs as synth: no hours check, no limit, no start (review local, 1)", () => {
	const config = parseSwarmConfig({ localModels: { "local/m": { hours: "9:00-17:00", timeZone: "America/Chicago" } } });
	const synth = resolveWorkerModel("synth", config, "local/m");
	assert.ok(synth.ok);
	assert.equal(synth.model.kind, "local");
	const now = Date.parse("2026-12-16T18:00:00Z");
	const caps = new RunCaps(capLimits(config, now, 12));
	const slot = { kind: synth.model.kind, provider: synth.model.provider, model: synth.model.ref };
	for (const job of [1, 2, 3]) assert.deepEqual(caps.admit(slot, now, job), { verdict: "refuse", reason: "local/m never runs: its swarm.localModels entry has the hours \"9:00-17:00\"; give them as \"HH:MM-HH:MM\"" });
	assert.equal(caps.startedCount, 0);
});

test("an agent that did not try a silent model takes the turn of one that did, though it came later; the wait of both counts as one", async () => {
	const caps = new RunCaps({ maxAgents: 9, maxConcurrent: 1, deadline: Number.POSITIVE_INFINITY, windowRise: 50, windowMax: 90, local: () => ({ max: 1, open: () => true }) });
	let now = 0;
	const scheduler = new Scheduler<string>(caps, { now: () => now, onStop: () => undefined, retry: () => undefined });
	const model = "opencode-go/deepseek-v4.1-flash";
	let free = (_text: string): void => undefined;
	const other = new Promise<string>((resolve) => { free = resolve; });
	const slot = (agent: number) => ({ kind: "window" as const, provider: "opencode-go", model, agent });
	const started: number[] = [];
	const refused = (agent: number) => (job: number) => {
		started.push(agent);
		const { last = false } = caps.holds.refused(model, { job, agent }, { why: "503", kind: "overloaded" }, now);
		return Promise.resolve(String(last));
	};
	assert.deepEqual(await scheduler.submit(slot(1), refused(1)), { status: "done", value: "true" });
	void scheduler.submit({ kind: "window", provider: "anthropic", model: "anthropic/claude-haiku-4-5", agent: 9 }, () => other);
	const again = scheduler.submit({ ...slot(1), again: true, last: true }, refused(1));
	now = 30 * 60_000;
	const fresh = scheduler.submit(slot(2), refused(2));
	assert.deepEqual(started, [1], "another model's agent has the only slot");
	free("fine");
	await fresh;
	assert.deepEqual(started, [1, 2]);
	assert.deepEqual(caps.holds.refusing().map(({ state, nextTry }) => [state, nextTry]), [["held", now + 60_000]], "the second wait of the same silence");
	now += 60_000;
	scheduler.pump();
	await again;
	assert.deepEqual(started, [1, 2, 1]);
});

test("a paused run counts no time in line: a refusing model gets its ten minutes again after a long pause", async () => {
	const caps = new RunCaps({ maxAgents: 9, maxConcurrent: 9, deadline: Number.POSITIVE_INFINITY, windowRise: 50, windowMax: 90, local: () => ({ max: 1, open: () => true }) });
	let now = 0;
	const scheduler = new Scheduler<string>(caps, { now: () => now, onStop: () => undefined, retry: () => undefined });
	const verdicts: boolean[] = [];
	const refused = (agent: number) => (job: number) => {
		verdicts.push(caps.holds.refused("p/m", { job, agent }, { why: "503", kind: "overloaded" }, now).goesOn);
		return Promise.resolve("");
	};
	const slot = (agent: number) => ({ kind: "window" as const, provider: "p", model: "p/m", agent });
	const again = (agent: number) => scheduler.submit({ ...slot(agent), again: true, last: true }, refused(agent));
	for (const [agent, wait] of [[1, 15_000], [2, 60_000]] as const) { await (agent === 1 ? scheduler.submit(slot(1), refused(1)) : again(1)); now += wait; }
	scheduler.hold(true);
	const waiting = [again(1), again(2)];
	now += 30 * 60_000;
	scheduler.hold(false);
	await waiting[0];
	assert.deepEqual(verdicts, [true, true, true]);
});

test("a local agent whose turn another one takes gives its machine claim back", async () => {
	const held = new Set<number>();
	let taken = false;
	const caps = new RunCaps({ maxAgents: 9, maxConcurrent: 9, deadline: Number.POSITIVE_INFINITY, windowRise: 50, windowMax: 90, local: () => ({ max: 1, open: () => true }),
		machine: { ask: (job) => { if (taken) return false; held.add(job); return true; }, release: (job) => { held.delete(job); } } });
	let now = 0;
	const scheduler = new Scheduler<string>(caps, { now: () => now, onStop: () => undefined, retry: () => undefined });
	const slot = (agent: number) => ({ kind: "local" as const, provider: "local", model: "local/a", agent });
	const started: number[] = [];
	const fine = (agent: number) => () => { started.push(agent); return Promise.resolve("fine"); };
	await scheduler.submit(slot(1), (job) => { caps.holds.refused("local/a", { job, agent: 1 }, { why: "503", kind: "overloaded" }, now); return Promise.resolve(""); });
	taken = true;
	now = 20_000;
	const first = scheduler.submit({ ...slot(1), again: true, last: true }, fine(1));
	const second = scheduler.submit(slot(2), fine(2));
	assert.deepEqual(started, [], "another session holds the slot");
	taken = false;
	scheduler.pump();
	await Promise.all([first, second]);
	assert.deepEqual(started, [2, 1]);
	assert.equal(held.size, 0);
});
