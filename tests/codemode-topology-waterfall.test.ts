import assert from "node:assert/strict";
import test from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { PopupView } from "../lib/band/popup.ts";
import { listLines, type ListItem } from "../lib/tool-display/calls-view.ts";
import { codemodeRenderers } from "../lib/tool-display/codemode.ts";
import { extractCodemodeResult } from "../lib/tool-display/codemode-output.ts";
import { scriptResult } from "../lib/tool-display/codemode-view.ts";
import { NestedCalls } from "../lib/tool-display/nested.ts";
import { harness, row, text, theme } from "./support/tool-rows.ts";

const plain = (lines: readonly string[]) => lines.map((line) => stripTerminalSequences(line).trimEnd());

test("scriptResult and extractCodemodeResult strip ==> text 1/N <== and <console_output> delimiters while keeping rawModelText", () => {
	const rawMulti = "Script completed\nWall time 0.2 seconds\nOutput:\n\n==> text 1/3 <==\nFirst real line\n==> text 2/3 <==\nSecond real line";
	const parsed = scriptResult(rawMulti);
	assert.ok(parsed);
	assert.ok(parsed.output.trimStart().startsWith("First real line"), `got: ${JSON.stringify(parsed.output)}`);
	assert.ok(!parsed.output.includes("==> text 1/3 <=="));

	const extracted = extractCodemodeResult({ content: [{ type: "text", text: rawMulti }] });
	assert.ok(extracted.cleanOutput.trimStart().startsWith("First real line"));
	assert.ok(extracted.rawModelText.includes("==> text 1/3 <=="), "rawModelText preserved verbatim");

	const rawConsole = "Script completed\nWall time 1.2 seconds\nOutput:\n\n<console_output>\nActual result line\n</console_output>";
	assert.equal(scriptResult(rawConsole)?.output.trim(), "Actual result line");
	assert.equal(extractCodemodeResult({ content: [{ type: "text", text: rawConsole }] }).cleanOutput.trim(), "Actual result line");
});

test("codemode shows up to 6 calls inline without hiding edits, and collapses read bursts past 6", () => {
	const sixItems: ListItem[] = [
		{ key: "1", state: "ok", name: "read", target: "a.ts", startMs: 0, endMs: 40 },
		{ key: "2", state: "ok", name: "read", target: "b.ts", startMs: 5, endMs: 50 },
		{ key: "3", state: "ok", name: "read", target: "c.ts", startMs: 10, endMs: 45 },
		{ key: "4", state: "ok", name: "edit", target: "a.ts", startMs: 60, endMs: 110 },
		{ key: "5", state: "error", name: "bash", target: "npm test", startMs: 120, endMs: 900, tag: { text: "exit 1", color: "error" } },
		{ key: "6", state: "ok", name: "edit", target: "b.ts", startMs: 920, endMs: 960 },
	];
	const lines6 = plain(listLines(theme, sixItems, {
		width: 100, indent: 2, nowMs: 1_000, motion: "full", compactAt: 6, compactMode: "salience", showTopology: true,
	}));
	assert.equal(lines6.length, 6, `all 6 calls show inline:\n${lines6.join("\n")}`);
	assert.ok(!lines6.some((l) => l.includes("⋯")), "no hidden summary line at 6 calls");
	assert.ok(lines6[0]!.includes("╭"), `parallel wave top bracket:\n${lines6.join("\n")}`);
	assert.ok(lines6[1]!.includes("│"), `parallel wave mid bracket:\n${lines6.join("\n")}`);
	assert.ok(lines6[2]!.includes("╰"), `parallel wave end bracket:\n${lines6.join("\n")}`);
	assert.ok(lines6[5]!.includes("↳"), `error-to-recovery connector:\n${lines6.join("\n")}`);
	// Sequential edit + bash show staggered waterfall bars too
	assert.match(lines6[3]!, /[━╸╺]/, "sequential call keeps waterfall bar");
	assert.match(lines6[4]!, /[━╸╺]/, "bottleneck call keeps waterfall bar");

	// Past 6 calls: homogeneous read burst collapses into one row while edits & bash stay pinned
	const nineItems: ListItem[] = [
		...Array.from({ length: 6 }, (_, i) => ({
			key: `r${i}`, state: "ok" as const, name: "read", target: `lib/f${i}.ts`, startMs: 0, endMs: 50 + i * 5,
		})),
		{ key: "e1", state: "ok", name: "edit", target: "lib/f0.ts", startMs: 100, endMs: 140 },
		{ key: "e2", state: "ok", name: "edit", target: "lib/f1.ts", startMs: 150, endMs: 190 },
		{ key: "b1", state: "ok", name: "bash", target: "npm test", startMs: 200, endMs: 1_200 },
	];
	const lines9 = plain(listLines(theme, nineItems, {
		width: 100, indent: 2, nowMs: 1_300, motion: "full", compactAt: 6, compactMode: "salience", showTopology: true,
	}));
	const joined9 = lines9.join("\n");
	assert.match(joined9, /read\s*×6/, `read burst grouped:\n${joined9}`);
	assert.match(joined9, /edit.*lib\/f0\.ts/, "first edit pinned");
	assert.match(joined9, /edit.*lib\/f1\.ts/, "second edit pinned");
	assert.match(joined9, /bash.*npm test/, "bash pinned");
	assert.equal(lines9.length, 4, `9 calls collapse cleanly to 4 rows:\n${joined9}`);
});

