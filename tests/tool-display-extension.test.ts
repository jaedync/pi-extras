import assert from "node:assert/strict";
import { BULLET_GLYPH } from "../lib/band/glyph.ts";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AssistantMessageComponent, initTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { Container, stripTerminalSequences, Text } from "@earendil-works/pi-tui";
import { DISPLAY_SETTINGS_EVENT, UnreadableJsonError } from "../lib/extras-config.ts";
import { CHAIN_ENTRY, CHAIN_EVENT, CHAIN_STEP_EVENT } from "../lib/chain/run.ts";
import { readToolCount, splitCount, TOOL_COUNT_EVENT, writeToolCount } from "../lib/tool-count.ts";
import { forgetLate, lateRows, offerRows } from "../lib/late-rows.ts";
import { markRow, rowKind, TOOL_ROW } from "../lib/tool-row.ts";
import { applyArgs, countArg, registerToolDisplay, thoughtFor, toolDisplayEnabled, TOOL_NAMES, withDisplay, type ToolDisplayDeps } from "../lib/tool-display/index.ts";
import { DEFAULT_SETTINGS, readSettings, writeSettings, type DisplaySettings } from "../lib/tool-display/settings.ts";
import { fullscreen } from "./support/fullscreen.ts";
import { quiet } from "./support/quiet-theme.ts";

initTheme("dark");

const host = { expandHint: () => "ctrl+o to expand", highlight: (code: string) => code.split("\n"), language: () => undefined, diff: (d: string) => d, fileUrl: () => undefined, now: () => Date.now() };

type Ops = { exec(command: string, cwd: string, options: { onData(data: Buffer): void }): Promise<{ exitCode: number | null }> };

/** The shell behind Pi's bash operations. */
const shell: Ops = {
	exec: (command, cwd, options) => new Promise((resolve) => {
		const child = spawn("/bin/bash", ["-c", command], { cwd });
		child.stdout.on("data", options.onData);
		child.stderr.on("data", options.onData);
		child.on("close", (code) => resolve({ exitCode: code }));
	}),
};

function harness(options: { sources?: Record<string, string>; settings?: DisplaySettings; failWrite?: boolean | Error; entries?: unknown[]; ui?: object } = {}) {
	const registered: any[] = [];
	const notes: Array<[string, string | undefined]> = [];
	const appended: Array<[string, unknown]> = [];
	const emitted: Array<[string, unknown]> = [];
	// Every handler for an event, as Pi keeps them: folded mode listens to session_start too.
	const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => void>>();
	const commands = new Map<string, any>();
	let settings = options.settings ?? DEFAULT_SETTINGS;
	const writes: Partial<DisplaySettings>[] = [];
	const counts: string[] = [];
	const sources = options.sources ?? Object.fromEntries(TOOL_NAMES.map((name) => [name, "builtin"]));
	const deps: ToolDisplayDeps = {
		tools: (_ctx, wrap) => {
			const ops = wrap(shell as never) as unknown as Ops;
			const definitions = Object.fromEntries(TOOL_NAMES.map((name) => [name, { name, description: `${name} tool`, parameters: {}, promptSnippet: `use ${name}`, execute: async () => ({ content: [] }) }]));
			// Stands in for Pi's bash tool: runs through the operations and throws on a failed command.
			definitions.bash!.execute = (async (_id: string, params: { command: string }) => {
				let out = "";
				const { exitCode } = await ops.exec(params.command, "/", { onData: (data) => { out += data.toString(); } });
				if (exitCode !== 0) throw new Error(`${out}\n\nCommand exited with code ${exitCode}`);
				return { content: [{ type: "text", text: out }] };
			}) as never;
			return { definitions: definitions as never, fullscreen: true };
		},
		settings: {
			read: () => settings,
			write: (next) => {
				if (options.failWrite) throw options.failWrite instanceof Error ? options.failWrite : new Error("read-only");
				writes.push(next);
				settings = { ...settings, ...next };
			},
		},
		host,
		nonce: () => "0123456789abcdef",
		writeToolCount: (count) => {
			if (options.failWrite) throw new Error("read-only");
			counts.push(count);
		},
	};
	registerToolDisplay({
		on: (event: string, handler: any) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		registerCommand: (name: string, command: unknown) => commands.set(name, command),
		registerTool: (tool: unknown) => registered.push(tool),
		getAllTools: () => Object.entries(sources).map(([name, source]) => ({ name, sourceInfo: { source } })),
		appendEntry: (type: string, data: unknown) => appended.push([type, data]),
		events: { emit: (channel: string, data: unknown) => emitted.push([channel, data]), on: () => () => {} },
	} as never, deps);
	const ctx = (mode: string) => ({
		mode,
		ui: { notify: (message: string, level?: string) => notes.push([message, level]), custom: async () => undefined, ...options.ui },
		sessionManager: { getEntries: () => options.entries ?? [] },
	});
	return {
		registered, notes, writes, counts, commands, appended, emitted,
		start: (mode = "tui") => { for (const handler of handlers.get("session_start")!) handler({ type: "session_start" }, ctx(mode)); },
		fire: (event: string, data: object = {}) => { for (const handler of handlers.get(event)!) handler({ type: event, ...data }, ctx("tui")); },
		run: (args: string) => commands.get("tool-display").handler(args, ctx("tui")),
		latest: (name: string) => registered.filter((tool) => tool.name === name).at(-1),
	};
}

