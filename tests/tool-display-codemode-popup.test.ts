import assert from "node:assert/strict";
import test from "node:test";
import {
	resetCapabilitiesCache,
	setCapabilities,
	stripTerminalSequences,
	visibleWidth,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { PopupView, type PopupSource } from "../lib/band/popup.ts";
import { Sheet } from "../lib/band/sheet.ts";
import { codemodeRenderers } from "../lib/tool-display/codemode.ts";
import {
	invokeDrillTarget,
	shareDrillHandler,
	type NestedDrillTarget,
} from "../lib/tool-display/codemode-output.ts";
import { NestedCalls } from "../lib/tool-display/nested.ts";
import * as nested from "../lib/tool-display/nested.ts";
import { harness, row, text, theme } from "./support/tool-rows.ts";

const start = (id: number, name = "read", args: Record<string, unknown> = { path: `cell-${id}` }) => ({
	type: "tool_execution_start",
	parentToolCallId: "script",
	toolCallId: `script/${id}`,
	toolName: name,
	args,
});
const end = (id: number, output = `nested-${id}`, isError = false, name = "read") => ({
	type: "tool_execution_end",
	parentToolCallId: "script",
	toolCallId: `script/${id}`,
	toolName: name,
	result: text(output),
	isError,
});
const bare = (lines: readonly string[]) => lines.map((line) => stripTerminalSequences(line).trimEnd());
const flushMicrotasks = async () => { await Promise.resolve(); await Promise.resolve(); };

function makePngBase64(widthPx: number, heightPx: number): string {
	const buf = Buffer.alloc(33);
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
	buf.writeUInt32BE(13, 8);
	buf.write("IHDR", 12, "ascii");
	buf.writeUInt32BE(widthPx, 16);
	buf.writeUInt32BE(heightPx, 20);
	buf[24] = 8;
	buf[25] = 2;
	return buf.toString("base64");
}

function setup(code = "return 1;", tool: { name: string; renderResult?: (...args: unknown[]) => { render(w: number): string[]; invalidate(): void } } = { name: "codemode" }, kitExtra: Record<string, unknown> = {}) {
	const h = harness();
	const calls = new NestedCalls(h.now);
	const args = { code };
	const script = row(codemodeRenderers({ ...h.kit, nestedCalls: (id) => calls.get(id), ...kitExtra }, tool), args, "script");
	script.update({ executionStarted: true });
	script.click();
	const source = h.popups[0];
	assert.ok(source, "expected popup source");
	return { ...h, calls, script, source, args, view: new PopupView(theme, source) };
}

const copied = (source: PopupSource, selected: number, key: string) =>
	source.copies?.(selected).find((copy) => copy.key === key)?.text();

const mouseClick = (x: number, y: number): TuiMouseEvent => ({
	type: "click",
	button: "left",
	x,
	y,
	screenX: x,
	screenY: y,
	width: 80,
	height: 24,
	shift: false,
	alt: false,
	ctrl: false,
});

test("horizontal tabs render Output, Source, Calls (N), and optional Images (K) with zero vertical head", () => {
	const h = setup("const x = 1;\nreturn x;");
	for (let id = 1; id <= 3; id++) { h.calls.observe(start(id)); h.calls.observe(end(id)); }
	h.script.update({
		executionStarted: true,
		isPartial: false,
		result: text("Script completed\nWall time 0.3 seconds\nOutput:\n# Summary\n\nAll **good**."),
	});
	const view = new PopupView(theme, h.source);
	const tabs = view.tabs();
	assert.deepEqual(tabs.map((t) => ({ key: t.key, label: t.label, badge: t.badge, active: t.active })), [
		{ key: "codemode:output", label: "Output", badge: undefined, active: false },
		{ key: "codemode:source", label: "Source", badge: undefined, active: false },
		{ key: "codemode:calls", label: "Calls", badge: "3", active: true },
	]);
	assert.deepEqual(bare(view.head(80, 12)), [], "no redundant vertical head lines when complete");
	assert.equal(view.step, 2, "script with nested calls opens directly on Calls/Waterfall");

	// Adding images appends the 4th Images tab with count badge.
	const png = makePngBase64(320, 200);
	h.script.update({
		executionStarted: true,
		isPartial: false,
		result: {
			content: [
				{ type: "text", text: "Script completed\nWall time 0.4 seconds\nOutput:\n[Image saved to /tmp/shot.png]" },
				{ type: "image", data: png, mimeType: "image/png" },
			],
		},
	});
	assert.deepEqual(view.tabs().map((t) => [t.key, t.label, t.badge]), [
		["codemode:output", "Output", undefined],
		["codemode:source", "Source", undefined],
		["codemode:calls", "Calls", "3"],
		["codemode:images", "Images", "1"],
	]);
});

test("firstStep opens Calls on script with nested calls, Output with caret on script error, and Calls focused on first failing nested call", () => {
	// 1. Normal finished script with nested calls -> Calls/Waterfall (2)
	const normal = setup("return 42;");
	normal.calls.observe(start(1)); normal.calls.observe(end(1));
	normal.script.update({ executionStarted: true, isPartial: false, result: text("Script completed\nWall time 0.1s\nOutput:\n42") });
	assert.equal(normal.source.firstStep(), 2);

	// 1b. Pure-JS script with zero nested calls -> Output (0)
	const pureJs = setup("return 42;");
	pureJs.script.update({ executionStarted: true, isPartial: false, result: text("Script completed\nWall time 0.1s\nOutput:\n42") });
	assert.equal(pureJs.source.firstStep(), 0);

	// 2. Script error -> Output (0) showing formatted error + failing source line + caret
	const code = "const a = 1;\nconst b = undefined;\nreturn b.foo();";
	const errRun = setup(code);
	errRun.calls.observe(start(1)); errRun.calls.observe(end(1, "boom", true));
	errRun.script.update({
		executionStarted: true,
		isPartial: false,
		isError: true,
		result: text("Script failed\nWall time 0.1 seconds\nOutput:\nScript error:\nTypeError: Cannot read properties of undefined (reading 'foo')\n    at <anonymous> (codemode.js:3:10)\n\nTool calls made before the failure (they are not undone): read (error)"),
	});
	assert.equal(errRun.source.firstStep(), 0, "script error opens on Output even when a nested call failed");
	assert.equal(errRun.source.tabs?.(0)?.[0]?.badge, "err");
	const errLines = bare(errRun.source.output(theme, 80, 0));
	assert.ok(errLines.some((l) => l.includes("TypeError")), errLines.join("\n"));
	assert.ok(errLines.some((l) => l.includes("codemode.js:3:10")), errLines.join("\n"));
	assert.ok(errLines.some((l) => l.includes("return b.foo();")), `failing source line missing:\n${errLines.join("\n")}`);
	assert.ok(errLines.some((l) => /^\s+\^$/.test(l)), `caret missing:\n${errLines.join("\n")}`);

	// 3. Nested call failed without a script error -> Calls (2) focused on the first failing call (call #2)
	const nestedFail = setup("await tools.read({ path: 'a' }); await tools.bash({ command: 'false' });");
	nestedFail.calls.observe(start(1, "read", { path: "a" })); nestedFail.calls.observe(end(1, "ok-1", false, "read"));
	nestedFail.calls.observe(start(2, "bash", { command: "false" })); nestedFail.calls.observe(end(2, "bad-2\nCommand exited with code 1", true, "bash"));
	nestedFail.script.update({
		executionStarted: true,
		isPartial: false,
		isError: false,
		result: text("Script completed\nWall time 0.2s\nOutput:\nrecovered"),
	});
	assert.equal(nestedFail.source.firstStep(), 2, "failed nested call without script error opens on Calls");
	const callsText = bare(nestedFail.source.output(theme, 80, 2)).join("\n");
	assert.match(callsText, /▸.*bash/, "first failing call is highlighted");
	assert.match(callsText, /bad-2/, "detail shows the focused failing call's error");
});

test("Output tab renders Markdown, pretty JSON, toggles raw mode with 'r', and provides clean copy output vs copy raw", async () => {
	const rawPayload = 'Script completed\nWall time 0.2 seconds\nOutput:\n{"status":"ok","items":[1,2]}';
	const h = setup("return { status: 'ok', items: [1, 2] };");
	h.calls.observe(start(1)); h.calls.observe(end(1));
	h.script.update({ executionStarted: true, isPartial: false, result: text(rawPayload) });

	// Formatted JSON mode by default
	const formatted = bare(h.source.output(theme, 80, 0)).join("\n");
	assert.ok(formatted.includes('"status": "ok"'), `expected pretty JSON:\n${formatted}`);
	assert.ok(!formatted.includes("Script completed"), "envelope must be stripped in formatted mode");
	assert.ok(h.source.keys?.(0).some((k) => k.key === "r" && k.label === "raw"));

	// Copy output strips envelope; copy raw keeps verbatim model text; copy script copies script.
	assert.equal(copied(h.source, 0, "o"), '{"status":"ok","items":[1,2]}');
	assert.equal(copied(h.source, 0, "w"), rawPayload);
	assert.equal(copied(h.source, 0, "c"), "return { status: 'ok', items: [1, 2] };");

	// Press 'r' -> raw mode with badge "raw" and footer hint "formatted"
	assert.equal(h.source.key?.("r", 0), true);
	assert.equal(h.source.tabs?.(0)?.[0]?.badge, "raw");
	assert.ok(h.source.keys?.(0).some((k) => k.key === "r" && k.label === "formatted"));
	const rawLines = bare(h.source.output(theme, 80, 0)).join("\n");
	assert.ok(rawLines.includes("Raw model payload"), rawLines);
	assert.ok(rawLines.includes("Script completed"), rawLines);

	// Press 'r' again -> back to formatted
	assert.equal(h.source.key?.("r", 0), true);
	assert.equal(h.source.tabs?.(0)?.[0]?.badge, undefined);

	// Markdown rendering check
	const md = setup("return md;");
	md.script.update({
		executionStarted: true,
		isPartial: false,
		result: text("Script completed\nWall time 0.1s\nOutput:\n# Heading\n\n| Name | Value |\n| --- | --- |\n| alpha | 1 |\n\nSee [docs](https://example.test/docs)"),
	});
	const mdOut = bare(md.source.output(theme, 80, 0)).join("\n");
	assert.ok(mdOut.includes("Heading"), mdOut);
	assert.ok(mdOut.includes("alpha"), mdOut);
	assert.ok(mdOut.includes("https://example.test/docs"), mdOut);
});

test("Output and Images tabs wire real Kitty and iTerm2 inline images into fullscreen Sheet with n/p and copy paths", async () => {
	const png1 = makePngBase64(160, 120);
	const png2 = makePngBase64(320, 240);
	const h = setup("return capture();");
	h.script.update({
		executionStarted: true,
		isPartial: false,
		result: {
			content: [
				{ type: "text", text: "Script completed\nWall time 0.5 seconds\nOutput:\nCaptured two views:\n[Image saved to /tmp/first.png]\n[Image saved to /tmp/second.png]" },
				{ type: "image", data: png1, mimeType: "image/png" },
				{ type: "image", data: png2, mimeType: "image/png" },
			],
		},
	});
	const view = new PopupView(theme, h.source);
	const writes: string[] = [];
	const copiedTexts: string[] = [];

	try {
		// Kitty protocol
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
		const sheet = new Sheet(
			{ requestRender() {}, terminal: { rows: 30, columns: 80, write: (d) => { writes.push(d); } } },
			theme,
			view,
			() => {},
			{ copy: async (value) => { copiedTexts.push(value); } },
		);
		try {
			const outImgs = h.source.images?.(theme, 78, 24, 0) ?? [];
			assert.equal(outImgs.length, 2, "Output tab anchors both images");
			const outRaw = sheet.render(80);
			assert.ok(outRaw.some((l) => l.includes("\x1b_G")), "Output tab renders Kitty inline image sequence");

			// Switch to Images tab (tab 4 -> key "4")
			sheet.handleInput("4");
			assert.equal(view.step, 3);
			const imgTabText = bare(h.source.output(theme, 78, 3)).join("\n");
			assert.ok(imgTabText.includes("first.png"), imgTabText);
			assert.ok(imgTabText.includes("160×120"), imgTabText);
			assert.ok(imgTabText.includes("second.png"), imgTabText);
			assert.ok(imgTabText.includes("320×240"), imgTabText);
			const imgTabItems = h.source.images?.(theme, 78, 28, 3) ?? [];
			assert.equal(imgTabItems.length, 2);
			assert.equal(imgTabItems[0]?.maxHeightRows, 24);
			const imgRaw = sheet.render(80);
			assert.ok(imgRaw.some((l) => l.includes("\x1b_G")), "Images tab renders Kitty inline image sequence");

			// Copy paths on Images tab
			sheet.handleInput("o");
			await flushMicrotasks();
			assert.deepEqual(copiedTexts, ["/tmp/first.png\n/tmp/second.png"]);

			// n/p steps between single images, 'a' returns to all
			assert.equal(h.source.key?.("n", 3), true);
			assert.equal(h.source.images?.(theme, 78, 28, 3)?.length, 1);
			assert.match(h.source.outputLabel(3), /image 1 of 2|image 2 of 2/);
			assert.equal(h.source.key?.("n", 3), true);
			assert.equal(h.source.key?.("a", 3), true);
			assert.equal(h.source.images?.(theme, 78, 28, 3)?.length, 2);
		} finally {
			sheet.dispose();
		}

		// iTerm2 protocol
		setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: false });
		const view2 = new PopupView(theme, h.source);
		const sheet2 = new Sheet({ requestRender() {}, terminal: { rows: 30, columns: 80 } }, theme, view2, () => {});
		try {
			const itermRaw = sheet2.render(80);
			assert.ok(itermRaw.some((l) => l.includes("\x1b]1337;File=")), "Output tab renders iTerm2 inline image sequence");
		} finally {
			sheet2.dispose();
		}
	} finally {
		resetCapabilitiesCache();
	}
});

