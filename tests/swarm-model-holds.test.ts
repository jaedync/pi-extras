import { test } from "node:test";
import assert from "node:assert/strict";
import { GIVE_UP_MS, ModelHolds, RAISE_MS, REPLIES_PER_RAISE, WAITS_MS } from "../lib/swarm/model-holds.ts";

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
	for (let id = 1; id <= count; id++) holds.started(FLASH, by(id), 0);
	return holds;
};
const replies = (holds: ModelHolds, count: number, now = 0) => { for (let time = 0; time < count; time++) holds.answered(FLASH, 1, now); };
/** Tries the silent model whenever it may be tried, each try refused after `took`; the minutes of the tries and the last verdict. */
function triesOf(holds: ModelHolds, took: number, agentOf: (time: number) => number = () => 1) {
	const at: number[] = [];
	let goesOn = true;
	for (let now = 0, job = 100; goesOn && now <= 60 * MINUTE; now += 500) {
		const agent = agentOf(at.length);
		if (holds.keeps(FLASH, agent, now)) continue;
		at.push(now / MINUTE);
		holds.started(FLASH, by(++job, agent), now);
		now += took;
		goesOn = holds.refused(FLASH, by(job, agent), DOWN, now).goesOn;
		holds.ended(FLASH, job);
	}
	return { at, goesOn };
}

test("refusals show how many agents a model takes at once, and replies raise that number", () => {
	const holds = working(12);
	assert.equal(holds.keeps(FLASH, undefined, 0), undefined, "no limit before a refusal");
	for (let id = 12; id > 4; id--) assert.deepEqual(holds.refused(FLASH, by(id), LIMIT, 0), { goesOn: true });
	holds.answered(FLASH, 1, 0);
	for (const now of [0, FIRST, 60 * MINUTE]) assert.deepEqual(holds.keeps(FLASH, 9, now), { wait: true }, "4 are at work, and it takes 4");
	assert.deepEqual(holds.keeps(FLASH, undefined, 0), { wait: true }, "an agent that never asked would be refused too");
	assert.equal(holds.keeps("opencode-go/glm-5", undefined, 0), undefined);
	replies(holds, 4 * REPLIES_PER_RAISE - 2, RAISE_MS);
	assert.deepEqual(holds.answered(FLASH, 1, RAISE_MS - 1), { freed: false, more: false }, "enough replies, but too soon for a limit that counts by the minute");
	assert.deepEqual(holds.keeps(FLASH, 9, FIRST), { wait: true });
	assert.deepEqual(holds.answered(FLASH, 1, RAISE_MS), { freed: false, more: true });
	assert.equal(holds.keeps(FLASH, 9, FIRST), undefined, "one more");
	holds.started(FLASH, by(20, 9), 0);
	assert.deepEqual(holds.keeps(FLASH, 10, FIRST), { wait: true }, "and only one");
	holds.ended(FLASH, 1);
	assert.equal(holds.keeps(FLASH, 10, FIRST), undefined, "one that ends makes room");
});

test("a refused agent waits longer each time while others get replies, and after ten minutes the trouble is its own", () => {
	const holds = working(2);
	let now = 0;
	for (const wait of WAITS_MS) {
		assert.equal(holds.refused(FLASH, by(2), LIMIT, now).goesOn, true, "a limit is no fault of the agent");
		replies(holds, 3 * REPLIES_PER_RAISE, now + RAISE_MS);
		assert.deepEqual(holds.keeps(FLASH, 2, now + wait - 1), { wait: true }, `${wait}`);
		assert.equal(holds.keeps(FLASH, 2, now + wait), undefined, `${wait}`);
		now += wait;
		holds.started(FLASH, by(2), now);
	}
	assert.deepEqual(holds.refused(FLASH, by(2), LIMIT, now), { goesOn: false }, "refused for ten minutes while another one got replies");
	replies(holds, 1);
	assert.deepEqual(holds.refusing(), [{ model: FLASH, why: "usage limit", state: "limited", room: 1 }], "the model goes on");
});

