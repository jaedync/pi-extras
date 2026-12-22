import assert from "node:assert/strict";
import { test } from "node:test";
import { CustomEditor, initTheme, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { EditorSlot } from "../lib/editor-wrapper.ts";
import transcript, { transcriptEnabled, useTerminalCursor } from "../lib/transcript/index.ts";
import { editorMark } from "../lib/transcript/editor-mark.ts";
import { PROMPT_MARK } from "../lib/transcript/prompt-rows.ts";
import { installPromptGlyph, withGlyph } from "../lib/transcript/user-message.ts";

initTheme("dark");
const WIDTH = 40;
const plain = (lines: readonly string[]) => lines.map((line) => stripTerminalSequences(line).trimEnd());
const LONG = "a message that is long enough to take two rows of this screen";

test("a user message has its glyph in the first column and its text in the third, on every row", () => {
	const undo = installPromptGlyph({ glyph: (text) => text });
	try {
		const message = new UserMessageComponent(LONG);
		const lines = message.render(WIDTH);
		assert.deepEqual(plain(lines).filter(Boolean), ["❯ a message that is long enough to", "  take two rows of this screen"]);
		assert.ok(lines.every((line) => visibleWidth(line) === WIDTH), "each row keeps the screen's width, for its background");
		assert.ok(lines[0]!.startsWith(PROMPT_MARK));
		assert.equal(message.render(WIDTH), lines, "the same rows are the same array, which Pi's containers compare");
	} finally {
		undo();
	}
	assert.doesNotMatch(plain(new UserMessageComponent(LONG).render(WIDTH)).join("\n"), /❯/);
});

test("on a screen too narrow for the margins a message keeps to its width", () => {
	const undo = installPromptGlyph({ glyph: (text) => text });
	try {
		const message = new UserMessageComponent(LONG);
		for (const width of [40, 1, 3, 4, 5, 6, 7, 40]) {
			const own = Math.max(...new UserMessageComponent(LONG).render(width).map((line) => visibleWidth(line)));
			assert.ok(own <= Math.max(3, width), `width ${width}: ${own}`);
			assert.deepEqual(message.render(width), new UserMessageComponent(LONG).render(width), "the same after a resize");
		}
		assert.match(plain(message.render(40)).join("\n"), /❯/);
	} finally {
		undo();
	}
});

test("a message without text, and rows without the margin, get no glyph", () => {
	assert.deepEqual(withGlyph(["", "  "], "❯ "), ["", "  "]);
	assert.deepEqual(withGlyph(["text"], "❯ "), ["text"]);
});

const tui = { requestRender() {}, terminal: { rows: 24, columns: WIDTH } };
const editorTheme = { borderColor: (text: string) => text, selectList: {} };
function editorWith(text: string) {
	let factory: ((...args: never[]) => CustomEditor) | undefined;
	const ui = { getEditorComponent: () => factory, setEditorComponent: (next: never) => { factory = next; } };
	new EditorSlot().install({ ui } as never, editorMark);
	const editor = factory!(tui as never, editorTheme as never, { matches: () => false } as never);
	// As Pi does with its own setting once the editor is in place.
	editor.setPaddingX(0);
	editor.setText(text);
	return editor;
}

test("the editor has the same glyph in the same column, and its cursor is never in the first", () => {
	assert.deepEqual(plain(editorWith("").render(WIDTH)).slice(0, 2), ["─".repeat(WIDTH), "❯"]);
	const typed = plain(editorWith(LONG).render(WIDTH));
	assert.match(typed[1]!, /^❯ a message/);
	assert.match(typed[2]!, /^ {2}\S/, "a wrapped row starts under the text");
	assert.ok(editorWith(LONG).render(WIDTH).every((line) => visibleWidth(line) === WIDTH));
});

test("a long draft scrolled past its first row, and a very narrow editor, show no glyph", () => {
	const long = editorWith(Array.from({ length: 40 }, (_, index) => `line ${index}`).join("\n"));
	assert.doesNotMatch(plain(long.render(WIDTH)).join("\n"), /❯/);
	assert.doesNotThrow(() => editorWith("hi").render(3));
});

test("the terminal draws the cursor unless Pi's setting or its variable says otherwise", () => {
	const shown: boolean[] = [];
	const screen = { requestRender() {}, setShowHardwareCursor: (on: boolean) => shown.push(on) };
	assert.equal(useTerminalCursor(screen, undefined, {}), true);
	assert.equal(useTerminalCursor(screen, false, {}), false);
	assert.equal(useTerminalCursor(screen, true, {}), false, "Pi already does it");
	assert.equal(useTerminalCursor(screen, undefined, { PI_HARDWARE_CURSOR: "0" }), false);
	assert.equal(useTerminalCursor(undefined, undefined, {}), false);
	assert.deepEqual(shown, [true]);
});

test("a /reload, which sets Pi's own cursor again when it ends, keeps the terminal's", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	let shown = false;
	let setting: boolean | undefined;
	const tui = { requestRender() {}, getShowHardwareCursor: () => shown, setShowHardwareCursor: (on: boolean) => { shown = on; } };
	const ui = { theme: { bg: (_key: string, text: string) => text, fg: (_key: string, text: string) => text, underline: (text: string) => text }, getEditorComponent: () => undefined, setEditorComponent() {}, setWidget: (_key: string, make: ((given: object) => object) | undefined) => { make?.(tui); } };
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	transcript({ on: (name: string, handler: never) => { handlers.set(name, handler); } } as never, { env: {}, now: () => 0, cursorSetting: () => { if (setting === undefined) return undefined; return setting; } });
	const reload = () => handlers.get("session_start")!({ reason: "reload" }, { mode: "tui", ui });
	reload();
	assert.equal(shown, true);
	t.mock.timers.tick(1_000);
	shown = false;
	t.mock.timers.tick(1_000);
	assert.equal(shown, true, "Pi's reload put its own setting back, and this ours");
	shown = false;
	t.mock.timers.tick(60_000);
	assert.equal(shown, false, "once: what the user sets after that stays");
	reload();
	setting = false;
	shown = false;
	t.mock.timers.tick(1_000);
	assert.equal(shown, false, "a setting the user makes meanwhile stays");
	setting = undefined;
	reload();
	handlers.get("session_shutdown")!({}, {});
	shown = false;
	t.mock.timers.tick(60_000);
	assert.equal(shown, false, "nothing runs after the session");
});

test("PI_TRANSCRIPT=off, and a session without a screen, leave Pi as it is", () => {
	assert.equal(transcriptEnabled({ PI_TRANSCRIPT: "off" }), false);
	assert.equal(transcriptEnabled({}), true);
	const events: string[] = [];
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	const pi = { on: (name: string, handler: never) => { events.push(name); handlers.set(name, handler); } } as never;
	const deps = { cursorSetting: () => undefined, now: () => 0 };
	transcript(pi, { ...deps, env: { PI_TRANSCRIPT: "off" } });
	assert.deepEqual(events, []);
	transcript(pi, { ...deps, env: {} });
	handlers.get("session_start")!({}, { mode: "print" });
	assert.doesNotMatch(plain(new UserMessageComponent("hi").render(WIDTH)).join("\n"), /❯/);
	handlers.get("session_shutdown")!({}, {});
});