test("Source tab shows numbered, soft-wrapped JS source with hanging indent and error caret", () => {
	const longLine = "const res = await Promise.all([tools.bash({ command: 'echo one' }), tools.bash({ command: 'echo two' })]);";
	const code = `${longLine}\nreturn res.bad.value;`;
	const h = setup(code);
	h.script.update({
		executionStarted: true,
		isPartial: false,
		isError: true,
		result: text("Script failed\nWall time 0.1s\nOutput:\nScript error:\nTypeError: boom\n    at <anonymous> (codemode.js:2:16)"),
	});
	const lines = bare(h.source.output(theme, 60, 1));
	assert.ok(h.source.output(theme, 60, 1).every((line) => visibleWidth(line) <= 60));
	assert.match(lines[0]!, /^1  const res = await/);
	assert.match(lines[1]!, /^   \S/, "wrapped continuation has hanging indent behind line-number gutter");
	const line2Idx = lines.findIndex((l) => l.includes("return res.bad.value;"));
	assert.ok(line2Idx > 0, lines.join("\n"));
	assert.match(lines[line2Idx + 1]!, /^\s+\^$/, "caret sits right under line 2 in Source tab");
	assert.equal(copied(h.source, 1, "c"), code);
	assert.equal(h.source.copies?.(1).length, 1, "Source tab offers only copy script");
});

