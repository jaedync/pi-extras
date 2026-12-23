/**
 * A swarm that waits for a provider, as the subagents extension installs it:
 * main hears of the delay through its mail, and no update reloads the session
 * while the run is live.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { UPDATE_HOLD_EVENT, UPDATE_HOLD_REQUEST_EVENT } from "../lib/auto-update/hold.ts";
import { setup, until } from "./support/swarm-ext-harness.ts";

const LIMIT = new Error("429 usage limit reached; resets in 3 hours");
const script = (model: string) => `export const meta = { name: "audit" }\nreturn await agent("Audit a.ts", { model: "${model}" })`;

test("a delay reaches main as a message, unless main runs on the provider that refuses", async () => {
	for (const [model, notes] of [["flash", 1], ["haiku", 0]] as const) {
		const s = setup();
		try {
			s.swarm.attach(s.ctx as never);
			await s.tools[0]?.execute("c1", { script: script(model) }, undefined, undefined, s.ctx);
			await until(() => s.workers().length === 1, "the worker");
			s.h.lastCall(s.workers()[0]?.name ?? "").fail(LIMIT);
			const run = s.swarm.registry.list()[0];
			await until(() => run?.agents[0]?.state === "queued", "its wait");
			assert.equal(s.delivered.length, notes, model);
			const [note] = s.delivered;
			if (!notes) continue;
			assert.ok(note?.kind === "note");
			assert.equal(note.from, `swarm ${run?.id}`);
			assert.match(note.text, new RegExp(`^Swarm ${run?.id} is delayed: opencode-go/deepseek-v4\\.1-flash answers none of its agents now\\. 1 of them waits until .* UTC, in (3h00m|2h59m)\\.`));
		} finally { await s.cleanup(); }
	}
});

test("a live swarm holds updates back, also while its agents only wait, and lets them go at its end", async () => {
	const said: Array<{ sessionId?: string; source: string; waitsFor?: string }> = [];
	const handlers = new Map<string, (payload: unknown) => void>();
	const s = setup({}, { emit: (name, payload) => { if (name === UPDATE_HOLD_EVENT) said.push(payload as never); }, on: (name, handler) => { handlers.set(name, handler); } });
	try {
		s.swarm.attach(s.ctx as never);
		await s.tools[0]?.execute("c1", { script: script("flash") }, undefined, undefined, s.ctx);
		await until(() => s.workers().length === 1, "the worker");
		assert.deepEqual(said, [{ sessionId: "s1", source: "swarm", waitsFor: "swarm audit" }]);
		s.h.lastCall(s.workers()[0]?.name ?? "").fail(LIMIT);
		await until(() => s.swarm.registry.list()[0]?.agents[0]?.state === "queued", "its wait");
		handlers.get(UPDATE_HOLD_REQUEST_EVENT)?.({ sessionId: "s1" });
		assert.deepEqual(said.at(-1), { sessionId: "s1", source: "swarm", waitsFor: "swarm audit" });
		await s.tools[0]?.execute("c2", { script: script("haiku") }, undefined, undefined, s.ctx);
		assert.equal(said.at(-1)?.waitsFor, "2 swarms");
		await s.swarm.registry.stopAll("the test ended", 5_000);
		await until(() => said.at(-1)?.waitsFor === undefined, "the end of the hold");
	} finally { await s.cleanup(); }
});
