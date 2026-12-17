import assert from "node:assert/strict";
import test from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { listLines, type ListItem } from "../lib/tool-display/calls-view.ts";
import * as codemodeMod from "../lib/tool-display/codemode.ts";
import { codemodeRenderers } from "../lib/tool-display/codemode.ts";
import { argGist, failureOf, itemOf, targetOf } from "../lib/tool-display/codemode-view.ts";
import { NestedCalls, type NestedCall } from "../lib/tool-display/nested.ts";
import { bashSpec } from "../lib/tool-display/shell.ts";
import { swarmSpec } from "../lib/tool-display/swarm.ts";
import { swarmLines, swarmTitle, type SwarmRunState, type SwarmRunView } from "../lib/tool-display/swarm-view.ts";
import { bandOf, toolRenderers } from "../lib/tool-display/tool.ts";
import { harness, row, text, theme } from "./support/tool-rows.ts";

const hasControl = (text: string) => /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text);

test("F1: codemode-view and calls-view strip ANSI/OSC escapes decoded by JSON.parse", () => {
	// JSON.parse turns \\u001b and \\u0007 into raw ESC/BEL (OSC 52 / CSI injection).
	const injectedArgs = JSON.stringify({
		command: "\x1b]52;c;cHdu\x07\x1b[31mrm -rf /\x1b[0m",
	});
	const target = targetOf("bash", injectedArgs);
	assert.equal(hasControl(target.text ?? ""), false, `targetOf leaked escapes: ${JSON.stringify(target.text)}`);
	assert.equal(target.text, "rm -rf /");

	const gist = argGist(injectedArgs);
	assert.equal(hasControl(gist ?? ""), false, `argGist leaked escapes: ${JSON.stringify(gist)}`);

	// Also test path, subagent, message, and calls-view direct item sanitization.
	const item = itemOf({
		id: "1",
		name: "bash\x1b[31m",
		status: "error",
		args: JSON.stringify({ command: "\x1b]0;pwned\x07ls" }),
		error: "\x1b]52;c;abc\x07bad\nCommand exited with code 2",
	}, undefined);
	assert.equal(hasControl(item.name), false);
	assert.equal(hasControl(item.target ?? ""), false);
	assert.equal(hasControl(item.note?.text ?? ""), false);

	const direct: ListItem[] = [{
		key: "x",
		state: "error",
		name: "\x1b[31mbash\x1b[0m",
		target: "\x1b]52;c;abc\x07echo hi",
		tag: { text: "\x1b[31mfailed\x1b[0m", color: "error" },
		note: { text: "\x1b]8;;https://evil.test\x07click\x1b]8;;\x07", color: "error" },
		startMs: 0,
		endMs: 100,
	}];
	const rendered = listLines(theme, direct, { width: 100, indent: 4, nowMs: 100, motion: "full" }).join("\n");
	// stripTerminalSequences removes theme's own SGR; raw OSC or injected payload must never be present.
	assert.doesNotMatch(rendered, /52;c;|evil\.test|pwned/);
	assert.equal(hasControl(stripTerminalSequences(rendered)), false);
});

