/**
 * What a swarm run does when a provider turns its agents away for a while: the
 * agents go back in line, only that model's agents wait, and an agent whose
 * trouble is its own fails alone.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { captureLimit, failureMessage, parseRateLimit, resetTimeIn } from "../lib/rate-limit-recovery/core.ts";
import { type FallbackStep, NO_USAGE } from "../lib/subagents/types.ts";
import { bandParts } from "../lib/swarm/band.ts";
import { RunCaps } from "../lib/swarm/caps.ts";
import { EARLY_MS, GIVE_UP_MS, LIMIT_GIVE_UP_MS, REPLIES_PER_RAISE, WAITS_MS } from "../lib/swarm/model-holds.ts";
import { refusalOf } from "../lib/swarm/refusal.ts";
import { clocked, until } from "./support/swarm-run-harness.ts";

const LIMIT = new Error("429 usage limit reached for this plan");
const BUSY = new Error("503 Service Unavailable");
const MINUTE = 60_000;
/** How long an agent waits after one refusal. */
const FIRST = WAITS_MS[0] ?? 0;
/** One agent for each of `args`. */
const EACH = 'return await parallel(args.map((n) => () => agent("Audit " + n)))';

test("an agent that its provider turned away goes on later in its own chat, and the script gets its reply", async () => {
	const s = clocked(EACH, { args: [1, 2], config: { maxConcurrent: 2 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 2, "two workers");
		const [first, second] = s.live();
		await s.refuse(first, BUSY);
		assert.equal(s.run.agents[0]?.state, "queued");
		s.call(second).finish("nothing");
		await until(() => s.live().length === 0, "its end");
		s.pass(FIRST);
		await until(() => s.call(first).text.includes("provider had turned you away"), "its next turn");
		assert.equal(s.run.agents[0]?.state, "live");
		assert.equal(s.run.agents[0]?.reason, undefined);
		s.call(first).finish("found it after all");
		await done;
		assert.equal(s.workers().length, 2, "no second worker for it");
		assert.match(s.delivered[0]?.text ?? "", /finished in[\s\S]*2 ran \(2 done, 0 failed\), 0 not run[\s\S]*found it after all/);
	} finally { await s.cleanup(); }
});

test("a model that turns several agents away holds only its own agents; its first reply lets them all go on", async () => {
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
		s.pass(FIRST - 1);
		await s.settled();
		assert.equal(s.live().length, 0, "not yet");
		s.pass(1);
		await until(() => s.live().length === 1, "one that tries");
		assert.equal(s.run.refusing()[0]?.state, "trying");
		await s.finishAll();
		await done;
		assert.equal(s.run.stopReason, undefined);
		assert.match(s.delivered[0]?.text ?? "", /^Swarm test-run finished in [^,]*\.\n/);
		assert.match(s.delivered[0]?.text ?? "", /6 ran \(6 done, 0 failed\), 0 not run/);
	} finally { await s.cleanup(); }
});