test("Calls tab supports up/down, [/], popupPickBody clicks, and subagent/swarm drill-down on Enter", () => {
	const h = setup("await Promise.all([sub(), sw()]);");
	h.calls.observe(start(1, "subagent", { name: "scout-1", task: "inspect files" }));
	h.calls.observe(end(1, "Started scout-1 on anthropic/sonnet.", false, "subagent"));
	h.calls.observe(start(2, "swarm", { id: "sw-42", action: "status" }));
	h.calls.observe(end(2, "Started swarm audit (sw-42)", false, "swarm"));
	h.calls.observe(start(3, "read", { path: "README.md" }));
	h.calls.observe(end(3, "hello readme", false, "read"));
	h.script.update({ executionStarted: true, isPartial: false, result: text("Script completed\nWall time 0.4s\nOutput:\ndone") });

	// Default focused call is call 0 (subagent scout-1)
	assert.ok(h.source.keys?.(2).some((k) => k.key === "enter" && k.label === "inspect agent"));
	const drilled: NestedDrillTarget[] = [];
	const dispose = shareDrillHandler((target) => {
		drilled.push(target);
		return true;
	});
	try {
		// Enter invokes drill handler for subagent
		assert.equal(h.source.key?.("\r", 2), true);
		assert.deepEqual(drilled, [{ kind: "subagent", name: "scout-1" }]);

		// Down arrow switches to call 1 (swarm sw-42)
		assert.equal(h.source.key?.("\x1b[B", 2), true);
		assert.ok(h.source.keys?.(2).some((k) => k.key === "enter" && k.label === "open swarm"));
		assert.equal(h.source.key?.("\r", 2), true);
		assert.deepEqual(drilled, [
			{ kind: "subagent", name: "scout-1" },
			{ kind: "swarm", id: "sw-42" },
		]);

		// ']' moves to call 2 (read README.md -> no drill hint, Enter returns false)
		assert.equal(h.source.key?.("]", 2), true);
		assert.ok(!h.source.keys?.(2).some((k) => k.key === "enter"));
		assert.equal(h.source.key?.("\r", 2), false);
		assert.match(bare(h.source.output(theme, 80, 2)).join("\n"), /hello readme/);

		// '[' moves back to call 1
		assert.equal(h.source.key?.("[", 2), true);
		assert.match(bare(h.source.output(theme, 80, 2)).join("\n"), /sw-42/);

		// Clicking call row 0 via popupPickBody selects call 0 again
		assert.equal(h.source.pickBody?.(0, 2), true);
		assert.match(bare(h.source.output(theme, 80, 2)).join("\n"), /scout-1/);
		// Clicking separator or detail area returns false
		assert.equal(h.source.pickBody?.(3, 2), false);
	} finally {
		dispose();
	}

	// After dispose, invokeDrillTarget returns false cleanly
	assert.equal(invokeDrillTarget({ kind: "subagent", name: "scout-1" }), false);

	// Optional kit.inspectNested takes priority when provided
	const kitTargets: NestedDrillTarget[] = [];
	const h2 = setup("await tools.subagent({ name: 'worker-a', task: 'go' });", { name: "codemode" }, {
		inspectNested: (target: NestedDrillTarget) => { kitTargets.push(target); return true; },
	});
	h2.calls.observe(start(1, "subagent", { name: "worker-a", task: "go" }));
	h2.calls.observe(end(1, "Started worker-a on model.", false, "subagent"));
	h2.script.update({ executionStarted: true, isPartial: false, result: text("ok") });
	assert.equal(h2.source.key?.("\r", 2), true);
	assert.deepEqual(kitTargets, [{ kind: "subagent", name: "worker-a" }]);
});