test("F2: swarm-view strips ANSI/OSC escapes and compactModel does not break on ANSI '['", () => {
	const run: SwarmRunView = {
		id: "s-inj",
		name: "\x1b]52;c;pwn\x07audit\x1b[31m",
		state: "done",
		phase: "Scout",
		phases: ["\x1b[31mScout\x1b[0m"],
		startedAt: 1_000,
		endedAt: 2_000,
		stopReason: "\x1b]0;title\x07done",
		agents: [{
			seq: 1,
			label: "\x1b]52;c;x\x07check route",
			phase: "\x1b[31mScout\x1b[0m",
			model: "\x1b[31mflash\x1b[0m",
			modelLabel: "\x1b[31mflash\x1b[0m",
			vote: false,
			state: "failed",
			reason: "\x1b]52;c;y\x07provider 429",
			units: 0.01,
			startedAt: 1_000,
			endedAt: 1_500,
		}],
		plan: {
			name: "\x1b[31maudit\x1b[0m",
			agents: "1 agent",
			phases: ["Scout"],
			models: ["\x1b[32mflash\x1b[0m ×12 (provider/flash) ≈ 0.1 units"],
			caps: "10 agents",
			files: "read-only",
			web: "web off",
			sandbox: "strict",
			warnings: ["\x1b]52;c;z\x07watch out"],
		},
		counts: () => ({ done: 0, total: 1, live: 0 }),
		total: () => 1,
		goUse: () => ({ units: 0.01, cap: 1 }),
	};
	const title = swarmTitle(run).map((seg) => seg.text).join("");
	assert.equal(hasControl(title), false, `swarmTitle leaked: ${JSON.stringify(title)}`);
	assert.doesNotMatch(title, /52;c;/);

	const out = swarmLines(theme, run, { width: 80, indent: 4, now: 2_000, motion: "full", expanded: false }).join("\n");
	assert.doesNotMatch(out, /52;c;|\]0;title/);
	assert.equal(hasControl(stripTerminalSequences(out)), false);
	assert.match(stripTerminalSequences(out), /models +flash×12/, stripTerminalSequences(out));
});

test("F6: listLines does not throw RangeError on NaN or Infinity timestamps", () => {
	const items: ListItem[] = [
		{ key: "1", state: "ok", name: "bash", target: "a", startMs: Number.NaN, endMs: 100 },
		{ key: "2", state: "ok", name: "bash", target: "b", startMs: 0, endMs: Number.NaN },
		{ key: "3", state: "running", name: "bash", target: "c", startMs: Number.POSITIVE_INFINITY },
		{ key: "4", state: "ok", name: "bash", target: "d", durationMs: Number.NaN },
	];
	assert.doesNotThrow(() => listLines(theme, items, { width: 100, indent: 4, nowMs: Number.NaN, motion: "full" }));
	assert.doesNotThrow(() => listLines(theme, items, { width: 100, indent: 4, nowMs: 1_000, motion: "full", compactAt: 1 }));
});

test("F7: calls-view fit(fromStart=true) does not split UTF-16 surrogate pairs on emoji paths", () => {
	const items: ListItem[] = [{
		key: "1",
		state: "ok",
		name: "read",
		target: "/home/user/projects/🔥🚀🎉/subdir/file-name.ts",
		cutStart: true,
		startMs: 0,
		endMs: 40,
	}];
	for (let width = 20; width <= 55; width++) {
		const rendered = stripTerminalSequences(listLines(theme, items, { width, indent: 4, nowMs: 100, motion: "full" })[0] ?? "");
		// Lone high or low surrogates must never appear.
		assert.equal(/[\ud800-\udfff]/.test(rendered.replace(/\p{Extended_Pictographic}/gu, "")), false, `width ${width} split surrogate: ${JSON.stringify(rendered)}`);
		assert.ok(visibleWidth(rendered) <= width, `width ${width}: ${visibleWidth(rendered)}`);
	}
});

test("F10: swarmLines guards width <= 0 and never overflows narrow widths", () => {
	const run: SwarmRunView = {
		id: "s-narrow",
		name: "audit",
		state: "done",
		phase: "Scout",
		phases: ["Scout"],
		startedAt: 0,
		endedAt: 1_000,
		stopReason: "finished cleanly",
		agents: [],
		plan: {
			name: "audit",
			agents: "4 agents",
			phases: ["Scout"],
			models: ["flash ×4"],
			caps: "4 agents",
			files: "read-only",
			web: "web off",
			sandbox: "strict",
			warnings: ["warning text"],
		},
		counts: () => ({ done: 4, total: 4, live: 0 }),
		total: () => 4,
		goUse: () => ({ units: 0.1, cap: 1 }),
	};
	assert.deepEqual(swarmLines(theme, run, { width: 0, indent: 4, now: 1_000, motion: "full", expanded: false }), []);
	assert.deepEqual(swarmLines(theme, run, { width: -5, indent: 4, now: 1_000, motion: "full", expanded: true }), []);
	for (const width of [1, 3, 8, 12, 20]) {
		for (const expanded of [false, true]) {
			const lines = swarmLines(theme, run, { width, indent: 4, now: 1_000, motion: "full", expanded });
			assert.ok(lines.every((line) => visibleWidth(line) <= width), `width ${width} expanded=${expanded}:\n${lines.map(stripTerminalSequences).join("\n")}`);
		}
	}
});