test("a refused agent waits only a moment once nobody else is at work, and its own reply ends its waits", () => {
	const holds = working(2);
	for (const now of [0, MINUTE, 2 * MINUTE]) { holds.started(FLASH, by(2), now); holds.refused(FLASH, by(2), LIMIT, now); replies(holds, 3); }
	assert.deepEqual(holds.keeps(FLASH, 2, 2 * MINUTE + FIRST), { wait: true }, "its third wait is longer");
	holds.ended(FLASH, 1);
	assert.deepEqual(holds.keeps(FLASH, 2, 2 * MINUTE + FIRST - 1), { wait: true });
	assert.equal(holds.keeps(FLASH, 2, 2 * MINUTE + FIRST), undefined);
	holds.started(FLASH, by(2), 3 * MINUTE);
	holds.answered(FLASH, 2, 0);
	holds.ended(FLASH, 2);
	assert.equal(holds.keeps(FLASH, 2, 3 * MINUTE), undefined);
});

test("while an agent at work gets no reply, as in a long command, one refused agent at a time tries, and its reply lets the others start", () => {
	const holds = working(4);
	for (const id of [2, 3, 4]) assert.deepEqual(holds.refused(FLASH, by(id), LIMIT, 1_000 * id), { goesOn: true });
	assert.deepEqual(holds.keeps(FLASH, 2, FIRST + 3_999), { wait: true }, "15 seconds after the last refusal");
	assert.equal(holds.keeps(FLASH, 2, FIRST + 4_000), undefined, "though agent 1 is still at work");
	holds.started(FLASH, by(12, 2), 20_000);
	assert.deepEqual(holds.keeps(FLASH, 3, 60 * MINUTE), { wait: true }, "one at a time");
	assert.deepEqual(holds.refusing().map(({ state, room }) => [state, room]), [["limited", 1]], "one is at work");
	assert.deepEqual(holds.refused(FLASH, by(12, 2), LIMIT, 20_000), { goesOn: true, last: true }, "another one tries next");
	assert.deepEqual(holds.keeps(FLASH, 3, 20_000 + MINUTE - 1), { wait: true });
	holds.started(FLASH, by(13, 3), 20_000 + MINUTE);
	assert.deepEqual(holds.answered(FLASH, 3, 0), { freed: false, more: true });
	for (const job of [20, 21]) {
		assert.equal(holds.keeps(FLASH, undefined, 20_000 + MINUTE), undefined, "each reply lets one more start");
		holds.started(FLASH, by(job), 20_000 + MINUTE);
		assert.deepEqual(holds.keeps(FLASH, undefined, 20_000 + MINUTE), { wait: true });
		holds.answered(FLASH, 3, 0);
	}
	const busy = working(2);
	busy.refused(FLASH, by(2), LIMIT, 0);
	assert.deepEqual(busy.answered(FLASH, 1, 0), { freed: false, more: true });
	assert.deepEqual(busy.keeps(FLASH, 3, 60 * MINUTE), { wait: true }, "a reply of the one at work shows no more room");
	const both = working(2);
	both.refused(FLASH, by(2), LIMIT, 0);
	both.started(FLASH, by(12, 2), FIRST);
	both.answered(FLASH, 1, FIRST);
	both.ended(FLASH, 12);
	assert.deepEqual(both.keeps(FLASH, 3, 60 * MINUTE), { wait: true }, "nor does it while another one tries");
	const later = working(2);
	later.refused(FLASH, by(2), LIMIT, 0);
	for (const [job, at] of [[12, FIRST], [13, FIRST + MINUTE]] as const) { later.started(FLASH, by(job, 2), at); later.refused(FLASH, by(job, 2), LIMIT, at); }
	later.refused(FLASH, by(1), LIMIT, FIRST + MINUTE + 1_000);
	assert.deepEqual(later.keeps(FLASH, 2, 3 * MINUTE + FIRST - 1), { wait: true }, "a refusal that was no try does not bring the next one forward");
	assert.equal(later.keeps(FLASH, 2, 3 * MINUTE + FIRST), undefined);
	const tries = working(2);
	tries.refused(FLASH, by(2), LIMIT, 0);
	assert.deepEqual(triesOf(tries, 0).at.slice(0, 7), [0.25, 1.25, 3.25, 6.25, 10.25, 14.25, 18.25], "it is not given up while an agent is at work");
});

