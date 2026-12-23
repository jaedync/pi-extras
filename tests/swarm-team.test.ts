/**
 * Swarm workers in the team (lib/swarm): tagged with their run, they reuse the
 * team's launcher, budgets and wrap-up, but their reports go to the swarm
 * runtime (whenDone), not main's mail; they use no team slot (the swarm caps
 * them); nobody messages them; and they never resume after a restart.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { recoveryDecision } from "../lib/subagents/recovery.ts";
import type { AgentRecord } from "../lib/subagents/types.ts";
import { teamHarness } from "./support/team-harness.ts";

const SWARM = { swarm: "swarm-1", readOnly: true } as const;
const usage = (output: number) => ({ input: 10, output, cacheRead: 0, cacheWrite: 0, cost: 0.001 * output });

test("a swarm worker's report reaches the swarm through whenDone, never main's mail", async () => {
	const h = teamHarness();
	const name = h.spawn("Audit a.ts", SWARM);
	assert.equal(h.team.get(name)?.swarm, "swarm-1");
	await tick();
	h.lastCall(name).finish("No findings.");
	const done = await h.team.whenDone(name);
	assert.equal(done.state, "idle");
	assert.equal(done.report, "No findings.");
	await tick();
	assert.deepEqual(h.main, []);
});

test("a swarm worker keeps its run's web switch on its record (M2)", () => {
	const h = teamHarness();
	assert.equal(h.team.get(h.spawn("Search", { ...SWARM, swarmWeb: true }))?.swarmWeb, true);
	assert.equal(h.team.get(h.spawn("Read", SWARM))?.swarmWeb, undefined);
});

test("swarm workers take no team slot, and team agents still get theirs", async () => {
	const h = teamHarness({ maxConcurrent: 2 });
	const workers = Array.from({ length: 5 }, (_, index) => h.spawn(`Audit file ${index}`, SWARM));
	await tick();
	assert.equal(workers.filter((name) => h.calls.get(name)?.length === 1).length, 5);
	const a = h.spawn("Team task one");
	const b = h.spawn("Team task two");
	const c = h.spawn("Team task three");
	await tick();
	assert.deepEqual([a, b, c].map((name) => h.team.get(name)?.state), ["running", "running", "queued"]);
});

test("nobody messages a swarm worker, and a swarm worker messages nobody", async () => {
	const h = teamHarness();
	const name = h.spawn("Audit b.ts", SWARM);
	await tick();
	const toWorker = await h.team.send("main", name, "Also check c.ts");
	assert.ok(!toWorker.ok && /swarm/.test(toWorker.error));
	const fromUser = await h.team.send("user", name, "hello");
	assert.ok(!fromUser.ok);
	const fromWorker = await h.team.send(name, "main", "I found something");
	assert.ok(!fromWorker.ok && /swarm/.test(fromWorker.error));
	const other = h.spawn("Team task");
	await tick();
	await h.team.send("main", "all", "Heads up");
	assert.deepEqual(h.steered.get(name), undefined);
	assert.deepEqual(h.steered.get(other)?.length, 1);
});

test("the swarm runtime may send its own worker a correction", async () => {
	const h = teamHarness();
	const name = h.spawn("Reply with JSON", SWARM);
	await tick();
	h.lastCall(name).finish("not json");
	await h.team.whenDone(name);
	const sent = await h.team.send("main", name, "Reply again with only the JSON value.", { swarmRuntime: true });
	assert.ok(sent.ok);
	await tick();
	assert.equal(h.team.get(name)?.state, "running");
	h.lastCall(name).finish('{"ok":true}');
	assert.equal((await h.team.whenDone(name)).report, '{"ok":true}');
	await tick();
	assert.deepEqual(h.main, []);
});

test("a worker at its turn limit wraps up: tools blocked, then its reply", async () => {
	const h = teamHarness();
	const name = h.spawn("Audit d.ts", { ...SWARM, maxTurns: 2 });
	await tick();
	assert.equal(h.team.get(name)?.maxTurns, 2);
	h.hooks.get(name)?.update({ turns: 1, usage: usage(5) });
	assert.ok(!h.team.get(name)?.activity?.startsWith("wrapping up"));
	h.hooks.get(name)?.update({ turns: 2, usage: usage(10) });
	assert.equal(h.team.get(name)?.activity, "wrapping up: at its 2-turn limit");
	assert.match(h.hooks.get(name)?.wrapUp?.() ?? "", /Do not call tools/);
	h.lastCall(name).finish("Result so far.");
	const done = await h.team.whenDone(name);
	assert.equal(done.state, "idle");
	assert.equal(done.budgetEnd, "at its 2-turn limit");
});

test("wrapUp asks a live worker to end with its result", async () => {
	const h = teamHarness();
	const name = h.spawn("Audit e.ts", SWARM);
	await tick();
	h.team.wrapUp(name, "its swarm reached a cap");
	assert.equal(h.team.get(name)?.activity, "wrapping up: its swarm reached a cap");
	h.lastCall(name).finish("Partial result.");
	assert.equal((await h.team.whenDone(name)).budgetEnd, "its swarm reached a cap");
});

test("a worker's Go allowance units land on its record", async () => {
	const h = teamHarness();
	const name = h.spawn("Audit f.ts", SWARM);
	await tick();
	h.hooks.get(name)?.update({ allowance: 0.004 });
	assert.equal(h.team.get(name)?.allowance, 0.004);
});

test("a swarm worker never resumes after a restart: its run owns it", () => {
	const record = { name: "w", parent: "main", swarm: "swarm-1", model: "opencode-go/deepseek-v4.1-flash", interruptionId: "x", interruptedBy: "reload", interruptedOwner: "o", autoResumeAttempts: 0 } as unknown as AgentRecord;
	const decision = recoveryDecision(record, { reason: "reload", policy: "always", shutdown: "reload", shutdownOwner: "o", owner: "o", allowed: new Set([record.model]), moved: false });
	assert.equal(decision.resume, false);
	assert.match(decision.why, /swarm/);
});
