import assert from "node:assert/strict";
import test from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { codemodeRenderers } from "../lib/tool-display/codemode.ts";
import { NestedCalls } from "../lib/tool-display/nested.ts";
import { harness, row, text, theme } from "./support/tool-rows.ts";

const start = (id: string, parent = "script", name = "read") => ({ type: "tool_execution_start", toolCallId: id, parentToolCallId: parent, toolName: name, args: { path: "界😀/file" } });
const end = (id: string, error = false) => ({ type: "tool_execution_end", toolCallId: id, parentToolCallId: "script", toolName: "read", result: text(error ? "failed" : "contents"), isError: error });
const setup = () => {
	const h = harness();
	const calls = new NestedCalls(h.now);
	const kit = { ...h.kit, nestedCalls: (id: string) => calls.get(id) };
	const script = row(codemodeRenderers(kit, { name: "codemode" }), { code: "await tools.read({ path: '界😀/file' });" }, "script");
	return { ...h, calls, script };
};

test("eleven calls line up: one column each for names, targets, bars and times, in the row and the popup", () => {
	const h = setup();
	for (let index = 1; index <= 11; index++) {
		h.calls.observe(start(`script/${index}`));
		h.advance(10 * index);
		h.calls.observe({ ...end(`script/${index}`), toolCallId: `script/${index}` });
	}
	h.script.update({ executionStarted: true, isPartial: false, expanded: true, result: text("ok") });
	const calls = h.script.lines(100).filter((line) => /● read/.test(line));
	assert.equal(calls.length, 11, "expanded, every call has a line");
	assert.equal(new Set(calls.map((line) => line.indexOf("read"))).size, 1, "names start in one column");
	assert.equal(new Set(calls.map((line) => line.indexOf("界"))).size, 1, "targets start in one column");
	assert.equal(new Set(calls.map((line) => line.length)).size, 1, "times end at the right edge");
	assert.ok(h.script.click());
	const popup = h.popups[0];
	assert.ok(popup);
	const tabs = popup.tabs?.(0) ?? [];
	assert.deepEqual(tabs.map((tab) => [tab.label, tab.badge]), [["Output", undefined], ["Source", undefined], ["Calls", "11"]]);
	const callLines = popup.output(theme, 100, 2).map((line) => stripTerminalSequences(line)).filter((line) => /● read/.test(line));
	assert.equal(callLines.length, 11, "Calls tab lists every call");
	assert.equal(new Set(callLines.map((line) => line.indexOf("read"))).size, 1, "popup call names align");
	assert.equal(new Set(callLines.map((line) => line.indexOf("界"))).size, 1, "popup call targets align");
	assert.equal(new Set(callLines.map((line) => line.length)).size, 1, "popup call times align");
});

test("codemode observes actual nested calls, overlap and timing, never JS syntax", () => {
	const h = setup();
	h.script.update({ executionStarted: true });
	assert.match(h.script.lines()[0]!, /Running a script/);
	assert.equal(h.script.lines().length, 1, "does not guess execution from JS source");
	h.calls.observe(start("script/1"));
	h.advance(120);
	h.calls.observe(start("script/2", "script", "bash"));
	h.script.update({ executionStarted: true });
	const live = h.script.lines(100);
	assert.match(live[0]!, /Reading 1 file, running 1 command/, "the header uses present tense while live");
	const read = live.find((line) => line.includes("read"))!;
	const bash = live.find((line) => line.includes("bash"))!;
	assert.doesNotMatch(read + bash, /━/, "nothing has been waited for yet");
	h.advance(1_280);
	h.script.update({ executionStarted: true });
	const waited = h.script.lines(100);
	const bars = ["read", "bash"].map((name) => waited.find((line) => line.includes(name)) ?? "");
	assert.match(bars[0]!, /━/);
	assert.ok(bars[1]!.search(/[━╺]/) <= bars[0]!.lastIndexOf("━"), "the later call's bar starts where the first one still runs: they overlap");
	h.calls.observe(end("script/1"));
	h.calls.observe(end("script/2", true));
	h.script.update({ executionStarted: true, isPartial: false, result: text("script failed"), isError: true });
	const done = h.script.lines(100).join("\n");
	assert.match(done, /read.*1\.4s/);
	assert.match(done, /bash.*failed.*1\.2s/);
	assert.match(done, /╰ failed/, "the failure's first line is under its call");
	assert.ok(h.script.click());
	const popup = h.popups[0];
	assert.ok(popup);
	const tabs = popup.tabs?.(0) ?? [];
	assert.deepEqual(tabs.map((tab) => [tab.label, tab.badge]), [["Output", "err"], ["Source", undefined], ["Calls", "2"]]);
	assert.match(popup.output(theme, 80, 0).join("\n"), /script failed/);
	assert.match(popup.output(theme, 80, 1).join("\n"), /await tools.read/);
	assert.match(popup.output(theme, 80, 2).join("\n"), /contents|failed/);
});