test("PI_TOOL_DISPLAY turns the extension off", () => {
	assert.equal(toolDisplayEnabled({}), true);
	assert.equal(toolDisplayEnabled({ PI_TOOL_DISPLAY: "on" }), true);
	for (const value of ["off", "0", "false", "NO"]) assert.equal(toolDisplayEnabled({ PI_TOOL_DISPLAY: value }), false);
});

test("the override is the built-in definition with only its presentation replaced, marked as banded", () => {
	const execute = async () => ({ content: [] });
	const definition = { name: "bash", label: "bash", description: "d", parameters: { type: "object" }, promptSnippet: "s", promptGuidelines: ["g"], execute, renderCall: () => undefined };
	const renderCall = () => ({ render: () => [], invalidate() {} });
	const renderResult = () => ({ render: () => [], invalidate() {} });
	const shown = withDisplay(definition as never, { renderCall, renderResult } as never);
	assert.equal(shown.execute, execute);
	assert.deepEqual({ ...shown, renderCall: undefined, renderResult: undefined, renderShell: undefined }, { ...definition, renderCall: undefined, renderResult: undefined, renderShell: undefined, [TOOL_ROW]: "band" });
	assert.equal(rowKind(shown), "band", "so drawing other tools' rows leaves it alone");
	assert.equal(shown.renderShell, "self");
	assert.equal(shown.renderCall, renderCall);
	assert.equal(definition.renderCall.name, "renderCall", "the built-in definition is not modified");
});

test("session start replaces built-in tools only, and only in the terminal UI", () => {
	const h = harness({ sources: { read: "builtin", bash: "builtin", edit: "local", grep: "builtin" } });
	h.start("print");
	assert.equal(h.registered.length, 0);
	h.start("tui");
	assert.deepEqual(h.registered.map((tool) => tool.name), ["read", "bash", "grep"]);
	assert.equal(h.registered[0].promptSnippet, "use read");
	assert.equal(h.registered[1].description, "bash tool", "bash keeps its description while its execute gains steps");
	// A later session start (a /new or /resume) replaces its own tools again.
	h.start("tui");
	assert.equal(h.registered.length, 6);
});

test("a step is announced without the folder change before it", async () => {
	const h = harness();
	h.start();
	await h.latest("bash").execute("call-1", { command: "cd / && true && echo two" });
	assert.deepEqual(h.emitted.filter(([event]) => event === CHAIN_STEP_EVENT).map(([, data]) => data), [{ toolCallId: "call-1", command: "true", at: 1, of: 2 }, { toolCallId: "call-1", command: "echo two", at: 2, of: 2 }]);
});

