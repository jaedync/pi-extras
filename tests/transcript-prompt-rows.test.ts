import assert from "node:assert/strict";
import { test } from "node:test";
import { markPrompt, promptAbove, PROMPT_MARK } from "../lib/transcript/prompt-rows.ts";

const END = "\x1b]133;B\x07\x1b]133;C\x07";
const user = (...text: string[]) => [`${PROMPT_MARK}\x1b[44m    \x1b[49m`, ...text, `${END}\x1b[44m    \x1b[49m`];
const reply = (text: string) => [`\x1b]133;A\x07`, text, `${END}`];

test("a user message's mark is Pi's own with the other terminator; other lines stay", () => {
	assert.equal(markPrompt("\x1b]133;A\x07row"), `${PROMPT_MARK}row`);
	assert.equal(markPrompt("row"), "row");
});

test("the prompt above the top row is the nearest user message whose text has scrolled off", () => {
	const lines = [...user("❯ first", "  goes on"), ...reply("● one"), ...user("❯ second"), ...reply("● two"), "end"];
	assert.equal(promptAbove(lines, 0), undefined);
	assert.equal(promptAbove(lines, 1), undefined, "its first line is the top row: the message shows itself");
	assert.deepEqual(promptAbove(lines, 2), { row: 1, line: "❯ first", more: true });
	assert.deepEqual(promptAbove(lines, 7), { row: 1, line: "❯ first", more: true }, "the next message's padding is at the top, its text is in view");
	assert.deepEqual(promptAbove(lines, 9), { row: 8, line: "❯ second", more: false });
	assert.deepEqual(promptAbove(lines, 999), { row: 8, line: "❯ second", more: false });
});

test("a later message whose first line is the top row shows itself, not the one before it", () => {
	const lines = [...user("❯ first"), ...reply("● one"), ...user("❯ second", "  goes on"), ...reply("● two"), "end"];
	const row = lines.indexOf("❯ second");
	assert.equal(promptAbove(lines, row), undefined);
	assert.equal(promptAbove(lines, row + 1)?.line, "❯ second");
	assert.equal(promptAbove(lines, row - 1)?.line, "❯ first");
});

test("a reply's mark, and a message with no text, are not prompts", () => {
	assert.equal(promptAbove([...reply("● one"), "x"], 4), undefined);
	const lines = [...user("❯ real"), ...user(), "x", "y"];
	assert.deepEqual(promptAbove(lines, 6)?.line, "❯ real");
});