test("nested records restore duration and unfinished status without guessed starts or overlap", () => {
	const h = setup();
	h.calls.restore("script", { complete: false, calls: [
		{ id: "script/1", name: "read", status: "ok", durationMs: 35 },
		{ id: "script/2", name: "bash", status: "unfinished" },
	] });
	h.script.update({ isPartial: false, result: text("result") });
	const lines = h.script.lines().join("\n");
	assert.match(lines, /read.*35ms/);
	assert.match(lines, /bash.*unfinished/);
	assert.match(lines, /incomplete/);
	assert.doesNotMatch(lines, /━|╸|╺/, "no start times, so no timing bars");
	assert.doesNotMatch(lines, /parallel|overlap|running|0ms|sequential/);
	assert.doesNotMatch(h.script.lines()[0]!, /\d+ms|\d+\.\ds/);
	h.script.click();
	const popup = h.popups[0];
	assert.ok(popup);
	assert.match(popup.output(theme, 80, 2).join("\n"), /not retained|not saved/);
});

test("older and foreign codemode tools fall back to their words and full script with no fake calls", () => {
	const h = harness();
	const tool = { name: "codemode", renderResult: () => ({ render: () => ["their result"], invalidate() {} }) };
	const script = row(codemodeRenderers(h.kit, tool), { code: "Promise.all([unrelated(), nope()]);\nreturn '界😀';" });
	script.update({ isPartial: false, expanded: true, result: text("foreign output") });
	assert.match(script.lines().join("\n"), /Promise.all/);
	assert.match(script.lines().join("\n"), /their result/);
	assert.doesNotMatch(script.lines().join("\n"), /ƒ\d|parallel|overlap|sequential/);
});

test("built-in streamed details are authoritative fallback, bounded and safe at narrow widths", () => {
	const h = setup();
	const calls = Array.from({ length: 12 }, (_, i) => ({ id: String(i), name: "read界😀", args: "{path: 'file'}", status: i === 11 ? "cancelled" : "ok", durationMs: i + 1 }));
	h.script.update({ executionStarted: true, isPartial: false, result: text("output", { calls }) });
	assert.ok(h.script.lines().length <= 12, h.script.lines().join("\n"));
	assert.match(h.script.lines().join("\n"), /⋯ 5 earlier · 5 ok/, "the calls past compactAt=6 fold into one earlier line with state counts");
	assert.match(h.script.lines().join("\n"), /stopped/, "the stopped call stays in view");
	for (const width of [1, 2, 4, 8, 20, 40]) {
		assert.ok(h.script.raw(width).every((line) => visibleWidth(line) <= width), `width ${width}`);
	}
});

test("nested descendants are not mistaken for parallel siblings and reduced motion stays steady", () => {
	const h = setup();
	h.calls.observe(start("script/1"));
	h.calls.observe(start("script/1/1", "script/1", "write"));
	assert.ok(h.calls.get("script")!.calls.every((call) => !call.overlapping));
	h.calls.observe(end("script/1"));
	h.calls.observe({ ...end("script/1/1"), parentToolCallId: "script/1" });
	h.calls.observe(start("script/2"));
	assert.ok(h.calls.get("script")!.calls.every((call) => !call.overlapping), "non-overlapping call lifetimes never receive an overlap label");
	const reduced = { ...h.kit, motion: () => "reduced" as const, nestedCalls: (id: string) => h.calls.get(id) };
	const script = row(codemodeRenderers(reduced, { name: "codemode" }), { code: "return 1;" }, "script");
	script.update({ executionStarted: true });
	assert.deepEqual(script.raw(), script.raw());
	h.advance(50);
	h.calls.observe(end("script/2", true));
	script.update({ executionStarted: true, isPartial: false, result: text("aborted", { calls: [{ id: "script/2", name: "read", status: "cancelled" }] }), isError: true });
	assert.match(script.lines().join("\n"), /read.*stopped/);
});

test("live nested output is bounded with honest truncation and omission notices", () => {
	const calls = new NestedCalls(() => 1);
	for (let i = 0; i < 12; i++) {
		calls.observe(start(`script/${i}`));
		calls.observe({ ...end(`script/${i}`), result: text("x".repeat(20_000)) });
	}
	const snapshot = calls.get("script")!;
	assert.ok(snapshot.calls.reduce((sum, call) => sum + (call.args?.length ?? 0) + (call.output?.length ?? 0), 0) < 70_000);
	assert.equal(snapshot.complete, true, "UI output snippets do not lose call bookkeeping");
	assert.ok(snapshot.calls.some((call) => call.output?.includes("truncated")));
	assert.ok(snapshot.calls.some((call) => call.output?.includes("omitted")));
});

