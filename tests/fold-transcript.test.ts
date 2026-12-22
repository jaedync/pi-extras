import assert from "node:assert/strict";
import { test } from "node:test";
import { Container, Spacer, stripTerminalSequences, Text, truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { glyphAt, MODE_SPINNERS, type SpinnerMode } from "../lib/band/glyph.ts";
import type { FoldPhase } from "../lib/fold/summary.ts";
import { commandsIn, cut, factsOfCall, findTranscript, FoldRow, FoldView, installFold, prefixRow, speaks, tokensOf, type Box, type FoldHost, type ReplyMessage } from "../lib/fold/transcript.ts";

/** A stand-in row: fixed lines, counting renders. */
class Row implements Component {
	renders = 0;
	invalidations = 0;
	/** The width of each render. */
	readonly widths: number[] = [];
	private readonly lines: string[];
	constructor(lines: string[]) {
		this.lines = lines;
	}
	render(width: number): string[] {
		this.renders++;
		this.widths.push(width);
		return this.lines.map((line) => (visibleWidth(line) > width ? truncateToWidth(line, width, "") : line));
	}
	invalidate(): void {
		this.invalidations++;
	}
}

class ToolRow extends Row {
	expanded = false;
	result?: { isError?: boolean };
	readonly toolName: string;
	readonly toolCallId: string;
	isPartial: boolean;
	constructor(toolName: string, toolCallId: string, isPartial = false, failed = false) {
		super(["", `● ${toolName}`]);
		this.toolName = toolName;
		this.toolCallId = toolCallId;
		this.isPartial = isPartial;
		if (!isPartial) this.result = { isError: failed };
	}
}

/** Pi's reply asks the thinking patch, through the view, each time it is built. */
let building: FoldView | undefined;

class Reply extends Row {
	readonly contentContainer = {};
	folded?: boolean;
	override invalidate(): void {
		super.invalidate();
		this.folded = building?.foldsThinking(this);
	}
	lastMessage: ReplyMessage;
	isStreaming: boolean;
	constructor(lastMessage: ReplyMessage, isStreaming = false, lines?: string[]) {
		super(lines ?? (speaks(lastMessage) ? ["", "● said"] : []));
		this.lastMessage = lastMessage;
		this.isStreaming = isStreaming;
	}
}

const quiet = (over: Partial<ReplyMessage> = {}): ReplyMessage => ({ content: [{ type: "thinking", thinking: "hm" }, { type: "toolCall" }], usage: { output: 100 }, timestamp: 1_000, ...over });
const said = (over: Partial<ReplyMessage> = {}): ReplyMessage => ({ content: [{ type: "text", text: "ok" }], usage: { output: 50 }, timestamp: 9_000, ...over });

function host(over: Partial<FoldHost> = {}) {
	const calls = { animate: [] as boolean[], redraws: 0 };
	const value: FoldHost = {
		enabled: () => true,
		theme: () => undefined,
		busy: () => false,
		now: () => 10_000,
		reduced: () => true,
		toolEndedAt: (id) => ({ a: 3_000, b: 5_500 } as Record<string, number>)[id],
		thoughtMs: () => undefined,
		nestedOf: () => undefined,
		animate: (live) => { calls.animate.push(live); },
		redraw: () => { calls.redraws++; },
		...over,
	};
	return { value, calls };
}

/** The phase spinner's still frame for a mode: what a live line shows with reduced motion. */
const still = (mode: SpinnerMode) => glyphAt(MODE_SPINNERS[mode], 0, { reduced: true });
const RUN = still("run");
const WAIT = still("first_token");
const THINK = still("think");
const WRITE = still("tool");
const PEER = still("peer");

const text = (lines: readonly string[]) => lines.map((line) => stripTerminalSequences(line).replace(/ {2,}/g, "  ").trimEnd());

function chatOf(children: Component[]): Box {
	const chat = new Container();
	chat.children = children;
	return chat as unknown as Box;
}

function viewOf(value: FoldHost): FoldView {
	building = new FoldView(value);
	return building;
}

test("a run of work between replies draws as one line, with every row still rendered", () => {
	const user = new Row(["", " prompt"]);
	const first = new Reply(said({ content: [{ type: "text", text: "looking" }, { type: "toolCall" }], timestamp: 1_000 }));
	const read = new ToolRow("read", "a");
	const thinking = new Reply(quiet({ timestamp: 4_000 }));
	const bash = new ToolRow("bash", "b");
	const answer = new Reply(said());
	const chat = chatOf([new Spacer(1), user, first, read, thinking, bash, answer]);
	const { value } = host();
	const lines = viewOf(value).render(chat, 100);
	assert.deepEqual(text(lines), ["", "", " prompt", "", "● said", "", "  ● Read 1 file, ran 1 command, ↓150 4.5s", "", "● said"], "the line hangs under the reply that made the calls, a blank line between them");
	assert.ok([read, bash].every((row) => row.renders === 1), "folded rows keep their own render running");
	assert.deepEqual([read.widths, bash.widths], [[96], [96]], "at the width they have when the run opens");
	assert.deepEqual([thinking.invalidations, thinking.renders], [1, 1], "a reply Pi built before it was in the transcript is built again, without its thinking, before it draws");
	assert.equal(thinking.folded, true);
	const layout = chat.childLines!;
	assert.equal(layout.parts.reduce((sum, part) => sum + part.length, 0), lines.length, "the child layout matches the lines");
	assert.deepEqual(layout.lines, lines, "its lines are the lines drawn");
	assert.ok(layout.children[3] instanceof FoldRow);
	assert.ok(lines.every((line) => visibleWidth(line) <= 100));
});

test("the last group is live while the agent runs, and asks for frames", () => {
	const { value, calls } = host({ busy: () => true });
	const streaming = new Reply(quiet({ content: [{ type: "thinking", thinking: "x".repeat(400) }], usage: { output: 1 }, timestamp: 9_000 }), true);
	const chat = chatOf([new Reply(said({ timestamp: 1 })), new ToolRow("edit", "c", true), streaming]);
	const lines = text(viewOf(value).render(chat, 100));
	// The reply that made the call counts too; reduced motion holds the run spinner's still frame, in the margin and the bullet's place.
	assert.equal(lines.at(-1), `${RUN} Running… ↓150 9.9s`);
	assert.deepEqual(calls.animate, [true]);
	const { value: idle, calls: idleCalls } = host();
	viewOf(idle).render(chat, 100);
	assert.deepEqual(idleCalls.animate, [false]);
});

test("a click opens a group, showing its rows and its replies' thinking, and another closes it", () => {
	const { value, calls } = host();
	const thinking = new Reply(quiet(), false, ["", "∴ Thought"]);
	const read = new ToolRow("read", "a");
	const chat = chatOf([thinking, read, new Reply(said())]);
	const view = viewOf(value);
	assert.equal(view.foldsThinking(thinking), false, "not before it is in this transcript");
	view.render(chat, 80);
	assert.equal(view.foldsThinking(thinking), true);
	const row = chat.childLines!.children[0]! as FoldRow;
	assert.equal(row.handleMouse({ type: "click", button: "left", y: 0 } as never), undefined, "the blank line above is not the target");
	assert.deepEqual(row.handleMouse({ type: "click", button: "left", y: 1 } as never), { handled: true });
	assert.equal(calls.redraws, 1);
	const open = text(view.render(chat, 80));
	assert.deepEqual(open.slice(0, 6), ["", "● Read 1 file, ↓100 2.0s", "│ ∴ Thought", "│", "│ ● read", "╰─ close"], "its rows in a rule, without the first one's blank line");
	assert.equal(thinking.folded, false, "the reply is built again with its thinking");
	const builds = thinking.invalidations;
	view.render(chat, 80);
	assert.equal(thinking.invalidations, builds, "once");
	row.handleMouse({ type: "click", button: "left", y: 1 } as never);
	view.render(chat, 80);
	assert.equal(thinking.folded, true, "and again without it once the group closes");
	assert.equal(row.handleMouse({ type: "click", button: "right", y: 1 } as never), undefined);
});

test("Pi's expand key opens every group through the rows it expands", () => {
	const { value } = host();
	const read = new ToolRow("read", "a");
	const chat = chatOf([read, new Reply(said())]);
	const view = viewOf(value);
	assert.equal(view.render(chat, 80).length, 4);
	read.expanded = true;
	assert.deepEqual(text(view.render(chat, 80)).slice(0, 4), ["", "● Read 1 file", "│ ● read", "╰─ close"]);
});

test("failed calls are counted in the error color's words, and a narrow line still fits", () => {
	const { value } = host();
	const chat = chatOf([new ToolRow("bash", "a", false, true), new ToolRow("bash", "b")]);
	const lines = viewOf(value).render(chat, 100);
	assert.match(text(lines)[1]!, /^● Ran 2 commands, 1 failed$/);
	for (const width of [1, 5, 20, 40]) assert.ok(viewOf(value).render(chat, width).every((line) => visibleWidth(line) <= width), `${width}`);
});

test("an empty finished group draws nothing", () => {
	const { value } = host();
	const chat = chatOf([new Reply({ content: [] }), new Reply(said())]);
	assert.deepEqual(text(viewOf(value).render(chat, 80)), ["", "● said"]);
});

test("a reply speaks with text, or with a notice of how it ended", () => {
	assert.equal(speaks(said()), true);
	assert.equal(speaks(quiet()), false);
	assert.equal(speaks({ content: [{ type: "text", text: "  " }] }), false);
	assert.equal(speaks({ content: [], stopReason: "error" }), true);
	assert.equal(speaks({ content: [{ type: "toolCall" }], stopReason: "aborted" }), false, "Pi shows the abort on the call rows");
	assert.equal(speaks({ content: [{ type: "toolCall" }], stopReason: "length" }), true);
	assert.equal(speaks(undefined), false);
});

test("tokens are the reported count, or a character estimate while streaming", () => {
	assert.equal(tokensOf(quiet(), false), 100);
	assert.equal(tokensOf({ content: [{ type: "thinking", thinking: "x".repeat(40) }, { type: "toolCall", arguments: { a: 1 } }], usage: { output: 1 } }, true), (40 + 7) / 4);
	assert.equal(tokensOf({ content: [{ type: "text", text: "abcd" }] }, false), 1);
});

test("the transcript is found only in Pi's layout", () => {
	const chat = new Container();
	const document = new Container();
	document.children = [new Container(), new Container(), chat];
	const tui = { children: [document, ...Array.from({ length: 6 }, () => new Container())] };
	assert.equal(findTranscript(tui), chat);
	assert.equal(findTranscript({ children: tui.children.slice(1) }), undefined);
	assert.equal(findTranscript({ children: [new Container(), ...tui.children.slice(1)] }), undefined);
	assert.equal(findTranscript(undefined), undefined);
});

test("the patch draws through the newest view while it is on, and Pi's render otherwise", () => {
	const chat = chatOf([new ToolRow("read", "a"), new Reply(said())]);
	const pi = text(chat.render(80));
	let on = true;
	const first = installFold(chat, viewOf(host().value), () => on);
	const patched = chat.render;
	assert.notDeepEqual(text(chat.render(80)), pi);
	on = false;
	assert.deepEqual(text(chat.render(80)), pi);
	on = true;
	const failing = viewOf(host().value);
	failing.render = () => { throw new Error("boom"); };
	const second = installFold(chat, failing, () => true);
	assert.equal(chat.render, patched, "a reload takes over the one patch");
	building = undefined;
	assert.deepEqual(text(chat.render(80)), pi, "a failing view leaves Pi's render");
	first();
	assert.deepEqual(text(chat.render(80)), pi, "an old undo leaves the new view in place");
	second();
	assert.deepEqual(text(chat.render(80)), pi);
});

test("a notice Pi adds mid-run, such as ctrl+o's status line, neither splits the group nor stops it being live", () => {
	const { value } = host({ busy: () => true });
	const note = new Text("Tool output: expanded", 1, 0);
	const later = new ToolRow("read", "b", true);
	const chat = chatOf([new Reply(said({ timestamp: 1 })), new ToolRow("bash", "a"), new Spacer(1), note, later]);
	const lines = text(viewOf(value).render(chat, 100));
	assert.ok(lines[3]!.startsWith(`${RUN} Running…  ran 1 command`), lines[3]);
	assert.deepEqual(lines.slice(4), ["", " Tool output: expanded"]);
});

test("a group with a call still running stays live when a reply follows it", () => {
	const { value } = host({ busy: () => true });
	const chat = chatOf([new ToolRow("bash", "a", true), new Reply(said())]);
	assert.equal(text(viewOf(value).render(chat, 100))[1]!, `${RUN} Running…`);
});

test("a call the model still writes reads as written, then by its kind once its arguments are complete", () => {
	const { value } = host({ busy: () => true });
	const call = Object.assign(new ToolRow("subagent", "a", true), { argsComplete: false, executionStarted: false });
	const chat = chatOf([call, new Reply(said())]);
	assert.equal(text(viewOf(value).render(chat, 100))[1]!, `${WRITE} Writing…`, "not started yet, so it is not in the list");
	call.argsComplete = true;
	assert.equal(text(viewOf(value).render(chat, 100))[1]!, `${RUN} Running…`);
	const written = host({ busy: () => true, written: (id: string) => id === "c" }).value;
	const second = Object.assign(new ToolRow("subagent", "c", true), { argsComplete: false, executionStarted: false });
	assert.equal(text(viewOf(written).render(chatOf([second, new Reply(said())]), 100))[1]!, `${RUN} Running…`, "its toolcall_end came");
});

test("the spinner and the first word both say what the model does now", () => {
	const { value } = host({ busy: () => true });
	const line = (...children: Component[]) => text(viewOf(value).render(chatOf(children), 100))[1]!;
	const glyph = (...children: Component[]) => line(...children).slice(0, 3);
	const streaming = (content: ReplyMessage["content"]) => new Reply({ content, timestamp: 9_000 }, true);
	assert.equal(line(new ToolRow("bash", "a")), `${WAIT} Waiting…  ran 1 command`, "the calls are done and no reply has come: it waits for the model");
	assert.equal(glyph(new ToolRow("bash", "a"), streaming([])), WAIT, "a reply with nothing in it yet still waits");
	assert.equal(glyph(new ToolRow("bash", "a"), streaming([{ type: "thinking", thinking: "" }])), THINK, "thinking that has no text yet is thinking, as the status line says");
	assert.equal(glyph(new ToolRow("bash", "a"), streaming([{ type: "thinking", thinking: "next" }])), THINK, "it thinks");
	assert.equal(glyph(new ToolRow("bash", "a"), streaming([{ type: "thinking", thinking: "next" }, { type: "text", text: "" }])), WAIT, "what it streams last is what it does now");
	const asking = Object.assign(new ToolRow("subagent", "b", true), { args: { task: "x", wait: true } });
	assert.equal(line(asking), `${PEER} Waiting…`, "a call that waits on another agent");
	assert.equal(glyph(asking, new ToolRow("bash", "c", true)), RUN, "unless a call of its own runs too");
	const waiting = Object.assign(new ToolRow("bash", "d", true), { argsComplete: true, executionStarted: false });
	const writing = Object.assign(new ToolRow("read", "e", true), { argsComplete: false, executionStarted: false });
	assert.equal(glyph(waiting, writing), WRITE, "a written call waits for the reply to end, so the model writes");
	assert.equal(glyph(waiting), RUN, "and then it is about to run");
	assert.equal(new Set([WAIT, THINK, WRITE, RUN, PEER]).size, 5);
	assert.equal(line(new ToolRow("bash", "a"), streaming([{ type: "thinking", thinking: "next" }])), `${THINK} Thinking…  ran 1 command, ↓1 1.0s`, "commands that are done do not read as what happens now");
});

test("a live run with no calls draws once the model thinks, and says how long it has thought", () => {
	const { value, calls } = host({ busy: () => true, thoughtMs: (_message, live) => (live ? 1_500 : undefined) });
	const prompt = new Row(["", " prompt"]);
	const reply = new Reply({ content: [], timestamp: 9_000 }, true);
	const chat = chatOf([prompt, reply]);
	const view = viewOf(value);
	assert.deepEqual(text(view.render(chat, 80)), ["", " prompt"], "nothing is done yet, and the phase spinner shows the wait");
	assert.deepEqual(calls.animate, [false], "no line drawn is no line live: the status line keeps its spinner");
	reply.lastMessage = { content: [{ type: "thinking", thinking: "plan the change" }], usage: { input: 2_000 }, timestamp: 9_000 };
	assert.deepEqual(text(viewOf(value).render(chat, 80)), ["", " prompt", "", `${THINK} Thinking… for 1.5s, ↑2.0k ↓4`], "the time is in the words, so the figures leave it out; at the left edge the words start 2 columns further in");
});

test("a live line takes its state from the phase spinner, so the two cannot disagree; its own reading is the fallback", () => {
	let phase: FoldPhase | undefined = "think";
	const { value } = host({ busy: () => true, phase: () => phase });
	const line = (...children: Component[]) => text(viewOf(value).render(chatOf(children), 100))[1]!;
	assert.equal(line(new ToolRow("bash", "a")), `${THINK} Thinking…  ran 1 command`, "no reply is in the transcript yet, and the status line already says it thinks");
	phase = "tool";
	assert.equal(line(new ToolRow("bash", "a")), `${WRITE} Writing…  ran 1 command`);
	phase = undefined;
	assert.equal(line(new ToolRow("bash", "a")), `${WAIT} Waiting…  ran 1 command`);
	phase = "think";
	const lines = text(viewOf(value).render(chatOf([new ToolRow("bash", "a", true), new Reply(said()), new ToolRow("read", "b")]), 100));
	assert.ok(lines.some((row) => row.startsWith(`${RUN} Running…`)), "an earlier group whose call still runs says so");
	assert.ok(lines.some((row) => row.startsWith(`${THINK} Thinking…  read 1 file`)), "the newest group has the state of now");
});

test("thinking has its line from the moment it starts, with no call before it and no text yet", () => {
	const { value, calls } = host({ busy: () => true, phase: () => "think", thoughtMs: () => undefined });
	const reply = new Reply({ content: [{ type: "thinking", thinking: "" }], timestamp: 9_000 }, true);
	const chat = chatOf([new Row(["", " prompt"]), reply]);
	const view = viewOf(value);
	assert.deepEqual(text(view.render(chat, 80)).slice(0, 3), ["", " prompt", ""]);
	assert.ok(text(view.render(chat, 80))[3]!.startsWith(`${THINK} Thinking…`), text(view.render(chat, 80))[3]);
	assert.equal(calls.animate.at(-1), true, "it is live, so the status line yields its motion");
	reply.lastMessage = { content: [{ type: "thinking", thinking: "" }, { type: "text", text: "Done." }], timestamp: 9_000 };
	assert.ok(!text(view.render(chat, 80)).some((row) => row.includes("Thinking")), "the words take its place");
});

test("on a narrow line the word for now does not squeeze the count: the figures go first", () => {
	const { value } = host({ busy: () => true, phase: () => "think" });
	const chat = chatOf([new Reply(said({ timestamp: 1, usage: { input: 681_000, output: 6_900 } })), ...Array.from({ length: 14 }, (_, at) => new ToolRow(at % 2 ? "read" : "bash", `t${at}`))]);
	for (let width = 30; width <= 80; width++) {
		const line = text(viewOf(value).render(chat, width))[3]!;
		assert.match(line, /Thinking…  (used 14 tools|ran 7 commands, read 7 files)/, `${width}: ${line}`);
	}
});

test("an image from a call that still runs reads cleanly", () => {
	const { value } = host({ busy: () => true, phase: () => "run" });
	const row = new ToolRow("bash", "a", true);
	row.result = { content: [{ type: "image" }] } as never;
	assert.match(text(viewOf(value).render(chatOf([new Reply(said({ timestamp: 1 })), row]), 100))[3]!, /Running… [^·,]*1 image, ↓50/);
});

test("a lone script's open group keeps one shape while the script runs, whatever its header says", () => {
	const { value } = host({ busy: () => true, phase: () => "run", nestedOf: () => [{ name: "bash", status: "ok" }] });
	const shapes = ["Running 1 command", "Ran 1 command, script still running"].map((header) => {
		const row = Object.assign(new ToolRow("codemode", "s", true), { render: () => ["", `● ${header}`] });
		const chat = chatOf([row, new Spacer(1)]);
		const view = viewOf(value);
		view.render(chat, 100);
		(chat as unknown as Container).handleMouse({ type: "click", button: "left", x: 6, y: 1, width: 100, height: 100, screenX: 6, screenY: 1, shift: false, alt: false, ctrl: false } as never);
		return text(view.render(chat, 100)).find((line) => line.includes("Running…"));
	});
	assert.equal(shapes[0], shapes[1]);
});

test("a settled line has no word for now", () => {
	const { value } = host({ busy: () => false, phase: () => "think" });
	assert.equal(text(viewOf(value).render(chatOf([new ToolRow("bash", "a")]), 100))[1]!, "● Ran 1 command");
});

test("the word for now keeps its width, so the words behind it hold still as the state changes", () => {
	const at = (["wait", "think", "tool", "run", "peer"] as const).map((phase) => {
		const { value } = host({ busy: () => true, phase: () => phase });
		return stripTerminalSequences(viewOf(value).render(chatOf([new ToolRow("bash", "a")]), 100)[1]!).indexOf("ran 1");
	});
	assert.equal(new Set(at).size, 1, `${at}`);
});

test("with ctrl+o's rows expanded, a click closes a group; an open group keeps its spacers", () => {
	const { value } = host();
	const read = new ToolRow("read", "a");
	read.expanded = true;
	const chat = chatOf([read, new Spacer(1), new ToolRow("bash", "b"), new Reply(said())]);
	const view = viewOf(value);
	assert.deepEqual(text(view.render(chat, 80)).slice(1, 7), ["● Read 1 file, ran 1 command", "│ ● read", "│", "│", "│ ● bash", "╰─ close"], "the spacer between the rows stays");
	const row = chat.childLines!.children[0]! as FoldRow;
	row.handleMouse({ type: "click", button: "left", y: 1 } as never);
	assert.deepEqual(text(view.render(chat, 80)), ["", "● Read 1 file, ran 1 command", "", "● said"]);
});

test("a settled group is not worked out again on every frame", () => {
	let worked = 0;
	const { value } = host({ thoughtMs: () => { worked++; return undefined; } });
	const chat = chatOf([new Reply(said({ timestamp: 1 })), new ToolRow("read", "a"), new Reply(said())]);
	const view = viewOf(value);
	const first = view.render(chat, 80);
	const count = worked;
	assert.deepEqual(view.render(chat, 80), first);
	assert.equal(worked, count);
});

const thinkingThenWords = (over: Partial<ReplyMessage> = {}): ReplyMessage => ({ content: [{ type: "thinking", thinking: "plan" }, { type: "text", text: "ok" }], usage: { output: 30 }, timestamp: 1_000, ...over });

test("a reply that thought and then spoke keeps a Thought line above its words", () => {
	const { value } = host({ thoughtMs: () => 2_500 });
	const chat = chatOf([new Row(["", " prompt"]), new Reply(thinkingThenWords())]);
	assert.deepEqual(text(viewOf(value).render(chat, 80)), ["", " prompt", "", "∴ Thought for 2.5s", "● said"], "right above its words, with no figures");
});

test("a line of thinking alone says how long its replies thought, not how long they took", () => {
	const { value } = host({ thoughtMs: () => 500 });
	const first = new Reply(quiet({ content: [{ type: "thinking", thinking: "one" }], timestamp: 1_000 }));
	const second = new Reply(thinkingThenWords({ timestamp: 9_000 }));
	const lines = text(viewOf(value).render(chatOf([new Row(["", " prompt"]), first, second]), 80));
	assert.equal(lines[3], "∴ Thought for 1.0s", "each reply thought 0.5s, 8s apart");
});

test("its thinking counts once: in the Thought line, not again in the line of the calls it made", () => {
	const { value } = host({ thoughtMs: () => 500 });
	const narrating = new Reply(thinkingThenWords({ content: [{ type: "thinking", thinking: "plan" }, { type: "text", text: "looking" }, { type: "toolCall" }] }));
	const chat = chatOf([narrating, new ToolRow("read", "a"), new Reply(said())]);
	const lines = text(viewOf(value).render(chat, 80));
	assert.equal(lines[1], "∴ Thought for 0.5s");
	assert.equal(lines[4], "  ● Read 1 file, 1.5s", "no reply of its own to count; its time starts when the reply stopped thinking (1.0s + 0.5s) and runs to the result (3.0s)");
});

test("a reply streaming its words below a finished Thought line does not keep the line live", () => {
	const { value } = host({ busy: () => true });
	const chat = chatOf([new ToolRow("read", "a"), new Reply(thinkingThenWords(), true)]);
	assert.match(text(viewOf(value).render(chat, 80))[1]!, /^● Read 1 file, /);
});

test("a live line is no brighter than a settled one: its words rest on the settled gray", () => {
	const keys: string[] = [];
	const { value } = host({ busy: () => true, theme: () => ({ fg: (key: string, text: string) => { keys.push(key); return text; } }) });
	viewOf(value).render(chatOf([new ToolRow("bash", "a", true)]), 80);
	assert.deepEqual(keys, ["accent", "muted", "accent", "dim"], "the word for now and the spinner in the accent, the words muted, the figures dim");
});

test("a live line's words shimmer as time passes, and hold still with reduced motion", () => {
	const theme = (styled: string[]) => ({
		fg: (_key: string, text: string) => text,
		colors: { muted: { kind: "rgb", r: 100, g: 100, b: 100 }, accent: { kind: "rgb", r: 50, g: 90, b: 200 }, text: { kind: "rgb", r: 200, g: 200, b: 200 } },
		style: (text: string, options: { fg?: { r: number } }) => { styled.push(`${Math.round(options.fg!.r)}:${text}`); return text; },
	}) as never;
	const frames = (reduced: boolean) => [0, 400, 800].map((now) => {
		const styled: string[] = [];
		const { value } = host({ busy: () => true, now: () => now, reduced: () => reduced, theme: () => theme(styled) });
		viewOf(value).render(chatOf([new ToolRow("bash", "a", true)]), 80);
		return styled.join("|");
	});
	const moving = frames(false);
	assert.equal(new Set(moving).size, 3, `each frame lights other columns: ${moving.join(" / ")}`);
	assert.ok(frames(true).every((frame) => frame === ""), "reduced motion: the words in plain muted, nothing styled");
});

test("a settled line uses the theme's darker grays", () => {
	const keys: string[] = [];
	const { value } = host({ theme: () => ({ fg: (key: string, text: string) => { keys.push(key); return text; } }) });
	viewOf(value).render(chatOf([new ToolRow("read", "a")]), 80);
	assert.deepEqual(keys, ["muted", "dim", "dim"], "the words muted; the bullet and the figures dim");
});

test("on a narrow line the words become the total count, then the figures go, then the words are cut", () => {
	const { value } = host();
	const chat = chatOf([new Reply(said({ timestamp: 1 })), new ToolRow("read", "a"), new ToolRow("bash", "b"), new ToolRow("edit", "c")]);
	const at = (width: number) => text(viewOf(value).render(chat, width))[3]!;
	assert.equal(at(100), "  ● Read 1 file, ran 1 command, edited 1 file, ↓50 5.4s");
	assert.equal(at(50), "  ● Used 3 tools, ↓50 5.4s", "every kind doesn't fit: the total count");
	assert.equal(at(20), "  ● Used 3 tools", "too narrow for both: the words win");
	assert.equal(at(12), "  ● Used 3…");
});

test("a cut keeps each part's color and leaves no comma or space before the ellipsis", () => {
	const parts = [{ key: "text", text: "Ran 2 commands" }, { key: "text", text: ", " }, { key: "error", text: "1 failed" }];
	assert.deepEqual(cut(parts, 40), parts, "it fits");
	assert.deepEqual(cut(parts, 20), [{ key: "text", text: "Ran 2 commands" }, { key: "text", text: ", " }, { key: "error", text: "1 f…" }]);
	assert.deepEqual(cut(parts, 19).at(-1), { key: "error", text: "1…" }, "a space before the cut goes too");
	assert.deepEqual(cut(parts, 16), [{ key: "text", text: "Ran 2 commands…" }], "a part left with only a comma goes");
	assert.deepEqual(cut(parts, 1), [{ key: "text", text: "…" }]);
});

test("a chained command counts each step, and a leading cd is a place, not a step", () => {
	assert.equal(commandsIn({ command: "sleep 2; echo ok" }), 2);
	assert.equal(commandsIn({ command: "cd lib && npm test && npm run lint" }), 2);
	assert.equal(commandsIn({ command: "npm test" }), 1);
	assert.equal(commandsIn('{"command":"a && b && c"}'), 3, "a nested call's arguments come as JSON text");
	assert.equal(commandsIn("[arguments omitted from live cache]"), 1);
	assert.equal(commandsIn(undefined), 1);
});

test("a script counts the calls it made in its place, and still says when it fails", () => {
	const nested = [{ name: "bash", status: "ok", args: '{"command":"a && b"}' }, { name: "read", status: "error" }];
	assert.deepEqual(factsOfCall("codemode", {}, false, nested), [
		{ name: "bash", failed: false, count: 1 },
		{ name: "read", failed: true, count: 1, label: "read" },
	], "one a call, as the script's own header counts them");
	assert.deepEqual(factsOfCall("codemode", {}, true, []), [{ name: "codemode", failed: true, label: "codemode" }], "no calls known: the script itself");
	assert.deepEqual(factsOfCall("codemode", {}, true, nested).at(-1), { name: "codemode", failed: true, count: 0 });
	const { value } = host({ nestedOf: (id) => (id === "s" ? nested : undefined) });
	const chat = chatOf([new ToolRow("codemode", "s"), new ToolRow("bash", "b")]);
	(chat.children[1] as unknown as { args: unknown }).args = { command: "ls; pwd; date" };
	assert.match(text(viewOf(value).render(chat, 100))[1]!, /^● Ran 4 commands, read 1 file, read failed/, "the one failed call is named");
});

/** A tool row that notes the clicks it gets. */
class ClickRow extends ToolRow {
	readonly events: Array<{ x: number; y: number; width: number }> = [];
	handleMouse(event: { x: number; y: number; width: number }) {
		this.events.push({ x: event.x, y: event.y, width: event.width });
		return { handled: true };
	}
}

const click = (chat: Box, y: number, x = 6, width = 80) =>
	(chat as unknown as Container).handleMouse({ type: "click", button: "left", x, y, width, height: 100, screenX: x, screenY: y, shift: false, alt: false, ctrl: false } as never);

test("an open run hangs its rows in a rule under its line, and the rule's end closes it", () => {
	const { value } = host();
	const read = new ClickRow("read", "a");
	const chat = chatOf([new Reply(said({ content: [{ type: "text", text: "looking" }, { type: "toolCall" }], timestamp: 1_000 })), read, new Reply(said())]);
	const view = viewOf(value);
	view.render(chat, 80);
	const row = chat.childLines!.children[1]! as FoldRow;
	assert.equal(row.handleMouse({ type: "click", button: "left", y: 0 } as never), undefined, "the blank line above is not the target");
	assert.equal(row.handleMouse({ type: "click", button: "left", y: 1 } as never)?.handled, true);
	const lines = view.render(chat, 80);
	assert.deepEqual(text(lines), ["", "● said", "", "  ● Read 1 file, ↓50 2.0s", "  │ ● read", "  ╰─ close", "", "● said"]);
	assert.ok(lines.every((line) => visibleWidth(line) <= 80));
	assert.deepEqual(read.widths.at(-1), 76);
	click(chat, 4, 6);
	assert.deepEqual(read.events, [{ x: 2, y: 1, width: 76 }], "a click on a row reaches it where the row drew it");
	click(chat, 5);
	assert.deepEqual(text(view.render(chat, 80)), ["", "● said", "", "  ● Read 1 file, ↓50 2.0s", "", "● said"], "closed");
	for (const width of [1, 3, 5, 20]) {
		row.open = true;
		assert.ok(view.render(chat, width).every((line) => visibleWidth(line) <= width), `${width}`);
	}
});

test("an open run's line is brighter than a closed one", () => {
	const keys: string[] = [];
	const { value } = host({ theme: () => ({ fg: (key: string, text: string) => { keys.push(key); return text; } }) });
	const chat = chatOf([new ToolRow("read", "a")]);
	const view = viewOf(value);
	view.render(chat, 80);
	(chat.childLines!.children[0]! as FoldRow).open = true;
	keys.length = 0;
	view.render(chat, 80);
	assert.deepEqual(keys.slice(0, 3), ["text", "muted", "dim"], "the words in the text color, the bullet muted, the figures dim");
});

test("an open Thought line shows the reply's thinking in full right under it", () => {
	const { value } = host({ thoughtMs: () => 2_500 });
	const reply = new Reply(thinkingThenWords(), false, ["", "  plan", "", "● said"]);
	const chat = chatOf([new Row(["", " prompt"]), reply]);
	const view = viewOf(value);
	view.render(chat, 80);
	assert.equal(view.expandsThinking(reply), false);
	const row = chat.childLines!.children[1]! as FoldRow;
	row.handleMouse({ type: "click", button: "left", y: 1 } as never);
	assert.deepEqual(text(view.render(chat, 80)), ["", " prompt", "", "∴ Thought for 2.5s", "  plan", "", "● said"], "no rule: the thinking is the reply's own");
	assert.equal(view.expandsThinking(reply), true);
	assert.equal(reply.folded, false);
});

test("a call names its file and, when it fails, what it ran", () => {
	assert.deepEqual(factsOfCall("edit", { path: "lib/status/footer.ts" }, false, undefined), [{ name: "edit", failed: false, file: "footer.ts" }]);
	assert.deepEqual(factsOfCall("bash", { command: "ls node_modules\npwd" }, true, undefined), [{ name: "bash", failed: true, count: 2, label: "ls node_modules pwd" }]);
	assert.equal(factsOfCall("bash", { command: "x".repeat(80) }, true, undefined)[0]!.label, `${"x".repeat(31)}…`);
	assert.equal(factsOfCall("mcp__oc__web_search", {}, true, undefined)[0]!.label, "web_search");
	assert.equal(factsOfCall("read", { path: "a/b.ts" }, true, undefined)[0]!.label, "read b.ts");
	assert.equal(factsOfCall("bash", {}, true, undefined)[0]!.label, undefined, "a shell call without its command");
	const nested = [{ name: "write", status: "error", args: '{"path":"x/y.md"}' }];
	assert.deepEqual(factsOfCall("codemode", {}, false, nested), [{ name: "write", failed: true, count: 1, file: "y.md", label: "write y.md" }]);
});

test("a line under its reply has the same blank line above it while live and after it settles, so nothing moves", () => {
	let busy = true;
	const { value } = host({ busy: () => busy });
	const call = new ToolRow("read", "a", true);
	const chat = chatOf([new Reply(said({ content: [{ type: "text", text: "looking" }, { type: "toolCall" }], timestamp: 1_000 })), call]);
	const view = viewOf(value);
	const live = text(view.render(chat, 80));
	assert.deepEqual(live.slice(0, 3), ["", "● said", ""]);
	assert.match(live[3]!, /Running…/);
	busy = false;
	call.isPartial = false;
	call.result = { isError: false };
	assert.deepEqual(text(view.render(chat, 80)), ["", "● said", "", "  ● Read 1 file, ↓50 2.0s"]);
});

/** A host whose phase spinner has a row to put under the live line. */
function rowHost(over: Partial<FoldHost> = {}) {
	const heard: Array<[boolean, boolean]> = [];
	const { value } = host({ busy: () => true, liveRow: () => ["  ┊ Read a.ts"], animate: (live, row) => { heard.push([live, row]); }, ...over });
	return { value, heard };
}
const ROW = "  ┊ Read a.ts";

test("the row that says what happens now is right under the live line, in the transcript", () => {
	const widths: number[] = [];
	const { value, heard } = rowHost({ liveRow: (width) => { widths.push(width); return [ROW]; } });
	const chat = chatOf([new Row(["", " prompt"]), new ToolRow("read", "a", true), new Text("Model changed", 0, 0)]);
	const lines = viewOf(value).render(chat, 80);
	assert.match(text(lines)[3]!, /Running…/);
	assert.deepEqual(text(lines).slice(4), [ROW, "Model changed"], "above a notice that came later");
	assert.deepEqual(widths, [80]);
	assert.deepEqual(heard, [[true, true]]);
	const layout = chat.childLines!;
	assert.deepEqual(layout.parts.flat(), [...lines], "the child layout matches the lines, so clicks still land");
	assert.equal(click(chat, 4), undefined, "a click on the row itself does nothing");
});

test("a settled line, an open one and a view without a phase spinner have no row", () => {
	let busy = true;
	const { value, heard } = rowHost({ busy: () => busy });
	const call = new ToolRow("read", "a", true);
	const chat = chatOf([call]);
	const view = viewOf(value);
	view.render(chat, 80);
	const line = chat.childLines!.children[0]! as FoldRow;
	line.toggle();
	assert.ok(!text(view.render(chat, 80)).includes(ROW), "its own rows show what happens");
	assert.deepEqual(heard.at(-1), [true, false]);
	line.toggle();
	assert.ok(text(view.render(chat, 80)).includes(ROW));
	busy = false;
	call.isPartial = false;
	assert.ok(!text(view.render(chat, 80)).includes(ROW));
	assert.deepEqual(heard.at(-1), [false, false]);
	for (const liveRow of [undefined, () => [], () => { throw new Error("boom"); }] as const) {
		const { value: bare, heard: told } = rowHost({ liveRow });
		assert.equal(viewOf(bare).render(chatOf([new ToolRow("read", "a", true)]), 80).length, 2);
		assert.deepEqual(told, [[true, false]]);
	}
});

test("with two live lines the row is under the newer one", () => {
	const { value } = rowHost();
	const lines = text(viewOf(value).render(chatOf([new ToolRow("read", "a", true), new Row(["", " and this"]), new ToolRow("bash", "b", true)]), 80));
	assert.equal(lines.filter((line) => line === ROW).length, 1);
	assert.equal(lines.at(-1), ROW);
	const older = text(viewOf(rowHost().value).render(chatOf([new ToolRow("read", "a", true), new Row(["", " and this"])]), 80));
	assert.deepEqual(older.slice(2), [ROW, "", " and this"], "an older line that still runs keeps it until there is a newer one");
});

test("a live group with nothing to show yet leaves the row under the older line", () => {
	const { value } = rowHost();
	const waiting = new Reply({ content: [], usage: { output: 0 }, timestamp: 9_000 }, true);
	const lines = text(viewOf(value).render(chatOf([new ToolRow("read", "a", true), new Row(["", " and this"]), waiting]), 80));
	assert.deepEqual(lines.slice(2), [ROW, "", " and this"]);
});

test("a thought after a reply's words has its line at once, and the call after it takes that line's place", () => {
	let showThinking = false;
	let busy = true;
	const { value, heard } = rowHost({ busy: () => busy, phase: () => "think", thinkingVisible: () => showThinking });
	const words = { type: "text", text: "ok" }, more = { type: "thinking", thinking: "and then" };
	const reply = new Reply(thinkingThenWords({ content: [{ type: "thinking", thinking: "plan" }, words, more] }), true);
	const chat = chatOf([reply]);
	const view = viewOf(value);
	const lines = view.render(chat, 80);
	assert.deepEqual(text(lines).slice(-3), ["", `${THINK} Thinking…`, ROW]);
	assert.deepEqual(chat.childLines!.parts.flat(), [...lines]);
	assert.deepEqual(heard.at(-1), [true, true]);
	const height = lines.length;
	chat.children.push(new ToolRow("read", "a", true));
	const called = text(view.render(chat, 80));
	assert.equal(called.length, height, "nothing moves");
	assert.equal(called.filter((line) => line.includes("…")).length, 1);
	assert.equal(called.at(-1), ROW);
	chat.children.pop();
	showThinking = true;
	assert.ok(!text(view.render(chat, 80)).some((line) => line.includes("Thinking…")), "ctrl+t: the reply shows it itself");
	showThinking = false;
	busy = false;
	assert.ok(!text(view.render(chat, 80)).some((line) => line.includes("Thinking…")), "the run is over");
	busy = true;
	const thoughts = chat.childLines!.children.find((child) => child instanceof FoldRow)! as FoldRow;
	thoughts.toggle();
	assert.ok(!text(view.render(chat, 80)).some((line) => line.includes("Thinking…")), "its open group shows it");
	for (const [content, streams] of [[[words], true], [[more, words], true], [[more, words, more], false]] as const) {
		const other = new Reply(thinkingThenWords({ content }), streams);
		assert.ok(!text(viewOf(rowHost().value).render(chatOf([other]), 80)).includes(ROW), JSON.stringify(content));
	}
});

test("calls after a reply that draws nothing keep their own blank line, as nothing is there to hang under", () => {
	const { value } = host();
	const chat = chatOf([new Row(["", " prompt"]), new Reply(said({ timestamp: 1_000 }), false, []), new ToolRow("read", "a")]);
	assert.deepEqual(text(viewOf(value).render(chat, 80)), ["", " prompt", "", "● Read 1 file, ↓50 2.0s"]);
});

test("Pi's expand key (ctrl+o) leaves a thought-only line folded; a direct click or ctrl+t opens it", () => {
	let expanded = false;
	let showThinking = false;
	const { value } = host({ thoughtMs: () => 2_500, toolsExpanded: () => expanded, thinkingVisible: () => showThinking });
	const reply = new Reply(thinkingThenWords(), false, ["", "  plan", "", "● said"]);
	const chat = chatOf([new Row(["", " prompt"]), reply]);
	const view = viewOf(value);
	view.render(chat, 80);
	expanded = true;
	view.render(chat, 80);
	assert.equal(view.expandsThinking(reply), false, "ctrl+o controls tool expansion and does not hijack thought-only groups");
	assert.equal(view.foldsThinking(reply), true);
	const row = chat.childLines!.children[1]! as FoldRow;
	row.handleMouse({ type: "click", button: "left", y: 1 } as never);
	view.render(chat, 80);
	assert.equal(view.expandsThinking(reply), true, "a direct click on a thought-only line explicitly opens it");
	assert.equal(view.foldsThinking(reply), false);
	row.handleMouse({ type: "click", button: "left", y: 1 } as never);
	view.render(chat, 80);
	assert.equal(view.foldsThinking(reply), true);
	showThinking = true;
	view.render(chat, 80);
	assert.equal(view.expandsThinking(reply), true, "ctrl+t reveals thought-only groups in full");
	assert.equal(view.foldsThinking(reply), false);
});

test("a row's own expand, a click on its result, leaves its open group open", () => {
	const { value } = host({ toolsExpanded: () => false });
	const read = new ToolRow("read", "a");
	const chat = chatOf([read]);
	const view = viewOf(value);
	view.render(chat, 80);
	(chat.childLines!.children[0]! as FoldRow).toggle();
	assert.ok(text(view.render(chat, 80)).includes("╰─ close"));
	read.expanded = true;
	assert.ok(text(view.render(chat, 80)).includes("╰─ close"), "Pi's rows expand one at a time on a click; only Pi's key opens every group");
});

test("a reply in an open group shows its live thinking itself, and the view says so as it changes", () => {
	const heard: boolean[] = [];
	let enabled = true;
	const { value } = host({ busy: () => true, enabled: () => enabled, liveOpen: (open) => { heard.push(open); } });
	const streaming = new Reply(quiet({ content: [{ type: "thinking", thinking: "hm" }], usage: { output: 1 }, timestamp: 9_000 }), true);
	const chat = chatOf([new Row(["", " prompt"]), streaming]);
	const view = viewOf(value);
	view.render(chat, 80);
	assert.equal(view.opensThinking(streaming), false);
	assert.deepEqual(heard, [false]);
	(chat.childLines!.children[1]! as FoldRow).toggle();
	view.render(chat, 80);
	view.render(chat, 80);
	assert.equal(view.opensThinking(streaming), true);
	assert.deepEqual(heard, [false, true], "told once, on the change");
	enabled = false;
	assert.equal(view.opensThinking(streaming), false, "fold mode off: the phase spinner's rule applies");
});

test("an open group with nothing to draw says so, so its rule is never empty", () => {
	const { value } = host();
	const hidden = new Reply(quiet({ content: [{ type: "thinking", thinking: "" }], usage: { output: 300 } }));
	const chat = chatOf([new Row(["", " prompt"]), hidden]);
	const view = viewOf(value);
	assert.deepEqual(text(view.render(chat, 80)), ["", " prompt", "", "∴ Thought"], "a provider that keeps its thinking to itself still spent tokens on it");
	(chat.childLines!.children[1]! as FoldRow).toggle();
	const open = text(view.render(chat, 80));
	assert.deepEqual(open, ["", " prompt", "", "∴ Thought", "│ no thinking text", "╰─ close"]);
	assert.equal(chat.childLines!.parts.reduce((sum, part) => sum + part.length, 0), open.length);
});


test("a rule goes after Pi's prompt marks, so the marks stay in column 0", () => {
	const A = "\x1b]133;A\x07";
	const BC = "\x1b]133;B\x07\x1b]133;C\x07";
	assert.equal(prefixRow("│ ", `${A}  thinking`), `${A}│   thinking`);
	assert.equal(prefixRow("│ ", `${BC}\x1b[3mlast line\x1b[23m`), `${BC}│ \x1b[3mlast line\x1b[23m`, "color codes stay with the text");
	assert.equal(prefixRow("│ ", `\x1b[2m${A}x`), `${A}│ \x1b[2mx`, "a mark after a color code moves too");
	assert.equal(prefixRow("│ ", "plain"), "│ plain");
	assert.equal(prefixRow("│ ", `text ${A}`), `│ text ${A}`, "a mark after text is Pi's own placement, left alone");
});

test("a live swarm tool row stays expanded in compact mode, and settles folded once finished", () => {
	const { value } = host({ busy: () => true, toolsExpanded: () => false });
	const swarm = new ToolRow("swarm", "s", true);
	const chat = chatOf([new Reply(said({ timestamp: 1 })), swarm]);
	const openLines = text(viewOf(value).render(chat, 100));
	assert.ok(openLines.some((line) => line.includes("│ ● swarm")), `expected live swarm card visible in compact mode:\n${openLines.join("\n")}`);
	const { value: settled } = host({ busy: () => false, toolsExpanded: () => false });
	const doneSwarm = new ToolRow("swarm", "s", false);
	const doneChat = chatOf([new Reply(said({ timestamp: 1 })), doneSwarm, new Reply(said())]);
	const doneLines = text(viewOf(settled).render(doneChat, 100));
	assert.ok(!doneLines.some((line) => line.includes("│ ● swarm")), `settled swarm group folds cleanly:\n${doneLines.join("\n")}`);
});

test("a search of Antigravity counts as what its title says it is", () => {
	const kinds = (title: string) => factsOfCall("agy_search", { title }, false, undefined).map((fact) => fact.name);
	assert.deepEqual(kinds("\"x y\" on Web"), ["agy_search"]);
	assert.deepEqual(kinds("Search \"kv\" in lib"), ["agy_file_search"]);
});
