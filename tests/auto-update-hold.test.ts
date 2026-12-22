/**
 * The update hold: another extension keeps a session on its set while it
 * runs work that a reload or a restart would end.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { HoldList, updateHold } from "../lib/auto-update/hold.ts";

test("a hold names its session, its source and what the update waits for", () => {
	assert.deepEqual(updateHold({ sessionId: "s", source: "agy", waitsFor: "Antigravity's work" }), { sessionId: "s", source: "agy", waitsFor: "Antigravity's work" });
	assert.deepEqual(updateHold({ sessionId: "s", source: "agy" }), { sessionId: "s", source: "agy", waitsFor: undefined }, "the end of a hold");
	assert.equal(updateHold({ sessionId: "s", source: "agy", waitsFor: "a\n\u001b[31mb  c" })?.waitsFor, "a [31mb c", "one line, no control characters");
	assert.equal(updateHold({ sessionId: "s", source: "agy", waitsFor: "x".repeat(500) })?.waitsFor?.length, 60);
	assert.equal(updateHold({ sessionId: "s", source: "agy", waitsFor: `${"x".repeat(59)}🧪z` })?.waitsFor, `${"x".repeat(59)}🧪`);
	for (const none of [null, "", " \n"]) assert.deepEqual(updateHold({ sessionId: "s", source: "agy", waitsFor: none }), { sessionId: "s", source: "agy", waitsFor: undefined }, "nothing to wait for");
	for (const bad of [undefined, null, "s", {}, { sessionId: "s" }, { sessionId: 1, source: "agy" }, { sessionId: "s", source: "" }, { sessionId: "s", source: "agy", waitsFor: 3 }]) assert.equal(updateHold(bad), undefined);
});

test("a session is held until every source let go; only its own holds count", () => {
	const holds = new HoldList();
	assert.equal(holds.waitsFor(), undefined);
	assert.equal(holds.note({ sessionId: "other", source: "agy", waitsFor: "x" }, "s"), false);
	assert.equal(holds.waitsFor(), undefined);
	assert.equal(holds.note({ sessionId: "s", source: "agy", waitsFor: "Antigravity's work" }, "s"), true);
	assert.equal(holds.note({ sessionId: "s", source: "agy", waitsFor: "Antigravity's work" }, "s"), false, "nothing new");
	holds.note({ sessionId: "s", source: "build", waitsFor: "a build" }, "s");
	assert.equal(holds.waitsFor(), "Antigravity's work");
	assert.equal(holds.note({ sessionId: "s", source: "agy" }, "s"), true);
	assert.equal(holds.waitsFor(), "a build");
	holds.clear();
	assert.equal(holds.waitsFor(), undefined);
	assert.equal(holds.note("nonsense", "s"), false);
});
