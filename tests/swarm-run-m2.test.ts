/**
 * The M2 parts of a swarm run: the web switch on its workers, the failed and
 * stopped agents in the report, and the overlay's controls: stop one agent, pause new starts,
 * restart a live agent, and the vote tally.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSlots } from "../lib/swarm/local-slots.ts";
import { callHash } from "../lib/swarm/keys.ts";
import { JOURNAL_MS, LOCAL_RETRY_MS } from "../lib/swarm/run.ts";
import { SPEND_MS } from "../lib/swarm/journal.ts";
import { planAgent } from "../lib/swarm/calls.ts";
import { parseSwarmConfig } from "../lib/swarm/config.ts";
import { newEntry, runWithRestarts } from "../lib/swarm/worker.ts";
import { clocked, setup, until } from "./support/swarm-run-harness.ts";

const usage = (cost: number) => ({ input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost });

test("workers get the web switch unless the script's meta sets web: false", async () => {
	for (const web of [undefined, true, false]) {
		const s = setup(`export const meta = { name: "w"${web === undefined ? "" : `, web: ${web}`} }\nreturn await agent("Look")`);
		try {
			const done = s.run.start();
			await until(() => s.running().length === 1, "the worker");
			assert.equal(s.running()[0]?.swarmWeb, web === false ? undefined : true);
			s.h.lastCall(s.running()[0]?.name ?? "").finish("ok");
			await done;
		} finally { await s.cleanup(); }
	}
});

test("a script that says nothing of the web keeps the keys it had when that meant no web, so an older journal still answers it", async () => {
	const keyOf = async (meta: string) => {
		const s = setup(`${meta}return await agent("Look")`);
		try {
			const done = s.run.start();
			await until(() => s.running().length === 1, "the worker");
			s.h.lastCall(s.running()[0]?.name ?? "").finish("ok");
			await done;
			const entry = s.run.agents[0];
			return { hash: entry?.key?.hash, old: callHash("Look", {}, entry?.model ?? "", false) };
		} finally { await s.cleanup(); }
	};
	const silent = await keyOf("");
	assert.equal(silent.hash, silent.old);
	const asked = await keyOf("export const meta = { web: true }\n");
	assert.notEqual(asked.hash, asked.old);
});

test("the report lists each failed or stopped agent with its label, model and reason", async () => {
	const s = setup("return await parallel([() => agent('a', { label: 'alpha' }), () => agent('b', { label: 'beta', model: 'haiku' }), () => agent('c', { label: 'gamma' })])", { windowPct: () => 5 });
	try {
		const done = s.run.start();
		await until(() => s.running().length === 3, "three workers");
		const [alpha, beta, gamma] = s.run.agents;
		s.h.lastCall(alpha?.name ?? "").fail(new Error("the provider said 500\nand more lines"));
		await s.run.controls.stopAgent(beta?.seq ?? 0);
		s.h.lastCall(gamma?.name ?? "").finish("fine");
		await done;
		const text = s.delivered[0]?.text ?? "";
		assert.match(text, /Agents: 3 ran \(1 done, 1 failed, 1 stopped\), 0 not run/);
		assert.match(text, /Failed or stopped agents:\n- "alpha" \(flash\): .*the provider said 500 and more lines\n- "beta" \(haiku\): stopped: the user stopped it/);
		assert.equal(s.run.agents[1]?.state, "stopped");
	} finally { await s.cleanup(); }
});

test("the progress bar counts toward the estimate while the run lives, and the agents that ran once it ends", async () => {
	const s = setup("return await agent('one')", { deps: { expected: 10 } });
	try {
		const done = s.run.start();
		await until(() => s.running().length === 1, "the worker");
		assert.equal(s.run.total(), 10);
		s.h.lastCall(s.running()[0]?.name ?? "").finish("ok");
		await done;
		assert.equal(s.run.total(), 1);
	} finally { await s.cleanup(); }
});

test("labels, phase titles, logs and the description lose terminal codes and line breaks before any view draws them", async () => {
	const source = 'export const meta = { name: "t", description: "d\\x1b[2Je" }\nphase("Au\\x1b[31mdit\\nnow")\nlog("q\\x1b]52;c;Zm9v\\x07r")\nreturn await agent("a", { label: "x\\x1b]8;;http://e\\x07y\\tz\\n2" })';
	const s = setup(source);
	try {
		const done = s.run.start();
		await until(() => s.running().length === 1, "the worker");
		s.h.lastCall(s.running()[0]?.name ?? "").finish("ok");
		await done;
		assert.deepEqual([s.run.phase, s.run.agents[0]?.label, s.run.logs[0], s.run.description], ["Audit now", "xy z 2", "qr", "de"]);
		assert.ok(!/[\x00-\x1f]/.test(JSON.stringify([s.run.phases, s.run.agents[0]?.phase])));
	} finally { await s.cleanup(); }
});

test("stopping a queued agent keeps it from starting; the others run", async () => {
	const s = setup("return await pipeline([1, 2], (n) => agent('task ' + n))", { config: { maxConcurrent: 1 } });
	try {
		const done = s.run.start();
		await until(() => s.running().length === 1 && s.run.agents.length === 2, "one live, one queued");
		assert.equal(s.run.agents[1]?.state, "queued");
		await s.run.controls.stopAgent(2);
		assert.equal(s.run.agents[1]?.state, "stopped");
		s.h.lastCall(s.running()[0]?.name ?? "").finish("ok");
		await done;
		assert.equal(s.workers().length, 1, "the stopped agent never started");
		assert.match(s.delivered[0]?.text ?? "", /- "agent 2" \(flash\): stopped before it started: the user stopped it/);
	} finally { await s.cleanup(); }
});

test("a pause holds new starts while live agents go on, and a resume starts them", async () => {
	const s = setup("return await pipeline([1, 2, 3], (n) => agent('task ' + n))", { config: { maxConcurrent: 1 } });
	try {
		const done = s.run.start();
		await until(() => s.running().length === 1 && s.run.agents.length === 3, "one live");
		s.run.controls.pause();
		assert.equal(s.run.controls.paused, true);
		s.h.lastCall(s.running()[0]?.name ?? "").finish("one");
		await until(() => s.run.agents[0]?.state === "done", "the first to end");
		// The scheduler grants a slot in the same turn that frees it; a few turns let any start that slipped through show.
		for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
		assert.equal(s.running().length, 0, "nothing new starts while paused");
		assert.equal(s.run.agents[1]?.state, "queued");
		s.run.controls.resume();
		assert.equal(s.run.controls.paused, false);
		for (let n = 2; n <= 3; n++) {
			await until(() => s.run.agents[n - 1]?.state === "live" && s.running().some((record) => record.name === s.run.agents[n - 1]?.name), `worker ${n}`);
			s.h.lastCall(s.run.agents[n - 1]?.name ?? "").finish(String(n));
		}
		await done;
		assert.match(s.delivered[0]?.text ?? "", /3 ran \(3 done/);
	} finally { await s.cleanup(); }
});

test("a restart stops a live agent and starts it again; it counts against the agent cap", async () => {
	const s = setup("return await agent('task', { label: 'only' })", { config: { maxAgents: 2 } });
	try {
		const done = s.run.start();
		await until(() => s.running().length === 1, "the worker");
		const first = s.running()[0]?.name ?? "";
		s.h.hooks.get(first)?.update({ usage: usage(0.01), allowance: 0.004, turns: 2, airtimeMs: 3_000 });
		assert.equal(await s.run.controls.restartAgent(1), undefined);
		await until(() => s.running().length === 1 && s.running()[0]?.name !== first, "the new worker");
		assert.equal(s.h.team.get(first)?.state, "stopped");
		const entry = s.run.agents[0];
		assert.equal(entry?.restarts, 1);
		assert.equal(entry?.state, "live");
		assert.match(await s.run.controls.restartAgent(1) ?? "", /agent cap of 2/, "a second restart would pass the cap");
		const second = s.running()[0]?.name ?? "";
		s.h.hooks.get(second)?.update({ usage: usage(0.02), allowance: 0.006, turns: 1, airtimeMs: 500 });
		s.h.lastCall(second).finish("again");
		await done;
		assert.equal(s.run.agents.length, 1);
		assert.equal(entry?.state, "done");
		assert.ok(Math.abs((entry?.units ?? 0) - 0.01) < 1e-9, `both workers' units count: ${entry?.units}`);
		assert.ok(Math.abs((entry?.usage.cost ?? 0) - 0.03) < 1e-9, "both workers' cost counts");
		assert.deepEqual([entry?.turns, entry?.airtimeMs], [3, 3_500], "and their replies and model time");
		const [saved] = JSON.parse(readFileSync(join(s.dir, "swarm-test.json"), "utf8")).agents;
		assert.deepEqual([saved.turns, saved.airtimeMs], [3, 3_500]);
		assert.match(s.delivered[0]?.text ?? "", /Result \(worker output[^)]*\):\nagain/);
		assert.match(await s.run.controls.restartAgent(1) ?? "", /not live/);
	} finally { await s.cleanup(); }
});

test("an agent whose worker went on with another model keeps what each one used, a restart's earlier worker too", async () => {
	const s = setup("return await agent('task', { label: 'only' })", { config: { maxAgents: 3 } });
	const flash = { provider: "opencode-go", model: "deepseek-v4.1-flash", usage: usage(0.01), turns: 1, airtimeMs: 100 };
	const haiku = { provider: "anthropic", model: "claude-haiku-4-5", usage: usage(1), turns: 2, airtimeMs: 200 };
	try {
		const done = s.run.start();
		await until(() => s.running().length === 1, "the worker");
		const first = s.running()[0]?.name ?? "";
		s.h.hooks.get(first)?.update({ usage: usage(0.01), turns: 1, airtimeMs: 100, shares: [flash] });
		assert.deepEqual(s.run.agents[0]?.shares, [flash]);
		assert.equal(await s.run.controls.restartAgent(1), undefined);
		await until(() => s.running().length === 1 && s.running()[0]?.name !== first, "the new worker");
		const second = s.running()[0]?.name ?? "";
		s.h.hooks.get(second)?.update({ usage: usage(1.01), turns: 3, airtimeMs: 300, shares: [flash, haiku] });
		s.h.lastCall(second).finish("done");
		await done;
		const [saved] = JSON.parse(readFileSync(join(s.dir, "swarm-test.json"), "utf8")).agents;
		assert.deepEqual(saved.shares, [flash, flash, haiku]);
		assert.equal(saved.turns, 4);
	} finally { await s.cleanup(); }
});

test("what a live worker spends reaches the journal within a minute, so a crash loses no more than that", async () => {
	const s = setup("return await agent('task')");
	const file = join(s.dir, "swarm-test.json");
	try {
		const done = s.run.start();
		await until(() => s.running().length === 1, "the worker");
		const name = s.running()[0]?.name ?? "";
		s.h.hooks.get(name)?.update({ activity: "reading" });
		assert.equal(s.timers.has(SPEND_MS), false, "activity is no spend");
		s.h.hooks.get(name)?.update({ usage: usage(0.5), turns: 1 });
		assert.equal(s.timers.has(JOURNAL_MS), false);
		assert.equal(s.timers.fire(SPEND_MS), 1);
		const [saved] = JSON.parse(readFileSync(file, "utf8")).agents;
		assert.deepEqual([saved.state, saved.usage.cost], ["live", 0.5]);
		s.h.hooks.get(name)?.update({ usage: usage(0.6), turns: 2 });
		s.h.lastCall(name).finish("done");
		await done;
		assert.equal(s.timers.has(SPEND_MS), false, "the run's last write leaves none waiting");
	} finally { await s.cleanup(); }
});

test("an agent's end is written after 2 seconds though a write of its spend waits, and that one write serves both", async () => {
	const s = setup("return await parallel([() => agent('a'), () => agent('b')])");
	try {
		const done = s.run.start();
		await until(() => s.running().length === 2, "both workers");
		const [first, second] = s.running().map((record) => record.name);
		s.h.hooks.get(first ?? "")?.update({ usage: usage(0.5), turns: 1 });
		s.h.lastCall(first ?? "").finish("one");
		await until(() => s.timers.has(JOURNAL_MS), "the write");
		assert.equal(s.timers.has(SPEND_MS), true, "the earlier due time stays");
		s.timers.fire(JOURNAL_MS);
		assert.equal(s.timers.has(SPEND_MS), false);
		s.h.lastCall(second ?? "").finish("two");
		await done;
	} finally { await s.cleanup(); }
});

test("a local agent waits while other sessions hold the machine's two local slots, and starts when one frees", async () => {
	const dir = mkdtempSync(join(tmpdir(), "swarm-machine-"));
	// Another live process on the machine: the test runner's parent.
	const other = new LocalSlots(dir, 2, { pid: process.ppid });
	const mine = new LocalSlots(dir, 2);
	assert.equal(other.ask("x:1"), true);
	assert.equal(other.ask("x:2"), true);
	const always = { models: ["opencode-go/deepseek-v4.1-flash", "local/my-model"], aliases: { local: "local/my-model" }, localModels: { "local/my-model": { maxConcurrent: 2 } } };
	const s = setup("return await agent('task', { model: 'local' })", { config: always, deps: { localSlots: (model, slots) => (assert.deepEqual([model, slots], ["local/my-model", 2]), mine) } });
	try {
		const done = s.run.start();
		await until(() => s.run.agents.length === 1, "the agent");
		assert.equal(s.run.agents[0]?.state, "queued");
		assert.equal(s.timers.has(LOCAL_RETRY_MS), true, "a retry is set");
		s.timers.fire(LOCAL_RETRY_MS);
		assert.equal(s.run.agents[0]?.state, "queued", "still full");
		other.release("x:1");
		s.timers.fire(LOCAL_RETRY_MS);
		await until(() => s.running().length === 1, "the local worker");
		assert.equal(s.running()[0]?.model, "local/my-model");
		s.h.lastCall(s.running()[0]?.name ?? "").finish("ok");
		await done;
		assert.deepEqual(readdirSync(dir).filter((name) => !name.includes(`-${process.ppid}.`)), [], "the run's claim is gone");
	} finally {
		await s.cleanup();
		other.releaseAll();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a paused run gives back the machine claims of its waiting local agents, and claims again on resume (review M2 round 1, M1)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "swarm-machine-"));
	const other = new LocalSlots(dir, 2, { pid: process.ppid });
	const mine = new LocalSlots(dir, 2);
	assert.equal(other.ask("x:1"), true);
	assert.equal(other.ask("x:2"), true);
	const always = { models: ["opencode-go/deepseek-v4.1-flash", "local/my-model"], aliases: { local: "local/my-model" }, localModels: { "local/my-model": { maxConcurrent: 2 } } };
	const s = setup("return await parallel([1, 2].map((n) => () => agent('task ' + n, { model: 'local' })))", { config: always, deps: { localSlots: (model, slots) => (assert.deepEqual([model, slots], ["local/my-model", 2]), mine) } });
	const mineFiles = () => readdirSync(dir).filter((name) => !name.includes(`-${process.ppid}.`));
	try {
		const done = s.run.start();
		await until(() => s.run.agents.length === 2, "two waiting agents");
		assert.equal(mineFiles().length, 2, "each waiting agent holds a ticket");
		s.run.controls.pause();
		assert.deepEqual(mineFiles(), [], "a paused run holds no ticket in the machine's line");
		other.releaseAll();
		const third = new LocalSlots(dir, 2, { pid: process.ppid });
		assert.equal(third.ask("q:1"), true, "another session gets a free slot while this run is paused");
		third.releaseAll();
		s.run.controls.resume();
		await until(() => s.running().length === 2, "both local workers after the resume");
		for (const record of s.running()) s.h.lastCall(record.name).finish("ok");
		await done;
		assert.deepEqual(mineFiles(), []);
	} finally {
		await s.cleanup();
		other.releaseAll();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a restart waits for no pause and no closed local hours, and never throws away a result that came first (review M2 round 1, L2)", async () => {
	const s = setup("return await agent('task', { label: 'only' })", { config: { maxAgents: 3 } });
	try {
		const done = s.run.start();
		await until(() => s.running().length === 1, "the worker");
		s.run.controls.pause();
		assert.match(await s.run.controls.restartAgent(1) ?? "", /holds new starts/);
		s.run.controls.resume();
		s.h.lastCall(s.running()[0]?.name ?? "").finish("ok");
		await done;
	} finally { await s.cleanup(); }
	// The worker went idle with its answer before the restart's stop reached it: the stop finds nothing live, and the answer stays.
	const plan = planAgent("task", {}, parseSwarmConfig({}), "anthropic/claude-opus-5-5");
	assert.ok(plan.ok);
	const spawned: string[] = [];
	const logs: string[] = [];
	const record = (name: string) => ({ name, state: "idle", report: "first answer", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, toolCalls: 0 });
	const team = { spawn: (request: { name: string }) => { spawned.push(request.name); return { ok: true, record: record(request.name) }; }, whenDone: async (name: string) => record(name) } as never;
	const entry = newEntry(1, plan.plan, undefined, false, "task");
	const run = { runId: "r", runName: "r", maxMinutes: 10, web: false, now: Date.now, stopped: () => false, live: () => undefined };
	let asked = true;
	const end = await runWithRestarts(() => team, entry, "task", plan.plan, run, { take: () => { const was = asked; asked = false; return was; }, refuse: () => undefined, log: (text) => logs.push(text), ended: () => undefined });
	assert.equal(end.value, "first answer");
	assert.equal(spawned.length, 1, "no second worker");
	assert.match(logs.join("\n"), /ended before its restart reached it; its result stays/);
});

test("vote results are kept for the tally: verified, refuted and unverified", async () => {
	const s = setup('phase("Verify")\nreturn await parallel([() => vote(1, "claim one", { label: "c1" }), () => vote(1, "claim two", { label: "c2" }), () => vote(1, "claim three", { label: "c3" })])');
	try {
		const done = s.run.start();
		await until(() => s.running().length === 3, "three voters");
		const [one, two, three] = s.run.agents;
		s.h.lastCall(one?.name ?? "").finish('{"verdict": true, "reason": "seen"}');
		s.h.lastCall(two?.name ?? "").finish('{"verdict": false, "reason": "wrong"}');
		s.h.lastCall(three?.name ?? "").fail(new Error("down"));
		await done;
		assert.deepEqual(s.run.controls.tally("Verify"), { verified: 1, refuted: 1, unverified: 1 });
		assert.deepEqual(s.run.controls.tally("Other"), { verified: 0, refuted: 0, unverified: 0 });
	} finally { await s.cleanup(); }
});

test("each local model waits in its own machine line, with its own limit (owner, 2026-12-17)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "swarm-machine-"));
	const lines = new Map<string, LocalSlots>();
	const slotsFor = (model: string, slots: number): LocalSlots => {
		const key = `${model}:${slots}`;
		if (!lines.has(key)) lines.set(key, new LocalSlots(join(dir, encodeURIComponent(model)), slots));
		return lines.get(key) as LocalSlots;
	};
	const config = { models: ["local/a", "local/b"], defaultModel: "local/a", localModels: { "local/a": { maxConcurrent: 1 }, "local/b": { maxConcurrent: 1 } } };
	const s = setup("return await parallel([() => agent('a1'), () => agent('a2'), () => agent('b1', { model: 'local/b' })])", { config, deps: { localSlots: slotsFor } });
	try {
		const done = s.run.start();
		await until(() => s.running().length === 2 && s.run.agents.length === 3, "one agent of each model");
		assert.deepEqual(s.running().map((record) => record.model).sort(), ["local/a", "local/b"]);
		assert.deepEqual([...lines.keys()].sort(), ["local/a:1", "local/b:1"]);
		for (const record of s.running()) s.h.lastCall(record.name).finish("ok");
		await until(() => s.running().length === 1, "the second local/a agent");
		s.h.lastCall(s.running()[0]?.name ?? "").finish("ok");
		await done;
		for (const model of ["local/a", "local/b"]) assert.deepEqual(readdirSync(join(dir, encodeURIComponent(model))), [], `${model}: the run's claims are gone`);
	} finally {
		await s.cleanup();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("stopping a refused agent inside backInLine's changed() callback never relaunches it as live", async () => {
	let stopAsked = false;
	const s = clocked("return await agent('task', { label: 'one' })", {
		deps: {
			changed: () => {
				const entry = s.run.agents[0];
				if (!stopAsked && entry?.state === "queued" && entry.turnedAway !== undefined) {
					stopAsked = true;
					void s.run.controls.stopAgent(1);
				}
			},
		},
	});
	try {
		const done = s.run.start();
		await until(() => s.running().length === 1, "the first worker");
		const first = s.running()[0]?.name ?? "";
		s.call(first).fail(new Error("503 service unavailable"));
		await s.settled();
		s.pass(60_000);
		await s.settled();
		assert.equal(stopAsked, true, "stopAgent(1) ran right after backInLine() queued the agent");
		assert.equal(s.workers().length, 1, "a stopped agent must never be relaunched");
		assert.equal(s.run.agents[0]?.state, "stopped");
		assert.equal(s.run.agents[0]?.turnedAway, undefined);
		assert.match(s.run.agents[0]?.reason ?? "", /stopped while it waited for its provider/);
		await done;
	} finally { await s.cleanup(); }
});

test("stopping a live agent during the Team.fail -> settleEntry microtask window never resurrects it", async () => {
	const s = clocked("return await agent('task', { label: 'one' })");
	try {
		const done = s.run.start();
		await until(() => s.running().length === 1, "the first worker");
		const first = s.running()[0]?.name ?? "";
		let stopTriggered = false;
		let stopPromise: Promise<string | undefined> | undefined;
		// Hook Team.fail's record update: Team already transitioned the child to "failed", while entry.state is still "live" before settleEntry runs.
		const unwatch = s.h.team.onChange((record) => {
			if (!stopTriggered && record?.name === first && record.state === "failed") {
				stopTriggered = true;
				assert.equal(s.run.agents[0]?.state, "live", "entry is still live during Team.fail -> settleEntry window");
				stopPromise = s.run.controls.stopAgent(1, "user cancel");
			}
		});
		s.call(first).fail(new Error("503 service unavailable"));
		await s.settled();
		unwatch();
		assert.equal(stopTriggered, true, "stopAgent(1) fired in the Team.fail -> settleEntry microtask window");
		assert.equal(await stopPromise, undefined);
		s.pass(60_000);
		await s.settled();
		assert.equal(s.workers().length, 1, "agent stopped during Team.fail -> settleEntry window must never relaunch");
		assert.equal(s.run.agents[0]?.state, "stopped");
		assert.equal(s.run.agents[0]?.turnedAway, undefined);
		await done;
	} finally { await s.cleanup(); }
});

test("stopping an agent while runWorker awaits goesOn() neither spawns nor leaves it live", async () => {
	for (const resumeOk of [true, false]) {
		const s = clocked("return await agent('task', { label: 'one' })");
		try {
			const done = s.run.start();
			await until(() => s.running().length === 1, "the first worker");
			const first = s.running()[0]?.name ?? "";
			s.call(first).fail(new Error("503 service unavailable"));
			await s.settled();
			assert.equal(s.run.agents[0]?.state, "queued");
			const origSend = s.h.team.send.bind(s.h.team);
			let sendEntered!: () => void;
			let releaseSend!: () => void;
			const inSend = new Promise<void>((resolve) => { sendEntered = resolve; });
			const sendGate = new Promise<void>((resolve) => { releaseSend = resolve; });
			s.h.team.send = async (...args) => {
				sendEntered();
				await sendGate;
				if (!resumeOk) return { ok: false, error: "simulated send failure" };
				return origSend(...args);
			};
			s.pass(60_000);
			await inSend;
			assert.equal(s.run.agents[0]?.state, "queued", "entry is still queued while goesOn() awaits send()");
			const err = await s.run.controls.stopAgent(1, "stopped during goesOn");
			assert.equal(err, undefined);
			assert.equal(s.run.agents[0]?.state, "stopped");
			releaseSend();
			await s.settled();
			assert.equal(s.run.agents[0]?.state, "stopped", `resumeOk=${resumeOk}: entry must stay stopped after goesOn() resolves`);
			assert.equal(s.workers().length, 1, `resumeOk=${resumeOk}: no replacement worker may spawn`);
			assert.notEqual(s.h.team.get(first)?.state, "running", `resumeOk=${resumeOk}: team child must not remain running`);
			await done;
		} finally { await s.cleanup(); }
	}
});
