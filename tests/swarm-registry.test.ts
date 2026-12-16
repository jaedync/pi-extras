import { test } from "node:test";
import assert from "node:assert/strict";
import { SwarmRegistry } from "../lib/swarm/registry.ts";
import type { SwarmRun } from "../lib/swarm/run.ts";

test("a run whose start throws is not kept as running (review round 2, low)", () => {
	const registry = new SwarmRegistry(() => undefined, () => undefined);
	const run = { id: "a-1", state: "running", start: () => { throw new Error("This session's subagents closed."); } } as unknown as SwarmRun;
	assert.throws(() => registry.add(run), /subagents closed/);
	assert.deepEqual(registry.list(), []);
});

test("stopAll waits for the reports, at most the grace time", async () => {
	const warnings: string[] = [];
	const registry = new SwarmRegistry(() => undefined, (message) => warnings.push(message));
	let finish: () => void = () => undefined;
	let state = "running";
	const run = { id: "a-1", get state() { return state; }, start: () => new Promise<void>((resolve) => { finish = resolve; }), stop: async () => { state = "stopped"; finish(); } } as unknown as SwarmRun;
	registry.add(run);
	assert.equal(registry.live().length, 1);
	await registry.stopAll("the session ended", 50);
	assert.equal(registry.live().length, 0);
	assert.equal(await registry.stop("a-1", "again"), false);
	const failing = { id: "b-2", state: "done", start: () => Promise.reject(new Error("boom")) } as unknown as SwarmRun;
	registry.add(failing);
	for (let attempt = 0; attempt < 100 && warnings.length === 0; attempt++) await Promise.resolve();
	assert.match(warnings[0] ?? "", /swarm b-2: the run failed to end cleanly: boom/);
});
