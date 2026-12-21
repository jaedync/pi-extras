/** Folded mode against Pi's own reply, tool row and container, with the thinking patch installed. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { AssistantMessageComponent, initTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { Container, Spacer, stripTerminalSequences, Text } from "@earendil-works/pi-tui";
import { FoldView, installFold, type Box } from "../lib/fold/transcript.ts";
import { checkFold } from "../lib/fold/self-check.ts";
import { installThinkingTail } from "../lib/tool-display/thinking.ts";

initTheme("dark");

const ui = { requestRender() {} };
const plain = (lines: readonly string[]) => lines.map((line) => stripTerminalSequences(line).replace(/ {2,}/g, "  ").trimEnd());

function transcript() {
	const call = { type: "toolCall", id: "t1", name: "read", arguments: { path: "a.ts" } };
	const asking = new AssistantMessageComponent({ role: "assistant", content: [{ type: "thinking", thinking: "Look at a.ts first." }, call], stopReason: "toolUse", usage: { output: 40, cost: { total: 0.01 } }, timestamp: 1_000 } as never, true);
	const row = new ToolExecutionComponent("read", "t1", { path: "a.ts" }, {}, undefined, ui as never, "/tmp");
	row.updateResult({ content: [{ type: "text", text: "export const a = 1;" }], isError: false });
	const answer = new AssistantMessageComponent({ role: "assistant", content: [{ type: "thinking", thinking: "Answer now." }, { type: "text", text: "a is 1." }], stopReason: "stop", usage: { output: 9 }, timestamp: 5_000 } as never, true);
	const chat = new Container();
	chat.children = [new Spacer(1), asking, row, answer];
	return { chat, asking, row, answer };
}

test("Pi's rows fold into one line, its replies lose their thinking, and a real click opens the run", () => {
	let enabled = true;
	const view = new FoldView({
		enabled: () => enabled, theme: () => undefined, busy: () => false, now: () => 9_000, reduced: () => true,
		toolEndedAt: () => 3_000, thoughtMs: () => undefined, nestedOf: () => undefined, animate() {}, redraw() {},
	});
	const undoThinking = installThinkingTail({ mode: () => "tail", hiddenAtStart: () => true, theme: () => undefined, gutter: () => true, summary: () => "∴ Thought", folds: (reply) => view.foldsThinking(reply) });
	const { chat, answer } = transcript();
	const pi = plain(chat.render(80));
	const undo = installFold(chat as unknown as Box, view, () => enabled);
	try {
		const folded = plain(chat.render(80));
		assert.deepEqual(folded, ["", "", "● Read 1 file, ↓49 4.0s", "", "● a is 1."]);
		assert.ok(!folded.some((line) => line.includes("Thought")), "the answer's thinking is left out");
		const at = folded.indexOf(folded.find((line) => line.startsWith("●"))!);
		const result = chat.handleMouse({ type: "click", button: "left", x: 4, y: at, width: 80, height: folded.length } as never);
		assert.ok(result, "Pi's container sends the click to the folded line");
		const open = plain(chat.render(80));
		assert.equal(open[2], "● Read 1 file, ↓49 4.0s", "the answer thought after the read, so its thinking is in this run");
		assert.equal(open.filter((line) => line.endsWith("∴ Thought")).length, 2, "the open run shows the thinking of both replies");
		assert.equal(open[3], "│ ∴ Thought", "its rows in a rule, the first without its blank line");
		assert.ok(open.includes("╰─ close"));
		assert.ok(open.some((line) => line.includes("export const a = 1;")), "and Pi's tool row");
		enabled = false;
		answer.invalidate();
		chat.children.forEach((child) => child.invalidate());
		assert.deepEqual(plain(chat.render(80)), pi, "off draws what Pi drew before");
	} finally {
		undo();
		undoThinking();
	}
});

test("a real reply's Thought line opens to its thinking in full, right under the line", () => {
	const view = new FoldView({
		enabled: () => true, theme: () => undefined, busy: () => false, now: () => 9_000, reduced: () => true,
		toolEndedAt: () => undefined, thoughtMs: () => 400, nestedOf: () => undefined, animate() {}, redraw() {},
	});
	const undoThinking = installThinkingTail({ mode: () => "tail", hiddenAtStart: () => true, theme: () => undefined, gutter: () => true, summary: () => "∴ Thought", folds: (reply) => view.foldsThinking(reply), expands: (reply) => view.expandsThinking(reply) });
	const { chat, answer } = transcript();
	chat.children = [new Spacer(1), answer];
	const undo = installFold(chat as unknown as Box, view, () => true);
	try {
		const folded = plain(chat.render(80));
		assert.deepEqual(folded, ["", "", "∴ Thought for 0.4s", "● a is 1."]);
		chat.handleMouse({ type: "click", button: "left", x: 2, y: 2, width: 80, height: folded.length } as never);
		assert.deepEqual(plain(chat.render(80)), ["", "", "∴ Thought for 0.4s", "  Answer now.", "", "● a is 1."], "set in, as a reply's words are");
	} finally {
		undo();
		undoThinking();
	}
});

// Pi 1.6's Container reuses its last child layout when the children and their lines match, and fold mode writes that layout.
test("with fold mode turned off and nothing invalidated, Pi's container draws what it draws by itself", () => {
	let enabled = true;
	const view = new FoldView({
		enabled: () => enabled, theme: () => undefined, busy: () => false, now: () => 9_000, reduced: () => true,
		toolEndedAt: () => 3_000, thoughtMs: () => undefined, nestedOf: () => undefined, animate() {}, redraw() {},
	});
	const plainChat = () => {
		const chat = new Container();
		chat.children = [new Spacer(1), new Text("first", 0, 0), new Spacer(1), new Text("second", 0, 0)];
		return chat;
	};
	const own = plain(plainChat().render(80));
	const chat = plainChat();
	const undo = installFold(chat as unknown as Box, view, () => enabled);
	try {
		assert.deepEqual(plain(chat.render(80)), own, "nothing folds here");
		enabled = false;
		assert.deepEqual(plain(chat.render(80)), own, "off, with the layout fold mode wrote");
		chat.children[1] = new Text("changed", 0, 0);
		assert.deepEqual(plain(chat.render(80)), ["", "changed", "", "second"]);
		const folded = transcript();
		const foldedUndo = installFold(folded.chat as unknown as Box, view, () => enabled);
		const pi = plain(folded.chat.render(80));
		enabled = true;
		assert.notDeepEqual(plain(folded.chat.render(80)), pi, "on, the run folds");
		enabled = false;
		assert.deepEqual(plain(folded.chat.render(80)), pi, "off again, Pi's own lines, with no invalidate");
		foldedUndo();
	} finally {
		undo();
	}
});

test("the updater's self-check passes with this Pi", () => {
	checkFold();
});

test("an error in a mouse event over the folded transcript is reported and does not reach Pi", () => {
	const view = new FoldView({
		enabled: () => true, theme: () => undefined, busy: () => false, now: () => 0, reduced: () => true,
		toolEndedAt: () => undefined, thoughtMs: () => undefined, nestedOf: () => undefined, animate() {}, redraw() {},
	});
	const chat = new Container();
	chat.children = [Object.assign(new Text("row", 0, 0), { handleMouse() { throw new Error("bad row"); } })];
	const errors: unknown[] = [];
	const box: object = chat;
	const undo = installFold(box as Box, view, () => true, (error) => errors.push(error));
	const click = () => chat.handleMouse({ type: "click", button: "left", x: 0, y: 0, screenX: 0, screenY: 0, width: 80, height: 1, shift: false, alt: false, ctrl: false });
	chat.render(80);
	assert.equal(click(), undefined);
	assert.match(String(errors[0]), /bad row/);
	undo();
	assert.throws(click, /bad row/, "after the undo Pi's own handler runs alone");
});

test("the updater's self-check fails when folded mode cannot draw, though Pi's own rows still show", (t) => {
	t.mock.method(FoldView.prototype, "render", () => { throw new Error("bad fold"); });
	assert.throws(checkFold, /bad fold/);
});

test("an error in a mouse event over Pi's own rows, with folded mode off, is Pi's to handle", () => {
	let enabled = true;
	const view = new FoldView({
		enabled: () => enabled, theme: () => undefined, busy: () => false, now: () => 0, reduced: () => true,
		toolEndedAt: () => undefined, thoughtMs: () => undefined, nestedOf: () => undefined, animate() {}, redraw() {},
	});
	const chat = new Container();
	chat.children = [Object.assign(new Text("row", 0, 0), { handleMouse() { throw new Error("bad row"); } })];
	const errors: Array<[unknown, string]> = [];
	const box: object = chat;
	const undo = installFold(box as Box, view, () => enabled, (error, where) => errors.push([error, where]));
	const click = () => chat.handleMouse({ type: "click", button: "left", x: 0, y: 0, screenX: 0, screenY: 0, width: 80, height: 1, shift: false, alt: false, ctrl: false });
	try {
		chat.render(80);
		click();
		assert.deepEqual(errors.map(([, where]) => where), ["mouse"]);
		enabled = false;
		assert.equal(click(), undefined, "the folded rows are still on screen until the next frame");
		chat.render(80);
		assert.throws(click, /bad row/);
		assert.equal(errors.length, 2);
	} finally {
		undo();
	}
});