test("completed huge nested reads do not show an incomplete history warning", () => {
	const h = setup();
	for (let i = 1; i <= 4; i++) {
		h.calls.observe(start(`script/${i}`));
		h.calls.observe({ ...end(`script/${i}`), result: text("x".repeat(20_000)) });
	}
	const saved = { complete: true, calls: Array.from({ length: 4 }, (_, i) => ({ id: `script/${i + 1}`, name: "read", status: "ok", arguments: { path: "fixture" } })) };
	h.script.update({ isPartial: false, result: { ...text("read complete"), nestedCalls: saved } });
	assert.equal(h.calls.get("script")!.complete, true);
	assert.doesNotMatch(h.script.lines().join("\n"), /incomplete/);
	h.script.click();
	const popup = h.popups[0];
	assert.ok(popup);
	assert.doesNotMatch(popup.details(), /incomplete/);
	// Move to the 4th call (whose output was truncated rather than omitted).
	assert.equal(popup.key?.("]", 2), true);
	assert.equal(popup.key?.("]", 2), true);
	assert.equal(popup.key?.("]", 2), true);
	assert.match(popup.output(theme, 80, 2).join("\n"), /nested output truncated/);
});

test("durable record loss remains incomplete even when live observations are complete", () => {
	const h = setup();
	h.calls.observe(start("script/1")); h.calls.observe(end("script/1"));
	h.script.update({ isPartial: false, result: { ...text("done"), nestedCalls: { complete: false, calls: [{ id: "script/1", name: "read", status: "ok" }] } } });
	assert.match(h.script.lines().join("\n"), /nested call record incomplete/);
});

test("durable completeness reconciles into live records, preserving previews and timing and notifying watchers", () => {
	const h = setup();
	h.calls.observe(start("script/1")); h.advance(30); h.calls.observe(end("script/1"));
	const live = h.calls.get("script")!;
	let notifications = 0;
	h.calls.watch("script", () => { notifications++; });
	h.calls.restore("script", { complete: false, calls: [{ id: "script/1", name: "read", status: "ok", durationMs: 30 }] });
	assert.equal(h.calls.get("script")!.complete, false);
	assert.deepEqual(h.calls.get("script")!.calls, live.calls, "retains live args, output, starts and durations");
	assert.equal(live.complete, true, "does not mutate the previous snapshot");
	assert.equal(notifications, 1);
	h.calls.restore("script", { complete: true, calls: [] });
	assert.equal(h.calls.get("script")!.complete, false, "does not erase earlier history loss");
	h.script.update({ isPartial: false, result: text("done") });
	assert.match(h.script.lines().join("\n"), /nested call record incomplete/);
	h.script.click();
	assert.match(h.popups[0]!.output(theme, 80, 2).join("\n"), /contents/);
});

test("a missing nested start remains incomplete even after receiving its result", () => {
	const h = setup();
	h.calls.observe(end("script/1"));
	h.script.update({ isPartial: false, result: text("done") });
	assert.equal(h.calls.get("script")!.complete, false);
	assert.match(h.script.lines().join("\n"), /nested call record incomplete/);
});

test("history caps and unfinished cancellation stay incomplete independently of snippet truncation", () => {
	for (const storage of ["live", "saved", "details"]) {
		const h = setup();
		const calls = Array.from({ length: 257 }, (_, i) => ({ id: `script/${i}`, name: "read", status: "ok" }));
		if (storage === "live") for (let i = 0; i < 257; i++) { h.calls.observe(start(`script/${i}`)); h.calls.observe(end(`script/${i}`)); }
		const record = { complete: true, calls };
		h.script.update({ isPartial: false, result: storage === "saved" ? { ...text("done"), nestedCalls: record } : text("done", storage === "details" ? record : undefined) });
		assert.match(h.script.lines().join("\n"), /nested call record incomplete/, storage);
	}
	const h = setup();
	h.calls.observe(start("script/1"));
	h.script.update({ isPartial: false, isError: true, result: text("cancelled") });
	assert.match(h.script.lines().join("\n"), /unfinished/);
	assert.match(h.script.lines().join("\n"), /nested call record incomplete/);
	assert.doesNotMatch(h.script.lines().join("\n"), /running|read.*done/);
});

test("nested tracking is bounded, ignores malformed records, preserves updates and closes unfinished live calls honestly", () => {
	let now = 100;
	const calls = new NestedCalls(() => now);
	calls.observe(start("script/1"));
	calls.observe({ ...start("script/1"), type: "tool_execution_update", partialResult: text("partial") });
	assert.equal(calls.get("script")!.calls.length, 1);
	now = 400;
	calls.finish("script");
	assert.equal(calls.get("script")!.calls[0]!.status, "unfinished");
	assert.equal(calls.get("script")!.calls[0]!.durationMs, 300);
	calls.restore("bad", { calls: [null, { id: "1", name: "x", status: "ok", durationMs: -1 }] });
	assert.equal(calls.get("bad")!.calls.length, 1);
	assert.equal(calls.get("bad")!.calls[0]!.durationMs, undefined);
	for (let i = 0; i < 300; i++) calls.observe(start(`many/${i}`, "many"));
	assert.equal(calls.get("many")!.calls.length, 256);
	assert.equal(calls.get("many")!.complete, false);
	calls.clear();
	assert.equal(calls.get("script"), undefined);
});