test("a refusal of another agent does not end the try under way, so a model that is down is given up though each request takes minutes to fail", () => {
	const holds = working(3);
	holds.refused(FLASH, by(3), DOWN, 0);
	holds.started(FLASH, by(13, 3), 0);
	holds.refused(FLASH, by(2), DOWN, MINUTE);
	assert.deepEqual(holds.keeps(FLASH, 2, 60 * MINUTE), { wait: true }, "one at a time, however long it takes");
	holds.refused(FLASH, by(13, 3), DOWN, 8 * MINUTE);
	holds.refused(FLASH, by(1), DOWN, 8 * MINUTE);
	const tries = triesOf(holds, 8 * MINUTE);
	assert.deepEqual([tries.at.length, tries.goesOn], [1, false], "the second refused try, more than ten minutes after the first refusal");
	assert.equal(holds.refusing()[0]?.state, "out");
});

test("a reset after the run's end, which ends one agent, does not keep the others from a try", () => {
	const holds = working(2, 60 * MINUTE);
	assert.deepEqual(holds.refused(FLASH, by(2), { ...LIMIT, resetAt: 72 * 60 * MINUTE }, 0), { goesOn: false });
	holds.ended(FLASH, 1);
	assert.deepEqual(holds.keeps(FLASH, 3, FIRST - 1), { wait: true });
	assert.equal(holds.keeps(FLASH, 3, FIRST), undefined);
});

test("the view names the next try once a try was refused, also while an agent is still at work", () => {
	const holds = working(2);
	holds.refused(FLASH, by(2), DOWN, 0);
	holds.started(FLASH, by(12, 2), 0);
	holds.refused(FLASH, by(12, 2), DOWN, FIRST);
	assert.deepEqual(holds.refusing(), [{ model: FLASH, why: "503", state: "held", nextTry: FIRST + MINUTE }]);
	holds.started(FLASH, by(13, 2), 0);
	assert.equal(holds.refusing()[0]?.state, "trying");
});

test("one refusal by chance is soon made good: with no refusal after it, raises need fewer replies and grow", () => {
	const holds = working(2);
	holds.refused(FLASH, by(2), LIMIT, 0);
	const raised: Array<readonly [live: number, replies: number]> = [];
	let live = 1, count = 0;
	while (live < 12) {
		count++;
		if (!holds.answered(FLASH, 1, 60 * MINUTE * (raised.length + 1)).more || count === 1) continue;
		while (live < 12 && !holds.keeps(FLASH, undefined, 0)) holds.started(FLASH, by(100 + ++live), 0);
		raised.push([live, count]);
		count = 0;
	}
	assert.deepEqual(raised, [[2, 5], [3, 2 * 2], [5, 3], [9, 5], [12, 9]]);
	holds.refused(FLASH, by(112), LIMIT, 0);
	replies(holds, 11 * REPLIES_PER_RAISE - 1, RAISE_MS);
	assert.deepEqual(holds.keeps(FLASH, undefined, 0), { wait: true }, "a refusal starts that again");
	assert.equal(holds.answered(FLASH, 1, RAISE_MS).more, true);
});

