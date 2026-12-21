/** Live thinking as lines: the newest few, stable while they grow, and the one line a closed group shows. */
import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { LiveLines, noteThought, type Thought } from "../lib/tool-display/live-lines.ts";

const PROSE = "Okay, so the user wants the cache fixed. Let me think about what the reader does first. It opens the index, seeks to the last page, and then checks the generation number against the one in memory. Wait, if the generation differs it drops the page but keeps the slot, so the next reader sees an empty slot with a valid key. ";
const texts = (lines: readonly { text: string }[]) => lines.map((line) => line.text);

test("lines already drawn keep their words at every length of the stream, and the height never drops", () => {
	const text = `${PROSE.repeat(3)}\n\n- first point about the lock\n- second point\n\n\`\`\`ts\nconst a = 1;\n\`\`\`\nThen ${PROSE}`;
	for (const width of [40, 76, 126]) {
		const live = new LiveLines();
		let before: string[] = [];
		for (let end = 1; end <= text.length; end++) {
			if (/\S/.test(text[end] ?? "")) continue;
			const now = texts(live.lines(text.slice(0, end), width, 3));
			assert.ok(now.length >= before.length, `height at ${end}`);
			assert.ok(now.every((line) => visibleWidth(line) <= width));
			const settled = before.slice(0, -1);
			const at = now.length === before.length ? settled.findIndex((line) => line === now[0]) : 0;
			// Every finished line is still there, moved up by whole lines at most.
			assert.ok(settled.length === 0 || at >= 0, `width ${width}, at ${end}: ${JSON.stringify([before, now])}`);
			if (settled.length > 0) assert.deepEqual(now.slice(0, settled.length - at), settled.slice(at), `width ${width}, at ${end}`);
			before = now;
		}
	}
});

test("a summary's heading has its own line above its text, and stays there while the text scrolls", () => {
	const live = new LiveLines();
	const one = "**Checking the layout**\n\nThe old shape held width and children.";
	assert.deepEqual(live.lines(one, 60, 3), [{ text: "Checking the layout", heading: true }, { text: "The old shape held width and children.", heading: false }]);
	const long = live.lines(`${one} ${PROSE}`, 60, 3);
	assert.equal(long.length, 3);
	assert.deepEqual(long[0], { text: "Checking the layout", heading: true });
	assert.match(long[2]!.text, /key\.$/);
});

test("the next heading scrolls in under the last lines, so the tail keeps its height", () => {
	const live = new LiveLines();
	const text = `**One**\n\n${PROSE}\n\n**Two**`;
	live.lines(text.slice(0, -7), 60, 3);
	const lines = live.lines(text, 60, 3);
	assert.equal(lines.length, 3);
	assert.deepEqual(lines[2], { text: "Two", heading: true });
});

test("bold inside a sentence is no heading, and neither is a bold line in code", () => {
	const live = new LiveLines();
	assert.deepEqual(live.lines("**Note:** the lock is per slot.\n```\n**kwargs**\n```", 60, 3).filter((line) => line.heading), []);
});

test("the same text at another width, or another text, starts over", () => {
	const live = new LiveLines();
	live.lines(PROSE, 126, 3);
	assert.deepEqual(live.lines(PROSE, 40, 3), new LiveLines().lines(PROSE, 40, 3));
	assert.deepEqual(texts(live.lines("Another thought.", 40, 3)), ["Another thought."]);
});

test("escape sequences in the thinking are not drawn", () => {
	assert.deepEqual(texts(new LiveLines().lines("a \x1b[31mred\x1b[0m \x07word", 40, 3)), ["a red word"]);
});

const replay = (text: string, everyMs: number, perStep: number) => {
	const seen: Array<{ at: number; thought: Thought }> = [];
	let thought: Thought | undefined;
	for (let end = perStep, now = 0; end <= text.length + perStep; end += perStep, now += everyMs) {
		thought = noteThought(thought, text.slice(0, end), now);
		if (thought && seen.at(-1)?.thought.said !== thought.said) seen.push({ at: now, thought });
	}
	return seen;
};

