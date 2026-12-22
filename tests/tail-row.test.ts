import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Container, Text } from "@earendil-works/pi-tui";
import { findTranscript } from "../lib/fold/transcript.ts";
import { TailRow, transcriptDocument } from "../lib/tail-row.ts";
import { agentRoot } from "./support/pi-runtime.mjs";

const editor = () => ({ render: () => ["─"], invalidate() {} });

/** Pi's interactive layout: the document (header, resources, transcript), queued messages, status, widgets, editor, widgets, footer. */
function layout(mounted: object) {
	const boxes = Array.from({ length: 7 }, () => new Container());
	const [document, , , , editorBox] = boxes as [Container, Container, Container, Container, Container];
	const chat = new Container();
	chat.addChild(new Text("the last reply", 0, 0));
	document.children = [new Container(), new Container(), chat];
	editorBox.children = [mounted as never];
	const drawn = () => document.render(80).map((line) => line.trimEnd());
	return { tui: { children: boxes }, document, chat, drawn };
}

test("draws its lines at the end of the transcript, so they scroll with it", () => {
	const ed = editor();
	const { tui, drawn } = layout(ed);
	const row = new TailRow();
	assert.equal(row.attach(tui, ed, (width) => ["", `  ┊ thinking ${width}`]), true);
	assert.equal(row.attached, true);
	assert.deepEqual(drawn(), ["the last reply", "", "  ┊ thinking 80"]);
	assert.deepEqual(tui.children[1]!.render(80), [], "nothing in the part that Pi keeps at the bottom of the screen");
	row.detach();
});

test("Pi's transcript is still found with the lines in place", () => {
	const ed = editor();
	const { tui, chat, document } = layout(ed);
	const row = new TailRow();
	row.attach(tui, ed, () => ["x"]);
	assert.equal(findTranscript(tui), chat);
	document.addChild(new Container());
	assert.equal(findTranscript(tui), undefined, "a child that is not ours is a layout this does not know");
	row.detach();
});

test("adds nothing while there is nothing to draw, and costs Pi no new lines", () => {
	const ed = editor();
	const { tui, document, drawn } = layout(ed);
	const row = new TailRow();
	row.attach(tui, ed, () => []);
	assert.deepEqual(drawn(), ["the last reply"]);
	assert.equal(document.render(80), document.render(80), "Pi keeps its joined lines from frame to frame");
	row.detach();
});

test("finds the editor inside other extensions' wrappers", () => {
	const ed = editor();
	const { tui, drawn } = layout({ base: { base: ed } });
	const row = new TailRow();
	assert.equal(row.attach(tui, ed, () => ["x"]), true);
	assert.equal(drawn().at(-1), "x");
	row.detach();
});

test("leaves any other layout alone", () => {
	const ed = editor();
	const { tui, document } = layout(ed);
	const cases: unknown[] = [
		undefined,
		{},
		{ children: tui.children.slice(0, 6) },
		{ children: [...tui.children, new Container()] },
		{ children: [tui.children[4], ...tui.children.slice(1, 4), tui.children[0], ...tui.children.slice(5)] },
		{ children: [{ render: () => [] }, ...tui.children.slice(1)] },
		layout(editor()).tui,
	];
	for (const candidate of cases) {
		assert.equal(transcriptDocument(candidate, ed), undefined);
		const row = new TailRow();
		assert.equal(row.attach(candidate, ed, () => ["x"]), false);
		assert.equal(row.attached, false);
	}
	assert.equal(document.children.length, 3, "the real document got nothing");
});

test("detaching leaves Pi's document as it was, and a later attach draws its lines once", () => {
	const ed = editor();
	const { tui, document, drawn } = layout(ed);
	const first = new TailRow();
	first.attach(tui, ed, () => ["first"]);
	first.attach(tui, ed, () => ["again"]);
	assert.deepEqual(drawn(), ["the last reply", "first"], "attached once");
	first.detach();
	assert.equal(document.children.length, 3);
	const second = new TailRow();
	second.attach(tui, ed, () => ["second"]);
	assert.deepEqual(drawn(), ["the last reply", "second"]);
	second.detach();
});

test("an older owner detaching late leaves the newer owner's lines", () => {
	const ed = editor();
	const { tui, document, drawn } = layout(ed);
	const old = new TailRow();
	old.attach(tui, ed, () => ["old"]);
	const current = new TailRow();
	current.attach(tui, ed, () => ["new"]);
	assert.deepEqual(drawn(), ["the last reply", "new"], "one set of lines, the newer owner's");
	old.detach();
	assert.deepEqual(drawn(), ["the last reply", "new"]);
	current.detach();
	assert.equal(document.children.length, 3);
});

test("a draw that throws leaves the transcript as Pi drew it", () => {
	const ed = editor();
	const { tui, drawn } = layout(ed);
	const row = new TailRow();
	row.attach(tui, ed, () => { throw new Error("boom"); });
	assert.deepEqual(drawn(), ["the last reply"]);
	row.detach();
});

/** Pi's own source, whitespace collapsed. */
function piSource(file: string): string {
	return readFileSync(join(agentRoot, "dist/modes/interactive", file), "utf8").replace(/\s+/g, " ");
}

test("Pi still mounts its document first and the editor fifth, with the transcript last in the document", () => {
	// When this fails, live thinking quietly has no place under the transcript: check lib/tail-row.ts.
	const mode = piSource("interactive-mode.js");
	const order = ["document", "pendingMessages", "status", "widgetContainerAbove", "editor", "widgetContainerBelow", "footer"]
		.map((name) => `this.${name.startsWith("widget") ? name : `${name}Container`}`).join(", ");
	assert.ok(mode.includes(`this.mountInteractiveTui(this.renderer, [ ${order}, ]);`), "layout order changed");
	assert.ok(mode.includes("const newEditor = factory(this.ui, "), "editors no longer get the live TUI");
	assert.ok(mode.includes("this.ui = createInteractiveTuiReference(() => this.renderer);"), "the TUI reference changed");
	assert.ok(mode.includes(["header", "loadedResources", "chat"].map((name) => `this.documentContainer.addChild(this.${name}Container);`).join(" ")), "the document's children changed");
	assert.match(piSource("chat-viewport.js"), /new ScrollView\(options\.document,/, "fullscreen scrolls something other than the document");
});