test("a silence that no agent waited in says nothing about a much later refusal", () => {
	const holds = working(1);
	holds.refused(FLASH, by(1), DOWN, 0);
	assert.equal(triesOf(holds, 0).goesOn, false, "agent 1 failed alone");
	const later = 35 * MINUTE;
	const waited = working(1);
	waited.refused(FLASH, by(1), DOWN, 0);
	triesOf(waited, 0);
	waited.started(FLASH, by(202, 2), 11 * MINUTE);
	assert.deepEqual(waited.refused(FLASH, by(202, 2), DOWN, later), { goesOn: false, turned: "out" }, "but an agent stood in line all the time, with no slot free");
	holds.started(FLASH, by(202, 2), later);
	assert.deepEqual(holds.refused(FLASH, by(202, 2), DOWN, later), { goesOn: true, last: true, turned: "held" });
	assert.deepEqual(holds.keeps(FLASH, 3, later + FIRST - 1), { wait: true });
	holds.started(FLASH, by(203, 3), later + FIRST);
	assert.deepEqual(holds.refused(FLASH, by(203, 3), DOWN, later + FIRST), { goesOn: true, last: true }, "the ten minutes start again");
	const one = working(1);
	one.refused(FLASH, by(1), DOWN, 0);
	triesOf(one, 0);
	one.started(FLASH, by(300, 2), later);
	one.refused(FLASH, by(300, 2), DOWN, later);
	for (let job = 301, at = later, goesOn = true; goesOn; job++) {
		while (one.keeps(FLASH, 2, at)) at += FIRST;
		one.started(FLASH, by(job, 2), at);
		goesOn = one.refused(FLASH, by(job, 2), DOWN, at).goesOn;
	}
	assert.equal(one.keeps(FLASH, 3, later + 11 * MINUTE), undefined, "the agent that failed long ago is no second one against the model");
});

test("an agent that a server error meets each time fails at the third, when others got replies and nobody else was refused", () => {
	const fails = (refusal: typeof LIMIT | typeof DOWN, between: (holds: ModelHolds, time: number) => void) => {
		const holds = working(3);
		return [1, 2, 3].map((time) => {
			holds.started(FLASH, by(10 * time, 2), 0);
			const { goesOn } = holds.refused(FLASH, by(10 * time, 2), refusal, time * 10 * MINUTE);
			between(holds, time);
			return goesOn;
		});
	};
	assert.deepEqual(fails(DOWN, (holds) => { holds.answered(FLASH, 1, 0); }), [true, true, false]);
	assert.deepEqual(fails(DOWN, () => undefined), [true, true, true], "nobody got a reply");
	assert.deepEqual(fails(DOWN, (holds, time) => { holds.answered(FLASH, 1, 0); holds.started(FLASH, by(50 + time), 0); holds.refused(FLASH, by(50 + time), DOWN, 0); }), [true, true, true], "others are refused too");
	assert.deepEqual(fails(LIMIT, (holds) => { holds.answered(FLASH, 1, 0); }), [true, true, true], "a limit that is just too small");
});

test("once nobody gets through, one agent at a time tries, and a reply lets the others start step by step", () => {
	const holds = working(4);
	for (let id = 1; id <= 3; id++) assert.equal(holds.refused(FLASH, by(id), LIMIT, 0).turned, undefined);
	assert.deepEqual(holds.refused(FLASH, by(4), LIMIT, 0), { goesOn: true, last: true, turned: "held" });
	assert.deepEqual(holds.keeps(FLASH, undefined, FIRST - 1), { wait: true });
	assert.equal(holds.keeps(FLASH, 1, FIRST), undefined, "time for a try");
	holds.started(FLASH, by(9, 1), 0);
	assert.deepEqual(holds.keeps(FLASH, 2, 60 * MINUTE), { wait: true }, "one at a time");
	assert.equal(holds.refusing()[0]?.state, "trying");
	assert.deepEqual(holds.answered(FLASH, 1, 0), { freed: true, more: true });
	assert.deepEqual(holds.refusing(), []);
	for (const job of [10, 11, 12]) {
		assert.equal(holds.keeps(FLASH, 2, 0), undefined);
		holds.started(FLASH, by(job), 0);
		assert.deepEqual(holds.keeps(FLASH, 2, 0), { wait: true });
		assert.deepEqual(holds.answered(FLASH, 1, 0), { freed: false, more: true }, "each reply lets one more start, as nothing was refused since");
	}
	holds.refused(FLASH, by(12), LIMIT, 0);
	holds.answered(FLASH, 1, 0);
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
		holds.started(FLASH, by(200, 2), 10.25 * MINUTE);
		return holds;
	};
	assert.deepEqual(alone().refused(FLASH, by(200, 2), DOWN, 11 * MINUTE), { goesOn: false, turned: "out" });
	const works = alone();
	assert.equal(works.answered(FLASH, 2, 0).freed, true);
	assert.equal(works.keeps(FLASH, 3, 11 * MINUTE), undefined);
});

