/** What the inspector shows and does for one member of a team: the right agent, its stop, and who can write to it. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { teamSource } from "../lib/subagents/inspect-team.ts";
import { teamHarness } from "./support/team-harness.ts";

const request = { parent: "main", model: "faux/cheap", readOnly: true, fork: false, blocking: false } as const;

async function two() {
	const h = teamHarness({ warn: () => undefined });
	const names = ["Audit a.ts", "Audit b.ts"].map((task, index) => {
		const spawned = h.team.spawn({ ...request, task, ...(index === 1 ? { swarm: "audit-0001" } : {}) });
		assert.ok(spawned.ok);
		return spawned.record.name;
	});
	await tick();
	return { h, helper: names[0]!, worker: names[1]! };
}

test("a subagent's chat writes to it and stops it", async () => {
	const { h, helper, worker } = await two();
	const source = teamSource(() => h.team, helper);
	assert.equal(source.record()?.name, helper);
	assert.equal(source.place, undefined);
	assert.ok(await source.send!("Look at the tests too."));
	await source.stop();
	assert.equal(h.team.get(helper)?.state, "stopped");
	assert.equal(h.team.get(worker)?.state, "running", "and no other");
	await h.team.close();
});

test("a swarm worker's chat has no message box, and its run stops it", async () => {
	const { h, worker } = await two();
	let stops = 0;
	const source = teamSource(() => h.team, worker, { place: "swarm audit › Audit", stop: async () => { stops++; return "agent 1 is not live"; } });
	assert.equal(source.record()?.name, worker);
	assert.equal(source.place, "swarm audit › Audit");
	assert.equal(source.send, undefined);
	assert.equal(await source.stop(), "agent 1 is not live");
	assert.equal(stops, 1);
	assert.equal(h.team.get(worker)?.state, "running", "the run decides, not the team");
	assert.equal(teamSource(() => h.team, worker).send, undefined, "nor from the agents view");
	await h.team.close();
});
