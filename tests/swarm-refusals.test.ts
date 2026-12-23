/**
 * What a swarm run does when a provider turns its agents away for a while: the
 * agents go back in line, only that provider's agents wait, and an agent
 * whose trouble is its own fails alone.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { captureLimit, failureMessage, parseRateLimit, resetTimeIn } from "../lib/rate-limit-recovery/core.ts";
import { resumeModel } from "../lib/subagents/host-state.ts";
import { type FallbackStep, NO_USAGE } from "../lib/subagents/types.ts";
import { RunCaps } from "../lib/swarm/caps.ts";
import { TRY_MS } from "../lib/swarm/provider-holds.ts";
import { refusalOf } from "../lib/swarm/refusal.ts";
import { clocked, until } from "./support/swarm-run-harness.ts";

const LIMIT = new Error("429 usage limit reached for this plan");
const BUSY = new Error("503 Service Unavailable");
/** One agent for each of `args`. */
const EACH = 'return await parallel(args.map((n) => () => agent("Audit " + n)))';

test("an agent that its provider turned away goes on later in its own chat, and the script gets its reply", async () => {
	const s = clocked(EACH, { args: [1, 2], config: { maxConcurrent: 2 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 2, "two workers");
		const [first, second] = s.live();
		s.call(first).fail(BUSY);
		await until(() => s.call(first).text.includes("provider had turned you away"), "its next turn");
		assert.equal(s.run.agents[0]?.state, "live");
		assert.equal(s.run.agents[0]?.reason, undefined);
		s.call(first).finish("found it after all");
		s.call(second).finish("nothing");
		await done;
		assert.equal(s.workers().length, 2, "no second worker for it");
		assert.match(s.delivered[0]?.text ?? "", /finished in[\s\S]*2 ran \(2 done, 0 failed\), 0 not run[\s\S]*found it after all/);
	} finally { await s.cleanup(); }
});

test("a provider that turns several agents away holds only its own agents; its first reply lets them all go on", async () => {
	const s = clocked('return await parallel(args.map((n) => () => agent("Audit " + n, { model: n > 4 ? "haiku" : "flash" })))', { args: [1, 2, 3, 4, 5, 6], config: { maxConcurrent: 4 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 4, "four Go workers");
		for (const name of s.live()) s.call(name).fail(LIMIT);
		await until(() => s.live().length === 2 && s.run.agents.filter((agent) => agent.state === "queued").length === 4, "the two others");
		assert.equal(s.run.refusing()[0]?.state, "held");
		const others = s.live();
		assert.deepEqual(s.run.agents.map((agent) => agent.state), ["queued", "queued", "queued", "queued", "live", "live"]);
		assert.match(s.run.agents[0]?.reason ?? "", /its provider turned it away: .*usage limit/);
		assert.equal(s.run.state, "running");
		for (const name of others) s.call(name).finish("fine");
		await until(() => s.live().length === 0, "their end");
		s.pass(TRY_MS / 2);
		assert.equal(s.live().length, 0, "not yet");
		s.pass(TRY_MS / 2);
		await until(() => s.live().length === 1, "one that tries");
		assert.equal(s.run.refusing()[0]?.state, "trying");
		s.call(s.live()[0]).finish("it works");
		await until(() => s.live().length === 3, "the rest");
		for (const name of s.live()) s.call(name).finish("it works");
		await done;
		assert.equal(s.run.stopReason, undefined);
		assert.match(s.delivered[0]?.text ?? "", /^Swarm test-run finished in [^,]*\.\n/);
		assert.match(s.delivered[0]?.text ?? "", /6 ran \(6 done, 0 failed\), 0 not run/);
	} finally { await s.cleanup(); }
});

test("a provider that stays at its limit is given up after ten minutes; the others' results stand, and a resume is offered", async () => {
	const s = clocked('return await parallel(args.map((n) => () => agent("Audit " + n, { model: n > 3 ? "haiku" : "flash" })))', { args: [1, 2, 3, 4], config: { maxConcurrent: 4 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 4, "all workers");
		const names = s.live();
		s.call(names[3]).finish("from the other provider");
		for (const name of names.slice(0, 3)) s.call(name).fail(LIMIT);
		await until(() => s.run.refusing().length === 1, "the hold");
		for (const minutes of [1, 2, 3, 4]) {
			await until(() => s.run.agents.filter((agent) => agent.state === "queued").length === 3, "all in line");
			s.pass(minutes * TRY_MS);
			await until(() => s.live().length === 1, `the try after ${minutes} more minutes`);
			s.call(s.live()[0]).fail(LIMIT);
			await until(() => s.run.refusing()[0]?.state !== "trying", "its refusal");
		}
		assert.equal(s.run.refusing()[0]?.state, "out", "given up");
		await done;
		assert.equal(s.run.state, "done");
		const text = s.delivered[0]?.text ?? "";
		assert.match(text, /^Swarm test-run finished in [^,]*, but not all of it: opencode-go kept turning agents away\./);
		assert.match(text, /\nopencode-go said: .*usage limit reached for this plan\n/);
		assert.match(text, /4 ran \(1 done, 3 failed\), 0 not run/);
		assert.match(text, /To run the rest later, run \/swarm resume swarm-test/);
		assert.match(text, /from the other provider/);
	} finally { await s.cleanup(); }
});

test("an agent that fails while others on its provider get replies goes back in line two times, and then fails alone", async () => {
	const s = clocked(EACH, { args: [1, 2, 3, 4], config: { maxConcurrent: 1 } });
	try {
		const done = s.run.start();
		const order: string[] = [];
		await until(() => s.run.agents.length === 4, "all calls");
		for (let turn = 0; turn < 6; turn++) {
			await until(() => s.live().length === 1, `worker ${turn + 1}`);
			const [name] = s.live();
			const bad = name === s.run.agents[0]?.name;
			order.push(bad ? "bad" : "fine");
			if (bad) s.call(name).fail(BUSY);
			else s.call(name).finish("fine");
		}
		assert.deepEqual(order, ["bad", "fine", "fine", "fine", "bad", "bad"]);
		await done;
		assert.deepEqual(s.run.agents.map((agent) => agent.state), ["failed", "done", "done", "done"]);
		assert.equal(s.run.agents[0]?.reason, "503 Service Unavailable");
	} finally { await s.cleanup(); }
});

test("an agent that is refused on its own after all the others ended fails alone, and the run does not wait for it", async () => {
	const s = clocked(EACH, { args: [1, 2, 3, 4], config: { maxConcurrent: 4 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 4, "all workers");
		const [bad, ...others] = s.live();
		for (const name of others) s.call(name).finish("fine");
		await until(() => s.run.agents.filter((agent) => agent.state === "done").length === 3, "the others");
		for (const time of [1, 2, 3]) {
			await until(() => s.live().length === 1, `its request ${time}`);
			s.call(bad).fail(LIMIT);
		}
		await done;
		assert.deepEqual(s.run.agents.map((agent) => agent.state).sort(), ["done", "done", "done", "failed"]);
		assert.deepEqual(s.run.refusing(), []);
	} finally { await s.cleanup(); }
});

test("an agent's own replies say nothing about others: a lone agent at a usage limit waits for its provider", async () => {
	const s = clocked('return await agent("Audit it all")');
	try {
		const done = s.run.start();
		await until(() => s.live().length === 1, "the worker");
		const [name] = s.live();
		s.h.hooks.get(name ?? "")?.update({ turns: 1, usage: { ...NO_USAGE, output: 12 } });
		for (const time of [1, 2, 3]) {
			await until(() => s.live().length === 1, `its request ${time}`);
			s.call(name).fail(LIMIT);
		}
		await until(() => s.run.refusing()[0]?.state === "held", "the hold");
		s.pass(TRY_MS);
		await until(() => s.live().length === 1, "the try");
		s.call(name).finish("audited");
		await done;
		assert.equal(s.run.agents[0]?.state, "done");
	} finally { await s.cleanup(); }
});

test("a request that failed is no reply: it does not end a count of refusals, but words from the model do", async () => {
	const s = clocked(EACH, { args: [1, 2, 3, 4], config: { maxConcurrent: 4 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 4, "all workers");
		const names = s.live();
		for (const name of names.slice(0, 3)) {
			s.h.hooks.get(name)?.update({ turns: 1 });
			s.call(name).fail(LIMIT);
		}
		await until(() => s.run.refusing()[0]?.state === "held", "the hold");
		s.h.hooks.get(names[3] ?? "")?.update({ turns: 1, usage: { ...NO_USAGE, output: 12 } });
		await until(() => s.run.refusing().length === 0 && s.live().length === 4, "all of them again");
		for (const name of names) s.call(name).finish("fine");
		await done;
		assert.equal(s.run.agents.filter((agent) => agent.state === "done").length, 4);
	} finally { await s.cleanup(); }
});

test("going back in line takes no place of another agent under the agent cap", async () => {
	const s = clocked(EACH, { args: [1, 2], config: { maxConcurrent: 1, maxAgents: 2 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 1 && s.run.agents.length === 2, "the first, and the second in line");
		const [first] = s.live();
		s.call(first).fail(BUSY);
		await until(() => s.live().length === 1 && s.live()[0] !== first, "the second");
		s.call(s.live()[0]).finish("two");
		await until(() => s.live()[0] === first, "the first again");
		s.call(first).finish("one");
		await done;
		assert.equal(s.run.stopReason, undefined);
		assert.match(s.delivered[0]?.text ?? "", /2 ran \(2 done, 0 failed\), 0 not run/);
	} finally { await s.cleanup(); }
});

test("a provider whose reset comes after the run's end is given up at once; one that comes before it is waited for", async () => {
	for (const [words, state] of [["resets in 2h 10m", "out"], ["resets in 25 minutes", "held"]] as const) {
		const s = clocked(EACH, { args: [1, 2, 3], config: { maxConcurrent: 3 } });
		try {
			const done = s.run.start();
			await until(() => s.live().length === 3, "all workers");
			for (const name of s.live()) s.call(name).fail(new Error(`429 usage limit reached for this plan; ${words}`));
			await until(() => s.run.refusing().length === 1, "the refusals");
			assert.equal(s.run.refusing()[0]?.state, state, words);
			if (state === "held") {
				s.pass(24 * TRY_MS);
				await tick();
				assert.equal(s.live().length, 0, "no try before the reset");
				s.pass(TRY_MS);
				await until(() => s.live().length === 1, "the try at the reset");
				s.call(s.live()[0]).finish("fine");
				await until(() => s.live().length === 2, "the others");
				for (const name of s.live()) s.call(name).finish("fine");
			}
			await done;
			assert.equal(s.run.agents.filter((agent) => agent.state === (state === "held" ? "done" : "failed")).length, 3);
		} finally { await s.cleanup(); }
	}
});

test("the reset time is read from the words that a worker's own guard leaves, and from a provider's", () => {
	const now = Date.UTC(2026, 11, 22, 10);
	const raw = JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "limit", retry_after: 1200 } });
	const parsed = parseRateLimit(raw);
	assert.ok(parsed);
	const error = failureMessage(captureLimit({ provider: "anthropic", model: "claude-haiku-4-5" } as never, parsed, now), now, "Subagents never wait.");
	assert.deepEqual(refusalOf({ error, runs: 1 }, now)?.resetAt, now + 1_200_000, error);
	assert.equal(resetTimeIn("5-hour usage limit reached. It resets in 2h 10m.", now), now + 130 * 60_000);
	assert.equal(resetTimeIn("Resets in 1 day, 3 hours and 5 minutes", now), now + (27 * 60 + 5) * 60_000);
	for (const none of ["503 Service Unavailable", "resets in a while", "The reset time is unknown."]) assert.equal(resetTimeIn(none, now), undefined, none);
});

test("an agent that makes progress between refusals does not fail for them", async () => {
	const s = clocked(EACH, { args: [1, 2], config: { maxConcurrent: 2 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 2, "both workers");
		const [name, other] = s.live();
		for (let time = 1; time <= 6; time++) {
			s.h.hooks.get(name ?? "")?.update({ turns: time, usage: { ...NO_USAGE, output: 10 * time } });
			s.h.hooks.get(other ?? "")?.update({ turns: time, usage: { ...NO_USAGE, output: 10 * time } });
			s.call(name).fail(BUSY);
			await until(() => s.live().length === 2, `going on ${time}`);
		}
		for (const each of [name, other]) s.call(each).finish("audited");
		await done;
		assert.deepEqual(s.run.agents.map((agent) => agent.state), ["done", "done"]);
	} finally { await s.cleanup(); }
});

test("two agents that are refused while nobody gets a reply wait for the provider, though it answered others before", async () => {
	const s = clocked(EACH, { args: [1, 2, 3, 4], config: { maxConcurrent: 4 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 4, "all workers");
		const [one, two, ...others] = s.live();
		for (const name of others) s.call(name).finish("fine");
		await until(() => s.run.agents.filter((agent) => agent.state === "done").length === 2, "the others");
		s.run.controls.pause();
		for (const name of [one, two]) s.call(name).fail(LIMIT);
		await until(() => s.run.agents.filter((agent) => agent.state === "queued").length === 2, "both in line");
		s.run.controls.resume();
		await until(() => s.live().length === 2, "both again");
		s.call(one).fail(LIMIT);
		await until(() => s.run.refusing()[0]?.state === "held", "the hold");
		s.call(two).fail(LIMIT);
		await until(() => s.run.agents.filter((agent) => agent.state === "queued").length === 2, "both wait");
		s.pass(TRY_MS);
		await until(() => s.live().length === 1, "the try");
		s.call(s.live()[0]).fail(LIMIT);
		await until(() => s.run.refusing()[0]?.state === "held", "refused a third time, it still waits");
		assert.equal(s.run.agents.filter((agent) => agent.state === "failed").length, 0);
		s.pass(2 * TRY_MS);
		await until(() => s.live().length === 1, "the next try");
		s.call(s.live()[0]).finish("fine");
		await until(() => s.live().length === 1, "the last");
		s.call(s.live()[0]).finish("fine");
		await done;
		assert.ok(s.run.agents.every((agent) => agent.state === "done"));
	} finally { await s.cleanup(); }
});

test("an agent that goes on is counted once against the agent cap", async () => {
	const s = clocked('const one = await agent("Audit 1"); const two = await agent("Audit 2"); return [one, two];', { config: { maxAgents: 2 } });
	try {
		const done = s.run.start();
		for (const time of [1, 2]) {
			await until(() => s.live().length === 1, `start ${time}`);
			s.call(s.live()[0]).fail(BUSY);
		}
		await until(() => s.live().length === 1, "the third start");
		const [first] = s.live();
		s.call(first).finish("one");
		await until(() => s.live().length === 1 && s.live()[0] !== first, "the second agent");
		s.call(s.live()[0]).finish("two");
		await done;
		assert.equal(s.run.stopReason, undefined);
		assert.deepEqual(s.run.agents.map((agent) => agent.state), ["done", "done"]);
	} finally { await s.cleanup(); }
});

test("with more calls than the agent cap, an agent that was turned away keeps its place", async () => {
	const s = clocked(EACH, { args: [1, 2, 3, 4], config: { maxConcurrent: 1, maxAgents: 3 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 1 && s.run.agents.length === 4, "the first, and the others in line");
		const [first] = s.live();
		s.call(first).fail(BUSY);
		for (const which of ["second", "third"]) {
			await until(() => s.live().length === 1 && s.live()[0] !== first, `the ${which}`);
			s.call(s.live()[0]).finish(which);
		}
		await until(() => s.live()[0] === first, "the first goes on, past the agent cap");
		assert.match(s.run.stopReason ?? "", /cap of 3 agents/);
		s.call(first).fail(BUSY);
		await until(() => s.live()[0] === first, "and again, now that the run is at its cap");
		s.call(first).finish("first");
		await done;
		assert.deepEqual(s.run.agents.map((agent) => agent.state), ["done", "done", "done", "not-run"]);
	} finally { await s.cleanup(); }
});

test("past the agent cap, a stop or the wall cap still ends the agents that wait to go on", async () => {
	for (const how of ["stop", "wall"] as const) {
		const s = clocked(EACH, { args: [1, 2, 3, 4], config: { maxConcurrent: 3, maxAgents: 3 } });
		try {
			const done = s.run.start();
			await until(() => s.live().length === 3 && s.run.stopReason !== undefined, "three workers at the cap");
			for (const name of s.live()) s.call(name).fail(BUSY);
			await until(() => s.run.refusing()[0]?.state === "held" && s.run.agents.filter((agent) => agent.state === "queued").length === 3, "the hold");
			if (how === "stop") void s.run.stop("enough");
			else s.pass(61 * TRY_MS);
			await done;
			assert.deepEqual(s.run.agents.map((agent) => agent.state), ["failed", "failed", "failed", "not-run"], how);
		} finally { await s.cleanup(); }
	}
});

test("an agent that worked before its provider was given up counts as one that ran and failed", async () => {
	const s = clocked(EACH, { args: [1, 2, 3], config: { maxConcurrent: 3 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 3, "all workers");
		for (const name of s.live()) s.call(name).fail(new Error("429 usage limit reached; resets in 5h"));
		await done;
		assert.match(s.delivered[0]?.text ?? "", /3 ran \(0 done, 3 failed\), 0 not run/);
		assert.match(s.delivered[0]?.text ?? "", /\/swarm resume swarm-test/);
	} finally { await s.cleanup(); }
});

test("an agent stopped while it waits for its provider says so", async () => {
	const s = clocked(EACH, { args: [1, 2, 3], config: { maxConcurrent: 3 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 3, "all workers");
		for (const name of s.live()) s.call(name).fail(BUSY);
		await until(() => s.run.refusing()[0]?.state === "held" && s.run.agents.every((agent) => agent.state === "queued"), "the hold");
		await s.run.controls.stopAgent(2);
		assert.equal(s.run.agents[1]?.reason, "stopped while it waited for its provider: the user stopped it");
		void s.run.stop("enough");
		await done;
	} finally { await s.cleanup(); }
});

test("with a fallback model, the refusal and the replies are told by whose they are", async () => {
	const step: FallbackStep = { run: 1, from: "opencode-go/deepseek-v4.1-flash", to: "anthropic/claude-haiku-4-5", kind: "quota", reason: "usage limit reached", at: 1 };
	assert.deepEqual(refusalOf({ error: "529 overloaded_error", runs: 1, fallbacks: [step] }, 0), { why: "usage limit reached" }, "the first provider's words, not the fallback's");
	assert.equal(refusalOf({ error: "529 overloaded_error", runs: 1, fallbacks: [{ ...step, kind: "credentials" }] }, 0), undefined);
	assert.ok(refusalOf({ error: "529 overloaded_error", runs: 2, fallbacks: [step] }, 0)?.why.includes("529"), "an earlier run's switch says nothing now");
});

test("an agent whose fallback model failed too goes on with its own model, and only that one's reply ends the hold", async () => {
	const FLASH = "opencode-go/deepseek-v4.1-flash", HAIKU = "anthropic/claude-haiku-4-5";
	const s = clocked(EACH, { args: [1, 2, 3, 4], config: { maxConcurrent: 4 }, team: {
		fallbackModels: [HAIKU], prepareResume: (record) => ({ model: resumeModel(record, { allowed: [], fallbackModel: "anthropic/claude-opus-5-5" }) ?? "" }),
	} });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 4, "all workers");
		const [spared, ...names] = s.live();
		for (const model of [FLASH, HAIKU]) {
			await until(() => names.every((name) => s.live().includes(name) && s.h.team.get(name)?.model === model), model);
			for (const name of names) s.call(name).fail(BUSY);
		}
		await until(() => s.run.refusing()[0]?.state === "held", "the hold");
		assert.deepEqual(s.run.refusing().map(({ provider }) => provider), ["opencode-go"]);
		s.call(spared).fail(BUSY);
		await until(() => s.live().includes(spared ?? "") && s.h.team.get(spared ?? "")?.model === HAIKU, "the fourth on the fallback model");
		s.call(spared).finish("from haiku");
		await until(() => s.run.agents[0]?.state === "done", "its reply");
		assert.equal(s.run.refusing()[0]?.state, "held", "haiku's reply says nothing about opencode-go");
		s.pass(TRY_MS);
		await until(() => s.live().length === 1, "the try");
		assert.equal(s.h.launched.at(-1)?.model, FLASH);
		s.call(s.live()[0]).finish("from flash");
		await until(() => s.live().length === 2, "the others");
		for (const name of s.live()) s.call(name).finish("fine");
		await done;
		assert.equal(s.run.agents.filter((agent) => agent.state === "done").length, 4);
	} finally { await s.cleanup(); }
});

test("a worker that can't go on in its own chat gets a new one, and what it spent still counts", async () => {
	const s = clocked('return await agent("Audit it all")');
	try {
		const done = s.run.start();
		await until(() => s.live().length === 1, "the worker");
		const [first] = s.live();
		s.h.hooks.get(first ?? "")?.update({ usage: { ...NO_USAGE, output: 100, cost: 2 } });
		const send = s.h.team.send.bind(s.h.team);
		s.h.team.send = async (from, to, text, options) => (to === first ? { ok: false, error: "its worktree is gone" } : send(from, to, text, options));
		s.call(first).fail(BUSY);
		await until(() => s.live().length === 1 && s.live()[0] !== first, "a new worker");
		const [second] = s.live();
		s.h.hooks.get(second ?? "")?.update({ usage: { ...NO_USAGE, output: 30, cost: 1 } });
		s.call(second).finish("audited");
		await done;
		assert.equal(s.run.agents[0]?.usage.cost, 3);
		assert.equal(s.run.agents[0]?.usage.output, 130);
	} finally { await s.cleanup(); }
});

test("a local agent gives back its claim on a machine slot while its provider is held", () => {
	const claims = new Set<number>();
	const caps = new RunCaps({
		maxAgents: 99, maxConcurrent: 9, deadline: 1e12, windowRise: 100, windowMax: 100, local: () => ({ max: 1, open: () => true }),
		machine: { ask: (job: number, model?: string) => { claims.add(job); return model !== "lan/y"; }, release: (job: number) => { claims.delete(job); } },
	} as never);
	const slot = (model: string) => ({ kind: "local", provider: "lan", model }) as const;
	assert.equal(caps.admit(slot("lan/y"), 0, 50).verdict, "wait");
	assert.ok(claims.has(50));
	for (const agent of [1, 2, 3]) {
		caps.admit(slot("lan/x"), 0, agent);
		caps.start(agent, slot("lan/x"));
		caps.holds.refused("lan", { job: agent, agent }, "503", 0);
		caps.end(agent);
	}
	assert.equal(caps.admit(slot("lan/y"), 10, 50).verdict, "wait");
	assert.equal(claims.has(50), false);
});