test("F12: failureOf falls back to call.output when call.error is empty string", () => {
	const call = { id: "1", name: "bash", status: "error", error: "", output: "permission denied\nCommand exited with code 1" } as NestedCall;
	assert.deepEqual(failureOf(call), {
		tag: { text: "failed · exit 1", color: "error" },
		note: { text: "permission denied", color: "error" },
	});
});

test("F3: background swarm row keeps animating after agent turn ends (busy=false) and stops once swarm ends", () => {
	let busy = true;
	let state: SwarmRunState = "running";
	let endedAt: number | undefined;
	const run: SwarmRunView = {
		id: "bg-1",
		name: "audit",
		get state() { return state; },
		phase: "Scout",
		phases: ["Scout"],
		startedAt: 1_000,
		get endedAt() { return endedAt; },
		agents: [],
		counts: () => ({ done: 0, total: 4, live: state === "running" ? 2 : 0 }),
		total: () => 4,
		goUse: () => ({ units: 0.1, cap: 1 }),
	};
	const h = harness();
	h.advance(1_000 - h.now());
	const kit = { ...h.kit, busy: () => busy };
	const spec = swarmSpec({ name: "swarm" }, { runOf: (id) => (id === "bg-1" ? run : undefined) });
	const script = row(toolRenderers(kit, spec), { script: "…" }, "swarm-bg");
	script.update({ executionStarted: true });
	h.advance(40);
	script.update({ executionStarted: true, isPartial: false, result: text("Started.", { id: "bg-1" }) });
	script.lines(80);
	assert.equal(h.running(), true, "animates while busy");
	// Agent turn ends: busy becomes false, but background swarm still runs.
	busy = false;
	h.advance(120);
	h.tick();
	assert.equal(h.running(), true, "background swarm must not freeze when agent turn ends");
	// Once swarm ends, even without another render, the next tick stops frames cleanly.
	state = "done";
	endedAt = 2_000;
	h.advance(120);
	h.tick();
	assert.equal(h.running(), false, "stops frames once background swarm finishes");
});

test("F4: background swarm that later fails or stops updates its band outcome from ok to fail/aborted", () => {
	let state: SwarmRunState = "running";
	let endedAt: number | undefined;
	const run: SwarmRunView = {
		id: "bg-2",
		name: "audit",
		get state() { return state; },
		phase: "Scout",
		phases: ["Scout"],
		startedAt: 1_000,
		get endedAt() { return endedAt; },
		stopReason: "script error",
		agents: [],
		counts: () => ({ done: 0, total: 4, live: state === "running" ? 1 : 0 }),
		total: () => 4,
		goUse: () => ({ units: 0.1, cap: 1 }),
	};
	const h = harness();
	h.advance(1_000 - h.now());
	const spec = swarmSpec({ name: "swarm" }, { runOf: (id) => (id === "bg-2" ? run : undefined) });
	const script = row(toolRenderers(h.kit, spec), { script: "…" }, "swarm-fail");
	script.update({ executionStarted: true });
	h.advance(40);
	// Tool call itself succeeded (isError: false) while swarm started running.
	script.update({ executionStarted: true, isPartial: false, isError: false, result: text("Started.", { id: "bg-2" }) });
	script.lines(80);
	// Later, background swarm fails without renderResult being called again.
	state = "failed";
	endedAt = 5_000;
	h.advance(5_000);
	const view = {
		kit: h.kit,
		context: { args: { script: "…" }, toolCallId: "swarm-fail", state: {}, lastComponent: undefined, cwd: "/tmp", executionStarted: true, argsComplete: true, isPartial: false, expanded: false, isError: false, invalidate() {} },
		row: { startedAt: 1_000, endedAt: 1_040, outcome: "ok" as const },
		theme,
		paint: { fg: (_k: string, s: string) => s, bold: (s: string) => s },
		result: text("Started.", { id: "bg-2" }),
		now: 6_000,
	};
	assert.deepEqual(bandOf(spec, view, 80).phase, { kind: "done", outcome: "fail", sinceMs: 4_960 });
	state = "stopped";
	assert.deepEqual(bandOf(spec, view, 80).phase, { kind: "done", outcome: "aborted", sinceMs: 4_960 });
});

