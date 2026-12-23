import { test } from "node:test";
import assert from "node:assert/strict";
import { ModelHolds, REFUSERS, WAITS_MS } from "../lib/swarm/model-holds.ts";

const FLASH = "opencode-go/deepseek-v4.1-flash";
const MINUTE = 60_000;
const NEVER = Number.POSITIVE_INFINITY;
/** Each job is another agent, unless a test says so. */
const by = (job: number, agent = job) => ({ job, agent });
const held = (deadline = NEVER, resetAt?: number) => {
	const holds = new ModelHolds(deadline);
	for (let id = 1; id <= REFUSERS; id++) holds.refused(FLASH, by(id), "usage limit", 0, resetAt);
	return holds;
};
/** Refuses the agent each time it may ask; returns the minutes of its requests and whether it still goes on. */
function insists(holds: ModelHolds, agent: number, between: (now: number) => void = () => undefined): { asked: number[]; goesOn: boolean } {
	const asked: number[] = [];
	let goesOn = true;
	for (let now = 0, job = 100; goesOn && now <= 60 * MINUTE; now += 5_000) {
		if (holds.keeps(FLASH, agent, now)) continue;
		asked.push(now / MINUTE);
		holds.started(FLASH, by(++job, agent));
		goesOn = holds.refused(FLASH, by(job, agent), "503", now).goesOn;
		holds.ended(FLASH, job);
		between(now);
	}
	return { asked, goesOn };
}

test("a refused agent waits longer each time, others are not kept back, and after about ten minutes it fails", () => {
	const holds = new ModelHolds(NEVER);
	assert.deepEqual(insists(holds, 7), { asked: [0, 0.25, 1.25, 3.25, 6.25, 10.25], goesOn: false });
	assert.equal(holds.keeps(FLASH, 8, 0), undefined);
	assert.equal(holds.keeps(FLASH, undefined, 0), undefined);
});

test("an agent fails at its third refusal when its model answered others meanwhile and refused nobody else", () => {
	const holds = new ModelHolds(NEVER);
	assert.deepEqual(insists(holds, 7, () => holds.answered(FLASH, 8)), { asked: [0, 0.25, 1.25], goesOn: false });
	const limited = new ModelHolds(NEVER);
	let other = 20;
	const partly = insists(limited, 7, (now) => { limited.answered(FLASH, 8); limited.refused(FLASH, by(++other), "429", now); });
	assert.equal(partly.asked.length, WAITS_MS.length + 1, "others are refused too, so it is no trouble of its own");
});

test("replies from before the first refusal say nothing, and an agent's own reply starts its count again", () => {
	const holds = new ModelHolds(NEVER);
	for (let time = 0; time < 9; time++) holds.answered(FLASH, 8);
	assert.equal(insists(holds, 7).asked.length, WAITS_MS.length + 1);
	for (let time = 0; time < 40; time++) {
		assert.equal(holds.refused(FLASH, by(1, 9), "503", 0).goesOn, true);
		assert.equal(holds.keeps(FLASH, 9, (WAITS_MS[0] ?? 0) - 1)?.wait, true, "it never asks again at once");
		holds.answered(FLASH, 9);
	}
});

test("a reset time that is named is waited for; an agent whose next try would come after the run's end fails at once", () => {
	const holds = new ModelHolds(40 * MINUTE);
	assert.equal(holds.refused(FLASH, by(1), "429", 0, 25 * MINUTE).goesOn, true);
	assert.deepEqual(holds.keeps(FLASH, 1, 25 * MINUTE - 1), { wait: true });
	assert.equal(holds.keeps(FLASH, 1, 25 * MINUTE), undefined);
	assert.equal(holds.refused(FLASH, by(2), "429", 0, 72 * 60 * MINUTE).goesOn, false);
	assert.equal(holds.keeps(FLASH, 3, 0), undefined, "one agent's word is not enough for the others");
});

test("three agents refused with no reply between them hold their model, and no other", () => {
	const holds = new ModelHolds(NEVER);
	assert.deepEqual(holds.refused(FLASH, by(1), "usage limit", 0), { goesOn: true });
	assert.deepEqual(holds.refused(FLASH, by(2), "usage limit", 0), { goesOn: true });
	assert.deepEqual(holds.refused(FLASH, by(3, 2), "usage limit", 0), { goesOn: true }, "the same agent again");
	assert.deepEqual(holds.refused(FLASH, by(4), "usage limit", 0), { goesOn: true, turned: "held" });
	assert.deepEqual(holds.keeps(FLASH, undefined, MINUTE - 1), { wait: true });
	assert.equal(holds.keeps("opencode-go/glm-5", undefined, 0), undefined);
	const between = new ModelHolds(NEVER);
	for (let id = 1; id < 30; id++) {
		assert.equal(between.refused(FLASH, by(id), "503", 0).turned, undefined);
		if (id % (REFUSERS - 1) === 0) between.answered(FLASH, 99);
	}
});