test("a chained command runs as written for the model, and its steps are saved between turns", async () => {
	const h = harness();
	h.start();
	const result = await h.latest("bash").execute("call-1", { command: "echo one && echo two" });
	assert.equal(result.content[0].text, "one\ntwo\n");
	assert.deepEqual(h.emitted.filter(([event]) => event === CHAIN_EVENT), [[CHAIN_EVENT, { toolCallId: "call-1", ran: 2 }]]);
	assert.deepEqual(h.emitted.filter(([event]) => event === CHAIN_STEP_EVENT).map(([, data]) => data), [{ toolCallId: "call-1", command: "echo one", at: 1, of: 2 }, { toolCallId: "call-1", command: "echo two", at: 2, of: 2 }]);
	assert.equal(h.appended.length, 0, "nothing is written in the middle of a turn");
	h.fire("turn_end");
	assert.equal(h.appended.length, 1);
	const [type, data] = h.appended[0] as [string, any];
	assert.equal(type, CHAIN_ENTRY);
	assert.equal(data.toolCallId, "call-1");
	assert.deepEqual(data.steps.map((step: any) => step.code), [0, 0]);
	await assert.rejects(h.latest("bash").execute("call-2", { command: "echo a && false && echo b" }), /Command exited with code 1$/);
	h.fire("agent_end");
	assert.equal(h.appended.length, 2);
});

test("a resumed session shows the saved steps of a chained command", () => {
	const saved = { v: 1, toolCallId: "old-1", outcome: "fail", steps: [{ at: 0, ms: 1_200, code: 0, tail: "built\n" }, { at: 1_200, ms: 300, code: 2, tail: "FAIL x\n" }, {}] };
	const h = harness({ entries: [{ type: "custom", customType: CHAIN_ENTRY, data: saved }, { type: "custom", customType: "other", data: {} }] });
	h.start();
	const bash = h.latest("bash");
	const state = {};
	const context = { args: { command: "make && make test && make dist" }, toolCallId: "old-1", state, lastComponent: undefined, cwd: "/", executionStarted: false, argsComplete: false, isPartial: false, expanded: false, isError: true, invalidate() {} };
	const call = bash.renderCall(context.args, quiet(), context);
	bash.renderResult({ content: [{ type: "text", text: "FAIL x\n\nCommand exited with code 2" }] }, { expanded: false, isPartial: false }, quiet(), context);
	const lines = call.render(60).map((line: string) => stripTerminalSequences(line).trimEnd());
	assert.match(lines[0], /exit 2 at 2 of 3$/, "a resumed row has no total time");
	assert.match(lines[1], /^ {4}1 +make +1\.2s$/);
	assert.match(lines[2], /^ {4}2 +make test +exit 2 +300ms$/);
	assert.equal(lines[3], "       FAIL x");
	assert.match(lines[4], /^ {4}3 +make dist +skipped$/);
});

test("Tool Display publishes live-thinking ownership on start, settings changes, and shutdown", async () => {
 const h = harness();
 h.start();
 assert.deepEqual(h.emitted.at(-1), [DISPLAY_SETTINGS_EVENT, { ...DEFAULT_SETTINGS, hidesLiveThinking: true, folds: false, thinkingVisible: true, liveOpen: false }]);
 await h.run("off");
 assert.equal((h.emitted.at(-1)![1] as any).hidesLiveThinking, false);
 await h.run("on");
 assert.equal((h.emitted.at(-1)![1] as any).hidesLiveThinking, true);
 await h.run("motion reduced");
 assert.equal((h.emitted.at(-1)![1] as any).hidesLiveThinking, true);
 h.fire("session_shutdown");
 assert.equal((h.emitted.at(-1)![1] as any).hidesLiveThinking, false);
 const off = harness({ settings: { ...DEFAULT_SETTINGS, enabled: false } });
 off.start();
 assert.equal((off.emitted.at(-1)![1] as any).hidesLiveThinking, false);
 off.fire("session_shutdown");
 const print = harness();
 print.start("print");
 assert.equal((print.emitted.at(-1)![1] as any).hidesLiveThinking, false);
});

test("Tool Display tells the phase spinner when Pi's thinking toggle (ctrl+t) flips thinking visibility", () => {
	const h = harness();
	h.start();
	const reply = new AssistantMessageComponent({ role: "assistant", content: [{ type: "thinking", thinking: "Plan." }], stopReason: "stop" } as never, false);
	const visible = () => h.emitted.filter(([channel]) => channel === DISPLAY_SETTINGS_EVENT).map(([, data]) => (data as any).thinkingVisible);
	const before = visible().length;
	reply.setHideThinkingBlock(true);
	assert.deepEqual(visible().slice(before), [false], "ctrl+t hides thinking");
	reply.setHideThinkingBlock(true);
	reply.setHideThinkingBlock(false);
	assert.deepEqual(visible().slice(before), [false, true], "told once per change");
	h.fire("session_shutdown");
});

