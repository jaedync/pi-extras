import { test } from "node:test";
import assert from "node:assert/strict";
import { ALONE_MS, EARLY_MS, GIVE_UP_MS, ModelHolds, LIMIT_GIVE_UP_MS, RAISE_MS, REPLIES_PER_RAISE, WAITS_MS } from "../lib/swarm/model-holds.ts";

const FLASH = "opencode-go/deepseek-v4.1-flash";
const MINUTE = 60_000, HOUR = 60 * MINUTE;
const FIRST = WAITS_MS[0] ?? 0;
const NEVER = Number.POSITIVE_INFINITY;
const LIMIT = { why: "usage limit", kind: "rate-limit" } as const;
const DOWN = { why: "503", kind: "overloaded" } as const;
const PLAN = { why: "usage limit reached", kind: "quota" } as const;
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
function triesOf(holds: ModelHolds, took: number, agentOf: (time: number) => number = () => 1, refusal: { why: string; kind: "overloaded" | "quota" } = DOWN) {
	const at: number[] = [];
	let goesOn = true;
	for (let now = 0, job = 100; goesOn && now <= 12 * 24 * HOUR; now += 500) {
		const agent = agentOf(at.length);
		if (holds.keeps(FLASH, agent, now)) continue;
		at.push(now / MINUTE);
		holds.started(FLASH, by(++job, agent), now);
		now += took;
		goesOn = holds.refused(FLASH, by(job, agent), refusal, now).goesOn;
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

test("a refused agent waits longer each time while others get replies, up to a quarter of an hour, and is not given up for a limit", () => {
	const holds = working(2);
	let now = 0;
	for (const wait of [...WAITS_MS, ...WAITS_MS.map(() => 15 * MINUTE)]) {
		assert.equal(holds.refused(FLASH, by(2), LIMIT, now).goesOn, true, "a limit is no fault of the agent");
		replies(holds, 3 * REPLIES_PER_RAISE, now + RAISE_MS);
		assert.deepEqual(holds.keeps(FLASH, 2, now + wait - 1), { wait: true }, `${wait}`);
		assert.equal(holds.keeps(FLASH, 2, now + wait), undefined, `${wait}`);
		now += wait;
		holds.started(FLASH, by(2), now);
	}
});

test("a used-up plan that names no reset is waited for longer than a weekly window, with a try an hour after the first six", () => {
	const holds = working(2);
	for (const id of [1, 2]) holds.refused(FLASH, by(id), PLAN, 0);
	const { at, goesOn } = triesOf(holds, 0, () => 1, PLAN);
	assert.equal(goesOn, false);
	const last = (at.at(-1) ?? 0) * MINUTE;
	assert.ok(LIMIT_GIVE_UP_MS > 7 * 24 * HOUR && last >= LIMIT_GIVE_UP_MS && last <= LIMIT_GIVE_UP_MS + HOUR, `${last / HOUR}`);
	assert.ok(at.length < 230, `${at.length} tries`);
	const alone = working(2);
	alone.refused(FLASH, by(2), PLAN, 0);
	alone.answered(FLASH, 1, MINUTE);
	alone.ended(FLASH, 1);
	const own = triesOf(alone, 0, () => 2, PLAN);
	assert.ok(!own.goesOn && (own.at.at(-1) ?? 0) * MINUTE >= LIMIT_GIVE_UP_MS, "one agent alone waits as long: the others' last replies may have used the plan up");
	assert.equal(alone.patience(FLASH), LIMIT_GIVE_UP_MS);
});

test("one server error in the middle of a used-up plan does not end the long wait for it", () => {
	const holds = working(2);
	for (const id of [1, 2]) holds.refused(FLASH, by(id), PLAN, 0);
	holds.started(FLASH, by(3, 1), 0);
	assert.equal(holds.refused(FLASH, by(3, 1), DOWN, 48 * HOUR).goesOn, true);
	holds.started(FLASH, by(4, 1), 0);
	assert.equal(holds.refused(FLASH, by(4, 1), DOWN, 49 * HOUR).goesOn, true);
	assert.equal(holds.patience(FLASH), LIMIT_GIVE_UP_MS);
	holds.started(FLASH, by(5, 1), 0);
	holds.answered(FLASH, 1, 50 * HOUR);
	assert.equal(holds.patience(FLASH), undefined);
	for (const [job, agent] of [[5, 1], [6, 2]] as const) holds.refused(FLASH, by(job, agent), DOWN, 51 * HOUR);
	assert.equal(holds.patience(FLASH), GIVE_UP_MS, "a new silence counts for itself");
});

test("a provider that names a moment to wait each time is given up as one that names none", () => {
	for (const [refusal, patience] of [[DOWN, GIVE_UP_MS], [LIMIT, LIMIT_GIVE_UP_MS]] as const) {
		const holds = working(2);
		let now = 0, goesOn = true, tries = 0;
		for (const id of [1, 2]) holds.refused(FLASH, by(id), { ...refusal, resetAt: MINUTE }, 0);
		for (let job = 10; goesOn && now < 20 * 24 * HOUR; now += 1_000) {
			if (holds.keeps(FLASH, 1, now)) continue;
			tries++;
			holds.started(FLASH, by(++job, 1), 0, now);
			goesOn = holds.refused(FLASH, by(job, 1), { ...refusal, resetAt: now + MINUTE }, now).goesOn;
			holds.ended(FLASH, job);
		}
		assert.ok(!goesOn && now >= patience && now < patience + 2 * HOUR, `${refusal.why}: ${now / HOUR} h`);
		assert.ok(tries < 240, `${tries} tries`);
	}
});

test("time in which nobody could try, as while the machine slept or no slot was free, does not count toward giving up", () => {
	const holds = working(2);
	for (const id of [1, 2]) holds.refused(FLASH, by(id), DOWN, 0);
	holds.started(FLASH, by(3, 1), 0, MINUTE);
	holds.refused(FLASH, by(3, 1), DOWN, MINUTE);
	const woke = 10 * HOUR;
	holds.started(FLASH, by(4, 1), 0, woke);
	assert.equal(holds.refused(FLASH, by(4, 1), DOWN, woke).goesOn, true);
	let now = woke, goesOn = true;
	for (let job = 10; goesOn && now < 48 * HOUR; now += 1_000) {
		if (holds.keeps(FLASH, 1, now)) continue;
		holds.started(FLASH, by(++job, 1), 0, now);
		goesOn = holds.refused(FLASH, by(job, 1), DOWN, now).goesOn;
		holds.ended(FLASH, job);
	}
	assert.ok(now >= woke + GIVE_UP_MS - 5 * MINUTE && now < woke + GIVE_UP_MS + 16 * MINUTE, `${(now - woke) / HOUR} h of tries`);
});

test("a reset that is far away is asked about once an hour before, in case the plan is free earlier; the last wait ends at the reset", () => {
	const holds = working(2), reset = 5 * HOUR;
	for (const id of [1, 2]) holds.refused(FLASH, by(id), { ...PLAN, resetAt: reset }, 0);
	const at: number[] = [];
	for (let now = 0, job = 100; now <= reset; now += 500) {
		if (holds.keeps(FLASH, 1, now)) continue;
		at.push(now / MINUTE);
		holds.started(FLASH, by(++job, 1), now);
		assert.equal(holds.refused(FLASH, by(job, 1), { ...PLAN, resetAt: reset }, now).goesOn, true);
		holds.ended(FLASH, job);
	}
	assert.equal(EARLY_MS, HOUR);
	assert.deepEqual(at, [60, 120, 180, 240, 300]);
	const early = working(2);
	for (const id of [1, 2]) early.refused(FLASH, by(id), { ...PLAN, resetAt: reset }, 0);
	early.started(FLASH, by(3, 1), HOUR);
	assert.equal(early.answered(FLASH, 1, HOUR).freed, true, "a reset that came early lets them all go on");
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
	assert.deepEqual(triesOf(tries, 0).at.slice(0, 9), [0.25, 1.25, 3.25, 6.25, 10.25, 20.25, 35.25, 50.25, 65.25], "the waits grow to a quarter of an hour");
	assert.equal(triesOf(tries, 0).goesOn, true, "it is not given up while an agent is at work");
});

test("a refusal of another agent does not end the try under way, so a model that is down is given up though each request takes an hour to fail", () => {
	const holds = working(3);
	holds.refused(FLASH, by(3), DOWN, 0);
	holds.started(FLASH, by(13, 3), 0);
	holds.refused(FLASH, by(2), DOWN, MINUTE);
	assert.deepEqual(holds.keeps(FLASH, 2, 60 * MINUTE), { wait: true }, "one at a time, however long it takes");
	holds.refused(FLASH, by(13, 3), DOWN, HOUR);
	holds.refused(FLASH, by(1), DOWN, HOUR);
	const tries = triesOf(holds, HOUR);
	assert.deepEqual([tries.at.length, tries.goesOn], [5, false], "the first refused try six hours after the first refusal");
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
	const later = 12 * HOUR;
	const waited = working(1);
	waited.refused(FLASH, by(1), DOWN, 0);
	triesOf(waited, 0);
	waited.started(FLASH, by(202, 2), 6 * HOUR);
	assert.deepEqual(waited.refused(FLASH, by(202, 2), DOWN, later), { goesOn: false, turned: "out" }, "but an agent stood in line all the time, with no slot free");
	holds.started(FLASH, by(202, 2), later);
	assert.deepEqual(holds.refused(FLASH, by(202, 2), DOWN, later), { goesOn: true, last: true, turned: "held" });
	assert.deepEqual(holds.keeps(FLASH, 3, later + FIRST - 1), { wait: true });
	holds.started(FLASH, by(203, 3), later + FIRST);
	assert.deepEqual(holds.refused(FLASH, by(203, 3), DOWN, later + FIRST), { goesOn: true, last: true }, "the hours start again");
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
	assert.equal(one.keeps(FLASH, 3, later + 7 * HOUR), undefined, "the agent that failed long ago is no second one against the model");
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

test("a silent model is asked at least every quarter of an hour, and given up only after six hours, also when each try takes long itself", () => {
	for (const took of [0, 3 * MINUTE, 50 * MINUTE]) {
		const holds = working(2);
		for (const id of [1, 2]) holds.refused(FLASH, by(id), DOWN, 0);
		const { at, goesOn } = triesOf(holds, took);
		assert.equal(goesOn, false);
		assert.deepEqual(at.slice(0, 2).map((minute) => Math.round(minute * 4) / 4), [0.25, 1.25 + took / MINUTE], `${took}`);
		const gaps = at.slice(1).map((minute, index) => minute - (at[index] ?? 0) - took / MINUTE);
		assert.ok(Math.max(...gaps) <= 15.1, `${gaps}`);
		const last = (at.at(-1) ?? 0) * MINUTE + took;
		assert.ok(last >= GIVE_UP_MS && last < GIVE_UP_MS + 15 * MINUTE + took + 1_000, `${last / MINUTE}`);
		assert.deepEqual(holds.keeps(FLASH, 2, 0), { refuse: `${FLASH} kept turning agents away: 503` });
		assert.equal(holds.refusing()[0]?.state, "out");
	}
	assert.ok(GIVE_UP_MS > 5 * HOUR, "longer than a 5-hour window, whose end a provider may not name");
});

test("one agent alone does not give its model up: it fails, and the next one tries at once", () => {
	const alone = () => {
		const holds = working(1);
		holds.refused(FLASH, by(1), DOWN, 0);
		const { at } = triesOf(holds, 0);
		const end = (at.at(-1) ?? 0) * MINUTE;
		assert.ok(end >= GIVE_UP_MS, "nobody else got a reply meanwhile, so it waits as long as any");
		assert.equal(holds.keeps(FLASH, 2, end), undefined);
		holds.started(FLASH, by(200, 2), end);
		return { holds, end };
	};
	const down = alone();
	assert.deepEqual(down.holds.refused(FLASH, by(200, 2), DOWN, down.end + 1), { goesOn: false, turned: "out" });
	const works = alone();
	assert.equal(works.holds.answered(FLASH, 2, 0).freed, true);
	assert.equal(works.holds.keeps(FLASH, 3, works.end + 1), undefined);
});

test("the last agent of a model that answered others since its first refusal fails after an hour, and not the model", () => {
	const last = (others: "answered" | "refused") => {
		const holds = working(2);
		holds.refused(FLASH, by(2), LIMIT, 0);
		if (others === "answered") holds.answered(FLASH, 1, MINUTE);
		holds.ended(FLASH, 1);
		if (others === "refused") holds.refused(FLASH, by(3), LIMIT, MINUTE);
		return triesOf(holds, 0, () => 2);
	};
	const own = last("answered");
	assert.equal(own.goesOn, false);
	assert.ok((own.at.at(-1) ?? 0) * MINUTE >= ALONE_MS && (own.at.at(-1) ?? 0) * MINUTE < ALONE_MS + 16 * MINUTE, `${own.at}`);
	assert.ok((last("refused").at.at(-1) ?? 0) * MINUTE >= GIVE_UP_MS, "others are refused too, so the model is down");
});

test("a reset time that is named is waited for, however far away, and the wait after it counts from it", () => {
	const holds = working(2), reset = 25 * MINUTE;
	for (const id of [1, 2]) holds.refused(FLASH, by(id), { ...LIMIT, resetAt: reset }, 0);
	assert.deepEqual(holds.keeps(FLASH, 1, reset - 1), { wait: true });
	assert.equal(holds.keeps(FLASH, 1, reset), undefined);
	const { at } = triesOf(holds, 0);
	assert.deepEqual(at.slice(0, 6), [25, 26, 28, 31, 35, 45]);
	assert.ok((at.at(-1) ?? 0) * MINUTE >= reset + LIMIT_GIVE_UP_MS);
	const far = working(2), week = 7 * 24 * HOUR;
	for (const id of [1, 2]) far.refused(FLASH, by(id), { ...LIMIT, resetAt: week }, 0);
	assert.ok(triesOf(far, 0).at.some((minute) => minute * MINUTE >= week), "the tries before the reset give nothing up");
	const partly = working(2);
	partly.refused(FLASH, by(2), { ...LIMIT, resetAt: 20 * MINUTE }, 0);
	replies(partly, 50, MINUTE);
	assert.deepEqual(partly.keeps(FLASH, 2, 20 * MINUTE - 1), { wait: true }, "replies to others do not move it");
	assert.equal(partly.keeps(FLASH, 2, 20 * MINUTE), undefined);
});

test("a model that names a later reset at each one is still waited for, and it has a patience meanwhile", () => {
	const holds = working(1);
	assert.equal(holds.patience(FLASH), undefined);
	let at = 0;
	holds.refused(FLASH, by(1), { ...LIMIT, resetAt: 5 * HOUR }, 0);
	for (let window = 1; window <= 30; window++) {
		at = window * 5 * HOUR;
		assert.equal(holds.keeps(FLASH, 1, at), undefined);
		holds.started(FLASH, by(window + 1, 1), at);
		assert.equal(holds.refused(FLASH, by(window + 1, 1), { ...LIMIT, resetAt: at + 5 * HOUR }, at).goesOn, true, `window ${window}`);
		assert.equal(holds.patience(FLASH), LIMIT_GIVE_UP_MS);
	}
	holds.started(FLASH, by(50, 1), at + 5 * HOUR);
	holds.answered(FLASH, 1, at + 5 * HOUR);
	assert.equal(holds.patience(FLASH), undefined);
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
	assert.ok(!goesOn && (at.at(-1) ?? 0) < 40 && (at.at(-1) ?? 0) > 15, `it tries until its next try would come after the end: ${at}`);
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