test("while a model is held one agent tries at a time, and any reply frees them all", () => {
	const holds = held();
	assert.equal(holds.keeps(FLASH, 1, MINUTE), undefined, "time for a try");
	holds.started(FLASH, by(9, 1));
	assert.deepEqual(holds.keeps(FLASH, 2, MINUTE), { wait: true });
	assert.equal(holds.refusing()[0]?.state, "trying");
	assert.equal(holds.answered(FLASH, 1), true);
	for (const agent of [1, 2, 3, undefined]) assert.equal(holds.keeps(FLASH, agent, 0), undefined);
	assert.deepEqual(holds.refusing(), []);
	assert.equal(holds.answered(FLASH, 1), false);
});

test("tries come further apart, and a model that refuses all four is given up, however long each takes", () => {
	for (const [took, at] of [[0, [1, 3, 6, 10]], [90_000, [1, 4.5, 9, 14.5]]] as const) {
		const holds = held();
		const tries: number[] = [];
		const ends: boolean[] = [];
		for (let now = 0, id = 10; now <= 30 * MINUTE; now += 500) {
			if (holds.keeps(FLASH, 1, now) !== undefined) continue;
			tries.push(now / MINUTE);
			holds.started(FLASH, by(++id, 1));
			ends.push(holds.refused(FLASH, by(id, 1), "still used up", now + took).goesOn);
			holds.ended(FLASH, id);
		}
		assert.deepEqual(tries, at);
		assert.deepEqual(ends, [true, true, true, false], "the tries of a held model do not count against the agent that makes them");
		assert.deepEqual(holds.keeps(FLASH, 2, 0), { refuse: `${FLASH} kept turning agents away: still used up` });
		assert.equal(holds.refusing()[0]?.state, "out");
		assert.equal(holds.answered(FLASH, 5), true, "an agent that was live all along got a reply: it works again");
		assert.equal(holds.keeps(FLASH, 2, 0), undefined);
	}
});

test("agents that started before the hold use up none of its tries; a try that ends for its own reason lets the next one go", () => {
	const holds = held();
	for (let id = 20; id < 40; id++) assert.equal(holds.refused(FLASH, by(id), "usage limit", 10).goesOn, true);
	assert.equal(holds.refusing()[0]?.nextTry, MINUTE);
	holds.started(FLASH, by(41));
	holds.ended(FLASH, 5);
	assert.deepEqual(holds.keeps(FLASH, 1, MINUTE), { wait: true });
	holds.ended(FLASH, 41);
	assert.equal(holds.keeps(FLASH, 1, MINUTE), undefined);
});

test("a hold waits for the reset time, unless the run ends before it", () => {
	const reset = 30 * MINUTE;
	assert.equal(held(40 * MINUTE, reset).refusing()[0]?.nextTry, reset);
	assert.equal(held(20 * MINUTE, reset).refusing()[0]?.state, "out");
	assert.equal(held(MINUTE).refusing()[0]?.state, "out", "no try can come before the run's end");
	const holds = held(NEVER, MINUTE);
	for (let id = 11, now = 0; id <= 14; id++) { now += 5 * MINUTE; holds.started(FLASH, by(id)); holds.refused(FLASH, by(id), "limit", now, now + MINUTE); }
	assert.equal(holds.refusing()[0]?.state, "out", "a short reset time at each refusal does not make the tries endless");
});

test("the view shows the next try of an agent that waits alone, and that it tries", () => {
	const holds = new ModelHolds(NEVER);
	holds.refused(FLASH, by(1), "503", 0);
	holds.refused(FLASH, by(2), "503", 5_000);
	assert.deepEqual(holds.refusing(), [{ model: FLASH, why: "503", state: "held", nextTry: WAITS_MS[0] }]);
	holds.started(FLASH, by(3, 1));
	assert.equal(holds.refusing()[0]?.nextTry, 5_000 + (WAITS_MS[0] ?? 0));
	holds.started(FLASH, by(4, 2));
	assert.deepEqual(holds.refusing(), [{ model: FLASH, why: "503", state: "trying" }]);
	holds.answered(FLASH, 1);
	holds.answered(FLASH, 2);
	assert.deepEqual(holds.refusing(), []);
});
