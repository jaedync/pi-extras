import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { codemodeRenderers } from "../lib/tool-display/codemode.ts";
import { codemodeSummary, failureOf, targetOf } from "../lib/tool-display/codemode-view.ts";
import { NestedCalls, type NestedCall } from "../lib/tool-display/nested.ts";
import { harness, row, text, theme } from "./support/tool-rows.ts";

const colored = { ...theme, fg: (tone: string, s: string) => tone === "warning" ? `\x1b[33m${s}\x1b[39m` : s };

const setup = (code: string) => {
	const h = harness();
	const calls = new NestedCalls(h.now);
	const kit = { ...h.kit, nestedCalls: (id: string) => calls.get(id) };
	const script = row(codemodeRenderers(kit, { name: "codemode" }), { code }, "script");
	return { ...h, calls, script };
};

test("codemode header counts tool calls (not shell &&/; sub-commands), states failures in words, uses present tense while live, and avoids clumsy wording", () => {
	const oneBash: NestedCall[] = [{ id: "1", name: "bash", status: "running", args: JSON.stringify({ command: "git status && git log; echo hi" }) }];
	assert.equal(codemodeSummary(oneBash, true), "Running 1 command");
	assert.equal(codemodeSummary([{ ...oneBash[0]!, status: "ok" }], false), "Ran 1 command");
	const five = [1, 2, 3, 4, 5].map((id) => ({ ...oneBash[0]!, id: `${id}`, status: "ok" as const }));
	assert.equal(codemodeSummary([...five.slice(1), { ...five[0]!, status: "running" }], true), "Running 5 commands", "one still runs");
	assert.equal(codemodeSummary(five, true), "Ran 5 commands, script still running", "all are done and the script goes on");
	assert.equal(codemodeSummary(five, false), "Ran 5 commands");
	const ended = five.map((call) => ({ ...call, startedAt: 1_000, durationMs: 200 }));
	assert.equal(codemodeSummary(ended, true, undefined, 1_300), "Running 5 commands", "the script may be about to make its next call");
	assert.equal(codemodeSummary(ended, true, undefined, 1_800), "Ran 5 commands, script still running");
	const mixed: NestedCall[] = [{ id: "r", name: "read", status: "ok", startedAt: 0, durationMs: 50 }, ...ended, { id: "w", name: "web_search", status: "running", startedAt: 1_000 }];
	assert.equal(codemodeSummary(mixed, true, undefined, 9_000), "Read 1 file, ran 5 commands, searching the web", "only what runs is in the present tense");
	assert.equal(codemodeSummary(five, true, 20), "Ran 5 commands", "no room for the rest");

	const mixedFail: NestedCall[] = [
		{ id: "1", name: "read", status: "ok", args: JSON.stringify({ path: "a.ts" }) },
		{ id: "2", name: "edit", status: "ok", args: JSON.stringify({ path: "a.ts" }) },
		{ id: "3", name: "edit", status: "ok", args: JSON.stringify({ path: "b.ts" }) },
		{ id: "4", name: "edit", status: "error", args: JSON.stringify({ path: "c.ts" }) },
	];
	assert.equal(codemodeSummary(mixedFail, false), "Read 1 file, edited 2 files, 1 edit failed");

	const allEditFail: NestedCall[] = [
		{ id: "1", name: "read", status: "ok", args: JSON.stringify({ path: "lib/status-plus-footer.ts" }) },
		{ id: "2", name: "edit", status: "error", args: JSON.stringify({ path: "lib/status-plus-footer.ts" }) },
		{ id: "3", name: "bash", status: "ok", args: JSON.stringify({ command: "npm run typecheck" }) },
	];
	assert.equal(codemodeSummary(allEditFail, false), "Read 1 file, 1 edit failed, ran 1 command");
	assert.equal(codemodeSummary([{ ...allEditFail[0]! }, { ...allEditFail[1]! }, { ...allEditFail[2]!, status: "running" }], true), "Read 1 file, 1 edit failed, running 1 command");

	const web: NestedCall[] = [{ id: "1", name: "web_search", status: "ok", args: JSON.stringify({ query: "waterfall" }) }];
	assert.equal(codemodeSummary(web, false), "Searched the web");
	assert.equal(codemodeSummary([{ ...web[0]!, status: "running" }], true), "Searching the web");

	// Narrow header counts omitted calls clearly with "more calls" noun.
	const eight: NestedCall[] = [
		{ id: "1", name: "read", status: "ok" }, { id: "2", name: "read", status: "ok" }, { id: "3", name: "read", status: "ok" },
		{ id: "4", name: "bash", status: "ok" }, { id: "5", name: "bash", status: "ok" },
		{ id: "6", name: "web_search", status: "ok" }, { id: "7", name: "fetch_content", status: "ok" }, { id: "8", name: "grep", status: "ok" },
	];
	assert.equal(codemodeSummary(eight, false, 45), "Read 3 files, ran 2 commands, 3 more calls");
});

