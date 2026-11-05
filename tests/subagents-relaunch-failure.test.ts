/** A resume whose launch fails: where its failure report goes (hand-up.ts `handUpFailure`). */
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { teamHarness } from "./support/team-harness.ts";

const flush = async () => { for (let i = 0; i < 10; i++) await tick(); };

test("a waited-on lead whose relaunch fails reports to main once: through the wait, not also as a message", async () => {
	let stale = false;
	let refuse = false;
	const h = teamHarness({ current: () => !stale, refuse: (record) => (refuse && record.name === "lead" ? new Error("The model is gone.") : undefined) });
	h.spawn("Lead", { name: "lead", blocking: true }); await flush();
	const waited = h.team.whenDone("lead");
	h.spawn("Help", { name: "helper", parent: "lead" }); await flush();
	h.lastCall("lead").finish("Waiting on the helper."); await flush();
	assert.equal(h.team.get("lead")!.state, "waiting");
	// A /reload makes the lead's session stale; the helper's report then relaunches the lead, and that launch fails.
	stale = true; refuse = true;
	h.lastCall("helper").finish("Helped."); await flush();
	const failed = await waited;
	assert.equal(failed.state, "interrupted", "main's wait gets the failed relaunch");
	const reports = h.main.filter((delivery) => delivery.kind === "report" && delivery.record.name === "lead");
	assert.equal(reports.length, 0, "main's wait already has the failure, as a blocking run's report is not sent again (hand-up.ts reportUp)");
	await h.team.close();
});

test("a failed relaunch of a child whose parent has stopped reaches the nearest live ancestor, here main", async () => {
	let refuse = false;
	const h = teamHarness({ idleReleaseMs: 0, refuse: (record) => (refuse && record.name === "helper" ? new Error("The model is gone.") : undefined) });
	h.spawn("Lead", { name: "lead" }); await flush();
	h.spawn("Help", { name: "helper", parent: "lead" }); await flush();
	h.lastCall("helper").finish("Helped."); await flush();
	await h.team.stop("lead"); await flush();
	assert.equal(h.team.get("lead")!.state, "stopped");
	await new Promise((resolve) => setTimeout(resolve, 5)); // the idle helper's session is released
	const before = h.main.length;
	refuse = true;
	const sent = await h.team.send("main", "helper", "One more thing: check the docs."); await flush();
	assert.equal(sent.ok, true);
	assert.equal(h.team.get("helper")!.state, "interrupted", "the relaunch failed");
	const after = h.main.slice(before).filter((delivery) => delivery.kind === "report" && delivery.record.name === "helper");
	assert.equal(after.length, 1, "a finished run's report goes there too (hand-up.ts reportTarget)");
	await h.team.close();
});
