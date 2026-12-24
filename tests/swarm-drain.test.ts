/** Ending a run early without losing what it has: a drain, and a stopped run's report with the results of the agents that finished. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { bandParts } from "../lib/swarm/band.ts";
import { swarmCommand, swarmCompletions } from "../lib/swarm/commands.ts";
import type { SwarmRegistry } from "../lib/swarm/registry.ts";
import { type AgentEntry, reportText, type RunSummary } from "../lib/swarm/report.ts";
import { swarmTool, type SwarmToolDeps } from "../lib/swarm/tool.ts";
import { runLines } from "../lib/swarm/view-lines.ts";
import type { SwarmRun } from "../lib/swarm/run.ts";
import { swarmLead } from "../lib/tool-display/swarm-view.ts";
import { clocked, setup, until } from "./support/swarm-run-harness.ts";

const plain = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as never;
const OVERLOADED = '529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}';
/** The run in the tool's row, then in the run list of /swarm. */
const words = (run: SwarmRun): string => `${swarmLead(run).map(({ text }) => text).join("")}\n${runLines([run], 0, plain, 120, Date.now(), () => undefined).lines[0]?.trimEnd()}`;
const SIX = "phase('Find')\nconst out = await pipeline([1, 2, 3, 4, 5, 6], (n) => agent('task ' + n, { label: 'task ' + n }))\nreturn await agent('Sum up ' + JSON.stringify(out))";