test("codemode copy callbacks bypass million-column rendering and copy exact source or sanitized output", () => {
	const code = ` \t// ${"x".repeat(128 * 1_024)}\n\treturn '界😀'; \n`;
	const root = `\x1b[31m${"r".repeat(128 * 1_024)}\x1b[0m\n`;
	const h = setup(code);
	for (let id = 1; id <= 3; id++) { h.calls.observe(start(id)); h.calls.observe(end(id)); }
	h.script.update({ executionStarted: true, isPartial: false, result: text(root) });
	const nestedOut = copied(h.source, 2, "o") ?? "";
	assert.ok(nestedOut.length < 100, "copy output on Calls contains no header, args, timing or million-space padding");
	assert.equal(nestedOut, "nested-1");
	assert.equal(copied(h.source, 1, "c"), code, "script copying preserves original whitespace and Unicode");
	assert.equal(copied(h.source, 0, "o"), `${"r".repeat(128 * 1_024)}\n`, "output copy strips ANSI safely");
	assert.equal(copied(h.source, 0, "w"), root, "copy raw preserves exact verbatim model text");
});

test("the real popup sheet scrolls all source lines on Source tab and copies retained call output on Calls tab", async () => {
	const code = Array.from({ length: 100 }, (_, i) => `const cell_${i} = ${i};`).join("\n");
	const h = setup(code);
	h.calls.observe(start(1)); h.calls.observe(end(1));
	h.script.update({ executionStarted: true, isPartial: false, result: text("root") });
	const copiedList: string[] = [];
	const sheet = new Sheet({ requestRender() {}, terminal: { rows: 24, columns: 80 } }, theme, h.view, () => {}, { copy: async (value) => { copiedList.push(value); } });
	try {
		const lines = () => bare(sheet.render(80));
		lines();
		// Tab 2 = Source
		sheet.handleInput("2");
		lines();
		sheet.handleInput("g");
		assert.ok(lines().some((line) => /const cell_0 = 0;/.test(line)));
		sheet.handleInput("G");
		assert.ok(lines().some((line) => /const cell_99 = 99;/.test(line)));
		// Tab 3 = Calls, press 'o' to copy retained nested call output
		sheet.handleInput("3");
		sheet.handleInput("o");
		await flushMicrotasks();
		assert.deepEqual(copiedList, ["nested-1"]);
	} finally { sheet.dispose(); }
});

