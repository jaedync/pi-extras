import { test } from "node:test";
import assert from "node:assert/strict";
import { HOLD_MS, ProviderHolds, REFUSALS, TRY_MS } from "../lib/swarm/provider-holds.ts";

const GO = "opencode-go";
const held = (deadline = Number.POSITIVE_INFINITY, resetAt?: number) => {
	const holds = new ProviderHolds(deadline);
	for (let id = 1; id <= REFUSALS; id++) holds.refused(GO, id, "usage limit", 0, resetAt);
	return holds;
};

test("one or two refusals hold nothing, and a reply between them starts the count again", () => {
	const holds = new ProviderHolds(Number.POSITIVE_INFINITY);
	for (let id = 1; id < 20; id++) {
		holds.refused(GO, id, "503", 0);
		if (id % (REFUSALS - 1) === 0) assert.equal(holds.answered(GO), false);
		assert.equal(holds.keeps(GO, 0), undefined);
	}
	assert.deepEqual(holds.refusing(), []);
});

test("after refusals in a row only that provider waits, one agent tries, and its reply frees the rest", () => {
	const holds = held();
	assert.deepEqual(holds.keeps(GO, TRY_MS - 1), { wait: true });
	assert.equal(holds.keeps("anthropic", 0), undefined);
	assert.deepEqual(holds.refusing(), [{ provider: GO, why: "usage limit", state: "held", nextTry: TRY_MS }]);
	assert.equal(holds.keeps(GO, TRY_MS), undefined, "time for a try");
	holds.started(GO, 9);
	assert.deepEqual(holds.keeps(GO, TRY_MS), { wait: true }, "one at a time");
	assert.equal(holds.refusing()[0]?.state, "trying");
	assert.equal(holds.answered(GO), true);
	assert.equal(holds.keeps(GO, TRY_MS), undefined);
	assert.deepEqual(holds.refusing(), []);
});

test("tries come further apart, and a provider that refuses all of them is given up after ten minutes", () => {
	const holds = held();
	const tries: number[] = [];
	for (let now = 0, id = 10; now <= 2 * HOLD_MS; now += 1_000) {
		if (holds.keeps(GO, now) !== undefined) continue;
		tries.push(now / TRY_MS);
		holds.started(GO, ++id);
		holds.refused(GO, id, "still used up", now);
		holds.ended(GO, id);
	}
	assert.deepEqual(tries, [1, 3, 6, 10]);
	assert.deepEqual(holds.keeps(GO, 0), { refuse: "opencode-go kept turning agents away: still used up" });
	assert.equal(holds.refusing()[0]?.state, "out");
	assert.equal(holds.answered(GO), true, "an agent that was live all along got a reply: it works again");
	assert.equal(holds.keeps(GO, 0), undefined);
});

test("agents that started before the hold do not use up its tries; a try that ends for its own reason lets the next one go", () => {
	const holds = held();
	for (let id = 20; id < 40; id++) holds.refused(GO, id, "usage limit", 10);
	assert.equal(holds.refusing()[0]?.nextTry, TRY_MS);
	holds.started(GO, 41);
	holds.ended(GO, 5);
	assert.deepEqual(holds.keeps(GO, TRY_MS), { wait: true });
	holds.ended(GO, 41);
	assert.equal(holds.keeps(GO, TRY_MS), undefined);
});

test("a reset time that the provider names is waited for, unless the run ends before it", () => {
	const reset = 3 * HOLD_MS;
	assert.equal(held(4 * HOLD_MS, reset).refusing()[0]?.nextTry, reset);
	assert.equal(held(2 * HOLD_MS, reset).refusing()[0]?.state, "out");
	assert.equal(held(TRY_MS).refusing()[0]?.state, "out", "no try can come before the run's end");
});
