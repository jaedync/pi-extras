import { test } from "node:test";
import assert from "node:assert/strict";
import { GIVE_UP_MS, ModelHolds, REPLIES_PER_RAISE, WAITS_MS } from "../lib/swarm/model-holds.ts";

const FLASH = "opencode-go/deepseek-v4.1-flash";
const MINUTE = 60_000;
const FIRST = WAITS_MS[0] ?? 0;
const NEVER = Number.POSITIVE_INFINITY;
const LIMIT = { why: "usage limit", kind: "rate-limit" } as const;
const DOWN = { why: "503", kind: "overloaded" } as const;
/** Each job is another agent, unless a test says so. */
const by = (job: number, agent = job) => ({ job, agent });
/** A model with agents 1 to `count` at work on it. */
const working = (count: number, deadline = NEVER) => {
	const holds = new ModelHolds(deadline);
	for (let id = 1; id <= count; id++) holds.started(FLASH, by(id));
	return holds;
};
const replies = (holds: ModelHolds, count: number, agent = 1) => { for (let time = 0; time < count; time++) holds.answered(FLASH, agent); };
/** Tries the silent model whenever it may be tried, each try refused after `took`; the minutes of the tries and the last verdict. */
function triesOf(holds: ModelHolds, took: number, agentOf: (time: number) => number = () => 1) {
	const at: number[] = [];
	let goesOn = true;
	for (let now = 0, job = 100; goesOn && now <= 60 * MINUTE; now += 500) {
		const agent = agentOf(at.length);
		if (holds.keeps(FLASH, agent, now)) continue;
		at.push(now / MINUTE);
		holds.started(FLASH, by(++job, agent));
		now += took;
		goesOn = holds.refused(FLASH, by(job, agent), DOWN, now).goesOn;
		holds.ended(FLASH, job);
	}
	return { at, goesOn };
}

test("refusals show how many agents a model takes at once, and replies raise that number one by one", () => {
	const holds = working(12);
	assert.equal(holds.keeps(FLASH, undefined, 0), undefined, "no limit before a refusal");
	for (let id = 12; id > 4; id--) assert.deepEqual(holds.refused(FLASH, by(id), LIMIT, 0), { goesOn: true });
	for (const now of [0, FIRST, 60 * MINUTE]) assert.deepEqual(holds.keeps(FLASH, 9, now), { wait: true }, "4 are at work, and it takes 4");
	assert.deepEqual(holds.keeps(FLASH, undefined, 0), { wait: true }, "an agent that never asked would be refused too");
	assert.equal(holds.keeps("opencode-go/glm-5", undefined, 0), undefined);
	replies(holds, 4 * REPLIES_PER_RAISE - 1);
	assert.deepEqual(holds.keeps(FLASH, 9, FIRST), { wait: true });
	assert.deepEqual(holds.answered(FLASH, 1), { freed: false, more: true });
	assert.equal(holds.keeps(FLASH, 9, FIRST), undefined, "one more");
	holds.started(FLASH, by(20, 9));
	assert.deepEqual(holds.keeps(FLASH, 10, FIRST), { wait: true }, "and only one");
	holds.ended(FLASH, 1);
	assert.equal(holds.keeps(FLASH, 10, FIRST), undefined, "one that ends makes room");
});

test("a refused agent waits longer each time while others work, and only a moment once nobody does", () => {
	const holds = working(2);
	for (const [index, wait] of [...WAITS_MS, WAITS_MS.at(-1) ?? 0].entries()) {
		const now = index * 100 * MINUTE;
		replies(holds, 3 * REPLIES_PER_RAISE);
		if (index > 0) holds.started(FLASH, by(2));
		assert.equal(holds.refused(FLASH, by(2), LIMIT, now).goesOn, true, "a limit is no fault of the agent");
		replies(holds, 3 * REPLIES_PER_RAISE);
		assert.deepEqual(holds.keeps(FLASH, 2, now + wait - 1), { wait: true }, `${wait}`);
		assert.equal(holds.keeps(FLASH, 2, now + wait), undefined, `${wait}`);
	}
	holds.ended(FLASH, 1);
	const last = WAITS_MS.length * 100 * MINUTE;
	assert.deepEqual(holds.keeps(FLASH, 2, last + FIRST - 1), { wait: true });
	assert.equal(holds.keeps(FLASH, 2, last + FIRST), undefined);
});

