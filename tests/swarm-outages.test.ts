/**
 * Outages as they come in real runs: a whole plan that is used up, a limit
 * that lets only some requests through, and a limit of one model. No agent
 * may fail within seconds, and the report says what was turned away.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { resumeModel } from "../lib/subagents/host-state.ts";
import { NO_USAGE } from "../lib/subagents/types.ts";
import { clocked, until } from "./support/swarm-run-harness.ts";

const EACH = 'return await parallel(args.map((n) => () => agent("Audit " + n)))';
const MINUTE = 60_000;
type Clocked = ReturnType<typeof clocked>;
const states = (s: Clocked): string[] => s.run.agents.map((agent) => agent.state);
/** One more reply of `name`, which goes on with its work. */
const replies = (s: Clocked, name: string | undefined, turns: number) => s.h.hooks.get(name ?? "")?.update({ turns, usage: { ...NO_USAGE, output: 10 * turns } });
const waiting = (s: Clocked) => s.run.agents.filter((agent) => agent.state === "queued").length;
/** Refuses `name` whenever it asks, until it waits for longer than a moment or failed. */
async function refuse(s: Clocked, name: string | undefined, error: Error): Promise<void> {
	const agent = s.run.agents.find((entry) => entry.name === name);
	s.call(name).fail(error);
	await until(() => agent?.state === "queued" || agent?.state === "failed" || s.live().includes(name ?? ""), "its refusal");
}

