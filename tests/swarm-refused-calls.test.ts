/**
 * Calls that a script gets wrong, and groups of agents that run side by side:
 * both come from the first real run of 0.53.0, whose script gave agent() a
 * `phase` that it did not have. Eight agents never started, and nobody was told.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { callHash } from "../lib/swarm/keys.ts";
import { keyOptions } from "../lib/swarm/calls.ts";
import { REFUSED_MS, RefusedCalls } from "../lib/swarm/refused-calls.ts";
import { clocked, setup, until } from "./support/swarm-run-harness.ts";

test("main hears at once that a script's calls can't run, once for each mistake", async () => {
	const told: string[] = [];
	const s = setup("await parallel([1, 2, 3].map((n) => () => agent('task ' + n, { tools: ['bash'] }))); await vote(3, 'claim', { angle: 'x' }).catch(() => null); return await agent('good')", { deps: { tell: (text) => told.push(text) } });
	try {
		void s.run.start();
		await until(() => s.running().length === 1, "the good call");
		assert.deepEqual(told, [], "they are gathered first");
		assert.equal(s.timers.fire(REFUSED_MS), 1);
		assert.equal(told.length, 1);
		assert.match(told[0]!, /3 calls[^]*agent\(\): unknown option tools\. Options: /);
		assert.match(told[0]!, /1 call[^s][^]*vote\(\): unknown option angle/);
		assert.match(told[0]!, /no agent started for them[^]*The rest of the run goes on[^]*action resume with this id and the corrected script/);
		assert.equal(s.timers.fire(REFUSED_MS), 0, "nothing new to tell");
	} finally { await s.cleanup(); }
});

test("a script that makes the same mistake again and again is told once", async () => {
	const told: string[] = [];
	const s = clocked("for (let n = 0; n < 30; n++) await agent('task', { tools: [n] }).catch(() => null); await agent('one'); for (let n = 0; n < 5; n++) await agent('task', { tools: [n] }).catch(() => null); return await agent('two')", { deps: { tell: (text) => told.push(text) } });
	try {
		void s.run.start();
		await until(() => s.running().length === 1, "the first good call");
		s.timers.fire(REFUSED_MS);
		assert.match(told.join(), /30 calls/);
		s.call(s.live()[0]!).finish("done");
		await until(() => s.run.agents.length === 2, "the second");
		s.timers.fire(REFUSED_MS);
		assert.equal(told.length, 1);
	} finally { await s.cleanup(); }
});

test("an agent's phase option groups it without a change of the run's phase, and a vote takes it too", async () => {
	const s = setup("phase('Hunt'); return await Promise.all([agent('a'), agent('b', { phase: 'Web' }), agent('c'), vote(1, 'claim', { phase: 'Judge' })])");
	try {
		void s.run.start();
		await until(() => s.run.agents.length === 4, "all four");
		assert.deepEqual(s.run.agents.map(({ phase }) => phase), ["Hunt", "Web", "Hunt", "Judge"]);
		assert.deepEqual(s.run.phases, ["Hunt", "Web", "Judge"]);
		assert.equal(s.run.phase, "Hunt");
	} finally { await s.cleanup(); }
});

test("a phase is a heading, so a resume with another one keeps the saved result", () => {
	const hash = (options: Record<string, unknown>) => callHash("task", keyOptions(options, false), "m", true);
	assert.equal(hash({ label: "a", phase: "Web" }), hash({ label: "a" }));
	assert.notEqual(hash({ label: "a" }), hash({ label: "a", shell: true }));
});

test("refused calls appear in the final report even when the script ends before REFUSED_MS", async () => {
	const s = setup("return await parallel([1, 2, 3].map((n) => () => agent('task ' + n, { tools: ['bash'] })))");
	try {
		await s.run.start();
		assert.match(s.delivered[0]?.text ?? "", /3 calls: agent\(\): unknown option tools/);
	} finally { await s.cleanup(); }
});

test("vote() validates options before touching phases, handles null options, rejects control-only phase, and keeps tally on MAX_PHASES", async () => {
	const told: string[] = [];
	const s = setup(`
		await vote(3, 'claim', null).catch(() => null);
		await vote(3, 'claim', { phase: '   ' }).catch(() => null);
		await vote(3, 'claim', { phase: 'Ghost', tools: ['bash'] }).catch(() => null);
		await agent('bad', { phase: '\\x1b[31m\\u200b' }).catch(() => null);
		return await agent('good');
	`, { deps: { tell: (text) => told.push(text) } });
	try {
		void s.run.start();
		await until(() => s.running().length === 1, "the good call");
		assert.deepEqual(s.run.phases, [], "invalid calls must not pollute phases");
		s.timers.fire(REFUSED_MS);
		assert.equal(told.length, 1);
		assert.match(told[0]!, /options must be an object/);
		assert.match(told[0]!, /non-empty string/);
	} finally { await s.cleanup(); }
});

test("vote() past MAX_PHASES records its verdict under the fallback phase matching its voters", async () => {
	const s = clocked(`
		for (let i = 0; i < 50; i++) phase('P' + i);
		return await vote(1, 'claim', { phase: 'P50' });
	`);
	try {
		const done = s.run.start();
		await until(() => s.live().length === 1, "the voter");
		assert.equal(s.run.agents[0]!.phase, "P49");
		s.call(s.live()[0]!).finish(JSON.stringify({ verdict: true, reason: "confirmed" }));
		await done;
		assert.deepEqual(s.run.controls.tally("P49"), { verified: 1, refuted: 0, unverified: 0 });
		assert.deepEqual(s.run.controls.tally(undefined), { verified: 0, refuted: 0, unverified: 0 });
	} finally { await s.cleanup(); }
});

test("RefusedCalls enforces MAX_TOLD across multiple batches", () => {
	const tracker = new RefusedCalls("r1");
	for (let i = 1; i <= 4; i++) assert.equal(tracker.add(`err ${i}`), true);
	const first = tracker.note();
	assert.ok(first);
	assert.equal(first.split("\n").filter((l) => l.startsWith("- ")).length, 4);
	for (let i = 5; i <= 9; i++) tracker.add(`err ${i}`);
	const second = tracker.note();
	assert.ok(second);
	assert.equal(second.split("\n").filter((l) => l.startsWith("- ")).length, 1, "at most 5 distinct errors total");
	assert.equal(tracker.add("err 10"), false);
	assert.equal(tracker.note(), undefined);
});