test("expanded script source soft-wraps long lines behind the line-number gutter without cutting text with ellipsis", () => {
	const longLine = `const r = await Promise.allSettled([tools.bash({command: 'sleep 14; echo fourteen'}), tools.bash({command: 'sleep 7; echo seven'}), tools.read({path: '/etc/hostname'})]);`;
	const h = setup(longLine);
	h.calls.observe({ type: "tool_execution_start", toolCallId: "script/1", parentToolCallId: "script", toolName: "bash", args: { command: "sleep 14; echo fourteen" } });
	h.calls.observe({ type: "tool_execution_end", toolCallId: "script/1", parentToolCallId: "script", toolName: "bash", result: text("fourteen"), isError: false });
	h.script.update({ executionStarted: true, isPartial: false, expanded: true, result: text("Script completed\nWall time 14.0 seconds\nOutput:\nok") });
	const lines = h.script.lines(80);
	assert.ok(h.script.raw(80).every((line) => visibleWidth(line) <= 80));
	// Every character of the script appears across the wrapped lines; nothing is lost to "…".
	const sourceSection = lines.slice(1, lines.findIndex((line) => line.trim() === ""));
	assert.ok(sourceSection.length >= 2, `should wrap across multiple lines:\n${lines.join("\n")}`);
	assert.ok(!sourceSection.some((line) => line.includes("…")), `should not truncate source:\n${sourceSection.join("\n")}`);
	assert.match(sourceSection[0]!, /^ {4}1  const r = await/);
	assert.match(sourceSection[1]!, /^ {7}\S/, "continuation line has hanging indent behind line-number gutter");
	const reconstructed = sourceSection.map((line) => line.replace(/^ {4}(?:\d+| )  /, "")).join(" ");
	assert.ok(reconstructed.includes("/etc/hostname"), `tail of one-line script must be preserved:\n${reconstructed}`);
});