test("live nested calls do not retarget active Output or Source tab selection", () => {
	const h = setup("return 'source';");
	assert.equal(h.view.step, 0);
	for (let id = 1; id <= 3; id++) {
		h.calls.observe(start(id));
		h.script.update({ executionStarted: true, result: text("root progress") });
		assert.equal(h.view.step, 0);
		assert.equal(copied(h.source, 0, "o"), "root progress");
	}
	assert.ok(h.view.pickTab(1));
	for (let id = 4; id <= 6; id++) {
		h.calls.observe(start(id));
		h.script.update({ executionStarted: true, result: text("root progress") });
		assert.equal(h.view.step, 1);
		assert.match(bare(h.view.body(80)).join("\n"), /return 'source';/);
	}
});

test("missing and omitted nested results cannot be copied; retained truncation stays visible", () => {
	const missing = setup();
	missing.calls.restore("script", { complete: true, calls: [{ id: "script/1", name: "read", status: "ok", durationMs: 15 }] });
	missing.script.update({ isPartial: false, result: text("root") });
	assert.equal(copied(missing.source, 2, "o"), undefined);
	assert.match(bare(missing.source.output(theme, 80, 2)).join("\n"), /not retained/);

	const h = setup();
	for (let id = 1; id <= 12; id++) { h.calls.observe(start(id)); h.calls.observe(end(id, "x".repeat(20_000))); }
	h.script.update({ executionStarted: true, isPartial: false, result: text("root") });
	assert.equal(copied(h.source, 2, "o"), undefined, "omission marker is not a nested result");
	assert.match(bare(h.source.output(theme, 80, 2)).join("\n"), /omitted/);
	// Move to the last call (index 11) whose preview was truncated
	assert.equal(h.source.key?.("[", 2), true);
	const truncated = copied(h.source, 2, "o") ?? "";
	assert.match(truncated, /truncated/);
	assert.ok(truncated.length < 9_000);
});

