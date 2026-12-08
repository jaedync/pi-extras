/**
 * Random event orders over Pi's own reply, tool row and container with fold
 * mode and the thinking patch: thinking streams in, a reply finishes, Pi's
 * expand key (ctrl+o) and thinking toggle (ctrl+t) flip, clicks land on any
 * line, and the width changes between 20 and 220 columns. After each event
 * the drawing must keep these invariants:
 *   - no line is wider than the screen;
 *   - the child layout Pi's container keeps has a part for every line, and a click on a group's line opens or closes it;
 *   - Pi's prompt marks (OSC 133) open their line (see prefixRow);
 *   - thinking shown in full shows every word of it, and a cut tail opens with "…".
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { AssistantMessageComponent, getMarkdownTheme, initTheme, ToolExecutionComponent, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Container, Spacer, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { FoldView, installFold, type Box } from "../lib/fold/transcript.ts";
import { installThinkingTail, thoughtLabel } from "../lib/tool-display/thinking.ts";

initTheme("dark");

const ui = { requestRender() {} };

function rng(seed: number): () => number {
	let state = seed >>> 0;
	return () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

const WORDS = ["alpha", "bravo", "charlie", "delta", "echo", "~/dev/project/lib/render/layout.ts:418", "https://example.com/a/very/long/path/that/does/not/break", "Unbreakable_identifier_0123456789_abcdefghij", "**bold**", "`code`"];
function thinkingText(random: () => number, words: number, tag: string): string {
	const out: string[] = [];
	for (let i = 0; i < words; i++) {
		// Each word is unique, so a word found on screen is that word and no other.
		const word = WORDS[Math.floor(random() * WORDS.length)]!.replace(/(\w)(\W*)$/, `$1${tag}w${i}$2`);
		out.push(i % 17 === 16 ? "\n\n" : "", word);
		if (i % 9 === 8) out.push(`${tag}${i}.`);
	}
	return out.filter(Boolean).join(" ").replace(/ \n\n /g, "\n\n");
}

const state = { expanded: false, view: undefined as FoldView | undefined, busy: true };

installThinkingTail({
	mode: () => "tail",
	hiddenAtStart: () => true,
	theme: () => undefined,
	gutter: () => true,
	folds: (reply) => state.view?.foldsThinking(reply) ?? false,
	expands: (reply) => state.view?.expandsThinking(reply) ?? false,
	opens: (reply) => state.view?.opensThinking(reply) ?? false,
	summary: () => thoughtLabel(1_200),
});

const plain = (line: string) => stripTerminalSequences(line).replace(/\u00a0/g, " ");
const markAfterText = (line: string) => {
	const at = line.indexOf("\x1b]133;");
	return at > 0 && visibleWidth(line.slice(0, at)) > 0;
};
/** The words of a text as Markdown and the tail show them: marks and joins dropped. */
const wordsOf = (text: string) => text.replace(/\*\*|`|·|…|│/g, " ").split(/\s+/).filter((word) => word.length > 0);
/** Text with nothing a wrap can add or take: a long word may break at any column. */
const compact = (text: string) => wordsOf(text).join("");

type Event = "stream" | "finish" | "ctrl+o" | "ctrl+t" | "click" | "line" | "resize";
const EVENTS: readonly Event[] = ["stream", "stream", "stream", "finish", "ctrl+o", "ctrl+t", "click", "click", "line", "resize"];
const CALL_LINE = /Read 1 file/;

function runSequence(seed: number, steps: number): string[] {
	const random = rng(seed);
	const failures: string[] = [];
	state.expanded = false;
	state.busy = true;
	const view = new FoldView({
		enabled: () => true, theme: () => undefined, busy: () => state.busy, now: () => 60_000, reduced: () => true,
		toolEndedAt: () => undefined, nestedOf: () => undefined, animate() {}, redraw() {},
		thoughtMs: () => 1_200, toolsExpanded: () => state.expanded,
	});
	state.view = view;
	const chat = new Container();
	chat.addChild(new Spacer(1));
	chat.addChild(new UserMessageComponent("Do the thing.", getMarkdownTheme(), 1));
	const done = thinkingText(random, 40 + Math.floor(random() * 120), "DONE");
	const asking = new AssistantMessageComponent({ role: "assistant", content: [{ type: "thinking", thinking: done }, { type: "toolCall", id: "t1", name: "read", arguments: { path: "a.ts" } }], stopReason: "toolUse", usage: { output: 40 }, timestamp: 1_000 } as never, true);
	chat.addChild(asking);
	const row = new ToolExecutionComponent("read", "t1", { path: "a.ts" }, {}, undefined, ui as never, "/tmp");
	row.updateResult({ content: [{ type: "text", text: "export const a = 1;" }], isError: false });
	chat.addChild(row);
	const live = new AssistantMessageComponent(undefined, true);
	chat.addChild(live);
	const full = thinkingText(random, 60 + Math.floor(random() * 200), "LIVE");
	let streamed = 0;
	let finished = false;
	let hide = true;
	const message = () => ({ role: "assistant", content: finished ? [{ type: "thinking", thinking: full.slice(0, streamed) }, { type: "text", text: "All read." }] : [{ type: "thinking", thinking: full.slice(0, streamed) }], stopReason: "stop", usage: { output: 9 }, timestamp: 5_000 });
	live.updateContent(message() as never, true);
	const undo = installFold(chat as unknown as Box, view, () => true);
	let width = 80;
	const trail: string[] = [];
	try {
		for (let step = 0; step < steps; step++) {
			const event = EVENTS[Math.floor(random() * EVENTS.length)]!;
			trail.push(event);
			if (event === "stream" && !finished) {
				streamed = Math.min(full.length, streamed + 1 + Math.floor(random() * 120));
				live.updateContent(message() as never, true);
			} else if (event === "finish" && !finished) {
				finished = true;
				streamed = full.length;
				state.busy = false;
				live.updateContent(message() as never, false);
			} else if (event === "ctrl+o") {
				state.expanded = !state.expanded;
				for (const child of chat.children) (child as { setExpanded?: (on: boolean) => void }).setExpanded?.(state.expanded);
			} else if (event === "ctrl+t") {
				hide = !hide;
				for (const child of chat.children) (child as { setHideThinkingBlock?: (on: boolean) => void }).setHideThinkingBlock?.(hide);
			} else if (event === "click") {
				const lines = chat.render(width);
				const y = Math.floor(random() * Math.max(1, lines.length));
				chat.handleMouse({ type: "click", button: "left", x: 4, y, width, height: lines.length } as never);
			} else if (event === "line") {
				// A click on the group's line, where it is drawn, opens or closes that group: the layout sends it there.
				const lines = chat.render(width);
				const y = lines.findIndex((line) => CALL_LINE.test(plain(line)));
				const open = lines.some((line) => plain(line).includes("╰─ close"));
				if (y >= 0) {
					chat.handleMouse({ type: "click", button: "left", x: 6, y, width, height: lines.length } as never);
					const after = chat.render(width).some((line) => plain(line).includes("╰─ close"));
					if (after === open) failures.push(`seed ${seed} step ${step} (${trail.join(" ")}) at ${width}: a click on the line at ${y} did not ${open ? "close" : "open"} its group`);
				}
				// A click on a Thought label inside an open group reaches that reply, set in under the rule.
				const drawn = chat.render(width);
				const label = drawn.findIndex((line) => /^│ ∴ Thought/.test(plain(line)));
				if (label >= 0) {
					chat.handleMouse({ type: "click", button: "left", x: 4, y: label, width, height: drawn.length } as never);
					if (/^│ ∴ Thought/.test(plain(chat.render(width)[label] ?? ""))) failures.push(`seed ${seed} step ${step} (${trail.join(" ")}) at ${width}: a click on the Thought label at ${label} did not open it`);
				}
			} else if (event === "resize") {
				width = 20 + Math.floor(random() * 201);
			}
			const lines = chat.render(width);
			const where = `seed ${seed} step ${step} (${trail.join(" ")}) at ${width}`;
			lines.forEach((line, index) => {
				if (visibleWidth(line) > width) failures.push(`${where}: line ${index} is ${visibleWidth(line)} wide`);
				if (markAfterText(line)) failures.push(`${where}: prompt mark after text on line ${index}: ${plain(line)}`);
			});
			const layout = (chat as unknown as Box).childLines;
			const total = layout?.parts.reduce((sum, part) => sum + part.length, 0);
			if (total !== lines.length) failures.push(`${where}: layout ${total} lines, drawn ${lines.length}`);
			const text = lines.map(plain).join(" ");
			const shown = compact(text);
			// Every block whose first and last words both show is shown in full: none of it may be lost between.
			for (const [name, block] of [["finished", done], ["live", full.slice(0, streamed)]] as const) {
				const words = wordsOf(block);
				if (words.length < 3) continue;
				const first = words.slice(0, 2).join("");
				const last = words.slice(-2).join("");
				const at = shown.indexOf(first);
				if (at >= 0 && shown.indexOf(last, at) >= 0 && !shown.includes(words.join(""))) {
					failures.push(`${where}: the ${name} thinking shows its ends but not all of its words`);
					if (process.env.FUZZ_DUMP) console.log(JSON.stringify({ block, lines: lines.map(plain) }, null, 1));
				}
			}
			if (failures.length > 0) break;
		}
	} finally {
		undo();
	}
	return failures;
}

test("random orders of streaming, finishing, ctrl+o, ctrl+t, clicks and resizes keep the drawing whole", () => {
	const failures: string[] = [];
	for (let seed = 1; seed <= 120 && failures.length < 5; seed++) failures.push(...runSequence(seed, 30));
	assert.deepEqual(failures, []);
});
