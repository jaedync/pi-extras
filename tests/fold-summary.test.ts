import assert from "node:assert/strict";
import { test } from "node:test";
import { foldPhrase as phrase, foldStats, livePhrase, nowWord, phraseText, type FoldFacts } from "../lib/fold/summary.ts";

const foldPhrase = (facts: FoldFacts, brief = false) => phraseText(phrase(facts, brief));

const tool = (name: string, failed = false) => ({ name, failed });
const facts = (over: Partial<FoldFacts> = {}): FoldFacts => ({ tools: [], live: false, tokens: 0, ...over });

test("finished calls are counted by kind, in the order they first ran", () => {
	const text = foldPhrase(facts({ tools: [tool("grep"), tool("read"), tool("read"), tool("bash"), tool("edit"), tool("bash")] }));
	assert.equal(text, "Searched for 1 pattern, read 2 files, ran 2 commands, edited 1 file");
});

test("a live line lists only what is done; the word for now covers the calls still going", () => {
	const live = (over: Partial<FoldFacts>) => { const at = facts({ live: true, ...over }); return `${nowWord(at)}${livePhrase(at).said}`; };
	const going = (name: string) => ({ ...tool(name), going: true });
	assert.equal(live({ phase: "run", tools: [going("bash")] }), "Running… ", "nothing is done yet");
	assert.equal(live({ phase: "tool", tools: [going("codemode")] }), "Writing… ", "a script that is still written has not run");
	assert.equal(live({ phase: "run", tools: [tool("read"), going("bash"), tool("bash")] }), "Running…   read 1 file, ran 1 command");
	assert.equal(live({ phase: "think", tools: [tool("bash")] }), "Thinking…  ran 1 command");
	assert.equal(live({ phase: "think", thoughtMs: 2_500 }), "Thinking… for 2.5s");
	assert.equal(live({ phase: "wait", thoughtMs: 2_500 }), "Waiting… thought for 2.5s");
	assert.equal(live({ phase: "think" }), "Thinking… ");
	assert.equal(nowWord(facts({ phase: "think" })), undefined, "a settled line has none");
});

test("the settled words count each call by its kind", () => {
	assert.equal(foldPhrase(facts({ live: true, phase: "run", tools: [tool("read"), tool("bash")] })), "Read 1 file, ran 1 command");
	assert.equal(foldPhrase(facts({ live: true, phase: "tool", tools: [tool("subagent")] })), "Started 1 subagent", "a call the model still writes counts by its kind");
	assert.equal(foldPhrase(facts({ live: true, phase: "tool", tools: [{ ...tool("edit"), file: "a.ts" }] })), "Edited a.ts");
});

test("the settled words say what was done", () => {
	assert.equal(foldPhrase(facts({ live: true, tools: [tool("read")], phase: "think" })), "Read 1 file");
	assert.equal(foldPhrase(facts({ live: true, tools: [tool("read")], phase: "wait" })), "Read 1 file");
	assert.equal(foldPhrase(facts({ live: true, phase: "think", thoughtMs: 2_500 })), "Thought for 2.5s", "with no calls yet, how long it has thought so far");
	assert.equal(foldPhrase(facts({ live: true, phase: "think", thoughtMs: 0 })), "Thought for 0.1s");
});

test("failures are named after the calls", () => {
	assert.deepEqual(phrase(facts({ live: true, tools: [tool("bash", true)] })), { said: "Ran 1 command", failed: "1 failed" });
	assert.equal(foldPhrase(facts({ tools: [tool("bash", true), tool("read")] })), "Ran 1 command, read 1 file, 1 failed");
});

test("finished work with no calls was thinking", () => {
	assert.equal(foldPhrase(facts()), "Thought");
	assert.equal(foldPhrase(facts({ thoughtMs: 2_500 })), "Thought for 2.5s", "the time moves into the words");
	assert.equal(foldPhrase(facts({ elapsedMs: 9_000 })), "Thought", "the time it thought, not the time between its first and last reply, as each reply's label says it");
});

test("other tools are named, and names are cleaned", () => {
	assert.equal(foldPhrase(facts({ tools: [tool("usage"), tool("usage")] })), "Called usage 2 times");
	assert.equal(foldPhrase(facts({ tools: [tool("x\x1b[31m")] })), "Called x");
	assert.equal(foldPhrase(facts({ tools: [tool("mcp__oc__web_search")] })), "Searched the web 1 time");
});

test("pi-extras and Pi tools share their kinds", () => {
	const text = foldPhrase(facts({ tools: [tool("shell_job_start"), tool("subagent"), tool("fetch_content"), tool("fetch_content"), tool("codemode"), tool("write"), tool("ls"), tool("find")] }));
	assert.equal(text, "Started 1 background job, started 1 subagent, fetched 2 pages, ran 1 script, wrote 1 file, listed 1 folder, searched for 1 pattern");
});

test("the artifact tools have kinds of their own, the old names too", () => {
	const text = foldPhrase(facts({ tools: [tool("artifact_ask"), tool("artifact_publish"), tool("artifact_new"), tool("artifact_check"),
		tool("artifact_find"), tool("artifact_feedback"), tool("artifact_answers"), tool("mcp__oc__artifact_comments")] }));
	assert.equal(text, "Asked 1 form, published 2 pages, checked 1 page, searched artifacts 1 time, read the inbox 3 times");
});