test("an agent that a server error meets each time fails at the third, when others got replies and nobody else was refused", () => {
	const fails = (refusal: typeof LIMIT | typeof DOWN, between: (holds: ModelHolds, time: number) => void) => {
		const holds = working(3);
		return [1, 2, 3].map((time) => {
			holds.started(FLASH, by(10 * time, 2));
			const { goesOn } = holds.refused(FLASH, by(10 * time, 2), refusal, time * 10 * MINUTE);
			between(holds, time);
			return goesOn;
		});
	};
	assert.deepEqual(fails(DOWN, (holds) => { holds.answered(FLASH, 1); }), [true, true, false]);
	assert.deepEqual(fails(DOWN, () => undefined), [true, true, true], "nobody got a reply");
	assert.deepEqual(fails(DOWN, (holds, time) => { holds.answered(FLASH, 1); holds.started(FLASH, by(50 + time)); holds.refused(FLASH, by(50 + time), DOWN, 0); }), [true, true, true], "others are refused too");
	assert.deepEqual(fails(LIMIT, (holds) => { holds.answered(FLASH, 1); }), [true, true, true], "a limit that is just too small");
});

test("once nobody gets through, one agent at a time tries, and a reply lets the others start step by step", () => {
	const holds = working(4);
	for (let id = 1; id <= 3; id++) assert.equal(holds.refused(FLASH, by(id), LIMIT, 0).turned, undefined);
	assert.deepEqual(holds.refused(FLASH, by(4), LIMIT, 0), { goesOn: true, last: true, turned: "held" });
	assert.deepEqual(holds.keeps(FLASH, undefined, FIRST - 1), { wait: true });
	assert.equal(holds.keeps(FLASH, 1, FIRST), undefined, "time for a try");
	holds.started(FLASH, by(9, 1));
	assert.deepEqual(holds.keeps(FLASH, 2, 60 * MINUTE), { wait: true }, "one at a time");
	assert.equal(holds.refusing()[0]?.state, "trying");
	assert.deepEqual(holds.answered(FLASH, 1), { freed: true, more: true });
	assert.deepEqual(holds.refusing(), []);
	for (const job of [10, 11, 12]) {
		assert.equal(holds.keeps(FLASH, 2, 0), undefined);
		holds.started(FLASH, by(job));
		assert.deepEqual(holds.keeps(FLASH, 2, 0), { wait: true });
		assert.deepEqual(holds.answered(FLASH, 1), { freed: false, more: true }, "each reply lets one more start, as nothing was refused since");
	}
	holds.refused(FLASH, by(12), LIMIT, 0);
	holds.answered(FLASH, 1);
	assert.deepEqual(holds.keeps(FLASH, 2, 0), { wait: true }, "a refusal shows the limit again: slowly from here");
});

test("a silent model is given up after about ten minutes, also when each try takes minutes itself", () => {
	for (const [took, at] of [[0, [0.25, 1.25, 3.25, 6.25, 10.25]], [3 * MINUTE, [0.25, 4.25, 9.25]], [8.5 * MINUTE, [0.25, 9.75]]] as const) {
		const holds = working(2);
		for (const id of [1, 2]) holds.refused(FLASH, by(id), DOWN, 0);
		const tries = triesOf(holds, took);
		assert.deepEqual(tries.at.map((minute) => Math.round(minute * 4) / 4), at, `${took}`);
		assert.deepEqual(holds.keeps(FLASH, 2, 0), { refuse: `${FLASH} kept turning agents away: 503` });
		assert.equal(holds.refusing()[0]?.state, "out");
	}
	assert.ok(GIVE_UP_MS === 10 * MINUTE);
});