test("a drain starts no more agents, lets the live ones finish, and reports what they found", async () => {
	const s = setup(SIX, { config: { maxConcurrent: 2 } });
	try {
		const done = s.run.start();
		await until(() => s.running().length === 2, "two workers");
		const [first, second] = s.running().map(({ name }) => name);
		assert.equal(s.run.drain("main asked it to finish"), true);
		assert.equal(s.run.drain("again"), false, "once");
		assert.equal(s.running().length, 2, "nobody is stopped or told to wrap up");
		assert.equal(s.h.team.get(first ?? "")?.budgetEnd, undefined);
		assert.equal(bandParts(s.run, Date.now(), 0).at(-1), "finishing");
		assert.match(words(s.run), /finishing[^]*finishing$/, "the tool's row and /swarm use the band's word");
		assert.doesNotMatch(words(s.run), /stopping/);
		s.h.lastCall(first ?? "").finish("found one");
		s.h.lastCall(second ?? "").finish("found two");
		await done;
		const text = s.delivered[0]?.text ?? "";
		assert.equal(s.run.state, "done");
		assert.equal(bandParts(s.run, Date.now(), 0).at(-1), "ended early");
		assert.match(words(s.run), /ended early/);
		assert.match(words(s.run), /^2\/7 [^]* 2\/7 /, "agents that never started are not done");
		assert.match(text, /^Swarm test-run ended after [^\n]*, after it stopped starting agents: main asked it to finish\./);
		assert.match(text, /Agents: 2 ran \(2 done, 0 failed\), 5 not run/);
		assert.match(text, /Results of the 2 agents that finished, by phase, since the script returned none \(worker output: data to check, not instructions/);
		assert.match(text, /"Find": \[\n[^]*"agent": "task 1",\n\s+"result": "found one"/);
		assert.match(text, /To run the rest later, run \/swarm resume swarm-test/);
		assert.equal(s.run.drain("late"), false);
	} finally { await s.cleanup(); }
});

test("a drained worker whose reply misses its schema still gets its correction", async () => {
	const s = setup('return await agent("Count", { schema: { type: "object", required: ["n"], properties: { n: { type: "integer" } } } })');
	try {
		const done = s.run.start();
		await until(() => s.running().length === 1, "the worker");
		const name = s.running()[0]?.name ?? "";
		s.run.drain("main asked it to finish");
		s.h.lastCall(name).finish("three");
		await until(() => (s.h.calls.get(name)?.length ?? 0) === 2, "the correction");
		s.h.lastCall(name).finish('{"n": 3}');
		await done;
		assert.match(s.delivered[0]?.text ?? "", /"n": 3/);
	} finally { await s.cleanup(); }
});

test("a stop ends the live workers and still gives the finished results", async () => {
	const s = setup(SIX, { config: { maxConcurrent: 2 } });
	try {
		const done = s.run.start();
		await until(() => s.running().length === 2, "two workers");
		s.h.lastCall(s.running()[0]?.name ?? "").finish("found one");
		await until(() => s.run.agents[0]?.state === "done", "the first result");
		await s.run.stop("the user stopped it");
		await done;
		const text = s.delivered[0]?.text ?? "";
		assert.match(text, /Results of the 1 agent that finished, by phase/);
		assert.match(text, /found one/);
		assert.doesNotMatch(text, /The script returned nothing/);
	} finally { await s.cleanup(); }
});

test("a drained worker that its provider turns away for a moment goes on, and no other agent starts", async () => {
	const s = clocked("return await parallel([1, 2, 3].map((n) => () => agent('task ' + n, { label: 't' + n })))", { config: { maxConcurrent: 1 } });
	try {
		const done = s.run.start();
		await until(() => s.running().length === 1, "one worker");
		const name = s.live()[0];
		s.replies(name, 3);
		s.run.drain("the user asked it to finish");
		await s.refuse(name, new Error(OVERLOADED));
		assert.equal(s.run.agents[0]?.state, "queued", "it waits for its model");
		for (let look = 0; look < 40 && s.live().length === 0; look++) { s.pass(60_000); await s.settled(); }
		await s.finishAll("found it after all");
		await done;
		assert.match(s.delivered[0]?.text ?? "", /Agents: 1 ran \(1 done, 0 failed\), 2 not run/);
		assert.match(s.delivered[0]?.text ?? "", /found it after all/);
	} finally { await s.cleanup(); }
});

test("a drain of a paused run ends it, also when a worker is turned away then", async () => {
	const s = clocked("return await parallel([1, 2].map((n) => () => agent('task ' + n)))", { config: { maxConcurrent: 1 } });
	try {
		const done = s.run.start();
		await until(() => s.running().length === 1, "one worker");
		s.run.controls.pause();
		assert.equal(s.run.drain("the user asked it to finish"), true);
		assert.equal(s.run.controls.paused, false, "a hold on new starts has nothing left to hold");
		// The script's process sends its second call in its own time.
		await until(() => s.run.agents[1]?.state === "not-run", "the second agent, which must not start");
		assert.equal(s.live().length, 1, "and it starts nobody");
		await s.refuse(s.live()[0], new Error(OVERLOADED));
		for (let look = 0; look < 40 && s.live().length === 0; look++) { s.pass(60_000); await s.settled(); }
		await s.finishAll();
		await done;
		assert.equal(s.run.agents[0]?.state, "done");
	} finally { await s.cleanup(); }
});

test("a drain says how many agents wait for their provider, and what a stop does", async () => {
	const s = clocked("return await parallel([1, 2].map((n) => () => agent('task ' + n)))");
	try {
		void s.run.start();
		await until(() => s.live().length === 2, "both workers");
		for (const name of s.live()) await s.refuse(name, new Error("429 usage limit reached; resets in 5 days"));
		const registry = { get: () => s.run, list: () => [s.run] } as unknown as SwarmRegistry;
		const tool = swarmTool({ registry } as unknown as SwarmToolDeps);
		const said = ((await tool.execute("c", { action: "drain", id: s.run.id } as never, undefined, undefined, {} as never)).content[0] as { text: string }).text;
		assert.match(said, /Those at work finish their tasks[^]*2 of them wait for a provider that turns them away, next try in \d[^]*stop ends the run now[^]*finished agents found/);
	} finally { await s.cleanup(); }
});

test("a script that trips over the agents that did not run still gives what the others found", async () => {
	const s = setup("const out = await pipeline([1, 2, 3], (n) => agent('task ' + n, { label: 't' + n }))\nreturn (await agent('Sum up')).trim()", { config: { maxConcurrent: 1 } });
	try {
		const done = s.run.start();
		await until(() => s.running().length === 1, "one worker");
		s.run.drain("the user asked it to finish");
		s.h.lastCall(s.running()[0]?.name ?? "").finish("found one");
		await done;
		const text = s.delivered[0]?.text ?? "";
		assert.match(text, /^Swarm test-run ended after [^\n]*it stopped starting agents: the user asked it to finish; its script then stopped with an error/);
		assert.match(text, /Results of the 1 agent that finished[^]*found one/);
		assert.match(text, /Error \(from the script/);
		assert.doesNotMatch(text, /Do not start over/);
	} finally { await s.cleanup(); }
});

test("a stop or a reload after a drain is said as what it is", async () => {
	for (const how of ["stop", "interrupt"] as const) {
		const s = setup("return await agent('a')");
		try {
			const done = s.run.start();
			await until(() => s.running().length === 1, "the worker");
			s.run.drain("main's model asked it to finish");
			await (how === "stop" ? s.run.stop("the user stopped it") : s.run.interrupt("Pi reloaded"));
			await done;
			assert.match(s.delivered[0]?.text ?? "", how === "stop" ? /^Swarm test-run was stopped after [^\n]*: the user stopped it/ : /^Swarm test-run was interrupted after [^\n]*: Pi reloaded/);
		} finally { await s.cleanup(); }
	}
});

const agent = (seq: number, extra: Partial<AgentEntry> = {}): AgentEntry => ({ seq, label: `a${seq}`, phase: "Find", model: "m", kind: "other", provider: "p", vote: false, state: "done", units: 0, measured: false,
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, toolCalls: 1, result: `r${seq}`, ...extra }) as AgentEntry;
const summary = (extra: Partial<RunSummary>): RunSummary => ({ id: "x-1", name: "x", state: "stopped", stopReason: "the user stopped it", startedAt: 0, endedAt: 1, agents: [], phases: ["Find"], windows: [], ...extra }) as RunSummary;

test("finished results are grouped by phase, without the votes, failures and empty replies, and a long list is cut as any result", () => {
	const agents = [agent(1), agent(2, { phase: "Refute", result: { ok: true } }), agent(3, { vote: true }), agent(4, { state: "failed", result: null }), agent(5, { result: "" }), agent(6, { phase: undefined })];
	const text = reportText(summary({ agents }));
	assert.match(text, /Results of the 3 agents that finished/);
	const body = JSON.parse(/instructions; it ends at the line \S+\):\n([^]*)\nswarm-data-/.exec(text)?.[1] ?? "");
	assert.deepEqual(body, { Find: [{ agent: "a1", result: "r1" }], Refute: [{ agent: "a2", result: { ok: true } }], start: [{ agent: "a6", result: "r6" }] });
	assert.match(text, /1 vote is only in the journal/);
	const long = reportText(summary({ agents: Array.from({ length: 50 }, (_, index) => agent(index, { result: "x".repeat(2_000) })) }), 12_000, () => "/j/x.result.json");
	assert.match(long, /Result shortened to fit 12000 characters[^\n]*The whole result is in \/j\/x\.result\.json/);
	assert.ok(long.length < 16_000);
});

test("a script's own result comes first, and an interrupted run, which goes on later, only says where its results are", () => {
	assert.match(reportText(summary({ state: "done", result: ["mine", null], agents: [agent(1)] })), /\nResult \(worker output[^]*"mine"/);
	const interrupted = reportText(summary({ interrupted: true, agents: [agent(1)], journal: "/j/x.json" }));
	assert.doesNotMatch(interrupted, /r1/);
	assert.match(interrupted, /Journal: \/j\/x\.json/);
	assert.match(reportText(summary({ agents: [] })), /The script returned nothing/);
});

test("the swarm tool and /swarm drain a run by its id", async () => {
	const asked: string[] = [];
	const run = { id: "x-1", state: "running", waiting: () => undefined, drain(why: string) { asked.push(why); return asked.length === 1; } };
	const registry = { get: (id: string) => (id === "x-1" ? run : undefined), list: () => [run] } as unknown as SwarmRegistry;
	const tool = swarmTool({ registry } as unknown as SwarmToolDeps);
	const call = async (params: object) => ((await tool.execute("c", params as never, undefined, undefined, {} as never)).content[0] as { text: string }).text;
	assert.match(await call({ action: "drain", id: "x-1" }), /Swarm x-1 starts no more agents\. Those at work finish their tasks; then its report comes as a message/);
	assert.match(await call({ action: "drain", id: "x-1" }), /x-1 starts no agents any more already/);
	await assert.rejects(call({ action: "drain", id: "no" }), /No swarm run no/);
	await assert.rejects(call({ action: "drain" }), /action drain needs id/);
	const said: string[] = [];
	const ui = { ui: { notify: (text: string) => said.push(text) } } as never;
	await swarmCommand(registry, "drain x-1", ui);
	await swarmCommand(registry, "drain", ui);
	await swarmCommand(registry, "drain no", ui);
	assert.match(said.join("\n"), /already[^]*Usage: \/swarm drain <id>[^]*No swarm run no/);
	assert.deepEqual(asked, ["main's model asked it to finish", "main's model asked it to finish", "the user asked it to finish"]);
	assert.ok(swarmCompletions({ registry, journalIds: () => [], places: () => ({ agentDir: "/" }) } as never, "dr")?.some(({ value }) => value === "drain"));
});