test("the popup sheet never invokes the clipboard for a missing nested result", async () => {
	const h = setup();
	h.calls.restore("script", { complete: true, calls: [{ id: "script/1", name: "read", status: "ok" }] });
	h.script.update({ isPartial: false, result: text("root") });
	const copiedList: string[] = [];
	const sheet = new Sheet({ requestRender() {}, terminal: { rows: 24, columns: 80 } }, theme, h.view, () => {}, { copy: async (value) => { copiedList.push(value); } });
	try {
		sheet.render(80);
		sheet.handleInput("3");
		sheet.handleInput("o");
		await flushMicrotasks();
		assert.deepEqual(copiedList, []);
		assert.match(bare(sheet.render(80)).join("\n"), /Nothing to copy yet/);
	} finally { sheet.dispose(); }
});

test("script clipboard strips terminal escapes and unsafe controls without changing execution arguments or normal 128KB text", () => {
	const ordinary = ` \t// ${"x".repeat(128 * 1_024)}\r\nreturn '界😀é'; \r\n`;
	const code = `\x1b[200~${ordinary}\x1b[201~\x00\x01\x08\x0b\x0c\x1e\x7f\x85\x9b`;
	const h = setup(code);
	assert.equal(copied(h.source, 1, "c"), ordinary);
	assert.deepEqual(h.args, { code }, "clipboard sanitization never rewrites the script passed to execution");
});

test("script clipboard removes ESC-form CSI and terminated or incomplete terminal strings", () => {
	const sequences = ["\x1b[2J", "\x1b[31m", "\x1b]52;c;hidden\x07", "\x1b]hidden\x1b\\", "\x1bPprint\x1b\\", "\x1b_private\x1b\\", "\x1b^private\x1b\\", "\x1bXprivate\x1b\\"];
	for (const sequence of sequences) assert.equal(copied(setup(`界${sequence}😀`).source, 1, "c"), "界😀");
	assert.equal(copied(setup("界\x1b_unterminated").source, 1, "c"), "界");
});

test("bare C1 bytes and mojibake never delete ordinary source text or the remaining script", () => {
	for (const byte of [0x90, 0x98, 0x9b, 0x9d, 0x9e, 0x9f]) {
		const control = String.fromCharCode(byte);
		const tail = "ordinary\r\n\treturn '界😀';";
		assert.equal(copied(setup(`â€${control}${tail}`).source, 1, "c"), `â€${tail}`);
		assert.equal(copied(setup(`界${control}private\x9c😀`).source, 1, "c"), "界private😀");
	}
	assert.equal(copied(setup("界\x9b31m😀").source, 1, "c"), "界31m😀");
});

test("script clipboard handles all supported source aliases and missing input", () => {
	for (const args of [{ code: "\x1b[31mreturn 1;" }, { script: "\x1b[31mreturn 1;" }, { source: "\x1b[31mreturn 1;" }, {}]) {
		const h = harness();
		const script = row(codemodeRenderers(h.kit, { name: "codemode" }), args);
		script.update({ executionStarted: true });
		script.click();
		const popup = h.popups[0];
		assert.ok(popup);
		assert.equal(copied(popup, 1, "c"), Object.keys(args).length ? "return 1;" : undefined);
	}
});

