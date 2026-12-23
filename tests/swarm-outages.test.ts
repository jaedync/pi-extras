/**
 * Outages as they come in real runs: a whole plan that is used up, a limit
 * that lets only some requests through, and a limit of one model. No agent
 * may fail within seconds, and the report says what was turned away.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { resumeModel } from "../lib/subagents/host-state.ts";
import { GIVE_UP_MS, REPLIES_PER_RAISE, WAITS_MS } from "../lib/swarm/model-holds.ts";
import { bandParts } from "../lib/swarm/band.ts";
import { clocked, until } from "./support/swarm-run-harness.ts";

const HAIKU = "anthropic/claude-haiku-4-5";
const EACH = 'return await parallel(args.map((n) => () => agent("Audit " + n)))';
const MINUTE = 60_000;
const FIRST = WAITS_MS[0] ?? 0;
type Clocked = ReturnType<typeof clocked>;
const states = (s: Clocked): string[] => s.run.agents.map((agent) => agent.state);
const waiting = (s: Clocked) => s.run.agents.filter((agent) => agent.state === "queued").length;
const allDone = (s: Clocked) => { assert.deepEqual([...new Set(states(s))], ["done"]); };

test("when a whole plan is used up in the middle of a run, its agents ask once each and then at the reset", async () => {
	const s = clocked(EACH, { args: [1, 2, 3, 4, 5, 6], config: { maxConcurrent: 4 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 4, "four workers");
		for (const name of s.live()) {
			s.replies(name);
			await s.refuse(name, new Error("429 usage limit reached; resets in 25 minutes"));
		}
		assert.deepEqual(states(s), Array(6).fill("queued"));
		s.pass(25 * MINUTE - 1);
		await s.settled();
		assert.equal(s.live().length, 0, "none asks before the reset");
		s.pass(1);
		await until(() => s.live().length === 1, "one try at the reset");
		assert.equal(s.workers().length, 4, "agents that began go before those that never did");
		await s.finishAll();
		await done;
		allDone(s);
	} finally { await s.cleanup(); }
});

test("a limit that lets one agent through keeps the others back until the reset it names, however often that one gets replies", async () => {
	const s = clocked(EACH, { args: [1, 2, 3, 4], config: { maxConcurrent: 4 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 4, "all workers");
		const [good, ...others] = s.live();
		for (const name of others) await s.refuse(name, new Error("429 usage limit reached for this plan; resets in 20 minutes"));
		for (let minute = 0; minute < 19; minute++) {
			s.replies(good, 3);
			s.pass(MINUTE);
			await s.settled();
			assert.equal(s.live().length, 1, `after ${minute + 1} minutes`);
		}
		s.pass(MINUTE);
		await until(() => s.live().length > 1, "the reset");
		await s.finishAll();
		await done;
		allDone(s);
	} finally { await s.cleanup(); }
});

test("a provider that takes two agents at once gets two, and an agent that began goes before those that did not", async () => {
	const s = clocked(EACH, { args: [1, 2, 3, 4, 5, 6, 7, 8], config: { maxConcurrent: 4 } });
	const LIMIT = new Error("429 too many concurrent requests: rate limit exceeded");
	try {
		const done = s.run.start();
		await until(() => s.live().length === 4, "four workers");
		const [one, two, three, four] = s.live();
		for (const name of [three, four]) await s.refuse(name, LIMIT);
		s.replies(one);
		s.pass(MINUTE);
		await s.settled();
		assert.deepEqual(s.live(), [one, two]);
		assert.match(bandParts(s.run, s.time.now, 0).join(" "), /deepseek-v4\.1-flash takes only 2 agents at once now/);
		s.call(one).finish("fine");
		await until(() => s.live().length === 2, "the next");
		assert.deepEqual(s.live(), [two, three]);
		s.pass(MINUTE);
		s.replies(two, 2 * REPLIES_PER_RAISE);
		await until(() => s.live().length === 3, "one more, to see whether it takes three now");
		assert.deepEqual(s.live(), [two, three, four]);
		await s.finishAll();
		await done;
		allDone(s);
	} finally { await s.cleanup(); }
});

test("an agent that tried a silent model goes ahead of those that never started once the model answers", async () => {
	const s = clocked(EACH, { args: [1, 2, 3, 4, 5, 6], config: { maxConcurrent: 2 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 2, "both workers");
		const [one, two] = s.live();
		s.replies(one, 3);
		await s.refuse(two, new Error("503 Service Unavailable"));
		await s.refuse(one, new Error("503 Service Unavailable"));
		s.pass(FIRST);
		await until(() => s.live().length === 1, "the first try");
		const [first] = s.live();
		assert.equal(first, two, "it was in line first");
		await s.refuse(first, new Error("503 Service Unavailable"));
		s.pass(MINUTE);
		await until(() => s.live().length === 1, "the second try");
		const [fresh] = s.live();
		assert.ok(fresh !== one && fresh !== two, "another agent tries, not one of those that failed to get through");
		s.replies(fresh);
		await until(() => s.live().length === 2, "the next");
		s.call(fresh).finish("fine");
		await until(() => s.live().length === 2 && !s.live().includes(fresh ?? ""), "the one after it");
		assert.deepEqual(new Set(s.live()), new Set([one, two]), "both had begun");
		await s.finishAll();
		await done;
		allDone(s);
	} finally { await s.cleanup(); }
});

test("a model that is down for hours is given up while agents on another model keep every slot busy", async () => {
	const down = "opencode-go/deepseek-v4.1-flash";
	const script = 'return await parallel(args.map((n) => () => agent("Audit " + n, { model: n > 2 ? "haiku" : "flash" })))';
	const s = clocked(script, { args: Array.from({ length: 60 }, (_, n) => n + 1), config: { maxConcurrent: 2 } });
	const began = s.time.now;
	const out = () => s.run.refusing().some(({ state }) => state === "out");
	try {
		const done = s.run.start();
		while (!out() && s.time.now - began < 20 * 60 * MINUTE) {
			await until(() => s.live().length === 2, "both slots busy");
			for (const name of s.live()) {
				if (s.h.team.get(name)?.model === down) await s.refuse(name, new Error("503 Service Unavailable"));
			}
			if (out()) break;
			await until(() => s.live().length === 2, "another model's agents in every slot");
			s.pass(10 * MINUTE);
			s.call(s.live()[0]).finish("fine");
			await until(() => s.live().length === 2, "the next one");
		}
		// The time in which a try was due and no slot was free does not count.
		assert.ok(s.time.now - began >= GIVE_UP_MS && s.time.now - began < 2 * GIVE_UP_MS, `${(s.time.now - began) / MINUTE} minutes`);
		await s.finishAll();
		await done;
		assert.deepEqual(states(s).filter((state) => state !== "done"), ["failed", "failed"]);
	} finally { await s.cleanup(); }
});

test("one agent in a long command does not keep the others of its model from trying again", async () => {
	const s = clocked(EACH, { args: [1, 2, 3, 4, 5, 6], config: { maxConcurrent: 3 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 3, "three workers");
		const [busy, ...others] = s.live();
		for (const name of others) await s.refuse(name, new Error("503 Service Unavailable"));
		assert.deepEqual(s.run.refusing().map(({ state, room }) => [state, room]), [["limited", 1]]);
		s.pass(FIRST);
		await until(() => s.live().length === 2, "a try");
		s.replies(s.live().find((name) => name !== busy));
		await until(() => s.live().length === 3, "the others, while the first still gets no reply");
		assert.deepEqual(s.run.refusing(), [], "three at once is all that the run asks for");
		await s.finishAll();
		await done;
		allDone(s);
	} finally { await s.cleanup(); }
});

test("the band names no next try when no agent waits for one", async () => {
	const s = clocked(EACH, { args: [1, 2], config: { maxConcurrent: 2, maxWallMinutes: 60 } });
	const text = () => bandParts(s.run, s.time.now, 0).join(" ");
	try {
		const done = s.run.start();
		await until(() => s.live().length === 2, "both workers");
		const [busy, other] = s.live();
		await s.refuse(other, new Error("503 Service Unavailable"));
		s.pass(FIRST);
		await until(() => s.live().length === 2, "its try");
		await s.refuse(other, new Error("503 Service Unavailable"));
		assert.match(text(), /turns agents away, next try in 1m/);
		s.pass(MINUTE);
		await until(() => s.live().length === 2, "its next try");
		await s.refuse(other, new Error("429 usage limit reached; resets in 3 days"));
		assert.deepEqual(states(s), ["live", "failed"]);
		assert.doesNotMatch(text(), /turns agents away|at once now/);
		s.call(busy).finish("fine");
		await done;
	} finally { await s.cleanup(); }
});

test("the band says that a model takes only so many agents as long as others wait for room", async () => {
	const s = clocked(EACH, { args: [1, 2, 3, 4], config: { maxConcurrent: 3 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 3, "three workers");
		const [one, two, three] = s.live();
		const limited = () => /takes only 1 agent at once now/.test(bandParts(s.run, s.time.now, 0).join(" "));
		for (const name of [two, three]) await s.refuse(name, new Error("429 too many concurrent requests: rate limit exceeded"));
		s.call(one).finish("fine");
		await until(() => s.live().length === 1 && s.live()[0] !== one, "the fourth");
		assert.deepEqual([waiting(s), limited()], [2, true]);
		s.call(s.live()[0]).finish("fine");
		s.pass(FIRST);
		await until(() => s.live()[0] === two, "the second goes on");
		assert.deepEqual([waiting(s), limited()], [1, true], "the third waits for room, not for its own time");
		s.call(two).finish("fine");
		await until(() => s.live()[0] === three, "the third goes on");
		assert.deepEqual([waiting(s), limited()], [0, false]);
		await s.finishAll();
		await done;
		allDone(s);
	} finally { await s.cleanup(); }
});

test("an agent that is alone when an outage starts waits too, though others got replies long before", async () => {
	const s = clocked(EACH, { args: [1, 2], config: { maxConcurrent: 2 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 2, "both workers");
		const [last, other] = s.live();
		s.call(other).finish("fine");
		await until(() => states(s).includes("done"), "the other");
		s.pass(20 * MINUTE);
		for (const wait of WAITS_MS) {
			await s.refuse(last, new Error("503 Service Unavailable"));
			assert.equal(waiting(s), 1, "it waits");
			assert.match(bandParts(s.run, s.time.now, 0).join(" "), /deepseek-v4\.1-flash turns agents away, next try in \d/);
			s.run.controls.pause();
			assert.doesNotMatch(bandParts(s.run, s.time.now, 0).join(" "), /next try/, "none comes while the run is paused");
			s.run.controls.resume();
			s.pass(wait - 1);
			await s.settled();
			assert.equal(s.live().length, 0, `less than ${wait} ms`);
			s.pass(1);
			await until(() => s.live().length === 1, `its try after ${wait} ms`);
		}
		s.call(last).finish("fine");
		await done;
		allDone(s);
	} finally { await s.cleanup(); }
});

test("a script that asks one agent after another gives a provider that is down up after six hours, not after six for each agent", async () => {
	const s = clocked("const all = []; for (const n of args) all.push(await agent('Audit ' + n)); return all;", { args: [1, 2, 3, 4] });
	const began = s.time.now;
	try {
		const done = s.run.start();
		while (s.run.endedAt === undefined && s.time.now - began < 10 * 60 * MINUTE) {
			await until(() => s.live().length === 1 || s.run.endedAt !== undefined || s.run.refusing()[0]?.state === "held", "a request, a wait or the end");
			const [name] = s.live();
			if (name) await s.refuse(name, new Error("503 Service Unavailable"));
			else s.pass(60_000);
		}
		await done;
		assert.deepEqual(states(s), ["failed", "failed", "not-run", "not-run"]);
		assert.ok(s.time.now - began < GIVE_UP_MS + 20 * MINUTE, `${(s.time.now - began) / MINUTE} minutes`);
		assert.match(s.delivered[0]?.text ?? "", /\/swarm resume swarm-test/);
	} finally { await s.cleanup(); }
});

test("a limit of one model turns away only that model's agents; past the run's time limit they fail, and the report says so with a way to resume", async () => {
	const s = clocked(`phase("one");
		const first = await parallel([() => agent("Judge", { model: "synth" }), ...args.map((n) => () => agent("Read " + n, { model: "haiku" }))]);
		return [first, await parallel(args.map((n) => () => agent("Check " + n, { model: "haiku" })))];`, { args: [1, 2, 3], config: { maxConcurrent: 4, maxWallMinutes: 60 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 4, "the first phase");
		const [opus, ...readers] = s.live();
		await s.refuse(opus, new Error("429 usage limit reached for this model; resets in 3 days"));
		assert.equal(states(s)[0], "failed", "it can't come back within the run");
		for (const name of readers) s.call(name).finish("read");
		await until(() => s.live().length === 3, "the second phase");
		for (const name of s.live()) s.call(name).finish("checked");
		await done;
		assert.deepEqual(states(s), ["failed", "done", "done", "done", "done", "done", "done"]);
		const text = s.delivered[0]?.text ?? "";
		assert.match(text, /^Swarm test-run finished in [^,]*, but not all of it: anthropic\/claude-opus-\S+ turned an agent away\./);
		assert.match(text, /\nanthropic\/claude-opus-\S+ said: .*usage limit reached for this model/);
		assert.match(text, /\/swarm resume swarm-test/);
	} finally { await s.cleanup(); }
});

test("a fallback model that works keeps the whole swarm at work while the first model stays used up", async () => {
	const s = clocked(EACH, { args: [1, 2, 3, 4], config: { maxConcurrent: 4 }, team: {
		fallbackModels: [HAIKU], prepareResume: (record) => ({ model: resumeModel(record, { allowed: [], fallbackModel: "anthropic/claude-opus-5-5" }) ?? "" }),
	} });
	const LIMIT = new Error("429 usage limit reached for this plan");
	const on = (name: string) => s.h.team.get(name)?.model;
	try {
		const done = s.run.start();
		await until(() => s.live().length === 4, "all workers");
		for (const name of s.live()) {
			s.call(name).fail(LIMIT);
			await until(() => s.live().includes(name) && on(name) === HAIKU, "the fallback model");
			await s.refuse(name, new Error("529 overloaded_error"));
		}
		assert.equal(waiting(s), 4, "both models refused them all");
		s.pass(FIRST);
		await until(() => s.live().length === 1, "one try");
		const [first] = s.live();
		assert.equal(on(first ?? ""), "opencode-go/deepseek-v4.1-flash", "its own model first");
		s.call(first).fail(LIMIT);
		await until(() => s.live().includes(first ?? "") && on(first ?? "") === HAIKU, "its fallback model");
		for (const count of [2, 3, 4]) {
			s.replies(first);
			await until(() => s.live().length === count, `${count} at work, not one at a time`);
		}
		await s.finishAll();
		await done;
		assert.deepEqual(states(s), ["done", "done", "done", "done"]);
	} finally { await s.cleanup(); }
});

test("a worker that its provider turns away while it wraps up at its budget goes on later, with a new budget", async () => {
	const s = clocked("return await agent('Summarize', { maxTurns: 1 });");
	try {
		const done = s.run.start();
		await until(() => s.live().length === 1, "the worker");
		const [name] = s.live();
		s.h.team.wrapUp(name ?? "", "at its 1-turn limit");
		await s.refuse(name, new Error("429 usage limit reached; resets in 12 minutes"));
		assert.deepEqual(states(s), ["queued"]);
		s.pass(12 * MINUTE);
		await until(() => s.live().length === 1, "its next try");
		s.call(name).finish("the summary");
		await done;
		allDone(s);
		assert.match(s.delivered[0]?.text ?? "", /the summary/);
	} finally { await s.cleanup(); }
});

test("past the agent cap, agents that the wall cap ends while they wait name the wall cap", async () => {
	const s = clocked(EACH, { args: [1, 2, 3, 4], config: { maxConcurrent: 3, maxAgents: 3, maxWallMinutes: 60 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 3 && s.run.stopReason !== undefined, "three workers at the cap");
		for (const name of s.live()) s.call(name).fail(new Error("503 Service Unavailable"));
		await until(() => waiting(s) === 3, "all wait");
		s.time.now += 61 * MINUTE;
		s.timers.fire(60 * MINUTE);
		await done;
		assert.deepEqual(s.run.agents.map((agent) => agent.reason?.includes("wall-time cap")), [true, true, true, false]);
	} finally { await s.cleanup(); }
});