test("/tool-display reports, switches and saves its settings", async () => {
	const h = harness();
	h.start();
	await h.run("");
	assert.match(h.notes.at(-1)![0], /^Tool Display is on, View: normal \(ctrl\+o expands\), Thinking: peek \(ctrl\+t shows full\), other tools on, chains on, motion full\./);
	// Only the field the command names is saved: the others in memory may be defaults over a file the user has since corrected.
	await h.run("motion reduced");
	assert.deepEqual(h.writes.at(-1), { motion: "reduced" });
	await h.run("chains off");
	assert.deepEqual(h.writes.at(-1), { chains: false });
	assert.match(h.notes.at(-1)![0], /chains off, motion reduced/);
	await h.run("sideways");
	assert.equal(h.notes.at(-1)![1], "warning");
	assert.equal(h.writes.length, 2);
});

test("the removed 0.17 fold commands stay removed",async()=>{
 const h=harness();h.start();assert.equal(applyArgs(DEFAULT_SETTINGS,"fold on"),undefined);
 await h.run("");assert.doesNotMatch(h.notes.at(-1)![0],/\bfold\b/);
});

test("/tool-display folded switches folded mode and saves it, and says so when Pi's transcript is missing", async () => {
	// This harness keeps one handler per event, so the fold never sees the session: as when Pi's layout is unknown.
	const h = harness();
	h.start();
	assert.deepEqual(applyArgs(DEFAULT_SETTINGS, "folded on"), { ...DEFAULT_SETTINGS, folded: true });
	assert.equal(applyArgs(DEFAULT_SETTINGS, "folded"), undefined);
	await h.run("folded on");
	assert.equal(h.writes.at(-1)!.folded, true);
	assert.equal((h.emitted.at(-1)![1] as any).folds, false, "the phase spinner keeps its thinking tail when nothing folds");
	assert.deepEqual(h.notes.at(-1), ["Tool Display is on, View: compact (ctrl+o expands), Thinking: peek (ctrl+t shows full), other tools on, chains on, motion full. Folded mode can't find Pi's transcript in this session, so every row shows.", "warning"]);
	await h.run("folded off");
	assert.equal(h.notes.at(-1)![1], "info");
	const restart = harness({ settings: { ...DEFAULT_SETTINGS, folded: true } });
	restart.start();
	assert.deepEqual(restart.notes.at(-1), ["Folded mode can't find Pi's transcript in this session, so every row shows.", "warning"]);
	const quiet = harness();
	quiet.start();
	assert.equal(quiet.notes.length, 0, "nothing is said while folded mode is off");
});

test("/tool-display off gives the tools back to Pi, and on takes them again", async () => {
	const h = harness();
	h.start();
	await h.run("off");
	const plain = h.latest("read");
	assert.equal(plain.renderShell, undefined);
	assert.equal(plain.promptSnippet, "use read");
	await h.run("on");
	assert.equal(h.latest("read").renderShell, "self");
	// Off from the start of a session leaves Pi's tools alone entirely.
	const off = harness({ settings: { ...DEFAULT_SETTINGS, enabled: false } });
	off.start();
	assert.equal(off.registered.length, 0);
});

test("/tool-display says when the setting could not be saved", async () => {
	const h = harness({ failWrite: true });
	h.start();
	await h.run("chains off");
	assert.equal(h.notes.at(-1)![1], "warning");
	assert.match(h.notes.at(-1)![0], /this session only/);
});

