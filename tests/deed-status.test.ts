/** What the status line and the row say of the calls that run now, and of the one that is written. */
import assert from "node:assert/strict";
import test from "node:test";
import { runningParts, runningPhrase, type RunningCall } from "../lib/deed/running.ts";

const call = (name: string, args?: unknown, more: Partial<RunningCall> = {}): RunningCall => ({ name, args, blocking: false, ...more });
const does = (...calls: RunningCall[]) => runningParts(calls, 10_000).join(", ");
const says = (...calls: RunningCall[]) => runningPhrase(calls, 10_000);

test("one call says what it does now", () => {
	assert.equal(says(call("bash", { command: "cd /x && rg -n kv lib && git status" })), "searching for kv in lib, checking git status");
	assert.equal(says(call("read", { path: "lib/a.ts" })), "reading a.ts");
	assert.equal(says(call("bash", {})), "running bash", "a call that says nothing is named");
	assert.equal(says(call("2")), "running 2");
	assert.equal(says(call("mcp__playwright__browser_click", { element: "x" })), "running browser_click");
	assert.equal(says(), "running tool");
});

test("calls of one kind are said together, others are counted", () => {
	assert.equal(says(call("read", { path: "a.ts" }), call("read", { path: "b.ts" })), "reading a.ts, b.ts");
	assert.equal(says(...["a", "b", "c", "d", "e"].map((name) => call("read", { path: `${name}.ts` }))), "reading a.ts, b.ts, c.ts +2");
	assert.equal(says(call("read", { path: "a.ts" }), call("bash", { command: "npm test" })), "running 2 tools");
	assert.equal(says(call("bash"), call("bash")), "running 2 tools");
	assert.equal(does(call("read", { path: "a.ts" }), call("bash", { command: "npm test" })), "read a.ts, run the tests", "the row has room to say each");
});

test("the status line's words keep to their room, cut after a whole word", () => {
	const text = says(call("bash", { command: "rg 'one two three four' lib && git status && git diff && npm test && cargo build" }));
	assert.ok(text.length <= 60, text);
	assert.doesNotMatch(text, /…$/, "the line adds that mark itself");
	assert.match(text, /^searching for one two three four in lib, checking git status/);
});

test("a call that waits for another agent says for whom", () => {
	assert.equal(says(call("message", { to: "reviewer", expectReply: true }, { blocking: true })), "waiting for reviewer");
	assert.equal(does(call("subagent", { name: "tests", wait: true }, { blocking: true })), "wait for tests");
	assert.equal(says(call("agent_request", {}, { blocking: true })), "waiting for another agent");
});

test("a chain says the step that runs, once that takes a while", () => {
	const args = { command: "cargo fmt --check && cargo clippy && cargo test" };
	const step = (since: number) => call("bash", args, { step: { command: "cargo clippy", at: 2, of: 3, since } });
	assert.equal(does(call("bash", args)), does(step(9_500)), "at first the whole call");
	assert.equal(does(step(8_000)), "check the code with clippy (2 of 3)");
	assert.equal(says(step(8_000)), "checking the code with clippy (2 of 3)");
	assert.equal(does(call("bash", args, { step: { command: "", at: 2, of: 3, since: 0 } })), does(call("bash", args)), "a step that says nothing changes nothing");
	assert.equal(does(call("bash", { command: "date; sleep 30" }, { step: { command: "sleep 30", at: 2, of: 2, since: 0 } })), "wait 30 s (2 of 2)");
});

test("a script says what is in it, until a call of its own ran", () => {
	const args = { code: "await tools.read({path:'a.ts'}); await tools.bash({command:'git status'})" };
	assert.equal(does(call("codemode", args)), "read a.ts, check git status");
	assert.equal(does(call("codemode", args, { nested: true })), "", "the row keeps the last call's words");
	assert.equal(says(call("codemode", args, { nested: true })), "running a script");
});