test("the one line grows with the first sentence, then changes to a newer whole sentence at a readable pace", () => {
	const seen = replay(PROSE.repeat(6), 50, 20);
	const whole = seen.filter(({ thought }) => !thought.growing);
	assert.ok(whole.length >= 3);
	for (const { thought } of whole) assert.match(thought.said, /^[A-Z].*[.]$/, "whole sentences");
	whole.slice(1).forEach(({ at }, index) => assert.ok(at - whole[index]!.at >= 1_200, "each stays long enough to read"));
});

test("a short sentence comes with the one before it", () => {
	const thought = noteThought(undefined, "The bump moves after the write. Good.", 0);
	assert.equal(thought?.said, "The bump moves after the write. Good.");
});

test("a new heading shows at once, with its own text after it", () => {
	const first = noteThought(undefined, "**Checking the layout**\n\nThe old shape held width.", 0);
	assert.equal(first?.heading, "Checking the layout");
	assert.equal(first?.said, "The old shape held width.");
	const next = noteThought(first, "**Checking the layout**\n\nThe old shape held width.\n\n**Planning the test**", 100);
	assert.equal(next?.heading, "Planning the test");
	assert.equal(next?.said, "");
});

test("the end of the thinking shows its last whole sentence without waiting", () => {
	const first = noteThought(undefined, "The old shape held width and height.", 0);
	const text = "The old shape held width and height. The new one adds an entries list.";
	assert.equal(noteThought(first, text, 50)?.said, first?.said, "still being read");
	assert.equal(noteThought(first, text, 50, true)?.said, "The new one adds an entries list.");
});

test("a thought cut off in the middle of a sentence ends on the last whole one; a lone fragment still shows", () => {
	const whole = noteThought(undefined, "The old shape held width and height. So two writers on", 0, true);
	assert.equal(whole?.said, "The old shape held width and height.");
	const lone = noteThought(undefined, "Let me run the tests", 0, true);
	assert.deepEqual([lone?.said, lone?.growing], ["Let me run the tests", false]);
});

test("a sentence ends at its own full stop: not at e.g., and at a CJK one", () => {
	assert.equal(noteThought(undefined, "The slot takes a key, e.g.", 0)?.growing, true);
	assert.equal(noteThought(undefined, "The slot takes a key, e.g. a path, and a page.", 0)?.said, "The slot takes a key, e.g. a path, and a page.");
	assert.equal(noteThought(undefined, "先检查缓存的世代编号是否与内存中的编号一致并且记录下来。然后重新读取最后一页的内容并且再次比较编号是否一致。接着", 0)?.said, "然后重新读取最后一页的内容并且再次比较编号是否一致。");
});

test("code in the thought is not a sentence of it, also when its fence is far back", () => {
	const code = "const page = read(slot);\n".repeat(80);
	for (const body of ["const page = read(slot);\n", code]) {
		const before = noteThought(undefined, "This is the shape the reader wants.\n", 0);
		assert.equal(noteThought(before, `This is the shape the reader wants.\n\`\`\`ts\n${body}`, 60_000)?.said, "This is the shape the reader wants.");
	}
});

test("a very long line without a full stop holds still", () => {
	const words = "one two three four five ".repeat(200);
	let thought: Thought | undefined;
	for (let end = 40; end < words.length; end += 40) {
		thought = noteThought(thought, words.slice(0, end), end * 10);
		assert.ok(thought?.said.startsWith("one two three"), `at ${end}`);
	}
	assert.match(noteThought(undefined, words, 0)?.said ?? "", /^(?:one|two|three|four|five) /, "and starts with a whole word");
});

test("no text, no line", () => {
	assert.equal(noteThought(undefined, "  \n", 0), undefined);
});