test("F8: script error caret aligns under tabs and wide CJK characters, and narrow sourceLines does not drop characters", () => {
	const checkCaret = (code: string, col: number, expectedChar: string) => {
		const h = harness();
		const calls = new NestedCalls(h.now);
		const kit = { ...h.kit, nestedCalls: (id: string) => calls.get(id) };
		const script = row(codemodeRenderers(kit, { name: "codemode" }), { code }, "s");
		calls.observe({ type: "tool_execution_start", toolCallId: "s/1", parentToolCallId: "s", toolName: "bash", args: { command: "true" } });
		calls.observe({ type: "tool_execution_end", toolCallId: "s/1", parentToolCallId: "s", toolName: "bash", result: text("ok"), isError: false });
		const errText = `Script failed\nWall time 0.1 seconds\nOutput:\nScript error:\nTypeError: boom\n    at <anonymous> (codemode.js:1:${col})`;
		for (const expanded of [false, true]) {
			script.update({ executionStarted: true, isPartial: false, expanded, isError: true, result: text(errText) });
			const lines = script.lines(80);
			const caretIdx = lines.findIndex((line) => /^\s+\^$/.test(line));
			assert.ok(caretIdx > 0, `expanded=${expanded}:\n${lines.join("\n")}`);
			const srcLine = lines[caretIdx - 1]!;
			const caretVisualCol = lines[caretIdx]!.indexOf("^");
			// Walk srcLine by visual width to find the character directly above the caret.
			let visual = 0;
			let charAt = "";
			for (const ch of srcLine) {
				if (visual === caretVisualCol) { charAt = ch; break; }
				visual += visibleWidth(ch);
			}
			assert.equal(charAt, expectedChar, `expanded=${expanded}: caret at ${caretVisualCol} landed on "${charAt}" instead of "${expectedChar}"\n${srcLine}\n${lines[caretIdx]}`);
		}
	};
	// Tab before return: \t (1 char -> 2 spaces), "return a." (9 chars), "b" is raw col 11.
	checkCaret("\treturn a.bad;", 11, "b");
	// CJK wide chars: "const 名前 = a." is 13 UTF-16 code units, "b" is raw col 14.
	checkCaret("const 名前 = a.bad;", 14, "b");

	// Narrow width (< prefixWidth + 8) must still preserve all source characters across wrapped lines.
	const h = harness();
	const calls = new NestedCalls(h.now);
	const kit = { ...h.kit, nestedCalls: (id: string) => calls.get(id) };
	const script = row(codemodeRenderers(kit, { name: "codemode" }), { code: "const xyz = 98765;" }, "s");
	calls.observe({ type: "tool_execution_start", toolCallId: "s/1", parentToolCallId: "s", toolName: "bash", args: { command: "true" } });
	calls.observe({ type: "tool_execution_end", toolCallId: "s/1", parentToolCallId: "s", toolName: "bash", result: text("ok"), isError: false });
	script.update({ executionStarted: true, isPartial: false, expanded: true, result: text("Script completed\nWall time 0.1 seconds\nOutput:\nok") });
	const narrow = script.lines(12);
	assert.ok(script.raw(12).every((line) => visibleWidth(line) <= 12));
	const srcBlock = narrow.slice(1, narrow.indexOf("")).map((line) => line.slice(7)).join("");
	assert.ok(srcBlock.includes("98765;"), `narrow sourceLines dropped characters: "${srcBlock}"\n${narrow.join("\n")}`);
});