test("a plan that stays used up for longer than a week is given up; the others' results stand, and a resume is offered", async () => {
	const s = clocked('return await parallel(args.map((n) => () => agent("Audit " + n, { model: n > 3 ? "haiku" : "flash" })))', { args: [1, 2, 3, 4], config: { maxConcurrent: 4 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 4, "all workers");
		const names = s.live();
		s.call(names[3]).finish("from the other provider");
		for (const name of names.slice(0, 3)) s.call(name).fail(LIMIT);
		await until(() => s.run.refusing().length === 1, "the hold");
		const began = s.time.now;
		for (let time = 0; s.run.refusing()[0]?.state !== "out"; time++) {
			await until(() => s.run.agents.filter((agent) => agent.state === "queued").length === 3, "all in line");
			const wait = s.time.now - began > GIVE_UP_MS ? EARLY_MS : WAITS_MS[Math.min(time, WAITS_MS.length - 1)] ?? 0;
			s.pass(wait);
			await until(() => s.live().length === 1, `the try after ${wait} more ms`);
			s.call(s.live()[0]).fail(LIMIT);
			await until(() => s.run.refusing()[0]?.state !== "trying", "its refusal");
		}
		assert.ok(s.time.now - began >= LIMIT_GIVE_UP_MS && s.time.now - began <= LIMIT_GIVE_UP_MS + EARLY_MS, `${(s.time.now - began) / MINUTE} minutes`);
		await done;
		assert.equal(s.run.state, "done");
		const text = s.delivered[0]?.text ?? "";
		assert.match(text, /^Swarm test-run finished in [^,]*, but not all of it: opencode-go\/deepseek-v4\.1-flash turned 3 agents away\./);
		assert.match(text, /\nopencode-go\/deepseek-v4\.1-flash said: .*usage limit reached for this plan\n/);
		assert.match(text, /4 ran \(1 done, 3 failed\), 0 not run/);
		assert.match(text, /To run the rest later, run \/swarm resume swarm-test/);
		assert.match(text, /from the other provider/);
	} finally { await s.cleanup(); }
});

test("an agent that meets a server error each time, while others get replies, fails alone at the third", async () => {
	const s = clocked(EACH, { args: [1, 2, 3], config: { maxConcurrent: 3 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 3, "all workers");
		const [bad, good, other] = s.live();
		for (const last of [false, false, true]) {
			await s.refuse(bad, BUSY);
			if (last) break;
			assert.equal(s.run.agents[0]?.state, "queued");
			s.pass(MINUTE);
			s.replies(good, 2 * REPLIES_PER_RAISE);
			await until(() => s.live().length === 3, "its next request");
		}
		assert.equal(s.run.agents[0]?.state, "failed");
		assert.equal(s.run.agents[0]?.reason, "503 Service Unavailable");
		for (const name of [good, other]) s.call(name).finish("fine");
		await done;
		assert.match(s.delivered[0]?.text ?? "", /but not all of it: opencode-go\/deepseek-v4\.1-flash turned an agent away\./);
	} finally { await s.cleanup(); }
});

test("a request that failed is no reply, though its provider counted a token for it", async () => {
	const s = clocked(EACH, { args: [1, 2], config: { maxConcurrent: 2 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 2, "both workers");
		for (const name of s.live()) await s.refuse(name, LIMIT, 1);
		assert.equal(s.run.refusing()[0]?.state, "held");
		s.pass(FIRST);
		await until(() => s.live().length === 1, "the try");
		const [name] = s.live();
		await s.refuse(name, LIMIT, 1);
		assert.equal(s.run.refusing()[0]?.nextTry, s.time.now + MINUTE, "the second wait");
		s.pass(MINUTE);
		await until(() => s.live().length === 1, "the next try");
		s.replies(s.live()[0]);
		await until(() => s.live().length === 2, "words from the model let the other one start");
		await s.finishAll();
		await done;
		assert.equal(s.run.agents.filter((agent) => agent.state === "done").length, 2);
	} finally { await s.cleanup(); }
});

test("going back in line takes no place of another agent under the agent cap", async () => {
	const s = clocked(EACH, { args: [1, 2], config: { maxConcurrent: 1, maxAgents: 2 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 1 && s.run.agents.length === 2, "the first, and the second in line");
		const [first] = s.live();
		await s.refuse(first, BUSY);
		s.pass(FIRST);
		await until(() => s.live().length === 1 && s.live()[0] !== first, "the second: one that was not refused tries");
		s.call(s.live()[0]).finish("two");
		await until(() => s.live()[0] === first, "the first again");
		s.call(first).finish("one");
		await done;
		assert.equal(s.run.stopReason, undefined);
		assert.match(s.delivered[0]?.text ?? "", /2 ran \(2 done, 0 failed\), 0 not run/);
	} finally { await s.cleanup(); }
});

test("in a run with a time limit, a provider whose reset comes after its end is given up at once; one that comes before it is waited for", async () => {
	for (const [words, state] of [["resets in 2h 10m", "out"], ["resets in 25 minutes", "held"]] as const) {
		const s = clocked(EACH, { args: [1, 2, 3], config: { maxConcurrent: 3, maxWallMinutes: 60 } });
		try {
			const done = s.run.start();
			await until(() => s.live().length === 3, "all workers");
			for (const name of s.live()) s.call(name).fail(new Error(`429 usage limit reached for this plan; ${words}`));
			await until(() => s.run.agents.every((agent) => agent.state === (state === "held" ? "queued" : "failed")), "the refusals");
			assert.equal(s.run.refusing()[0]?.state, state, words);
			if (state === "held") {
				s.pass(24 * MINUTE);
				await s.settled();
				assert.equal(s.live().length, 0, "no try before the reset");
				s.pass(MINUTE);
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
	for (const [words, minutes] of [["resets in 2h10m", 130], ["Reset after 1.5 hours", 90], ["resets in ~35 minutes", 35], ["resets in about 3 mins.", 3], ["resets in 90.6s", 1.51]] as const) {
		assert.equal(resetTimeIn(words, now), now + minutes * MINUTE, words);
	}
	for (const [words, time] of [
		["Resets in 2 weeks", now + 14 * 24 * 60 * MINUTE], ["Weekly limit reached, resets in 1 week 2 days", now + 9 * 24 * 60 * MINUTE], ["Try again in 3 hours.", now + 180 * MINUTE],
		["Please retry in 45 minutes", now + 45 * MINUTE], ["retry after 7200 seconds", now + 120 * MINUTE], ["The provider asked to wait 259200 seconds, longer than the automatic wait allows.", now + 72 * 60 * MINUTE],
		["Your limit resets at 2026-12-26T10:00:00Z.", Date.UTC(2026, 11, 26, 10)], ["resets at 2026-12-26T10:00:00+02:00", Date.UTC(2026, 11, 26, 8)],
	] as const) assert.equal(resetTimeIn(words, now), time, words);
	assert.deepEqual(parseRateLimit(JSON.stringify({ error: { type: "rate_limit_error", retry_after: 9 * 86_400 } })), { retryAfterSeconds: 9 * 86_400 }, "longer than a week");
	for (const none of ["resets in 500ms", "503 Service Unavailable", "resets in a while", "The reset time is unknown."]) assert.equal(resetTimeIn(none, now), undefined, none);
});

test("a try that a person stops in the middle is no reply", async () => {
	const s = clocked(EACH, { args: [1, 2], config: { maxConcurrent: 2 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 2, "both workers");
		for (const name of s.live()) await s.refuse(name, LIMIT);
		s.pass(FIRST);
		await until(() => s.live().length === 1, "the try");
		const [name = ""] = s.live();
		const stopped = s.h.team.stop(name);
		s.h.hooks.get(name)?.update({ turns: 1, usage: { ...NO_USAGE, input: 10 } });
		s.call(name).fail(new Error("aborted"));
		await stopped;
		await until(() => s.run.agents.some((agent) => agent.state === "stopped"), "its stop");
		assert.equal(s.run.logs.some((line) => /get replies again/.test(JSON.stringify(line))), false);
		await until(() => s.live().length === 1, "the other one tries");
		await s.finishAll();
		await done;
	} finally { await s.cleanup(); }
});

test("an agent that makes progress between refusals does not fail for them", async () => {
	const s = clocked(EACH, { args: [1, 2], config: { maxConcurrent: 2 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 2, "both workers");
		const [name, other] = s.live();
		for (let time = 1; time <= 6; time++) {
			s.replies(name);
			await s.refuse(name, BUSY);
			s.pass(MINUTE);
			s.replies(other, REPLIES_PER_RAISE);
			await until(() => s.live().length === 2, `going on ${time}`);
		}
		for (const each of [name, other]) s.call(each).finish("audited");
		await done;
		assert.deepEqual(s.run.agents.map((agent) => agent.state), ["done", "done"]);
	} finally { await s.cleanup(); }
});

test("an agent that goes on is counted once against the agent cap", async () => {
	const s = clocked('const one = await agent("Audit 1"); const two = await agent("Audit 2"); return [one, two];', { config: { maxAgents: 2 } });
	try {
		const done = s.run.start();
		for (const wait of [FIRST, MINUTE]) {
			await until(() => s.live().length === 1, "a start");
			s.call(s.live()[0]).fail(BUSY);
			await until(() => s.run.agents[0]?.state === "queued", "its wait");
			s.pass(wait);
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
		await s.refuse(first, BUSY);
		s.pass(FIRST);
		for (const which of ["second", "third"]) {
			await until(() => s.live().length === 1 && s.live()[0] !== first, `the ${which}`);
			s.call(s.live()[0]).finish(which);
			await until(() => s.live()[0] === first, `the first goes on right after the ${which}`);
			await s.refuse(first, BUSY);
			s.pass(FIRST);
		}
		assert.match(s.run.stopReason ?? "", /cap of 3 agents/);
		await until(() => s.live()[0] === first, "and again, now that the run is at its cap");
		s.call(first).finish("first");
		await done;
		assert.deepEqual(s.run.agents.map((agent) => agent.state), ["done", "done", "done", "not-run"]);
	} finally { await s.cleanup(); }
});

test("past the agent cap, a stop or the wall cap still ends the agents that wait to go on", async () => {
	for (const how of ["stop", "wall"] as const) {
		const s = clocked(EACH, { args: [1, 2, 3, 4], config: { maxConcurrent: 3, maxAgents: 3, maxWallMinutes: 60 } });
		try {
			const done = s.run.start();
			await until(() => s.live().length === 3 && s.run.stopReason !== undefined, "three workers at the cap");
			for (const name of s.live()) s.call(name).fail(BUSY);
			await until(() => s.run.refusing()[0]?.state === "held" && s.run.agents.filter((agent) => agent.state === "queued").length === 3, "the hold");
			if (how === "stop") void s.run.stop("enough");
			else s.pass(61 * MINUTE);
			await done;
			assert.deepEqual(s.run.agents.map((agent) => agent.state), ["failed", "failed", "failed", "not-run"], how);
		} finally { await s.cleanup(); }
	}
});

test("an agent that worked before its provider was given up counts as one that ran and failed", async () => {
	const s = clocked(EACH, { args: [1, 2, 3], config: { maxConcurrent: 3, maxWallMinutes: 60 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 3, "all workers");
		for (const name of s.live()) s.call(name).fail(new Error("429 usage limit reached; resets in 5h"));
		await done;
		assert.match(s.delivered[0]?.text ?? "", /3 ran \(0 done, 3 failed\), 0 not run/);
		assert.match(s.delivered[0]?.text ?? "", /\/swarm resume swarm-test/);
	} finally { await s.cleanup(); }
});

test("a held model with no agent left that waits for it is not shown", async () => {
	const s = clocked('return await parallel(args.map((n) => () => agent("Audit " + n, { model: n > 3 ? "haiku" : "flash" })))', { args: [1, 2, 3, 4], config: { maxConcurrent: 4 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 4, "all workers");
		const [one, two, three, other] = s.live();
		for (const name of [one, two, three]) s.call(name).fail(BUSY);
		await until(() => s.run.agents.filter((agent) => agent.state === "queued").length === 3, "the hold");
		assert.equal(s.run.refusing().length, 1);
		for (const seq of [1, 2, 3]) await s.run.controls.stopAgent(seq);
		assert.deepEqual(s.run.refusing(), []);
		s.call(other).finish("fine");
		await done;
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

for (const replied of [true, false]) test(`an agent that was refused, ${replied ? "got a reply, " : ""}and then failed on its own does not count as turned away`, async () => {
	const s = clocked('return await agent("Audit it all")');
	try {
		const done = s.run.start();
		await until(() => s.live().length === 1, "the worker");
		const [name] = s.live();
		s.call(name).fail(BUSY);
		await until(() => s.run.agents[0]?.state === "queued", "its wait");
		s.pass(FIRST);
		await until(() => s.live().length === 1, "its next request");
		if (replied) s.replies(name);
		s.call(name).fail(new Error("401 Unauthorized: invalid api key"));
		await done;
		assert.equal(s.run.agents[0]?.state, "failed");
		assert.match(s.delivered[0]?.text ?? "", /^Swarm test-run finished in [^,]*\.\n/);
	} finally { await s.cleanup(); }
});

test("an agent that is stopped while it waits on its own leaves nothing to wait for", async () => {
	const s = clocked(EACH, { args: [1, 2], config: { maxConcurrent: 2 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 2, "both workers");
		s.call(s.live()[0]).fail(BUSY);
		await until(() => s.run.refusing().length === 1, "its wait");
		assert.deepEqual(s.run.refusing().map(({ model, state }) => [model, state]), [["opencode-go/deepseek-v4.1-flash", "limited"]]);
		assert.match(bandParts(s.run, s.time.now, 0).join(" · "), /deepseek-v4\.1-flash takes only 1 agent at once now/);
		await s.run.controls.stopAgent(1);
		await until(() => s.run.refusing().length === 0, "nothing");
		s.call(s.live()[0]).finish("fine");
		await done;
		assert.match(s.delivered[0]?.text ?? "", /^Swarm test-run finished in [^,]*\.\n/, "a person ended it, not its provider");
	} finally { await s.cleanup(); }
});

test("with a fallback model, the refusal and the replies are told by whose they are", async () => {
	const step: FallbackStep = { run: 1, from: "opencode-go/deepseek-v4.1-flash", to: "anthropic/claude-haiku-4-5", kind: "quota", reason: "usage limit reached", at: 1 };
	assert.deepEqual(refusalOf({ error: "529 overloaded_error", runs: 1, fallbacks: [step] }, 0), { why: "usage limit reached", kind: "quota" }, "the first provider's words, not the fallback's");
	assert.equal(refusalOf({ error: "529 overloaded_error", runs: 1, fallbacks: [{ ...step, kind: "credentials" }] }, 0), undefined);
	assert.ok(refusalOf({ error: "529 overloaded_error", runs: 2, fallbacks: [step] }, 0)?.why.includes("529"), "an earlier run's switch says nothing now");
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
		await until(() => s.run.agents[0]?.state === "queued", "its wait");
		s.pass(FIRST);
		await until(() => s.live().length === 1 && s.live()[0] !== first, "a new worker");
		const [second] = s.live();
		s.h.hooks.get(second ?? "")?.update({ usage: { ...NO_USAGE, output: 30, cost: 1 } });
		s.call(second).finish("audited");
		await done;
		assert.equal(s.run.agents[0]?.usage.cost, 3);
		assert.equal(s.run.agents[0]?.usage.output, 130);
	} finally { await s.cleanup(); }
});

test("a local agent gives back its claim on a machine slot while its model is held", () => {
	const claims = new Set<number>();
	const caps = new RunCaps({
		maxAgents: 99, maxConcurrent: 9, deadline: 1e12, windowRise: 100, windowMax: 100, local: () => ({ max: 1, open: () => true }),
		machine: { ask: (job: number, model?: string) => { claims.add(job); return model !== "lan/y"; }, release: (job: number) => { claims.delete(job); } },
	} as never);
	const slot = (model: string) => ({ kind: "local", provider: "lan", model }) as const;
	assert.equal(caps.admit(slot("lan/y"), 0, 50).verdict, "wait");
	assert.ok(claims.has(50));
	for (const agent of [1, 2, 3]) caps.holds.refused("lan/y", { job: agent, agent }, { why: "503" }, 0);
	assert.equal(caps.admit(slot("lan/y"), 10, 50).verdict, "wait");
	assert.equal(claims.has(50), false);
});

test("a refusal keeps the provider's side of a guard's report and not its advice to a person: the swarm does wait", () => {
	const words = (error: string) => refusalOf({ error, runs: 1 } as never, Date.UTC(2026, 11, 23, 12))?.why;
	const limit = "Request quota exceeded for anthropic: the provider rate limit was reached. Expected reset at 2026-12-23T16:17:16.518Z (in 6m40s; 400 seconds).";
	assert.equal(words(`${limit} Subagents never automatically wait or resume. Choose another provider or retry after the reset.`), limit);
	assert.equal(words(`${limit} The subagent's own session never waits. Choose another provider or retry after the reset.`), limit);
	const down = "Provider connection failure on workp/worker: the connection dropped. It persisted after 6 automatic retries over 3 min.";
	assert.equal(words(`${down} Send the request again later, switch models, or raise transientMaxWaitSeconds.`), down);
	assert.equal(words("503 Service Unavailable. Try later."), "503 Service Unavailable. Try later.");
});

test("a dropped connection or a failing server is a refusal in any wording, since it goes by; an agent's own trouble is none", () => {
	const kind = (error: string) => refusalOf({ error, runs: 1 } as never, 0)?.kind;
	for (const error of ["fetch failed", "Connection error.", "500 status code (no body)", "HTTP 500", "Error: 500 Internal", "status code: 520", "520 status code (no body)", "524 A timeout occurred", "Provider returned error", "other side closed", "Connection closed.",
		"network error", "WebSocket closed 1006", "Anthropic stream ended before message_stop", "connect ETIMEDOUT 1.2.3.4:443", "getaddrinfo EAI_AGAIN opencode.ai", "read ECONNRESET", "socket hang up", "Request timed out.",
		"Anthropic stream timed out: no response event 45s after headers (keep-alive pings only).", "terminated"]) assert.equal(kind(error), "overloaded", error);
	for (const error of ["ThrottlingException: Too many tokens per day, please wait before trying again.", "Too many tokens, please wait before trying again."]) assert.equal(kind(error), "rate-limit", error);
	for (const error of ["429 Request too large for gpt-6 in organization org-x on tokens per min (TPM): Limit 30000, Requested 40000. The input or output tokens must be reduced in order to run successfully.",
		"prompt is too long: 250000 tokens > 200000 maximum", "400 Bad Request: unknown field", "401 Unauthorized", "The worker's reply did not match its schema", "Its minutes ran out: the budget of 5 minutes ended", "spawn bash ENOENT", "", "It used all of its 500 turns", "The cost limit of $500 was reached", "read 524 files and stopped",
	]) assert.equal(kind(error), undefined, error);
	assert.equal(kind("429 Rate limit reached for gpt-6 on tokens per min (TPM): Limit 30000, Used 25000, Requested 10000. Please try again in 10s."), "rate-limit");
});

test("a run's agents wait out a short network failure in place of ending as failed", async () => {
	const s = clocked(EACH, { args: [1, 2, 3], config: { maxConcurrent: 3 } });
	try {
		const done = s.run.start();
		await until(() => s.live().length === 3, "three workers");
		for (const name of s.live()) await s.refuse(name, new Error("fetch failed"));
		assert.deepEqual(s.run.agents.map((agent) => agent.state), ["queued", "queued", "queued"]);
		s.pass(FIRST);
		await s.finishAll();
		await done;
		assert.ok(s.run.agents.every((agent) => agent.state === "done"));
	} finally { await s.cleanup(); }
});