test("saved error-only previews can be copied; omitted output uses a shared sentinel", () => {
	const h = setup();
	h.calls.restore("script", { complete: true, calls: [{ id: "script/error", name: "read", status: "error", error: "saved error\nsecond line" }] });
	h.script.update({ isPartial: false, result: text("root") });
	assert.match(bare(h.source.output(theme, 80, 2)).join("\n"), /saved error/);
	assert.equal(copied(h.source, 2, "o"), "saved error\nsecond line");
	assert.equal((nested as unknown as { OMITTED_OUTPUT?: string }).OMITTED_OUTPUT, "[nested output omitted from live cache; see script result]");
});

test("empty script source has explicit empty-state and multiline or ANSI call names stay single-line and clean in Calls", () => {
	const h = setup("");
	assert.deepEqual(bare(h.source.output(theme, 80, 1)), ["(no script source)"]);
	h.calls.restore("script", { complete: true, calls: [{ id: "script/1", name: "read\n\x1b]52;c;pwn\x07界😀\r\nsecond", status: "error", error: "error" }] });
	h.script.update({ isPartial: false, result: text("root") });
	const label = h.source.outputLabel(2);
	assert.ok(!/[\r\n\x1b\x07]/.test(label), `label leaked control/escape: ${JSON.stringify(label)}`);
	assert.ok(!label.includes("52;c;pwn"));
	assert.match(label, /ƒ1 read 界😀 second/);
});

test("selected call C follows reorders and keeps its copy output; pruning C falls back to first call", async () => {
	const h = setup();
	h.calls.observe({ ...start(1), toolName: "A" });
	const error = Array.from({ length: 10 }, (_, i) => `C-error-line-${i}`).join("\n");
	const details = { calls: [{ id: "script/C", name: "C", status: "error", error }] };
	h.script.update({ executionStarted: true, result: text("root", details) });
	const copiedList: string[] = [];
	const sheet = new Sheet({ requestRender() {}, terminal: { rows: 24, columns: 80 } }, theme, h.view, () => {}, { copy: async (value) => { copiedList.push(value); } });
	try {
		sheet.render(80);
		sheet.handleInput("3"); // Calls tab
		sheet.handleInput("]"); // Select C (index 1)
		assert.match(h.view.bodyLabel(), /C$/);
		// Observed call B arrives before details call C
		h.calls.observe({ ...start(2), toolName: "B" });
		h.script.update({ executionStarted: true, result: text("root", details) });
		assert.match(h.view.bodyLabel(), /C$/, "C follows its identity when B arrives");
		sheet.handleInput("o");
		await flushMicrotasks();
		assert.deepEqual(copiedList, [error]);
		// Pruning C falls back cleanly to first call A
		h.script.update({ executionStarted: true, result: text("root", { calls: [] }) });
		assert.match(h.view.bodyLabel(), /A$/);
	} finally { sheet.dispose(); }
});

test("duplicate saved/details call ids stay distinct through insertion and pruning in Calls tab", () => {
	for (const storage of ["saved", "details"]) {
		const h = setup();
		const duplicateId = 'script/?:["odd",1]';
		const entries = [
			{ id: duplicateId, name: "first", status: "error" as const, error: "first-preview" },
			{ id: duplicateId, name: "second", status: "error" as const, error: "second-preview" },
		];
		const result = (calls: typeof entries) => storage === "saved" ? { ...text("root"), nestedCalls: { calls } } : text("root", { calls });
		h.script.update({ isPartial: false, result: result(entries) });
		assert.ok(h.view.pickTab(2));
		// Select second occurrence
		assert.equal(h.source.key?.("]", 2), true);
		assert.match(bare(h.view.body(80)).join("\n"), /second-preview/);
		assert.equal(copied(h.source, 2, "o"), "second-preview");
		// Insert before both -> stays on second occurrence
		const inserted = { id: `${duplicateId}:1`, name: "inserted", status: "error" as const, error: "inserted-preview" };
		h.script.update({ isPartial: false, result: result([inserted, ...entries]) });
		assert.equal(copied(h.source, 2, "o"), "second-preview");
		// Prune second occurrence -> falls back to first remaining call
		h.script.update({ isPartial: false, result: result([inserted, entries[0]!]) });
		assert.equal(copied(h.source, 2, "o"), "inserted-preview");
	}
});