test("F11: codemode body does not fabricate result when undefined and refreshes cloned details if mutated", () => {
	const h = harness();
	const calls = new NestedCalls(h.now);
	const kit = { ...h.kit, nestedCalls: (id: string) => calls.get(id) };
	const seen: unknown[] = [];
	const builtin = (...args: unknown[]) => {
		seen.push(args[0]);
		const r = args[0] as { details?: { note?: string } } | undefined;
		return { render: () => [r?.details?.note ?? "none"], invalidate() {} };
	};
	const spec = codemodeMod.codemodeSpec({ name: "codemode", renderResult: builtin });
	calls.observe({ type: "tool_execution_start", toolCallId: "s/1", parentToolCallId: "s", toolName: "bash", args: { command: "ls" } });
	const baseView = {
		kit,
		context: { args: { code: "x" }, toolCallId: "s", state: {}, lastComponent: undefined, cwd: "/tmp", executionStarted: true, argsComplete: true, isPartial: true, expanded: false, isError: false, invalidate() {} },
		row: {},
		theme,
		paint: { fg: (_k: string, s: string) => s, bold: (s: string) => s },
		result: undefined,
		now: 100,
	};
	// When view.result is undefined, foreign fallback must not receive a fabricated { details: undefined } object.
	spec.body(baseView, 80);
	assert.equal(seen.length, 0, "undefined result must not invoke foreign renderResult with fabricated object");

	// When a foreign tool mutates details in place, withoutCalls must reflect the mutation.
	const details: { calls: unknown[]; note: string } = { calls: [{ id: "s/1", name: "bash", status: "running" }], note: "first" };
	const resView = { ...baseView, result: { content: [], details } };
	assert.deepEqual(spec.body(resView, 80), ["first"]);
	details.note = "second";
	assert.deepEqual(spec.body(resView, 80), ["second"]);
});

test("F14: unused wholeKinds dead code is removed from codemode.ts", () => {
	assert.equal("wholeKinds" in codemodeMod, false);
});

test("F15: codemode outputLines stays within width even at ultra-narrow widths (1..16)", () => {
	const h = harness();
	const calls = new NestedCalls(h.now);
	const kit = { ...h.kit, nestedCalls: (id: string) => calls.get(id) };
	const spec = codemodeMod.codemodeSpec({ name: "codemode" });
	calls.observe({ type: "tool_execution_start", toolCallId: "s/1", parentToolCallId: "s", toolName: "bash", args: { command: "ls" } });
	calls.observe({ type: "tool_execution_end", toolCallId: "s/1", parentToolCallId: "s", toolName: "bash", result: text("ok"), isError: false });
	const output = "hello world line one\nline two\nline three\nline four\nline five";
	const view = {
		kit,
		context: { args: { code: "return 'a';" }, toolCallId: "s", state: {}, lastComponent: undefined, cwd: "/tmp", executionStarted: true, argsComplete: true, isPartial: false, expanded: false, isError: false, invalidate() {} },
		row: {},
		theme,
		paint: { fg: (_k: string, s: string) => s, bold: (s: string) => s },
		result: text(`Script completed\nWall time 0.1 seconds\nOutput:\n${output}`),
		now: 100,
	};
	for (const width of [0, 1, 2, 5, 8, 12, 16]) {
		const body = spec.body(view, width);
		assert.ok(body.every((line) => visibleWidth(line) <= Math.max(0, width)), `width ${width} overflowed:\n${body.map(stripTerminalSequences).join("\n")}`);
	}
});