test("script error expanded view shows caret in source without repeating the line, prints line:col, and paints the warning note", () => {
	const code = [
		'const r = await tools.bash({ command: "ls ~/.cache/chat-tui" });',
		'const names = r.output.split("\\n");',
		"return names.map((n) => n.trim()).filter(Boolean).lenght.toFixed(0);",
	].join("\n");
	const h = setup(code);
	h.calls.observe({ type: "tool_execution_start", toolCallId: "script/1", parentToolCallId: "script", toolName: "bash", args: { command: "ls ~/.cache/chat-tui" } });
	h.calls.observe({ type: "tool_execution_end", toolCallId: "script/1", parentToolCallId: "script", toolName: "bash", result: text("ok"), isError: false });
	h.script.update({
		executionStarted: true, isPartial: false, expanded: true, isError: true,
		result: text("Script failed\nWall time 0.1 seconds\nOutput:\nScript error:\nTypeError: Cannot read properties of undefined (reading 'toFixed')\n    at <anonymous> (codemode.js:3:57)\n\nTool calls made before the failure (they are not undone): bash (ok)"),
	});
	const lines = h.script.lines(80);
	const occurrences = lines.filter((line) => line.includes(".lenght.toFixed(0)")).length;
	assert.equal(occurrences, 1, `failing line must appear once, not twice:\n${lines.join("\n")}`);
	const line3Idx = lines.findIndex((line) => line.includes(".lenght.toFixed(0)"));
	assert.match(lines[line3Idx + 1]!, /^\s+\^$/, `caret sits right under line 3:\n${lines.join("\n")}`);
	assert.ok(lines.some((line) => line.includes("codemode.js:3:57")), `column number must be printed:\n${lines.join("\n")}`);
	// Check the warning color on the "not undone" note.
	const h2 = harness();
	const calls2 = new NestedCalls(h2.now);
	const kit2 = { ...h2.kit, nestedCalls: (id: string) => calls2.get(id) };
	const r2 = codemodeRenderers(kit2, { name: "codemode" });
	calls2.observe({ type: "tool_execution_start", toolCallId: "s/1", parentToolCallId: "s", toolName: "bash", args: { command: "ls" } });
	calls2.observe({ type: "tool_execution_end", toolCallId: "s/1", parentToolCallId: "s", toolName: "bash", result: text("ok"), isError: false });
	const state: Record<string, unknown> = {};
	const res = text("Script failed\nWall time 0.1 seconds\nOutput:\nScript error:\nTypeError: boom\n    at <anonymous> (codemode.js:3:57)\n\nTool calls made before the failure (they are not undone): bash (ok)");
	const comp = r2.renderResult(res, { expanded: true, isPartial: false }, colored, { args: { code }, toolCallId: "s", state, lastComponent: undefined, cwd: "/tmp", executionStarted: true, argsComplete: true, isPartial: false, expanded: true, isError: true, invalidate() {} });
	const raw = comp.render(80).join("\n");
	assert.match(raw, /\x1b\[33mTool calls made before the failure/, `note should be warning color:\n${raw}`);
});

test("failure tags use consistent 'failed · exit N' wording and subagent uses 'awaited' instead of 'waits'", () => {
	const call = (error: string) => ({ id: "1", name: "bash", status: "error", error }) as NestedCall;
	assert.deepEqual(failureOf(call("ls: missing\nCommand exited with code 2")).tag, { text: "failed · exit 2", color: "error" });
	assert.deepEqual(failureOf(call("Command timed out after 30 seconds")).tag, { text: "failed · timed out", color: "warning" });
	assert.equal(targetOf("subagent", JSON.stringify({ action: "start", name: "review-diff", wait: true, task: "Review diff" })).text, "review-diff · awaited · Review diff");
});

test("short folded output wraps up to 2 lines without cutting subagent results, and expanded output breaks at punctuation rather than mid-word", () => {
	const h = setup('return await tools.subagent({ name: "review-diff", wait: true, task: "check" });');
	h.calls.observe({ type: "tool_execution_start", toolCallId: "script/1", parentToolCallId: "script", toolName: "subagent", args: { name: "review-diff", wait: true, task: "check" } });
	h.calls.observe({ type: "tool_execution_end", toolCallId: "script/1", parentToolCallId: "script", toolName: "subagent", result: text("ok"), isError: false });
	const report = "review-diff reported: 0 critical, 1 high (row height changes when a call ends).";
	h.script.update({ executionStarted: true, isPartial: false, expanded: false, result: text(`Script completed\nWall time 134.0 seconds\nOutput:\n${report}`) });
	const folded = h.script.lines(80).join("\n");
	assert.ok(folded.includes("ends)."), `full 2-line subagent report should show without cutoff:\n${folded}`);
	assert.doesNotMatch(folded, /call en…/);

	// Expanded JSON array wraps after comma rather than splitting "fulfilled" mid-word.
	const jsonArr = JSON.stringify(Array.from({ length: 8 }, () => "fulfilled"));
	h.script.update({ executionStarted: true, isPartial: false, expanded: true, result: text(`Script completed\nWall time 3.8 seconds\nOutput:\n${jsonArr}`) });
	const expanded = h.script.lines(80);
	assert.ok(!expanded.some((line) => /"fu$/.test(line)), `must not split word mid-token:\n${expanded.join("\n")}`);
});