test("topology brackets drop cleanly below 80 cols so narrow terminals keep target width", () => {
	const items: ListItem[] = [
		{ key: "1", state: "ok", name: "read", target: "settings.ts", startMs: 0, endMs: 40 },
		{ key: "2", state: "ok", name: "read", target: "thinking.ts", startMs: 5, endMs: 50 },
	];
	const narrow = plain(listLines(theme, items, {
		width: 44, indent: 2, nowMs: 100, motion: "full", compactAt: 6, compactMode: "salience", showTopology: true,
	}));
	assert.ok(!narrow.some((l) => l.includes("╭") || l.includes("╰")), narrow.join("\n"));
	assert.ok(narrow.every((l) => l.length <= 44));
});

test("NestedCalls exports and restores relative timing offsets so waterfalls survive reload", () => {
	let clock = 10_000;
	const live = new NestedCalls(() => clock);
	live.observe({ type: "tool_execution_start", parentToolCallId: "cm1", toolCallId: "cm1/1", toolName: "read", args: { path: "a.ts" } });
	clock += 10;
	live.observe({ type: "tool_execution_start", parentToolCallId: "cm1", toolCallId: "cm1/2", toolName: "read", args: { path: "b.ts" } });
	clock += 40;
	live.observe({ type: "tool_execution_end", parentToolCallId: "cm1", toolCallId: "cm1/1", toolName: "read", result: text("ok"), isError: false });
	clock += 20;
	live.observe({ type: "tool_execution_end", parentToolCallId: "cm1", toolCallId: "cm1/2", toolName: "read", result: text("ok"), isError: false });
	live.finish("cm1");

	const saved = live.exportTimings("cm1");
	assert.ok(saved, "exports saved timings");

	// Reopen session: Pi restores nestedCalls WITHOUT startedAt, then pi-extras restores timings
	const reloaded = new NestedCalls(() => 99_000);
	reloaded.restore("cm1", {
		calls: [
			{ id: "cm1/1", name: "read", args: '{"path":"a.ts"}', status: "ok", durationMs: 50 },
			{ id: "cm1/2", name: "read", args: '{"path":"b.ts"}', status: "ok", durationMs: 60 },
		],
	});
	reloaded.restoreTimings(saved);
	const calls = reloaded.get("cm1")?.calls ?? [];
	assert.equal(calls.length, 2);
	assert.equal(calls[0]!.startedAt, 10_000);
	assert.equal(calls[1]!.startedAt, 10_010);
});

