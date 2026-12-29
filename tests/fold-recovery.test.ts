/** What the view keeps between frames must not outlive a frame that failed, or the session it drew. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { AssistantMessageComponent, initTheme } from "@earendil-works/pi-coding-agent";
import { Container, type Component } from "@earendil-works/pi-tui";
import { FoldView, installFold, type Box } from "../lib/fold/transcript.ts";
import { installThinkingTail } from "../lib/tool-display/thinking.ts";

initTheme("dark");
setFlagsFromString("--expose-gc");
const collect = runInNewContext("gc") as () => void;

const newView = () => new FoldView({
	enabled: () => true, busy: () => false, reduced: () => true, theme: () => undefined, now: () => 10_000,
	thoughtMs: () => undefined, toolEndedAt: () => undefined, nestedOf: () => undefined, animate() {}, redraw() {},
});
const call = (id: string) => ({ toolName: "read", toolCallId: id, isPartial: false, render: () => [id], invalidate() {} });

/** A row of another extension that can throw in its next draw. */
class Card implements Component {
	text: string[];
	throws = false;
	constructor(...text: string[]) { this.text = text; }
	render(): string[] {
		if (this.throws) {
			this.throws = false;
			throw new Error("the card broke once");
		}
		return this.text;
	}
	invalidate(): void {}
}

function fixture(children: Component[]) {
	const chat = new Container();
	chat.children = children;
	const failures: string[] = [];
	const install = (enabled = () => true) => installFold(chat as unknown as Box, newView(), enabled, (error) => { failures.push(String(error)); });
	return { chat, failures, install };
}

test("a card that changed in a frame that failed shows its new text in the next frame", () => {
	const job = new Card("job: running");
	const other = new Card("other");
	const { chat, failures, install } = fixture([call("a"), job, call("b"), other, call("c")]);
	install();
	assert.ok(chat.render(80).includes("job: running"));
	job.text = ["job: done"];
	other.throws = true;
	chat.render(80);
	assert.equal(failures.length, 1);
	const lines = chat.render(80);
	assert.ok(lines.includes("job: done"), lines.join("|"));
	assert.ok(lines.includes("● Read 1 file"), "folded again");
	assert.equal(failures.length, 1);
});

test("a new transcript whose first row throws once is folded from the next frame on", () => {
	const { chat, failures, install } = fixture([call("a"), new Card("old"), call("b")]);
	install();
	chat.render(80);
	const first = new Card();
	first.throws = true;
	chat.clear();
	for (const child of [first, call("c"), call("d")]) chat.addChild(child);
	chat.render(80);
	assert.equal(failures.length, 1);
	assert.deepEqual(chat.render(80), ["", "● Read 2 files"]);
	assert.equal(failures.length, 1);
});

test("a reply that throws once as its group opens is still opened in the next frame", () => {
	const reply = new AssistantMessageComponent({ role: "assistant", content: [{ type: "thinking", thinking: "weigh both ways" }, { type: "toolCall", id: "a", name: "read", arguments: {} }], stopReason: "toolUse", usage: { output: 4, input: 9 }, timestamp: 1000 } as never, true);
	const { chat, failures } = fixture([reply, call("a")]);
	const view = newView();
	const undoThinking = installThinkingTail({
		mode: () => "tail", hiddenAtStart: () => true, theme: () => undefined, gutter: () => true, summary: () => "∴ Thought",
		folds: (row) => view.foldsThinking(row), opens: (row) => view.opensThinking(row), expands: (row) => view.expandsThinking(row),
	});
	installFold(chat as unknown as Box, view, () => true, (error) => { failures.push(String(error)); });
	try {
		const lines = chat.render(80);
		const invalidate = reply.invalidate.bind(reply);
		let throws = true;
		reply.invalidate = () => {
			if (throws) {
				throws = false;
				throw new Error("the reply broke once");
			}
			invalidate();
		};
		const y = lines.findIndex((line) => line.includes("Read 1 file"));
		chat.handleMouse({ type: "click", button: "left", x: 4, y, width: 80, height: lines.length } as never);
		chat.render(80);
		assert.equal(failures.length, 1);
		assert.deepEqual(chat.render(80), ["", "● Read 1 file, ↑9 ↓4", "│ ∴ Thought", "│ a", "╰─ close"]);
	} finally {
		undoThinking();
	}
});

/** Whether the rows that `fill` adds are still in memory after `leave`. */
async function kept(leave: (chat: Container, undo: () => void, off: () => void) => void): Promise<number> {
	const { chat, install } = fixture([]);
	let on = true;
	const undo = install(() => on);
	const rows = (() => {
		const made = Array.from({ length: 40 }, (_, i) => (i % 4 === 3 ? new Card(`card ${i}`) : call(`call ${i}`)));
		for (const row of made) chat.addChild(row);
		chat.render(80);
		return made.map((row) => new WeakRef<object>(row));
	})();
	leave(chat, undo, () => { on = false; });
	chat.render(80);
	// A WeakRef keeps its target until the current job ends.
	await new Promise((done) => setImmediate(done));
	collect();
	return rows.filter((row) => row.deref()).length;
}

test("a session switch frees the rows of the session before", async () => {
	assert.equal(await kept((chat, undo) => {
		undo();
		chat.clear();
		installFold(chat as unknown as Box, newView(), () => true);
	}), 0);
});

test("rows that a failed frame replaced are freed", async () => {
	assert.equal(await kept((chat) => {
		const card = new Card("broken");
		card.throws = true;
		chat.clear();
		chat.addChild(card);
	}), 0);
});

test("rows that go while folded mode is off are freed", async () => {
	assert.equal(await kept((chat, _undo, off) => {
		off();
		chat.invalidate();
		chat.clear();
	}), 0);
});
