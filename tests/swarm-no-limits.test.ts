/**
 * A swarm works until its job is done (owner, 2026-12-23): by default no
 * limit on agents, turns, minutes or spend cuts it short, a full usage window
 * stops nothing by itself, and a provider at its limit is waited for, however
 * far away its reset is. Only limits that the owner or the script set hold.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSwarmConfig, lowerCaps } from "../lib/swarm/config.ts";
import { planAgent } from "../lib/swarm/calls.ts";
import { swarmWorkerInstructions } from "../lib/swarm/preamble.ts";
import { RESEARCH_SCRIPT } from "../lib/swarm/research-script.ts";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { shownTask } from "../lib/subagents/team.ts";
import { newEntry, workerName } from "../lib/swarm/worker.ts";
import { IDLE_MS } from "../lib/swarm/run.ts";
import { clocked, setup, until } from "./support/swarm-run-harness.ts";
import { teamHarness } from "./support/team-harness.ts";
import { DEFAULT_CONFIG } from "../lib/rate-limit-recovery/config.ts";

const EACH = 'return await parallel(args.map((n) => () => agent("Audit " + n)))';
const MIXED = 'return await parallel(args.map((n) => () => agent("Audit " + n, { model: n > 2 ? "haiku" : "flash" })))';
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const count = (length: number) => Array.from({ length }, (_, index) => index + 1);

test("by default a run has no limit on agents, time, turns or minutes; the owner's own numbers hold as given", () => {
	const none = parseSwarmConfig({});
	assert.deepEqual([none.maxAgents, none.maxWallMinutes, none.maxTurns, none.workerMaxMinutes], [undefined, undefined, undefined, undefined]);
	assert.equal(none.maxConcurrent, 12);
	const own = parseSwarmConfig({ maxAgents: 2_000, maxConcurrent: 100, maxWallMinutes: 600, maxTurns: 500, workerMaxMinutes: 300 });
	assert.deepEqual([own.maxAgents, own.maxConcurrent, own.maxWallMinutes, own.maxTurns, own.workerMaxMinutes], [2_000, 100, 600, 500, 300]);
	assert.deepEqual(own.warnings, []);
	const long = parseSwarmConfig({ maxWallMinutes: 1e9, workerMaxMinutes: 1e9 });
	assert.ok((long.maxWallMinutes ?? 0) * MINUTE < 2 ** 31, "no longer than a timer can wait: a later one would fire at once");
	assert.equal(long.workerMaxMinutes, 24 * 60);
});

test("the settings that stopped a run at a share of a usage window are gone, and a file that still has one is told so", () => {
	const config = parseSwarmConfig({ windowMaxPct: 90, windowRisePct: 50, allowanceShare: 0.5, fallbackCostUsd: 2 });
	for (const key of ["windowMaxPct", "windowRisePct", "allowanceShare", "fallbackCostUsd"]) {
		assert.equal(key in config, false, key);
		assert.match(config.warnings.join("\n"), new RegExp(`swarm\\.${key} is no longer read`));
	}
});

test("a script's meta.caps still sets limits for its own run, and never raises the owner's", () => {
	const caps = { maxAgents: 6, maxConcurrent: 3, maxWallMinutes: 10, goUnits: 0.5 };
	const low = lowerCaps(parseSwarmConfig({}), caps);
	assert.deepEqual([low.maxAgents, low.maxConcurrent, low.maxWallMinutes, low.maxGoUnits], [6, 3, 10, 0.5]);
	assert.deepEqual(low.lowered, ["maxAgents", "maxConcurrent", "maxWallMinutes", "goUnits"]);
	assert.equal(lowerCaps(parseSwarmConfig({ maxAgents: 4 }), caps).maxAgents, 4);
});

test("an agent has a turn limit only when the script or the owner gives one, and its instructions name one only then", () => {
	const turns = (options: Record<string, unknown>, config = {}) => { const planned = planAgent("x", options, parseSwarmConfig(config), undefined); assert.ok(planned.ok, planned.ok ? "" : planned.error); return planned.plan.maxTurns; };
	assert.equal(turns({}), undefined);
	assert.equal(turns({ maxTurns: 400 }), 400);
	assert.equal(turns({ maxTurns: 40 }, { maxTurns: 30 }), 30);
	assert.equal(turns({}, { maxTurns: 30 }), 30);
	assert.match(swarmWorkerInstructions({ readOnly: true }), /No limit on turns or time/);
	assert.doesNotMatch(swarmWorkerInstructions({ readOnly: true, maxTurns: 3 }), /No limit/);
	const minutes = swarmWorkerInstructions({ readOnly: true, maxMinutes: 5 });
	assert.doesNotMatch(minutes, /No limit/, "the owner gave it minutes");
	assert.match(minutes, /do all of it/);
	assert.doesNotMatch(RESEARCH_SCRIPT, /maxTurns/);
});

test("a worker takes no time limit from the settings for other subagents; a cost limit that the owner set there holds", async () => {
	const s = setup(EACH, { args: [1], team: { runBudget: { minutes: 60, cost: 20 } } });
	try {
		const done = s.run.start();
		await until(() => s.running().length === 1, "the worker");
		const [worker] = s.running();
		assert.deepEqual([worker?.maxTurns, worker?.maxMinutes, worker?.maxCost], [undefined, undefined, 20]);
		const { text } = s.h.lastCall(worker?.name ?? "");
		assert.doesNotMatch(text, /minute/, "no clock that says its time runs out");
		s.h.hooks.get(worker?.name ?? "")?.update({ turns: 300 });
		assert.doesNotMatch(s.h.team.get(worker?.name ?? "")?.activity ?? "", /wrapping up/);
		s.h.lastCall(worker?.name ?? "").finish("all of it");
		await done;
		const other = teamHarness({ runBudget: { minutes: 60 } });
		assert.equal(other.team.get(other.spawn("Look", {}))?.maxMinutes, 60, "other subagents keep theirs");
	} finally { await s.cleanup(); }
});

test("the owner's swarm.workerMaxMinutes still reaches each worker", async () => {
	const s = setup(EACH, { args: [1], config: { workerMaxMinutes: 45 }, team: { runBudget: { minutes: 60 } } });
	try {
		const done = s.run.start();
		await until(() => s.running().length === 1, "the worker");
		assert.equal(s.running()[0]?.maxMinutes, 45);
		s.h.lastCall(s.running()[0]?.name ?? "").finish("ok");
		await done;
	} finally { await s.cleanup(); }
});

test("a run of 1,400 agents runs them all, also when more than a thousand wait in line for one model", async () => {
	const s = clocked('return (await parallel(args.map((n) => () => agent("Audit " + n, { model: n > 1390 ? "haiku" : "flash" })))).filter(Boolean).length', { args: count(1_400), config: { maxConcurrent: 200 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 200, "two hundred at once");
		await s.finishAll();
		await done;
		assert.match(s.delivered[0]?.text ?? "", /Agents: 1400 ran \(1400 done, 0 failed\), 0 not run\.\n/);
		assert.match(s.delivered[0]?.text ?? "", /\n1400\nswarm-data-/);
	} finally { await s.cleanup(); }
});

test("agents on a model that waits do not keep the calls behind them from another model", async () => {
	const s = clocked('return await parallel(args.map((n) => () => agent("Audit " + n, { model: n > 300 ? "haiku" : "flash" })))', { args: count(302), config: { maxConcurrent: 300 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 300, "a full house");
		for (const name of s.live().slice(0, 300)) await s.refuse(name, new Error("429 usage limit reached; resets in 3 hours"));
		await until(() => s.live().length === 2, "the two on the other model");
		s.pass(3 * HOUR);
		await s.finishAll();
		await done;
		assert.ok(s.run.agents.every((agent) => agent.state === "done"));
	} finally { await s.cleanup(); }
});

test("worker names stay within the team's limit and apart, also past a thousand agents", () => {
	const names = [1, 999, 1_000, 54_321].map((seq) => workerName("a-rather-long-run-name-here", seq));
	assert.ok(names.every((name) => name.length <= 24), names.join(" "));
	assert.equal(new Set(names).size, 4);
	assert.match(names[3] ?? "", /-54321$/);
});

test("a full usage window stops nothing by itself: agents start until the provider refuses", async () => {
	const s = clocked(EACH.replace('"Audit " + n', '"Audit " + n, { model: "haiku" }'), { args: [1, 2, 3], config: { maxConcurrent: 1 }, windowPct: () => 97 });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 1, "a worker at 97%");
		s.h.hooks.get(s.live()[0] ?? "")?.update({ usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 50 } });
		await s.finishAll();
		await done;
		assert.equal(s.run.stopReason, undefined);
		assert.match(s.delivered[0]?.text ?? "", /3 ran \(3 done, 0 failed\), 0 not run/);
		assert.match(s.delivered[0]?.text ?? "", /anthropic 5-hour window: 97% at the start, 97% at the end/);
	} finally { await s.cleanup(); }
});

test("Go use far past one 5-hour window stops nothing either", async () => {
	const s = clocked(EACH, { args: [1, 2], config: { maxConcurrent: 1 }, goUnits: 2 });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 1, "the first worker");
		s.h.hooks.get(s.live()[0] ?? "")?.update({ allowance: 9 });
		await s.finishAll();
		await done;
		assert.equal(s.run.stopReason, undefined);
		assert.match(s.delivered[0]?.text ?? "", /2 ran \(2 done/);
		assert.match(s.delivered[0]?.text ?? "", /Go allowance: 9\.000 units \(/, "with no cap to compare it with");
	} finally { await s.cleanup(); }
});

test("no timer ends a run that the owner gave no time limit; a limit that the owner set still does", async () => {
	const free = clocked(EACH, { args: [1] });
	try {
		const done = free.run.start();
		await until(() => free.live().length === 1, "the worker");
		assert.deepEqual(free.timers.delays().filter((ms) => ms > 10 * MINUTE), []);
		free.time.now += 30 * DAY;
		await free.finishAll("late, but whole");
		await done;
		assert.match(free.delivered[0]?.text ?? "", /late, but whole/);
	} finally { await free.cleanup(); }
	const held = clocked(EACH, { args: [1, 2], config: { maxConcurrent: 1, maxWallMinutes: 30 } });
	try {
		const done = held.run.start();
		await until(() => held.live().length === 1, "the worker");
		held.time.now += 30 * MINUTE;
		assert.equal(held.timers.fire(30 * MINUTE), 1);
		await held.finishAll("in time");
		await done;
		assert.match(held.delivered[0]?.text ?? "", /it reached its wall-time cap/);
	} finally { await held.cleanup(); }
});

test("a weekly limit is waited for: its own agents go on after the reset, and agents on another provider finish meanwhile", async () => {
	const s = clocked(MIXED, { args: [1, 2, 3, 4], config: { maxConcurrent: 4 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 4, "all workers");
		const [one, two, three, four] = s.live();
		for (const name of [one, two]) await s.refuse(name, new Error("Weekly usage limit reached. Your limit resets in 3 days"));
		for (const name of [three, four]) s.call(name).finish("from the other provider");
		await until(() => s.run.agents.filter((agent) => agent.state === "done").length === 2, "the other provider's agents");
		assert.equal(s.run.state, "running");
		const reset = s.time.now + 3 * DAY;
		s.pass(HOUR - 1_000);
		await s.settled();
		assert.equal(s.live().length, 0, "none asks in the first hour");
		s.pass(1_000);
		await until(() => s.live().length === 1, "one early try, in case the plan is free sooner");
		await s.refuse(s.live()[0], new Error("Weekly usage limit reached. Your limit resets in 2 days 23 hours"));
		await s.settled();
		assert.equal(s.live().length, 0, "the refused try starts no other");
		s.pass(reset - s.time.now);
		await until(() => s.live().length === 1, "the try at the reset");
		await s.finishAll();
		await done;
		assert.ok(s.run.agents.every((agent) => agent.state === "done"));
		assert.match(s.delivered[0]?.text ?? "", /Delayed: opencode-go\/deepseek-v4\.1-flash answered none of its agents for 72h00m: Weekly usage limit reached/);
	} finally { await s.cleanup(); }
});

test("an outage of hours costs no agent: a try goes out every quarter of an hour until the model answers", async () => {
	const s = clocked(EACH, { args: count(6), config: { maxConcurrent: 3 } });
	try {
		const done = s.run.start();
		const began = s.time.now;
		let last = began, longest = 0;
		while (s.time.now - began < 5 * HOUR) {
			await until(() => s.live().length > 0 || s.run.refusing()[0]?.state === "held", "a try or a wait");
			for (const name of s.live()) { longest = Math.max(longest, s.time.now - last); last = s.time.now; await s.refuse(name, new Error("503 Service Unavailable")); }
			s.pass(30_000);
			await s.settled();
		}
		assert.ok(longest <= 15.5 * MINUTE, `${longest / MINUTE} minutes between two tries`);
		s.pass(15 * MINUTE);
		await s.finishAll();
		await done;
		assert.ok(s.run.agents.every((agent) => agent.state === "done"), s.run.agents.map((agent) => agent.state).join(" "));
	} finally { await s.cleanup(); }
});

test("a ChatGPT plan limit ends a swarm worker's request at once, so that its run waits and not the worker; other subagents wait themselves", async () => {
	const limits = new Map();
	const h = teamHarness({ planWait: () => ({ ...DEFAULT_CONFIG }), planLimits: limits });
	const error = (resetAt: number) => new Error(`Request quota exceeded for openai-codex: the ChatGPT plan usage limit was reached (the weekly window is full). Expected reset at ${new Date(resetAt).toISOString()} (in 1h).`);
	const reset = Date.now() + HOUR;
	for (const [name, swarm] of [["worker", "audit-0001"], ["child", undefined]] as const) {
		const spawned = h.spawn("Audit it", { name, ...(swarm ? { swarm } : {}) });
		await until(() => h.calls.has(spawned), name);
		limits.set(spawned, { kind: "plan", provider: "openai-codex", model: "gpt-6-luna", window: "weekly", resetAtMs: reset });
		h.lastCall(spawned).fail(error(reset));
		await until(() => h.team.get(spawned)?.state !== "running", `${name}'s refusal`);
		assert.equal(h.team.get(spawned)?.state, swarm ? "failed" : "queued", name);
	}
	h.team.close();
});

test("a call that starts an agent is never counted toward the limit for a stuck script, and a vote is no call of its own", async () => {
	const s = setup("return await parallel(args.map((n) => () => vote(3, 'Is ' + n + ' right?')))", { args: [1, 2, 3], config: { maxConcurrent: 9 } });
	const idle = () => (s.run as unknown as { idleCalls: number }).idleCalls;
	try {
		const done = s.run.start();
		await until(() => s.running().filter(({ name }) => s.h.calls.has(name)).length === 9, "nine voters");
		for (const { name } of s.running()) s.h.lastCall(name).finish('{"verdict": true, "reason": "yes"}');
		await done;
		assert.deepEqual([s.run.state, s.run.agents.length, idle()], ["done", 9, 0]);
	} finally { await s.cleanup(); }
});

test("a run follows its workers to the team that replaces the first one after a reload", async () => {
	const second = teamHarness({ maxConcurrent: 4, warn: () => undefined });
	let renewed = false;
	const s = clocked("return [await agent('one'), await agent('two')]", { deps: { team: () => (renewed ? second.team : s.h.team) } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 1, "the first worker");
		renewed = true;
		s.call(s.live()[0]).finish("one");
		const two = () => second.team.list()[0];
		await until(() => two()?.state === "running" && second.calls.has(two()?.name ?? ""), "the second worker, in the new team");
		second.hooks.get(two()?.name ?? "")?.update({ turns: 3, usage: { input: 5, output: 7, cacheRead: 0, cacheWrite: 0, cost: 1 } });
		assert.deepEqual([s.run.agents[1]?.turns, s.run.agents[1]?.usage.output], [3, 7]);
		second.lastCall(two()?.name ?? "").finish("two");
		await done;
		assert.match(s.delivered[0]?.text ?? "", /2 ran \(2 done/);
	} finally { await s.cleanup(); second.team.close(); }
});

test("a day of waiting leaves no pile of timers", async () => {
	const s = clocked(EACH, { args: [1, 2] });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 2, "both workers");
		for (const name of s.live()) await s.refuse(name, new Error("429 usage limit reached; resets in 1 day"));
		const before = s.timers.delays().length;
		for (let hour = 0; hour < 20; hour++) for (let look = 0; look < 50; look++) s.pass(1);
		assert.ok(s.timers.delays().length <= before);
		assert.ok((s.run as unknown as { handles: unknown[] }).handles.length < 5);
		s.pass(24 * HOUR);
		await s.finishAll();
		await done;
	} finally { await s.cleanup(); }
});

test("a run and its team keep the start of a long prompt, and not the whole of it in memory", async () => {
	setFlagsFromString("--expose-gc");
	const collect = runInNewContext("gc") as () => void;
	const used = () => { collect(); collect(); return process.memoryUsage().heapUsed / 1e6; };
	const planned = planAgent("x", {}, parseSwarmConfig({}), undefined);
	assert.ok(planned.ok);
	const before = used();
	const kept = Array.from({ length: 40 }, (_, index) => {
		const prompt = JSON.parse(JSON.stringify(`${index}${"x".repeat(2_000_000)}`)) as string;
		return [newEntry(index, planned.plan, undefined, false, prompt), shownTask(prompt)] as const;
	});
	assert.ok(used() - before < 20, `${Math.round(used() - before)} MB for ${kept.length} agents`);
	assert.match(kept[0]?.[1] ?? "", /the start of 2000001 characters/);
});

test("calls that start nothing are counted in a row: an agent that starts shows that the script is not stuck", async () => {
	const s = setup("for (let n = 0; n < 5; n++) { try { await agent('x', { model: 'gpt-6-luna' }) } catch {} }\nawait agent('Audit')\ntry { await agent('x', { model: 'gpt-6-luna' }) } catch {}\nreturn 1");
	try {
		const done = s.run.start();
		await until(() => s.running().filter(({ name }) => s.h.calls.has(name)).length === 1, "the worker");
		s.h.lastCall(s.running()[0]?.name ?? "").finish("fine");
		await done;
		assert.equal((s.run as unknown as { idleCalls: number }).idleCalls, 1);
	} finally { await s.cleanup(); }
});

test("a script that computes for a minute between two agents goes on", () => {
	assert.ok(IDLE_MS >= 5 * MINUTE);
});