test("R2-1a: background swarm invalidates once when its run ends so Pi repaints the settled band", () => {
	let state: SwarmRunState = "running";
	let endedAt: number | undefined;
	let busy = true;
	const run: SwarmRunView = {
		id: "bg-r2",
		name: "audit",
		get state() { return state; },
		phase: "Scout",
		phases: ["Scout"],
		startedAt: 1_000,
		get endedAt() { return endedAt; },
		stopReason: "script error",
		agents: [],
		counts: () => ({ done: 0, total: 2, live: state === "running" ? 1 : 0 }),
		total: () => 2,
		goUse: () => ({ units: 0.1, cap: 1 }),
	};
	const h = harness();
	const kit = { ...h.kit, motion: () => "reduced" as const, busy: () => busy };
	const spec = swarmSpec({ name: "swarm" }, { runOf: (id) => (id === "bg-r2" ? run : undefined) });
	const r = row(toolRenderers(kit, spec), { script: "…" }, "swarm-r2");
	r.update({ executionStarted: true });
	h.advance(40);
	r.update({ executionStarted: true, isPartial: false, isError: false, result: text("Started.", { id: "bg-r2" }) });
	assert.match(r.lines(80)[0]!, /1 live/);
	busy = false;
	// Transition to failed while idle; the next tick must invalidate once so the cached Slot repaints.
	const beforeInv = r.invalidations();
	state = "failed";
	endedAt = 1_160;
	h.advance(120);
	h.tick();
	assert.ok(r.invalidations() > beforeInv, "ending ownClock must invalidate once before stopping frames");
	assert.equal(h.running(), false, "clock must stop after reduced-motion terminal state");
	assert.match(r.lines(80)[0]!, /failed/);
});

test("R2-1b: finished single bash call keeps its finish flash animation alive across ticks", () => {
	const h = harness();
	const r = row(toolRenderers(h.kit, bashSpec), { command: "echo hi" }, "bash-r2");
	r.update({ executionStarted: true });
	h.advance(50);
	r.update({ executionStarted: true, isPartial: false, isError: false, result: text("hi") });
	const peak = r.raw(80)[0]!;
	assert.equal(h.running(), true, "finish flash must arm the clock");
	const inv0 = r.invalidations();
	h.advance(120);
	h.tick();
	assert.ok(r.invalidations() > inv0, "bash finish flash must stay alive across ticks instead of stopping at tick 1");
	assert.equal(h.running(), true, "finish flash must remain armed at 120ms");
	h.advance(900);
	h.tick();
	assert.notEqual(r.raw(80)[0], peak, "bash band must settle past peak flash");
});

test("R2-2: swarmSpec().label() strips ANSI and OSC escape sequences from run.name", () => {
	const run: SwarmRunView = {
		id: "esc-lbl",
		name: "\x1b]52;c;cHdu\x07audit\x1b[2J",
		state: "done",
		phase: "Done",
		phases: ["Done"],
		startedAt: 0,
		endedAt: 100,
		agents: [],
		counts: () => ({ done: 0, total: 0, live: 0 }),
		total: () => 0,
		goUse: () => ({ units: 0 }),
	};
	const h = harness();
	const spec = swarmSpec({ name: "swarm" }, { runOf: (id) => (id === "esc-lbl" ? run : undefined) });
	const view = {
		kit: h.kit,
		context: { args: {}, toolCallId: "s", state: {}, lastComponent: undefined, cwd: "/tmp", executionStarted: true, argsComplete: true, isPartial: false, expanded: false, isError: false, invalidate() {} },
		row: {},
		theme,
		paint: { fg: (_k: string, s: string) => s, bold: (s: string) => s },
		result: text("ok", { id: "esc-lbl" }),
		now: 100,
	};
	const lbl = spec.label(view);
	assert.equal(hasControl(lbl), false, `swarmSpec.label leaked escapes: ${JSON.stringify(lbl)}`);
	assert.equal(lbl, "swarm audit");
});