test("when a whole plan is used up in the middle of a run, no agent fails, however fast one of them is refused again", async () => {
	const s = clocked(EACH, { args: [1, 2, 3, 4], config: { maxConcurrent: 4 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 4, "all workers");
		const names = s.live();
		names.forEach((name, index) => { replies(s, name, index + 1); });
		for (const name of names) for (let time = 0; time < 3 && s.live().includes(name); time++) await refuse(s, name, new Error("429 usage limit reached; resets in 25 minutes"));
		assert.deepEqual(states(s), ["queued", "queued", "queued", "queued"]);
		s.pass(24 * MINUTE);
		assert.equal(s.live().length, 0, "none asks before the reset");
		s.pass(MINUTE);
		await until(() => s.live().length === 1, "one try at the reset");
		s.call(s.live()[0]).finish("fine");
		await until(() => s.live().length === 3, "the others");
		for (const name of s.live()) s.call(name).finish("fine");
		await done;
		assert.deepEqual(states(s), ["done", "done", "done", "done"]);
	} finally { await s.cleanup(); }
});

test("a limit that lets one agent through makes the others wait for the reset it names, and none fails", async () => {
	const s = clocked(EACH, { args: [1, 2, 3, 4], config: { maxConcurrent: 4 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 4, "all workers");
		const [good, ...others] = s.live();
		let turns = 0;
		for (let round = 0; round < 8; round++) {
			for (const name of others) {
				replies(s, good, ++turns);
				await until(() => s.live().includes(name), `${name} asks again`);
				await refuse(s, name, new Error("Request quota exceeded: resets in 20 seconds"));
			}
			assert.equal(waiting(s), 3, `round ${round}: they wait`);
			if (round < 4) s.pass(20_000 + round * MINUTE);
			else break;
		}
		assert.equal(states(s).includes("failed"), false);
		s.pass(4 * MINUTE);
		await until(() => s.live().length === 4, "all of them");
		for (const name of s.live()) s.call(name).finish("fine");
		await done;
		assert.deepEqual(states(s), ["done", "done", "done", "done"]);
	} finally { await s.cleanup(); }
});

test("an agent that is alone when an outage starts waits too, though others got replies long before", async () => {
	const s = clocked(EACH, { args: [1, 2], config: { maxConcurrent: 2 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 2, "both workers");
		const [last, other] = s.live();
		replies(s, last, 1);
		s.call(other).finish("fine");
		await until(() => states(s).includes("done"), "the other");
		s.pass(20 * MINUTE);
		for (const wait of [15_000, MINUTE, 2 * MINUTE]) {
			await refuse(s, last, new Error("503 Service Unavailable"));
			assert.equal(waiting(s), 1, "it waits");
			s.pass(wait - 1);
			assert.equal(s.live().length, 0, `less than ${wait} ms`);
			s.pass(1);
			await until(() => s.live().length === 1, `its try after ${wait} ms`);
		}
		s.call(last).finish("fine");
		await done;
		assert.deepEqual(states(s), ["done", "done"]);
	} finally { await s.cleanup(); }
});

test("a limit of one model turns away only that model's agents, and the report says so with a way to resume", async () => {
	const s = clocked(`phase("one");
		const first = await parallel([() => agent("Judge", { model: "synth" }), ...args.map((n) => () => agent("Read " + n, { model: "haiku" }))]);
		return [first, await parallel(args.map((n) => () => agent("Check " + n, { model: "haiku" })))];`, { args: [1, 2, 3], config: { maxConcurrent: 4 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 4, "the first phase");
		const [opus, ...readers] = s.live();
		for (let time = 0; time < 3 && s.live().includes(opus ?? ""); time++) await refuse(s, opus, new Error("429 usage limit reached for this model; resets in 3 days"));
		assert.equal(states(s)[0], "failed", "it can't come back within the run");
		for (const name of readers) s.call(name).finish("read");
		await until(() => s.live().length === 3, "the second phase");
		for (const name of s.live()) s.call(name).finish("checked");
		await done;
		assert.deepEqual(states(s), ["failed", "done", "done", "done", "done", "done", "done"]);
		const text = s.delivered[0]?.text ?? "";
		assert.match(text, /^Swarm test-run finished in [^,]*, but not all of it: anthropic\/claude-opus-\S+ kept turning agents away\./);
		assert.match(text, /\nanthropic\/claude-opus-\S+ said: .*usage limit reached for this model/);
		assert.match(text, /\/swarm resume swarm-test/);
	} finally { await s.cleanup(); }
});

test("a fallback model that works keeps the whole swarm at work while the first model stays used up", async () => {
	const HAIKU = "anthropic/claude-haiku-4-5";
	const s = clocked(EACH, { args: [1, 2, 3, 4], config: { maxConcurrent: 4 }, team: {
		fallbackModels: [HAIKU], prepareResume: (record) => ({ model: resumeModel(record, { allowed: [], fallbackModel: "anthropic/claude-opus-5-5" }) ?? "" }),
	} });
	const LIMIT = new Error("429 usage limit reached for this plan");
	const on = (name: string) => s.h.team.get(name)?.model;
	try {
		const done = s.run.start();
		await until(() => s.live().length === 4, "all workers");
		const names = s.live();
		for (const name of names) {
			s.call(name).fail(LIMIT);
			await until(() => s.live().includes(name) && on(name) === HAIKU, "the fallback model");
			await refuse(s, name, new Error("529 overloaded_error"));
		}
		await until(() => waiting(s) === 4, "both models refused them all");
		s.pass(MINUTE);
		await until(() => s.live().length === 1, "one try");
		const [first] = s.live();
		assert.equal(on(first ?? ""), "opencode-go/deepseek-v4.1-flash", "its own model first");
		s.call(first).fail(LIMIT);
		await until(() => s.live().includes(first ?? "") && on(first ?? "") === HAIKU, "its fallback model");
		replies(s, first, 1);
		await until(() => s.live().length === 4, "all of them work again, not one at a time");
		for (const name of s.live()) s.call(name).finish("fine");
		await done;
		assert.deepEqual(states(s), ["done", "done", "done", "done"]);
	} finally { await s.cleanup(); }
});

test("past the agent cap, agents that the wall cap ends while they wait name the wall cap", async () => {
	const s = clocked(EACH, { args: [1, 2, 3, 4], config: { maxConcurrent: 3, maxAgents: 3 } });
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
