import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { AssistantMessageComponent, initTheme, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Container, ScrollView, stripTerminalSequences, TuiAltScreen } from "@earendil-works/pi-tui";
import { installCopyBlocks } from "../lib/copy-blocks/view.ts";
import { installScreen } from "../lib/transcript/screen.ts";
import { installPromptGlyph } from "../lib/transcript/user-message.ts";
import { drawn as frame } from "./support/fullscreen.ts";
import { quiet } from "./support/quiet-theme.ts";

initTheme("dark");

const WIDTH = 60;
const ROWS = 12;
const said = (text: string) => new AssistantMessageComponent({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } as never, false);
const list = (name: string, count: number) => Array.from({ length: count }, (_, index) => `- ${name} ${index + 1}`).join("\n");
const LONG = "please look at the dashboard we have and tell me what is wrong with it before you change anything";

/** A fullscreen Pi screen with `children` in its scroll view, the patches in place, and what it last drew. */
async function screen(t: TestContext, children: () => object[], options: { scrollbar?: "always" | "auto" | "hidden" } = {}) {
	const drawn: string[] = Array.from({ length: ROWS }, () => "");
	const copies: string[] = [];
	let input: (data: string) => void = () => undefined;
	const terminal = {
		columns: WIDTH, rows: ROWS, kittyProtocolActive: false,
		start(onInput: (data: string) => void) { input = onInput; },
		stop() {}, drainInput: async () => {}, moveBy() {}, hideCursor() {}, showCursor() {},
		clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {},
		write(data: string) {
			for (const [, row, text] of data.matchAll(/\x1b\[(\d+);1H(?:\x1b\[2K)?([\s\S]*?)(?=\x1b\[\d+;1H|\x1b\[\?|$)/g)) drawn[Number(row) - 1] = text ?? "";
		},
	} as never;
	const undos = [
		installPromptGlyph({ glyph: (text) => `\x1b[36m${text}\x1b[39m` }),
		installCopyBlocks({ enabled: () => true, clickable: () => true, theme: () => quiet() as never, copy: async () => undefined, failed: () => undefined, rows: () => 40 }),
		installScreen({ paint: (line, hovered) => (hovered ? `\x1b[4m${line}\x1b[24m` : line), now: () => 0 }),
	];
	const tui = new TuiAltScreen(terminal, false, undefined, { copySelection: async (text: string) => { copies.push(text); return true; } });
	const transcript = new Container();
	transcript.children = children() as never;
	const view = new ScrollView(transcript, { follow: "end", primary: true, scrollbar: options.scrollbar ?? "hidden" });
	tui.addChild(view);
	(tui as unknown as { setLayoutRoot?: (root: object) => void }).setLayoutRoot?.(view);
	t.after(() => {
		tui.stop();
		for (const undo of undos.reverse()) if (undo) undo();
	});
	tui.start();
	const draw = () => frame(tui, 0);
	await draw();
	const send = async (...data: string[]) => { for (const each of data) input(each); await draw(); };
	return {
		tui, view, copies, draw, raw: () => drawn,
		top: () => stripTerminalSequences(drawn[0] ?? "").trimEnd(),
		rows: () => drawn.map((line) => stripTerminalSequences(line).trimEnd()),
		scroll: async (row: number) => { view.scrollTo(row); await draw(); },
		click: (x: number, y: number) => send(`\x1b[<0;${x + 1};${y + 1}M`, `\x1b[<0;${x + 1};${y + 1}m`),
		move: (x: number, y: number) => send(`\x1b[<35;${x + 1};${y + 1}M`),
		drag: (x: number, y: number, toX: number, toY: number) => send(`\x1b[<0;${x + 1};${y + 1}M`, `\x1b[<32;${toX + 1};${toY + 1}M`, `\x1b[<0;${toX + 1};${toY + 1}m`),
	};
}

const talk = () => [new UserMessageComponent(LONG), said(list("first", 20)), new UserMessageComponent("thanks, go on"), said(list("second", 20))];

test("scrolled up, the message being read under stays on the top row; at the end there is none", async (t) => {
	const s = await screen(t, talk);
	assert.match(s.rows().join("\n"), /second 20/);
	assert.doesNotMatch(s.top(), /❯/);
	await s.scroll(30);
	assert.equal(s.top(), "❯ thanks, go on");
	await s.scroll(10);
	assert.match(s.top(), /^❯ please look at the dashboard we have and .*…$/, "cut with … because the message goes on");
	assert.ok(s.top().length <= WIDTH);
	s.view.scrollToEnd();
	await s.draw();
	assert.doesNotMatch(s.top(), /❯/);
});

test("a click on the line scrolls to the message, whose first line takes the same row", async (t) => {
	const s = await screen(t, talk);
	await s.scroll(12);
	const words = s.top().slice(0, 40);
	await s.click(5, 0);
	assert.equal(s.top().slice(0, 40), words, "the same words in the same place");
	assert.doesNotMatch(s.top(), /…/, "now the message itself");
	assert.match(s.rows()[1]!, /^ {2}\S/, "and its second line under it");
	await s.scroll(s.view.scrollTop - 1);
	assert.doesNotMatch(s.top(), /❯/, "nothing of the user's is above the first message");
});

test("each click goes to the message the line names, also with messages above that one", async (t) => {
	const s = await screen(t, () => ["first", "second", "third"].flatMap((name) => [new UserMessageComponent(`${name} question`), said(list(name, 20))]));
	s.view.scrollTo(s.view.scrollTop - 5);
	await s.draw();
	for (const [name, below] of [["third", "third 1"], ["second", "second 1"], ["first", "first 1"]] as const) {
		assert.equal(s.top(), `❯ ${name} question`);
		await s.click(5, 0);
		assert.equal(s.top(), `❯ ${name} question`, "the message itself, not covered by the one before it");
		assert.match(s.rows().slice(1, 5).join("\n"), new RegExp(below), "with its reply under it");
		await s.scroll(s.view.scrollTop - 4);
	}
});

test("an image on the top row stays: Pi crops it, and a line over it would take it away", async (t) => {
	const image = "\x1b_Ga=T,f=100,c=10,r=6;AAAA\x1b\\";
	const rows = [image, "", "", "", "", "", ...Array.from({ length: 30 }, (_, index) => `row ${index}`)];
	const s = await screen(t, () => [new UserMessageComponent("draw it"), { render: () => rows, invalidate() {} }]);
	const top = 3;
	const under: string[] = [];
	const proto = TuiAltScreen.prototype as unknown as { compositeScrollToEndIndicator(screen: string[], layout: object, width: number): string[] };
	await s.scroll(top + 6);
	assert.equal(s.top(), "❯ draw it");
	const layout = (s.tui as unknown as { currentLayout: object }).currentLayout;
	under.push(...proto.compositeScrollToEndIndicator.call(s.tui, [image, ...Array.from({ length: ROWS - 1 }, () => "")], layout, WIDTH));
	assert.equal(under[0], image);
});

test("the line shows the mouse on it, and only there", async (t) => {
	const s = await screen(t, talk);
	await s.scroll(12);
	await s.move(5, 0);
	assert.match(s.raw()[0]!, /\x1b\[4m/);
	await s.move(5, 3);
	assert.doesNotMatch(s.raw()[0]!, /\x1b\[4m/);
});

test("Pi's scrollbar stays in view beside the line", async (t) => {
	for (const scrollbar of ["always", "auto"] as const) {
		const s = await screen(t, talk, { scrollbar });
		await s.scroll(30);
		const [top, second] = [s.rows()[0]!, s.rows()[1]!];
		assert.match(top, /^❯ thanks, go on {5,}\S$/, scrollbar);
		assert.equal(top.at(-1), second.at(-1), `${scrollbar}: the same bar in both rows`);
	}
});

test("while a search is open the line leaves the row to its matches", async (t) => {
	const s = await screen(t, talk);
	await s.scroll(30);
	(s.tui as unknown as { toggleSearch(): void }).toggleSearch();
	await s.scroll(29);
	assert.doesNotMatch(s.top(), /❯/);
});

test("a selection copies the source's text: no wrap, no margin, no glyph, no card label", async (t) => {
	const text = `${LONG}, and then say so.\n\n- one\n- two\n\n\`\`\`sh\nls -la\n\`\`\``;
	const s = await screen(t, () => [said(text)]);
	const last = s.rows().findIndex((line) => line.includes("ls -la"));
	await s.drag(0, s.rows().findIndex((line) => line.startsWith("  please") || line.includes("please")), WIDTH - 1, last);
	assert.equal(s.copies.length, 1);
	assert.equal(s.copies[0], `${LONG}, and then say so.\n\n- one\n- two\n\nls -la`);
});

test("a row that is only the word `copy` is copied, also under a code card with no language", async (t) => {
	const s = await screen(t, () => [said("```\nls -la\n```\n\ncopy\n\npaste")]);
	const at = (word: string) => s.rows().findIndex((line) => line.trim() === word);
	await s.drag(0, at("ls -la") - 1, WIDTH - 1, at("paste"));
	assert.deepEqual(s.copies, ["ls -la\n\ncopy\n\npaste"]);
});

test("a selection of the user's own message has no ❯ in it", async (t) => {
	const s = await screen(t, () => [new UserMessageComponent(LONG)]);
	const row = s.rows().findIndex((line) => line.startsWith("❯"));
	await s.drag(0, row, WIDTH - 1, row + 1);
	assert.deepEqual(s.copies, [LONG]);
});

test("an error in a click on the line does not reach Pi", async (t) => {
	const s = await screen(t, talk);
	await s.scroll(30);
	t.mock.method(s.view, "scrollTo", () => { throw new Error("another shape"); });
	await s.click(5, 0);
	assert.equal(s.top(), "❯ thanks, go on");
});

test("undone, or on a screen of another shape, Pi's own drawing and copies stay", async (t) => {
	assert.equal(installScreen({ paint: (line) => line, now: () => 0 }, {}), false);
	const s = await screen(t, talk);
	const own = installScreen({ paint: () => { throw new Error("bad paint"); }, now: () => 0 });
	await s.scroll(30);
	assert.match(s.top(), /first|second|^$/, "a line that cannot be drawn is left out");
	if (own) own();
	await s.scroll(28);
	assert.doesNotMatch(s.top(), /❯/);
});
