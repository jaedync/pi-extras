import assert from "node:assert/strict";
import test from "node:test";
import { agyRenderers, isAgyTool } from "../lib/tool-display/agy.ts";
import { foreignRenderers } from "../lib/tool-display/foreign.ts";
import { harness, row } from "./support/tool-rows.ts";

test("isAgyTool recognizes agy_* tool names", () => {
	assert.equal(isAgyTool("agy_read"), true);
	assert.equal(isAgyTool("agy_edit"), true);
	assert.equal(isAgyTool("agy_bash"), true);
	assert.equal(isAgyTool("agy_search"), true);
	assert.equal(isAgyTool("agy_subagent"), true);
	assert.equal(isAgyTool("agy_tool"), true);
	assert.equal(isAgyTool("bash"), false);
});

test("agy_edit renders diff stats and diff preview instead of raw '{}'", () => {
	const h = harness();
	const r = row(agyRenderers(h.kit, { name: "agy_edit" }), { Path: "/home/jaedy/dev/pi-extras/lib/tool-display/thinking.ts" });
	r.update({
		isPartial: false,
		result: {
			content: [{ type: "text", text: "{}" }],
			details: {
				kind: "edit",
				path: "/home/jaedy/dev/pi-extras/lib/tool-display/thinking.ts",
				diffs: ["@@ -10,2 +10,2 @@\n-const a = 1;\n+const a = 2;\n+const b = 3;"],
				status: "ok",
			},
		},
	});
	const lines = r.lines(90);
	assert.match(lines[0] ?? "", /edit .*thinking\.ts/);
	assert.match(lines[0] ?? "", /\+2 -1/);
	assert.ok(!lines.some((l) => l.trim() === "{}"), `should not print raw '{}':\n${lines.join("\n")}`);
	assert.ok(lines.some((l) => l.includes("+const a = 2;")));
});

test("agy_edit renders the diffs that the Antigravity client stores, one for each file", () => {
	const r = row(agyRenderers(harness().kit, { name: "agy_edit" }), { path: "items.txt" });
	// Pi's own numbered form; a client from before kept both full texts, which have no diff to show.
	const diffs = [
		{ path: "items.txt", diff: " 1 one\n-2 two\n+2 TWO\n+3 three" },
		{ path: "old.txt", oldText: "a", newText: "b" },
	];
	r.update({ executionStarted: true, isPartial: false, result: { content: [{ type: "text", text: "Updated items.txt" }], details: { path: "items.txt", diffs } } });
	const lines = r.lines(90);
	assert.match(lines[0] ?? "", /\+2 -1/);
	assert.ok(lines.some((line) => line.includes("TWO")), lines.join("\n"));
});

test("agy_bash strips exit-code boilerplate and shows clean command output", () => {
	const h = harness();
	const r = row(agyRenderers(h.kit, { name: "agy_bash" }), { CommandLine: "git status --short" });
	r.update({
		isPartial: false,
		result: {
			content: [{ type: "text", text: "Command exited with code 0.\n\nCommand output:\n## main\nM lib/band/band.ts\n" }],
			details: { kind: "bash", command: "git status --short", status: "ok" },
		},
	});
	const lines = r.lines(90);
	assert.match(lines[0] ?? "", /\$ git status --short/);
	assert.ok(!lines.some((l) => l.includes("Command exited with code")), "strips exit boilerplate");
	assert.ok(!lines.some((l) => l.includes("Command output:")), "strips Command output header");
	assert.ok(lines.some((l) => l.includes("## main")));
});

test("agy_read shows line range summary with zero collapsed body lines", () => {
	const h = harness();
	const r = row(agyRenderers(h.kit, { name: "agy_read" }), { Path: "/home/jaedy/dev/pi-extras/lib/band/band.ts" });
	r.update({
		isPartial: false,
		result: {
			content: [{ type: "text", text: "Showing lines 1-46 of 391\nline 1\nline 2\n" }],
			details: { kind: "read", path: "/home/jaedy/dev/pi-extras/lib/band/band.ts", status: "ok" },
		},
	});
	const lines = r.lines(90);
	assert.equal(lines.length, 1, "collapsed agy_read stays on one band line");
	assert.match(lines[0] ?? "", /read .*band\.ts/);
	assert.match(lines[0] ?? "", /1-46 of 391/);
});

test("foreign MCP tool error extracts concise message and HTTP status from JSON payload", () => {
	const h = harness();
	const r = row(foreignRenderers(h.kit, { name: "postbox_search" }), { query: "pi-extras" });
	r.update({
		isPartial: false,
		isError: true,
		result: {
			content: [{ type: "text", text: 'Encountered error in tool execution: {\n  "error": "invalid search query",\n  "code": "http_400",\n  "status": 400\n}' }],
		},
	});
	const lines = r.lines(90);
	assert.ok(lines.some((l) => l.includes("invalid search query")), lines.join("\n"));
	assert.ok(lines.some((l) => l.includes("HTTP 400")), lines.join("\n"));
	assert.ok(!lines.some((l) => l.includes('"code": "http_400"')), "should not dump raw JSON fields");
});

test("review H1: conciseForeignError re-sanitizes JSON-escaped OSC 52, C1, and Bidi payloads", () => {
	const h = harness();
	const payload = '{"status":500,"error":"\\u001b]52;c;ZXZpbA==\\u0007\\u009b31mPWN\\u202eBIDI"}';
	const r = row(foreignRenderers(h.kit, { name: "mcp__test__op" }), {});
	r.update({ executionStarted: true, isPartial: false, isError: true, result: { content: [{ type: "text", text: payload }] } });
	const raw = r.lines(100).join("\n");
	assert.ok(!raw.includes("\x1b"), "must not leak raw ESC/OSC 52");
	assert.ok(!raw.includes("\x07"), "must not leak raw BEL");
	assert.ok(!raw.includes("\x9b"), "must not leak C1 CSI");
	assert.ok(!raw.includes("\u202e"), "must not leak Bidi RLO");
	assert.ok(raw.includes("HTTP 500:"), raw);
});

test("review H7 & M2: agyDiffStats counts unified diffs with numeric lines and agy_bash catches exit code without newline", () => {
	const h = harness();
	const diff = [
		"--- a/items.txt",
		"+++ b/items.txt",
		"@@ -1,2 +1,5 @@",
		"-old1",
		"-old2",
		"+alpha",
		"+beta",
		"+gamma",
		"+ 42 items",
		"+delta",
	].join("\n");
	const editRow = row(agyRenderers(h.kit, { name: "agy_edit" }), { path: "items.txt" });
	editRow.update({ executionStarted: true, isPartial: false, result: { content: [{ type: "text", text: "{}" }], details: { diff } } });
	assert.ok(editRow.lines(100)[0]!.includes("+5 -2"), `expected +5 -2, got: ${editRow.lines(100)[0]}`);

	const bashRow = row(agyRenderers(h.kit, { name: "agy_bash" }), { command: "false" });
	bashRow.update({ executionStarted: true, isPartial: false, result: { content: [{ type: "text", text: "Command exited with code 1." }] } });
	assert.ok(bashRow.lines(100)[0]!.includes("exit 1"), `expected exit 1 without trailing newline: ${bashRow.lines(100)[0]}`);
});