test("one agent alone does not give its model up: it fails, and the next one tries at once", () => {
	const alone = () => {
		const holds = working(1);
		holds.refused(FLASH, by(1), DOWN, 0);
		assert.deepEqual(triesOf(holds, 0).at, [0.25, 1.25, 3.25, 6.25, 10.25]);
		assert.equal(holds.keeps(FLASH, 2, 10.25 * MINUTE), undefined);
		holds.started(FLASH, by(200, 2));
		return holds;
	};
	assert.deepEqual(alone().refused(FLASH, by(200, 2), DOWN, 11 * MINUTE), { goesOn: false, turned: "out" });
	const works = alone();
	assert.equal(works.answered(FLASH, 2).freed, true);
	assert.equal(works.keeps(FLASH, 3, 11 * MINUTE), undefined);
});

test("a reset time that is named is waited for, and the ten minutes count from it", () => {
	const holds = working(2);
	for (const id of [1, 2]) holds.refused(FLASH, by(id), { ...LIMIT, resetAt: 25 * MINUTE }, 0);
	assert.deepEqual(holds.keeps(FLASH, 1, 25 * MINUTE - 1), { wait: true });
	assert.deepEqual(triesOf(holds, 0).at, [25, 26, 28, 31, 35]);
	const partly = working(2);
	partly.refused(FLASH, by(2), { ...LIMIT, resetAt: 20 * MINUTE }, 0);
	replies(partly, 50);
	assert.deepEqual(partly.keeps(FLASH, 2, 20 * MINUTE - 1), { wait: true }, "replies to others do not move it");
	assert.equal(partly.keeps(FLASH, 2, 20 * MINUTE), undefined);
});

test("no try can come after the run's end: an agent fails at once, and two of them give the model up", () => {
	const late = { ...LIMIT, resetAt: 72 * 60 * MINUTE };
	const holds = working(3, 40 * MINUTE);
	assert.deepEqual(holds.refused(FLASH, by(1), late, 0), { goesOn: false });
	holds.answered(FLASH, 2);
	assert.deepEqual(holds.refused(FLASH, by(2), late, 0), { goesOn: false });
	assert.deepEqual(holds.refused(FLASH, by(3), late, 0), { goesOn: false, turned: "out" });
	const one = working(1, 40 * MINUTE);
	assert.deepEqual(one.refused(FLASH, by(1), late, 0), { goesOn: false });
	assert.equal(one.keeps(FLASH, 2, 0), undefined, "one agent's word is not enough for the others");
});

test("a try that ends for its own reason lets the next one go, and an agent that left waits for nothing", () => {
	const holds = working(1);
	holds.refused(FLASH, by(1), LIMIT, 0);
	holds.started(FLASH, by(41));
	holds.ended(FLASH, 5);
	assert.deepEqual(holds.keeps(FLASH, 1, MINUTE), { wait: true });
	holds.ended(FLASH, 41);
	assert.equal(holds.keeps(FLASH, 1, MINUTE), undefined);
	const limited = working(2);
	limited.refused(FLASH, by(2), LIMIT, 0);
	assert.deepEqual(limited.refusing(), [{ model: FLASH, why: "usage limit", state: "limited", room: 1 }]);
	limited.left(FLASH, 2);
	assert.deepEqual(limited.refusing(), []);
});

test("the view shows when an agent that waits alone asks again", () => {
	const holds = working(2);
	holds.refused(FLASH, by(2), LIMIT, 5_000);
	holds.ended(FLASH, 1);
	assert.deepEqual(holds.refusing(), [{ model: FLASH, why: "usage limit", state: "held", nextTry: 5_000 + FIRST }]);
});
