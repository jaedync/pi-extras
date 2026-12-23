import { test } from "node:test";
import assert from "node:assert/strict";
import { ProviderHolds, REFUSALS, TRY_MS } from "../lib/swarm/provider-holds.ts";

const GO = "opencode-go";
/** Each job is another agent, unless a test says so. */
const by = (job: number, agent = job) => ({ job, agent });
const held = (deadline = Number.POSITIVE_INFINITY, resetAt?: number) => {
	const holds = new ProviderHolds(deadline);
	for (let id = 1; id <= REFUSALS; id++) holds.refused(GO, by(id), "usage limit", 0, resetAt);
	return holds;
};

test("one or two refusals hold nothing, and a reply between them starts the count again", () => {
	const holds = new ProviderHolds(Number.POSITIVE_INFINITY);
	for (let id = 1; id < 20; id++) {
		holds.refused(GO, by(id), "503", 0);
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

test("tries come further apart, and a provider that refuses all four is given up, however long each try takes", () => {
	for (const [took, at] of [[0, [1, 3, 6, 10]], [90_000, [1, 4.5, 9, 14.5]]] as const) {
		const holds = held();
		const tries: number[] = [];
		for (let now = 0, id = 10; now <= 30 * TRY_MS; now += 500) {
			if (holds.keeps(GO, now) !== undefined) continue;
			tries.push(now / TRY_MS);
			holds.started(GO, ++id);
			holds.refused(GO, by(id), "still used up", now + took);
			holds.ended(GO, id);
		}
		assert.deepEqual(tries, at);
	}
	const holds = held();
	for (let id = 11; id <= 14; id++) { holds.started(GO, id); holds.refused(GO, by(id), "still used up", 0); }
	assert.deepEqual(holds.keeps(GO, 0), { refuse: "opencode-go kept turning agents away: still used up" });
	assert.equal(holds.refusing()[0]?.state, "out");
	assert.equal(holds.answered(GO), true, "an agent that was live all along got a reply: it works again");
	assert.equal(holds.keeps(GO, 0), undefined);
});

test("agents that started before the hold do not use up its tries; a try that ends for its own reason lets the next one go", () => {
	const holds = held();
	for (let id = 20; id < 40; id++) holds.refused(GO, by(id), "usage limit", 10);
	assert.equal(holds.refusing()[0]?.nextTry, TRY_MS);
	holds.started(GO, 41);
	holds.ended(GO, 5);
	assert.deepEqual(holds.keeps(GO, TRY_MS), { wait: true });
	holds.ended(GO, 41);
	assert.equal(holds.keeps(GO, TRY_MS), undefined);
});

test("a reset time that the provider names is waited for, unless the run ends before it", () => {
	const reset = 30 * TRY_MS;
	assert.equal(held(40 * TRY_MS, reset).refusing()[0]?.nextTry, reset);
	assert.equal(held(20 * TRY_MS, reset).refusing()[0]?.state, "out");
	assert.equal(held(TRY_MS).refusing()[0]?.state, "out", "no try can come before the run's end");
	const holds = held(Number.POSITIVE_INFINITY, 60_000);
	for (let id = 11, now = 0; id <= 14; id++) { now += 5 * TRY_MS; holds.started(GO, id); holds.refused(GO, by(id), "limit", now, now + 60_000); }
	assert.equal(holds.refusing()[0]?.state, "out", "a short reset time at each refusal does not make the tries endless");
});

test("refusals that all went to one agent are told apart from those of several", () => {
	const holds = new ProviderHolds(Number.POSITIVE_INFINITY);
	for (const job of [1, 2, 3]) holds.refused(GO, by(job, 7), "429", 0);
	assert.equal(holds.onlyRefuses(GO, 7), true);
	assert.equal(holds.onlyRefuses(GO, 8), false);
	assert.deepEqual(holds.keeps(GO, 0), { wait: true }, "it may still be the provider: nobody else asked");
	holds.refused(GO, by(4, 8), "429", 0);
	assert.equal(holds.onlyRefuses(GO, 7), false, "another agent, live since before the hold, was refused too");
	assert.equal(new ProviderHolds(0).onlyRefuses(GO, 7), true, "no refusal yet");
});

test("a hold that was one agent's own trouble is dropped, and the replies stay counted", () => {
	const holds = new ProviderHolds(Number.POSITIVE_INFINITY);
	holds.answered(GO);
	for (const job of [1, 2, 3]) holds.refused(GO, by(job, 7), "429", 0);
	holds.release(GO);
	assert.equal(holds.keeps(GO, 0), undefined);
	assert.equal(holds.answers(GO), 1);
});