test("a pi-extras.json that does not parse is kept, and /tool-display says why the change applies to this session only", async () => {
	const dir = mkdtempSync(join(tmpdir(), "tool-display-"));
	try {
		const file = join(dir, "pi-extras.json");
		const broken = `{ "computerUse": { "apps": "all" }, }`;
		writeFileSync(file, broken);
		assert.throws(() => writeSettings({ ...DEFAULT_SETTINGS, chains: false }, file), /pi-extras\.json could not be read/);
		assert.throws(() => writeToolCount("calls", file), /pi-extras\.json could not be read/);
		assert.equal(readFileSync(file, "utf8"), broken);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	const h = harness({ failWrite: true });
	h.start();
	await h.run("motion reduced");
	assert.match(h.notes.at(-1)![0], /It applies to this session only\. Could not save it: read-only\.$/);
	await h.run("count calls");
	assert.match(h.notes.at(-1)![0], /It applies to this session only\. Could not save it: read-only\.$/);
	assert.equal(h.notes.at(-1)![1], "warning");
	// The unreadable-file message already says nothing was saved; the note does not say it twice.
	const unreadable = harness({ failWrite: new UnreadableJsonError("/agent/pi-extras.json", "Unexpected token") });
	unreadable.start();
	await unreadable.run("chains off");
	assert.match(unreadable.notes.at(-1)![0], /motion full\. It applies to this session only\. pi-extras\.json could not be read \(Unexpected token\), so nothing was saved\. Fix or remove/);
	assert.doesNotMatch(unreadable.notes.at(-1)![0], /Could not save/);
});

test("/tool-display count switches the Status Plus tool count and tells it", async () => {
	const h = harness();
	h.start();
	await h.run("count steps");
	assert.deepEqual(h.counts, ["steps"]);
	assert.deepEqual(h.emitted.at(-1), [TOOL_COUNT_EVENT, "steps"]);
	assert.match(h.notes.at(-1)![0], /each step of a chained command and each call a script made/);
	await h.run("COUNT calls");
	assert.deepEqual(h.emitted.at(-1), [TOOL_COUNT_EVENT, "calls"]);
	// It is not a Tool Display setting.
	assert.equal(h.writes.length, 0);
	await h.run("count all");
	assert.equal(h.notes.at(-1)![1], "warning");
	const failing = harness({ failWrite: true });
	failing.start();
	await failing.run("count steps");
	assert.match(failing.notes.at(-1)![0], /this session only/);
	assert.deepEqual(failing.emitted.at(-1), [TOOL_COUNT_EVENT, "steps"]);
	assert.equal(countArg("count"), undefined);
});

test("the tool count persists under statusPlus, and a split count adds the steps each chain ran", () => {
	const dir = mkdtempSync(join(tmpdir(), "tool-count-"));
	try {
		const file = join(dir, "pi-extras.json");
		// Each step a chained command ran counts unless the user chose calls.
		assert.equal(readToolCount(file), "steps");
		writeFileSync(file, JSON.stringify({ toolDisplay: { chains: false }, statusPlus: { toolCount: "sideways" } }));
		assert.equal(readToolCount(file), "steps");
		writeToolCount("calls", file);
		assert.equal(readToolCount(file), "calls");
		assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).toolDisplay, { chains: false });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	// Three steps add two; a chain that ran none is still the one call it was.
	const plans = new Map([["a", [{ id: "a", planned: 3 }]], ["b", [{ id: "b", planned: 2 }]], ["c", [{ id: "c", planned: 4 }]]]);
	assert.equal(splitCount(5, plans, new Map([["b", 1], ["c", 0]])), 7);
	assert.equal(splitCount(5, plans, new Map()), 11);
});

test("/tool-display arguments", () => {
	assert.deepEqual(applyArgs(DEFAULT_SETTINGS, " Off "), { ...DEFAULT_SETTINGS, enabled: false });
	assert.deepEqual(applyArgs(DEFAULT_SETTINGS, "chains off"), { ...DEFAULT_SETTINGS, chains: false });
	assert.deepEqual(applyArgs(DEFAULT_SETTINGS, "others off"), { ...DEFAULT_SETTINGS, others: false });
	assert.equal(applyArgs(DEFAULT_SETTINGS, "others"), undefined);
	assert.equal(applyArgs(DEFAULT_SETTINGS, "motion"), undefined);
	assert.equal(applyArgs(DEFAULT_SETTINGS, "compact"), undefined);
	assert.deepEqual(applyArgs(DEFAULT_SETTINGS, "thinking full"), { ...DEFAULT_SETTINGS, thinking: "full" });
	assert.equal(applyArgs(DEFAULT_SETTINGS, "thinking some"), undefined);
});