test("clicking a finished codemode row with nested calls opens directly on the Waterfall/Calls inspector", () => {
	const h = harness();
	const calls = new NestedCalls(h.now);
	const r = row(codemodeRenderers({ ...h.kit, nestedCalls: (id) => calls.get(id) }, { name: "codemode" }), { code: "return 1;" }, "cm-click");
	calls.observe({ type: "tool_execution_start", parentToolCallId: "cm-click", toolCallId: "cm-click/1", toolName: "read", args: { path: "a.ts" } });
	h.advance(30);
	calls.observe({ type: "tool_execution_end", parentToolCallId: "cm-click", toolCallId: "cm-click/1", toolName: "read", result: text("ok"), isError: false });
	r.update({ executionStarted: true, isPartial: false, result: text("Script completed\nWall time 0.1 seconds\nOutput:\nok") });
	r.click();
	const source = h.popups[0];
	assert.ok(source);
	const view = new PopupView(theme, source);
	const activeTab = view.tabs().find((t) => t.active);
	assert.equal(activeTab?.key, "codemode:calls", `expected Calls/Waterfall tab active on click, got ${activeTab?.key}`);
});

test("review H5, H6 & M3: compacted list never emits orphaned brackets, keeps brackets at 76 cols, and counts burst weights", () => {
	const items: ListItem[] = [
		{ key: "0", state: "ok", name: "grep", target: "x", startMs: 0, endMs: 100, durationMs: 100 },
		{ key: "1", state: "ok", name: "read", target: "a.ts", startMs: 0, endMs: 100, durationMs: 100 },
		{ key: "2", state: "ok", name: "read", target: "b.ts", startMs: 10, endMs: 110, durationMs: 100 },
		{ key: "3", state: "error", name: "edit", target: "c.ts", startMs: 20, endMs: 120, durationMs: 100, note: { text: "boom", color: "error" } },
		{ key: "4", state: "ok", name: "bash", target: "cmd1", startMs: 150, endMs: 200, durationMs: 50 },
		{ key: "5", state: "ok", name: "bash", target: "cmd2", startMs: 210, endMs: 260, durationMs: 50 },
		{ key: "6", state: "ok", name: "bash", target: "cmd3", startMs: 270, endMs: 320, durationMs: 50 },
		{ key: "7", state: "ok", name: "bash", target: "cmd4", startMs: 330, endMs: 380, durationMs: 50 },
		{ key: "8", state: "ok", name: "bash", target: "cmd5", startMs: 390, endMs: 440, durationMs: 50 },
		{ key: "9", state: "ok", name: "bash", target: "cmd6", startMs: 450, endMs: 500, durationMs: 50 },
	];
	const rendered = listLines(theme, items, { width: 100, indent: 2, nowMs: 550, motion: "reduced", compactAt: 6, compactMode: "salience", showTopology: true }).map(stripTerminalSequences);
	// Item 3 (edit) has its overlapping siblings (items 1-2) hidden in `⋯ 2 earlier`; it must not draw an orphaned ╰ bracket!
	const editLine = rendered.find((l) => l.includes("edit") && l.includes("c.ts"));
	assert.ok(editLine && !editLine.includes("╰") && !editLine.includes("│"), `orphaned bracket on compacted row:\n${rendered.join("\n")}`);
	// Summary line must count the 2 underlying reads in the collapsed burst, not 1, beside the grep
	assert.ok(rendered[0]!.includes("3 earlier · 3 ok"), `expected underlying burst weight 2 in summary:\n${rendered[0]}`);

	// 80-col terminal passes ~76 cols after sheet/body margins: must keep ╭│╰ brackets
	const w76 = listLines(theme, items.slice(1, 4), { width: 76, indent: 2, nowMs: 200, motion: "reduced", showTopology: true }).map(stripTerminalSequences);
	assert.ok(w76.some((l) => l.includes("╭")) && w76.some((l) => l.includes("╰")), `expected topology brackets at width 76:\n${w76.join("\n")}`);
});

test("review M4: restoreTimings clamps negative offsets and bounds savedTimings map", () => {
	const store = new NestedCalls(() => 1_000);
	store.restoreTimings({ toolCallId: "neg", baseMs: 500, calls: [["c1", -50, -10], ["c2", 25, 15]] });
	store.restore("neg", { calls: [{ id: "c1", name: "read", status: "ok" }, { id: "c2", name: "read", status: "ok" }] });
	const restored = store.get("neg")?.calls ?? [];
	assert.equal(restored[0]!.startedAt, 500, "negative offset clamped to 0");
	assert.equal(restored[0]!.durationMs, 0, "negative duration clamped to 0");
});
