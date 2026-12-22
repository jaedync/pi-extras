/** The calls a run has open: which of them do the work now, and what they are said to do. */
import assert from "node:assert/strict";
import test from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { LiveCalls } from "../lib/deed/live-calls.ts";
import { LiveThought } from "../lib/tool-display/live-thought.ts";

const theme = { fg: (_key: string, text: string) => text };

test("the innermost calls do the work; a script whose calls ended has nothing new to say", () => {
	const calls = new LiveCalls();
	assert.deepEqual([calls.size, calls.leaves(), calls.parts(0)], [0, [], []]);
	calls.start("s", "codemode", { code: "await tools.read({path:'a.ts'})" });
	assert.deepEqual(calls.parts(0), ["read a.ts"]);
	calls.start("s:1", "read", { path: "b.ts" }, "s");
	calls.start("s:2", "bash", { command: "git status" }, "s");
	assert.deepEqual(calls.leaves().map(([id]) => id), ["s:1", "s:2"]);
	assert.deepEqual(calls.parts(0), ["read b.ts", "check git status"]);
	assert.equal(calls.phrase(0), "running 2 tools");
	calls.end("s:1");
	assert.equal(calls.phrase(0), "checking git status");
	calls.end("s:2");
	assert.deepEqual([calls.has("s"), calls.size, calls.parts(0), calls.phrase(0)], [true, 1, [], "running a script"]);
	calls.clear();
	assert.equal(calls.size, 0);
});

test("a call that waits for another agent does nothing else", () => {
	const calls = new LiveCalls();
	calls.start("a", "message", { to: "reviewer", expectReply: true });
	assert.equal(calls.waits(), true);
	calls.start("b", "read", { path: "a.ts" });
	assert.equal(calls.waits(), false);
	assert.equal(new LiveCalls().waits(), false);
});

test("a step shows once it runs for a second; a note that fits no call is left out", () => {
	const calls = new LiveCalls();
	calls.start("a", "bash", { command: "npm ci && npm test" });
	calls.step({ toolCallId: "a", command: "npm test", at: 2, of: 2 }, 1_000);
	assert.deepEqual(calls.parts(1_500), calls.parts(1_000));
	assert.deepEqual(calls.parts(2_000), ["run the tests (2 of 2)"]);
	for (const odd of [undefined, null, 5, {}, { toolCallId: "zz", command: "x", at: 1, of: 2 }, { toolCallId: "a", command: 5, at: 1, of: 2 }, { toolCallId: "a", command: "x" }]) calls.step(odd, 3_000);
	assert.deepEqual(calls.parts(9_000), ["run the tests (2 of 2)"]);
});

test("once a step was named, the ones after it follow at once, so the line never goes back to the whole call", () => {
	const calls = new LiveCalls();
	calls.start("a", "bash", { command: "date && npm ci && npm test && git diff" });
	calls.step({ toolCallId: "a", command: "date", at: 1, of: 4 }, 0);
	calls.step({ toolCallId: "a", command: "npm ci", at: 2, of: 4 }, 100);
	const whole = calls.parts(900);
	assert.equal(whole.length > 1, true, "quick steps are not named");
	assert.match(calls.parts(1_200).join(), /\(2 of 4\)$/);
	calls.step({ toolCallId: "a", command: "npm test", at: 3, of: 4 }, 5_000);
	assert.deepEqual(calls.parts(5_010), ["run the tests (3 of 4)"]);
	assert.equal(calls.phrase(5_010), "running the tests (3 of 4)");
	calls.step({ toolCallId: "a", command: "git diff", at: 4, of: 4 }, 5_100);
	assert.deepEqual(calls.parts(5_110), ["read the git diff (4 of 4)"]);
});

test("a later step with nothing to say gives its number, not the whole call again", () => {
	const calls = new LiveCalls();
	calls.start("a", "bash", { command: "npm run build && . ./env.sh && npm test" });
	calls.step({ toolCallId: "a", command: "npm run build", at: 1, of: 3 }, 0);
	assert.deepEqual(calls.parts(1_000), ["build with npm (1 of 3)"]);
	calls.step({ toolCallId: "a", command: ". ./env.sh", at: 2, of: 3 }, 2_000);
	assert.deepEqual(calls.parts(2_010), ["run step 2 of 3"]);
	assert.equal(calls.phrase(2_010), "running step 2 of 3");
});

test("a call that says nothing of itself is named, so the words of the call before it do not stay", () => {
	const calls = new LiveCalls();
	calls.start("a", "bash", { command: "FOO=1" });
	assert.deepEqual([calls.parts(0), calls.names(0)], [[], ["run a command"]]);
	const thought = new LiveThought();
	const shown = () => stripTerminalSequences(thought.line(60, theme, 0, true).join("\n")).trim();
	thought.call(calls.parts(0), true, calls.names(0));
	assert.equal(shown(), "", "beside a thought, or nothing, the name adds nothing");
	thought.call(["push"], true);
	thought.call(calls.parts(0), true, calls.names(0));
	assert.match(shown(), /Run a command$/);
});

test("two chains side by side keep their own steps", () => {
	const calls = new LiveCalls();
	for (const [id, file] of [["a", "x"], ["b", "y"]] as const) {
		calls.start(id, "bash", { command: `rm ${file}; date` });
		calls.step({ toolCallId: id, command: `rm ${file}`, at: 1, of: 2 }, 0);
	}
	assert.deepEqual(calls.parts(1_000), ["delete x (1 of 2)", "delete y (1 of 2)"]);
});

test("what a call says is worked out once, however often it is drawn", () => {
	const calls = new LiveCalls();
	let reads = 0;
	const args = { get command() { reads++; return "git status"; } };
	calls.start("a", "bash", args);
	calls.parts(0);
	const once = reads;
	for (let now = 0; now < 60_000; now += 60) { calls.parts(now); calls.phrase(now); }
	assert.ok(reads <= once * 2 + 1, `${reads} reads for ${once}`);
	let written = 0;
	const code = { get command() { written++; return "git status"; } };
	calls.written("bash", code, true, 10);
	const first = written;
	calls.written("bash", code, true, 10);
	assert.equal(written, first);
	assert.deepEqual(calls.written("bash", code, false, 11), []);
	assert.ok(written > first, "and again when more of it came");
});