test("the settings persist under toolDisplay in pi-extras.json and keep other settings", () => {
	const dir = mkdtempSync(join(tmpdir(), "tool-display-"));
	try {
		const file = join(dir, "pi-extras.json");
		assert.deepEqual(readSettings(file), DEFAULT_SETTINGS, "a missing file reads as the defaults");
		writeFileSync(file, JSON.stringify({ computerUse: { apps: "all" }, toolDisplay: { density: "compact" } }));
		assert.deepEqual(readSettings(file), DEFAULT_SETTINGS, "the 0.5 density setting is ignored");
  writeFileSync(file,JSON.stringify({computerUse:{apps:"all"},toolDisplay:{fold:true}}));
  assert.equal(Object.hasOwn(readSettings(file),"fold"),false,"legacy fold keys are silently ignored");
  assert.equal(readSettings(file).folded,false,"the 0.17 fold key does not opt in to folded mode");
		writeSettings({ enabled: true, others: false, chains: false, motion: "reduced", thinking: "collapsed", folded: true }, file);
		writeSettings({ motion: "full" }, file);
		assert.deepEqual(readSettings(file), { enabled: true, others: false, chains: false, motion: "full", thinking: "collapsed", folded: true }, "a one-field save keeps the rest of the section");
		writeSettings({ motion: "reduced" }, file);
		assert.deepEqual(readSettings(file), { enabled: true, others: false, chains: false, motion: "reduced", thinking: "collapsed", folded: true });
		const saved = JSON.parse(readFileSync(file, "utf8"));
		assert.deepEqual(saved.computerUse, { apps: "all" });
		writeFileSync(file, "{ not json");
		assert.deepEqual(readSettings(file), DEFAULT_SETTINGS);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

const ui = { requestRender() {} };
type PiRow = { getCallRenderer(): unknown; getRenderShell(): string; render(width: number): string[]; updateResult(result: unknown, isPartial: boolean): void };
/** A tool row as Pi builds it. */
const piRow = (definition: { name: string }, args: object = {}) =>
	new ToolExecutionComponent(definition.name, "call-1", args, {}, definition as never, ui as never, "/work") as unknown as PiRow;

test("other tools' rows get the band, pi-extras's own tools their layouts, and rows already banded stay as they are", async () => {
	const h = harness();
	h.start();
	const theirs = { name: "fetch_content", renderCall: () => new Text("fetch_content theirs", 0, 0) };
	const banded = markRow({ name: "shell_job", renderShell: "self", renderCall: () => new Text("job", 0, 0) }, "band");
	const search = markRow({ name: "web_search", renderCall: () => new Text("their search", 0, 0) }, "kagi");
	try {
		assert.equal(piRow(theirs).getRenderShell(), "self");
		assert.notEqual(piRow(theirs).getCallRenderer(), theirs.renderCall);
		assert.equal(piRow(banded).getCallRenderer(), banded.renderCall);
		const row = piRow(search, { query: "rust async" });
		row.updateResult({ content: [{ type: "text", text: "" }], details: { resultCount: 0 }, isError: false }, false);
		assert.match(stripTerminalSequences(row.render(60).join("\n")), /web_search rust async, no results/);
		await h.run("others off");
		assert.equal(piRow(theirs).getCallRenderer(), theirs.renderCall, "others off: their own renderers");
		assert.notEqual(piRow(search).getCallRenderer(), search.renderCall, "pi-extras's own tools keep the band");
		await h.run("off");
		assert.equal(piRow(search).getCallRenderer(), search.renderCall, "off: every tool draws its own rows");
	} finally {
		h.fire("session_shutdown");
	}
	assert.equal(piRow(theirs).getRenderShell(), "default", "once the session ends, nothing is adopted");
});

test("codemode adopts only presentation, observes nested events, restores saved calls, and respects others/off but not shell chains", async () => {
	const saved = { calls: [{ id: "call-1/1", name: "read", status: "ok", durationMs: 22 }], complete: true };
	const h = harness({ entries: [{ type: "message", message: { role: "toolResult", toolCallId: "call-1", nestedCalls: saved } }] });
	const execute = async () => ({ content: [] });
	const tool = { name: "codemode", execute, renderCall: () => new Text("native JavaScript", 0, 0) };
	h.start();
	try {
		await h.run("chains off");
		const restored = piRow(tool, { code: "return 1;" });
		restored.updateResult({ content: [{ type: "text", text: "one" }], isError: false }, false);
		assert.match(drawn(restored), /● read +22ms/, "no arguments saved: the call's line says what is known");
		const live = new ToolExecutionComponent("codemode", "live", { code: "return 2;" }, {}, tool as never, ui as never, "/work") as unknown as PiRow;
		h.fire("tool_execution_start", { toolCallId: "live/1", parentToolCallId: "live", toolName: "write", args: { path: "file" } });
		assert.match(drawn(live), /write file/, "a script that made one call reads as that call");
		h.fire("tool_execution_end", { toolCallId: "live/1", parentToolCallId: "live", toolName: "write", isError: false, result: { content: [] } });
		assert.match(drawn(live), /write file/);
		assert.equal(tool.execute, execute);
		await h.run("others off");
		assert.equal(piRow(tool).getCallRenderer(), tool.renderCall);
		await h.run("others on");
		await h.run("off");
		assert.equal(piRow(tool).getCallRenderer(), tool.renderCall);
	} finally { h.fire("session_shutdown"); }
});

test("artifact tools get their layouts and never show images; others off leaves them to Pi", async () => {
	const h = harness();
	h.start();
	const publish = { name: "artifact_publish" };
	const old = { name: "artifact_new" };
	try {
		const row = piRow(publish, { title: "Plan" }) as PiRow & { showImages: boolean };
		const pages = [{ id: "p1", title: "Plan", url: "https://a/p1/", inbox_url: null, private: false, expires_at: null, check: { state: "ok", problems: [] } }];
		row.updateResult({ content: [{ type: "text", text: "Published" }, { type: "image", data: "AA==", mimeType: "image/jpeg" }],
			details: { tool: "publish", update: false, template: null, watching: true, pages }, isError: false }, false);
		assert.match(drawn(row), /publish Plan[\s\S]*https:\/\/a\/p1\/[\s\S]*no expiry, check: no problems, check image sent to the\s+model/);
		assert.equal(row.showImages, false);
		const legacy = piRow(old, { template: "gallery" }) as PiRow & { showImages: boolean };
		legacy.updateResult({ content: [{ type: "text", text: "Published" }], isError: false }, false);
		assert.match(drawn(legacy), /artifact_new gallery/, "an old name gets the generic band");
		assert.equal(legacy.showImages, false);
		await h.run("others off");
		assert.equal(piRow(publish).getRenderShell(), "default");
	} finally {
		h.fire("session_shutdown");
	}
});

test("Tool Display registers the artifact feedback message renderer before session_start", () => {
	const renderers = new Map<string, unknown>();
	registerToolDisplay({ on() {}, events: { on() {} }, registerMessageRenderer: (type: string, render: unknown) => renderers.set(type, render), registerCommand() {} } as never,
		{ host: {}, settings: {} } as never);
	assert.equal(typeof renderers.get("artifact-feedback"), "function");
});

test("print, JSON and RPC runs leave every tool's rows alone", () => {
	const h = harness();
	h.start("print");
	assert.equal(piRow({ name: "fetch_content" }).getRenderShell(), "default");
});

test("a popup Pi took off screen without closing it doesn't stop a row click from opening the next", async () => {
	const screen = fullscreen();
	const h = harness({ ui: screen.ui });
	h.start();
	try {
		const row = piRow(h.latest("read"), { path: "a.txt" });
		const lines = row.render(100).map((line) => stripTerminalSequences(line));
		// The transcript's first two lines are the harness's own; the row starts on the third.
		const y = 3 + lines.findIndex((line) => line.includes("a.txt"));
		screen.tui.addChild(row as never);
		// Laid out first, so the click finds the row.
		await screen.settle();
		// Land on a blank cell so two clicks within Pi's double-click window don't select a word.
		await screen.click(8, y);
		assert.equal(screen.tui.hasOverlay(), true, "a click on the row opens its popup");
		// What Pi does to the top overlay on /reload and session switches: no done, no dispose.
		// Pi draws again before any real click can arrive, so its hit map no longer has the popup.
		screen.tui.hideOverlay();
		await screen.settle();
		await screen.click(8, y);
		assert.equal(screen.tui.hasOverlay(), true, "the next click opens it again");
	} finally {
		screen.stop();
		h.fire("session_shutdown");
	}
});

const drawn = (row: { render(width: number): readonly string[] }) => stripTerminalSequences(row.render(60).join("\n"));

test("rows a reload builds before session start are rebuilt once it runs, tools registered then included", () => {
	forgetLate();
	// Loading the extension puts its patches in place; Pi's /reload then rebuilds the transcript before session_start.
	const h = harness();
	const pisBash = { name: "bash", renderCall: () => new Text("pi's own bash row", 0, 0) };
	const bash = new ToolExecutionComponent("bash", "call-1", { command: "ls" }, {}, pisBash as never, ui as never, "/work") as unknown as PiRow;
	bash.updateResult({ content: [{ type: "text", text: "a.txt" }], isError: false }, false);
	const job = new ToolExecutionComponent("shell_job_start", "call-2", { command: "make" }, {}, undefined, ui as never, "/work") as unknown as PiRow;
	const theirs = piRow({ name: "fetch_content", renderCall: () => new Text("fetch_content theirs", 0, 0) } as never);
	const steps = Array.from({ length: 12 }, (_, index) => `step ${index + 1}`).join("\n\n");
	const reply = new AssistantMessageComponent({ role: "assistant", content: [{ type: "thinking", thinking: steps }, { type: "text", text: "done" }], stopReason: "stop" } as never, true);
	assert.match(drawn(bash), /pi's own bash row/);
	assert.match(drawn(job), /"command": "make"/, "no definition yet: Pi's plain fallback");
	assert.equal(theirs.getRenderShell(), "default");
	assert.match(drawn(reply), /Thinking\.\.\./, "before session_start: Pi's own hidden thinking label");
	assert.equal(lateRows("tool").length, 3);
	assert.equal(lateRows("message").length, 1);
	// Shell Jobs registers its tools in session_start, before Tool Display's handler runs.
	offerRows(markRow({ name: "shell_job_start", renderShell: "self", renderCall: () => new Text("\u21b3 make  in background", 0, 0) }, "band"));
	try {
		h.start();
		assert.ok(drawn(bash).includes(`${BULLET_GLYPH} $ ls`), "Tool Display's band");
		assert.match(drawn(bash), /a\.txt/);
		assert.doesNotMatch(drawn(bash), /pi's own bash row/);
		assert.match(drawn(job), /\u21b3 make {2}in background/);
		assert.equal(theirs.getRenderShell(), "self");
		assert.match(drawn(reply), /∴ Thought/, "finished thinking as a display-only summary");
		piRow({ name: "fetch_content" });
		assert.equal(lateRows("tool").length, 3, "a row built with the host in place isn't noted");
	} finally {
		h.fire("session_shutdown");
	}
	assert.equal(lateRows("tool").length, 0, "a session's end starts the list over");
});

test("a reply's thinking time is the sum of its timed runs", () => {
	const message = { timestamp: 1, content: [{ type: "thinking", thinking: "a" }, { type: "thinking", thinking: "b" }, { type: "text" }, { type: "thinking", thinking: "c" }] };
	assert.equal(thoughtFor(message, (_m, run) => [1_000, 500][run]), 1_500);
	assert.equal(thoughtFor(message, () => undefined), undefined);
	assert.equal(thoughtFor({ content: [{ type: "text" }] }, () => 9), undefined);
	// A provider can open a block and send no text; that run has no label, so its time is not in the sum.
	const gap = { timestamp: 1, content: [{ type: "thinking", thinking: "" }, { type: "text" }, { type: "thinking", thinking: "x" }] };
	assert.equal(thoughtFor(gap, (_m, run) => [700, 300][run]), 300);
});

test("a new session does not keep the old one's open live group in the published settings", () => {
	const chat = new Container();
	const document = new Container();
	document.children = [new Container(), new Container(), chat];
	const tui = { children: [document, ...Array.from({ length: 6 }, () => new Container())], requestRender() {} };
	let expanded = true;
	const ui = { getToolsExpanded: () => expanded, setWidget: (_key: string, factory: unknown) => { if (typeof factory === "function") factory(tui, undefined); } };
	const h = harness({ settings: { ...DEFAULT_SETTINGS, folded: true }, ui });
	h.start();
	try {
		const tool = new ToolExecutionComponent("read", "t1", { path: "a.ts" }, {}, undefined, { requestRender() {} } as never, "/tmp");
		const reply = new AssistantMessageComponent(undefined, true);
		reply.updateContent({ role: "assistant", content: [{ type: "thinking", thinking: "Mull it over." }] } as never, true);
		chat.addChild(tool);
		chat.addChild(reply);
		chat.render(80);
		const live = () => (h.emitted.filter(([channel]) => channel === DISPLAY_SETTINGS_EVENT).at(-1)![1] as { liveOpen: boolean }).liveOpen;
		assert.equal(live(), true, "ctrl+o opened the tool group containing the reply that streams");
		expanded = false;
		chat.clear();
		h.start();
		assert.equal(live(), false);
	} finally {
		h.fire("session_shutdown");
	}
});