test("a reset time that is named is waited for, and the ten minutes count from it", () => {
	const holds = working(2);
	for (const id of [1, 2]) holds.refused(FLASH, by(id), { ...LIMIT, resetAt: 25 * MINUTE }, 0);
	assert.deepEqual(holds.keeps(FLASH, 1, 25 * MINUTE - 1), { wait: true });
	assert.deepEqual(triesOf(holds, 0).at, [25, 26, 28, 31, 35]);
	const partly = working(2);
	partly.refused(FLASH, by(2), { ...LIMIT, resetAt: 20 * MINUTE }, 0);
	replies(partly, 50, MINUTE);
	assert.deepEqual(partly.keeps(FLASH, 2, 20 * MINUTE - 1), { wait: true }, "replies to others do not move it");
	assert.equal(partly.keeps(FLASH, 2, 20 * MINUTE), undefined);
});

test("no try can come after the run's end: an agent fails at once, and two of them give the model up", () => {
	const late = { ...LIMIT, resetAt: 72 * 60 * MINUTE };
	const holds = working(3, 40 * MINUTE);
	assert.deepEqual(holds.refused(FLASH, by(1), late, 0), { goesOn: false });
	holds.answered(FLASH, 2, 0);
	assert.deepEqual(holds.refused(FLASH, by(2), late, 0), { goesOn: false });
	assert.deepEqual(holds.refused(FLASH, by(3), late, 0), { goesOn: false, turned: "out" });
	const one = working(1, 40 * MINUTE);
	assert.deepEqual(one.refused(FLASH, by(1), late, 0), { goesOn: false });
	assert.equal(one.keeps(FLASH, 2, 0), undefined, "one agent's word is not enough for the others");
	const { at, goesOn } = triesOf(one, 3 * MINUTE, () => 2);
	assert.deepEqual([at.length, goesOn], [3, false], "the ten minutes count from the refusal, not from a reset after the end");
});

test("a try that ends for its own reason lets the next one go, and an agent that left waits for nothing", () => {
	const holds = working(1);
	holds.refused(FLASH, by(1), LIMIT, 0);
	holds.started(FLASH, by(41), 0);
	holds.ended(FLASH, 5);
	assert.deepEqual(holds.keeps(FLASH, 1, MINUTE), { wait: true });
	holds.ended(FLASH, 41);
	assert.equal(holds.keeps(FLASH, 1, MINUTE), undefined);
	const limited = working(2);
	limited.refused(FLASH, by(2), LIMIT, 0);
	assert.deepEqual(limited.refusing(), [{ model: FLASH, why: "usage limit", state: "limited", room: 1 }]);
	limited.left(FLASH, 2);
	limited.ended(FLASH, 1);
	assert.deepEqual(limited.refusing(), []);
});

test("the view shows when an agent that waits alone asks again", () => {
	const holds = working(2);
	holds.refused(FLASH, by(2), LIMIT, 5_000);
	holds.ended(FLASH, 1);
	assert.deepEqual(holds.refusing(), [{ model: FLASH, why: "usage limit", state: "held", nextTry: 5_000 + FIRST }]);
});