test("missing known script arguments preserve the foreign argument fallback; empty args retain empty state", () => {
	for (const args of [{ expression: "return '界😀';", timeoutMs: 30 }, {}]) {
		const h = harness();
		const script = row(codemodeRenderers(h.kit, { name: "codemode" }), args);
		script.update({ executionStarted: true });
		script.click();
		const source = h.popups[0];
		assert.ok(source);
		const output = bare(source.output(theme, 80, 1)).join("\n");
		if (Object.keys(args).length) {
			assert.match(output, /expression\s+return '界😀';/);
			assert.match(output, /timeoutMs\s+30/);
		} else assert.equal(output, "(no script source)");
		assert.equal(copied(source, 1, "c"), undefined);
		assert.ok(source.output(theme, 1, 1).every((line) => visibleWidth(line) <= 1));
	}
});

test("observed/detail merging has linear id reads and retains the first duplicate detail", () => {
	const h = harness();
	const count = 128;
	let idReads = 0;
	const calls = Array.from({ length: count }, (_, id) => ({ get id() { idReads++; return `script/${id}`; }, name: "read", status: "ok" as const }));
	const details = calls.map((call, id) => ({ id: call.id, name: "read", status: id === 0 ? "cancelled" : "ok", error: id === 0 ? "first cancellation" : undefined }));
	const duplicate = { id: "script/0", name: "read", status: "error", error: "wrong second detail" };
	const script = row(codemodeRenderers({ ...h.kit, nestedCalls: () => ({ complete: true, calls }) }, { name: "codemode" }), { code: "return 1;" }, "script");
	script.update({ executionStarted: true, result: text("root", { calls: [...details, duplicate] }) });
	script.click();
	const source = h.popups[0];
	assert.ok(source);
	idReads = 0;
	assert.equal(source.tabs?.(0)?.[2]?.badge, String(count));
	assert.ok(idReads <= count * 4, `one merge reads observed ids at most four times each, got ${idReads}`);
	assert.match(bare(source.output(theme, 80, 2)).join("\n"), /cancelled|stopped/);
	assert.equal(copied(source, 2, "o"), "first cancellation");
});

test("mouse click on horizontal tab bar and body rows works end-to-end inside Sheet", () => {
	const h = setup("return 'hi';");
	h.calls.observe(start(1, "read", { path: "one.ts" })); h.calls.observe(end(1, "body-one"));
	h.calls.observe(start(2, "read", { path: "two.ts" })); h.calls.observe(end(2, "body-two"));
	h.script.update({ executionStarted: true, isPartial: false, result: text("Script completed\nWall time 0.1s\nOutput:\nhi") });
	const view = new PopupView(theme, h.source);
	const sheet = new Sheet({ requestRender() {}, terminal: { rows: 24, columns: 80 } }, theme, view, () => {});
	try {
		const rendered = bare(sheet.render(80));
		const tabRowIdx = rendered.findIndex((line) => line.includes("Output") && line.includes("Source") && line.includes("Calls"));
		assert.ok(tabRowIdx >= 0, `expected horizontal tab bar:\n${rendered.join("\n")}`);
		const callsX = rendered[tabRowIdx]!.indexOf("Calls");
		assert.ok(callsX >= 0);
		assert.deepEqual(sheet.handleMouse(mouseClick(callsX, tabRowIdx)), { handled: true });
		assert.equal(view.step, 2);
		const afterCalls = bare(sheet.render(80));
		const secondRowIdx = afterCalls.findIndex((line) => line.includes("two.ts"));
		assert.ok(secondRowIdx >= 0, afterCalls.join("\n"));
		assert.deepEqual(sheet.handleMouse(mouseClick(4, secondRowIdx)), { handled: true });
		assert.match(bare(sheet.render(80)).join("\n"), /body-two/);
	} finally {
		sheet.dispose();
	}
});

test("all tabs stay within narrow Unicode widths (1..40)", () => {
	const h = setup("return '界😀é';");
	h.calls.observe(start(1, "read", { path: "界😀/file.ts" }));
	h.calls.observe(end(1, "界😀 output"));
	h.script.update({
		executionStarted: true,
		isPartial: false,
		result: {
			content: [
				{ type: "text", text: "Script completed\nWall time 0.1s\nOutput:\n界😀 result" },
				{ type: "image", data: makePngBase64(10, 10), mimeType: "image/png" },
			],
		},
	});
	for (const width of [1, 2, 4, 8, 20, 40]) {
		for (const tab of [0, 1, 2, 3]) {
			const lines = h.source.output(theme, width, tab);
			assert.ok(lines.every((line) => visibleWidth(line) <= width), `tab ${tab} width ${width} overflowed`);
		}
	}
});