test("Antigravity's calls count by their kind", () => {
	const text = foldPhrase(facts({ tools: [tool("agy_bash"), tool("agy_read"), tool("agy_read"), { ...tool("agy_edit"), file: "a.ts" }, tool("agy_search"), tool("agy_subagent"), tool("bash")] }));
	assert.equal(text, "Ran 2 commands, read 2 files, edited a.ts, searched the web 1 time, started 1 subagent");
	assert.equal(foldPhrase(facts({ tools: [{ ...tool("agy_write"), file: "a.md" }] })), "Wrote a.md");
	assert.equal(foldPhrase(facts({ tools: [tool("agy_file_search"), tool("grep")] })), "Searched for 2 patterns");
	assert.equal(foldPhrase(facts({ tools: [tool("agy_bash"), tool("agy_tool"), tool("agy_tool")] })), "Ran 1 command, called agy_tool 2 times");
});

test("stats give tokens sent and received, and time; an unknown time is left out", () => {
	assert.deepEqual(foldStats(facts({ tools: [tool("read"), tool("bash", true)], sent: 288_214, tokens: 1_620, elapsedMs: 8_400 })), ["↑288k ↓1.6k", "8.4s"], "the words count the calls already");
	assert.deepEqual(foldStats(facts({ tools: [tool("read")], tokens: 12 })), ["↓12"]);
	assert.deepEqual(foldStats(facts({ tools: [tool("read")], sent: 1 })), ["↑1"]);
	assert.deepEqual(foldStats(facts({ tools: [tool("read")] })), [], "cost shows only on the end line");
	assert.deepEqual(foldStats(facts({ live: true, elapsedMs: 441 })), ["0.4s"]);
	assert.deepEqual(foldStats(facts({ tokens: 30, sent: 288_000, thoughtMs: 2_500, elapsedMs: 2_500 })), [], "a settled Thought line says its time in its words, and shows no figures");
	assert.deepEqual(foldStats(facts({ live: true, tokens: 30, sent: 288_000, elapsedMs: 2_500, thoughtMs: 2_000 })), ["↑288k ↓30"], "live thinking counts its tokens; its time is in the words");
});

test("a time below a second keeps its tenths and never reads 0.0s", () => {
	assert.equal(foldPhrase(facts({ thoughtMs: 40 })), "Thought for 0.1s");
	assert.deepEqual(foldStats(facts({ live: true, elapsedMs: 40 })), ["0.1s"]);
});

test("an edit or write names its file when every call of the kind touched one file", () => {
	const file = (name: string, path?: string) => ({ ...tool(name), ...(path ? { file: path } : {}) });
	assert.equal(foldPhrase(facts({ tools: [tool("bash"), file("edit", "footer.ts")] })), "Ran 1 command, edited footer.ts");
	assert.equal(foldPhrase(facts({ tools: [file("edit", "footer.ts"), file("edit", "footer.ts")] })), "Edited footer.ts", "two edits of one file");
	assert.equal(foldPhrase(facts({ tools: [file("edit", "a.ts"), file("edit", "b.ts")] })), "Edited 2 files");
	assert.equal(foldPhrase(facts({ tools: [file("write", "a.ts"), file("write")] })), "Wrote 2 files", "a call whose path is not known yet");
	assert.equal(foldPhrase(facts({ tools: [file("read", "a.ts")] })), "Read 1 file", "reads are counted, not named");
	assert.equal(foldPhrase(facts({ live: true, tools: [file("edit", "a.ts")] })), "Edited a.ts");
	assert.equal(foldPhrase(facts({ tools: [file("edit", "a.ts"), tool("read")] }), true), "Used 2 tools", "the brief form still counts");
});

test("one failed call is named; more are counted", () => {
	const failed = (label?: string) => ({ ...tool("bash", true), ...(label ? { label } : {}) });
	assert.deepEqual(phrase(facts({ tools: [failed("ls node_modules"), tool("read")] })).failed, "ls node_modules failed");
	assert.deepEqual(phrase(facts({ tools: [failed("a"), failed("b")] })).failed, "2 failed");
	assert.deepEqual(phrase(facts({ tools: [failed()] })).failed, "1 failed", "no label known");
	assert.deepEqual(phrase(facts({ tools: [failed("ls node_modules")] }), true).failed, "1 failed", "the brief form counts");
});

test("a call can count as several: each step of a chained command, each call inside a script", () => {
	const text = foldPhrase(facts({ tools: [{ ...tool("bash"), count: 3 }, tool("read"), { ...tool("codemode", true), count: 0 }] }));
	assert.equal(text, "Ran 3 commands, read 1 file, 1 failed", "a script whose calls are counted is not counted again, but its failure is");
});

test("other tools are counted together when they are many or their names are long", () => {
	const many = Array.from({ length: 22 }, () => [tool("mcp__playwright__browser_navigate"), tool("mcp__playwright__browser_evaluate")]).flat();
	assert.equal(foldPhrase(facts({ tools: many })), "Used 44 tools");
	assert.equal(foldPhrase(facts({ tools: [tool("mcp__playwright__browser_navigate")] })), "Used 1 tool", "a long name is not spelled out");
	assert.equal(foldPhrase(facts({ tools: [tool("read"), tool("usage"), tool("agent_request")] })), "Read 1 file, used 2 other tools");
	assert.equal(foldPhrase(facts({ live: true, tools: [tool("usage"), tool("agent_request")] })), "Used 2 tools");
});

test("the brief form is the total count of calls", () => {
	const tools = [{ ...tool("bash"), count: 3 }, tool("read"), tool("edit"), tool("bash", true)];
	assert.deepEqual(phrase(facts({ live: true, tools }), true), { said: "Used 6 tools", failed: "1 failed" });
	assert.equal(foldPhrase(facts({ tools: [tool("read")] }), true), "Used 1 tool");
	assert.equal(foldPhrase(facts({ thoughtMs: 900 }), true), "Thought for 0.9s", "no calls: nothing to count");
});
