/** What a worker of a run takes, said early, and a run that outgrows its plan. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { bandParts, statusText } from "../lib/swarm/band.ts";
import { Growth, GROWTH_MS, paceOf, paceText } from "../lib/swarm/pace.ts";
import { type AgentEntry, reportText, type RunSummary } from "../lib/swarm/report.ts";
import type { SwarmRun } from "../lib/swarm/run.ts";
import { type Launch, type StartDeps, startRun } from "../lib/swarm/start.ts";
import { parseSwarmConfig } from "../lib/swarm/config.ts";
import { parseScript } from "../lib/swarm/script.ts";
import { setup, until } from "./support/swarm-run-harness.ts";

const MIN = 60_000;
const agent = (seq: number, extra: Partial<AgentEntry> = {}): AgentEntry => ({ seq, label: `a${seq}`, phase: "Find", model: "go/flash", kind: "go", provider: "opencode-go", vote: false, state: "done", units: 0.06, measured: true,
	usage: { input: 0, output: 100, cacheRead: 0, cacheWrite: 0, cost: 0.02 }, toolCalls: 1, startedAt: 0, endedAt: 12 * MIN, ...extra }) as AgentEntry;
const waiting = (count: number, extra: Partial<AgentEntry> = {}) => Array.from({ length: count }, (_, index) => agent(100 + index, { state: "queued", units: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, startedAt: undefined, endedAt: undefined, ...extra } as Partial<AgentEntry>));
const LIMITS = { window: 12, atOnce: 16 };

test("after five workers a run says what one takes and what the calls it knows of would take", () => {
	const five = [1, 2, 3, 4].map((seq) => agent(seq)).concat(agent(5, { endedAt: 60 * MIN, usage: { input: 0, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.12 }, units: 0.36 }));
	assert.equal(paceOf(five.slice(1)), undefined, "four say too little");
	const text = paceText(paceOf([...five, ...waiting(100)]), LIMITS);
	// The median for one worker; the mean for the sum: 0.04 dollars and 0.12 units each.
	assert.equal(text, "A worker takes 12m00s, $0.020 and 0.5% of a 5-hour Go window (medians of 5). The 100 still to end, at that rate: $4.00 and 100% of a window more, about 2h15m.");
	assert.equal(paceText(paceOf(five), LIMITS), "A worker takes 12m00s, $0.020 and 0.5% of a 5-hour Go window (medians of 5).");
	assert.equal(paceText(undefined, LIMITS), undefined);
});

test("each kind of call counts at its own rate, live ones less what they used, and reused or stopped ones say nothing", () => {
	const votes = [1, 2, 3, 4, 5].map((seq) => agent(seq, { vote: true, units: 0, kind: "window", usage: { input: 0, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.01 }, endedAt: MIN }));
	const finders = [6, 7, 8, 9, 10].map((seq) => agent(seq, { units: 0, kind: "window", usage: { input: 0, output: 1, cacheRead: 0, cacheWrite: 0, cost: 1 }, endedAt: 10 * MIN }));
	const noise = [agent(11, { replay: "reused" }), agent(12, { state: "stopped" }), agent(13, { state: "failed" })];
	const live = agent(14, { state: "live", units: 0, kind: "window", usage: { input: 0, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.25 }, endedAt: undefined } as Partial<AgentEntry>);
	const pace = paceOf([...votes, ...finders, ...noise, live, ...waiting(10, { vote: true, kind: "window" })]);
	assert.equal(pace?.ended, 10);
	assert.ok(Math.abs((pace?.rest.cost ?? 0) - 0.85) < 1e-9, `${pace?.rest.cost}`);
	assert.doesNotMatch(paceText(pace, LIMITS) ?? "", /Go window/, "no Go agent");
});

test("a run says once that it grew past its plan by half, and again when it is three times as large", () => {
	const growth = new Growth("x-1", 200);
	assert.equal(growth.note(299, "A worker takes 12m."), undefined);
	const first = growth.note(640, "A worker takes 12m.") ?? "";
	assert.match(first, /^Swarm x-1 has grown: its script asked for 640 agents so far, and its plan said about 200\. A worker takes 12m\./);
	assert.match(first, /It goes on by itself[^]*Tell the user the new size[^]*action drain/);
	assert.equal(growth.note(1_900, undefined), undefined);
	assert.match(growth.note(1_920, undefined) ?? "", /1920 agents/);
	assert.equal(new Growth("x-1", 4).note(20, undefined), undefined, "a few more agents are no news");
	assert.equal(new Growth("x-1", undefined).note(9_999, undefined), undefined, "a plan with no number can't be outgrown");
});

test("main hears of the growth after the fan-out is known, not at its first agent", async () => {
	const told: string[] = [];
	const s = setup("return await pipeline(Array.from({ length: 60 }, (_, n) => n), (n) => agent('task ' + n))", { deps: { planned: 10, tell: (text) => told.push(text) } });
	try {
		const done = s.run.start();
		await until(() => s.run.agents.length === 60, "all calls");
		assert.deepEqual(told, []);
		assert.equal(s.timers.fire(GROWTH_MS), 1);
		assert.equal(told.length, 1);
		assert.match(told[0] ?? "", /asked for 60 agents so far, and its plan said about 10/);
		await s.run.stop("enough");
		await done;
	} finally { await s.cleanup(); }
});

test("a start gives the run its planned count only when there is one", async () => {
	const launched: Launch[] = [];
	const deps = { served: () => true, config: () => parseSwarmConfig({}), goWindow: async () => ({ units: 12, source: "default", multiplier: 1 }), windowPct: () => undefined, now: () => 0,
		sandbox: () => ({ network: true, gaps: [], text: "a sandbox", detail: "all" }), launch: (launch: Launch) => { launched.push(launch); return "x-1"; } } as unknown as StartDeps;
	const start = async (body: string, agents?: number) => {
		const parsed = parseScript(body, "x");
		assert.ok(parsed.ok);
		await startRun(deps, { script: parsed.script, args: undefined, ...(agents ? { agents } : {}) }, undefined, {});
		return launched.at(-1)?.planned;
	};
	assert.equal(await start('return await pipeline(args, (f) => agent("Audit " + f))'), undefined, "an open fan-out has no number");
	assert.equal(await start('return await pipeline(args, (f) => agent("Audit " + f))', 30), 30);
	assert.equal(await start('return await agent("One")'), 1);
});

test("status, the report and the band have it: the pace, and how far the current phase is", () => {
	const agents = [...[1, 2, 3, 4, 5].map((seq) => agent(seq)), ...waiting(9, { phase: "Refute" }), agent(50, { phase: "Refute" })];
	const run = { id: "x-1", name: "x", state: "running", phase: "Refute", phases: ["Find", "Refute"], startedAt: 0, logs: [], agents, counts: () => ({ done: 6, total: 15, live: 0 }), total: () => 15,
		goUse: () => ({ units: 1, window: 12 }), caps: { limits: { maxConcurrent: 16 } }, outputTokens: () => 0 } as unknown as SwarmRun;
	assert.match(statusText(run, 0), /\nA worker takes 12m00s, /);
	assert.ok(bandParts(run, 0, 0).includes("Refute 2/2,  1 of 10"), bandParts(run, 0, 0).join("|"));
	const one = { ...run, phase: "Find", phases: ["Find"], agents: agents.slice(0, 5) } as unknown as SwarmRun;
	assert.ok(bandParts(one, 0, 0).includes("Find 1/1"), "one phase is the whole run");
	const report = reportText({ id: "x-1", name: "x", state: "done", startedAt: 0, endedAt: 1, agents: agents.slice(0, 5), phases: ["Find"], windows: [], goWindow: 12, result: "ok" } as unknown as RunSummary);
	assert.match(report, /^A worker took 12m00s, \$0\.020 and 0\.5% of a 5-hour Go window \(medians of 5\)\.$/m);
});
