import assert from "node:assert/strict";
import test from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { argPatch, registerToolDisplay, type ToolDisplayDeps } from "../lib/tool-display/index.ts";
import { DEFAULT_SETTINGS, readSettings, type DisplaySettings } from "../lib/tool-display/settings.ts";
import { renderThinkingTail, viewFor } from "../lib/tool-display/thinking.ts";
import { FG, fgOf, quiet } from "./support/quiet-theme.ts";

test("renderThinkingTail renders with muted contrast (51 Lc) and a subtle left rail instead of dim", () => {
	const lines = renderThinkingTail("Checking calls-view and swarm controls across the codebase", 70, quiet());
	assert.ok(lines.length >= 1);
	assert.ok(lines[0]!.includes(fgOf(FG.muted)), "thinking peek uses muted foreground for legibility");
	assert.ok(!lines[0]!.includes(fgOf(FG.dim)), "thinking peek text does not use low-contrast dim");
	assert.ok(stripTerminalSequences(lines[0]!).includes("┊"), "thinking peek draws a subtle left rail");
});

test("argPatch accepts the clean 2-axis aliases peek/off and compact/normal", () => {
	assert.deepEqual(argPatch("thinking peek"), { thinking: "tail" });
	assert.deepEqual(argPatch("thinking off"), { thinking: "collapsed" });
	assert.deepEqual(argPatch("density compact"), { folded: true });
	assert.deepEqual(argPatch("density normal"), { folded: false });
	// Backwards compatibility preserved
	assert.deepEqual(argPatch("thinking tail"), { thinking: "tail" });
	assert.deepEqual(argPatch("thinking collapsed"), { thinking: "collapsed" });
	assert.deepEqual(argPatch("folded on"), { folded: true });
	assert.deepEqual(argPatch("folded off"), { folded: false });
});

test("viewFor is strictly orthogonal to Pi's hideThinkingBlock boolean", () => {
	// When Pi shows thinking (showFull=true), every block renders full unless clicked
	assert.equal(viewFor("tail", true, false), "full");
	assert.equal(viewFor("collapsed", true, false), "full");
	assert.equal(viewFor("tail", true, true), "tail");
	assert.equal(viewFor("collapsed", true, true), "collapsed");
	// When Pi hides thinking (showFull=false), compact mode is peek ("tail") or off ("collapsed")
	assert.equal(viewFor("tail", false, false), "tail");
	assert.equal(viewFor("collapsed", false, false), "collapsed");
	assert.equal(viewFor("tail", false, true), "full");
});

test("/view and /think commands update settings cleanly and report active 2-axis state", async () => {
	let current: DisplaySettings = { ...DEFAULT_SETTINGS };
	const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> | void }>();
	const notices: string[] = [];
	const pi = {
		on() {},
		events: { emit() {}, on() {} },
		registerCommand(name: string, def: any) { commands.set(name, def); },
		registerTool() {},
		getAllTools: () => [],
		appendEntry() {},
	};
	const deps: ToolDisplayDeps = {
		tools: () => ({ definitions: {} as any, fullscreen: false }),
		settings: { read: () => current, write: (p) => { current = { ...current, ...p }; } },
		writeToolCount() {},
		host: { highlight: (c) => c.split("\n"), language: () => undefined, diff: (d) => d, fileUrl: () => undefined, now: () => 0, expandHint: () => "ctrl+o" },
	};
	registerToolDisplay(pi as any, deps);

	assert.ok(commands.has("view"), "/view command registered");
	assert.ok(commands.has("think"), "/think command registered");

	const ctx = { ui: { notify: (msg: string) => notices.push(msg) } };
	await commands.get("view")!.handler("compact", ctx);
	assert.equal(current.folded, true);
	await commands.get("view")!.handler("normal", ctx);
	assert.equal(current.folded, false);

	await commands.get("think")!.handler("off", ctx);
	assert.equal(current.thinking, "collapsed");
	await commands.get("think")!.handler("peek", ctx);
	assert.equal(current.thinking, "tail");

	await commands.get("view")!.handler("", ctx);
	assert.match(notices.at(-1) ?? "", /normal.*peek/i);
	assert.ok(readSettings("/nonexistent/pi-extras.json").thinking === "tail");
});
