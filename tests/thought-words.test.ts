/** Which words of a live thought the one line under a folded run holds. */
import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { LAG_CHARS, nextFrom, stretchAt, wordsOf, type ThoughtWords } from "../lib/tool-display/thought-words.ts";

const last = (words: ThoughtWords) => words.blocks.at(-1)!;
const FIRST = "The old shape held the width and the height of every row.";
const SECOND = "The new one adds a list of entries beside them.";

test("a thought's words are the same however it is cut into arrivals", () => {
	const raw = `**Checking the layout**\n\nThe \`old\` shape held **width**.\n\n- one [link](http://x.y) here\n- two\n\n\`\`\`ts\nconst a = 1;\n\`\`\`\nAfter the code.\n\n## Planning the test\n\nWrite it first.`;
	const whole = wordsOf(undefined, raw, true);
	assert.deepEqual(whole.blocks.map(({ heading, text }) => ({ heading, text })), [
		{ heading: undefined, text: "" },
		{ heading: "Checking the layout", text: "The old shape held width.\none link here\ntwo\nAfter the code.\n" },
		{ heading: "Planning the test", text: "Write it first." },
	]);
	let words: ThoughtWords | undefined;
	for (let end = 1; end <= raw.length; end++) words = wordsOf(words, raw.slice(0, end), end === raw.length);
	assert.deepEqual(words?.blocks, whole.blocks);
});

test("a line that could still turn into a heading, a list marker or a fence waits until it is known", () => {
	for (const open of ["**Checking the la", "**Checking the layout**", "## Plan", "#", "- ", "12.", "``"]) {
		const words = wordsOf(undefined, open, false);
		assert.deepEqual([words.blocks.length, last(words).text], [1, ""], open);
	}
	assert.equal(last(wordsOf(undefined, "**Note** that it holds", false)).text, "Note that it holds");
	assert.equal(last(wordsOf(undefined, "**Checking the layout**", true)).heading, "Checking the layout", "the end settles it");
});

test("a link waits until it is whole, and words with a mark that is still open only grow", () => {
	const raw = "See [the `mode`](https://x.y/z) and a[0] or [this] **now** ~~then~~.";
	let words: ThoughtWords | undefined, before = "";
	for (let end = 1; end <= raw.length; end++) {
		words = wordsOf(words, raw.slice(0, end), end === raw.length);
		const { text } = last(words);
		assert.ok(text.startsWith(before.trimEnd()), JSON.stringify([before, text]));
		assert.doesNotMatch(text, /https|\]\(/);
		before = text;
	}
	assert.equal(before, "See the mode and a[0] or [this] now then.");
	assert.equal(last(wordsOf(undefined, "It ends [in a link", true)).text, "It ends [in a link", "the end settles it");
	assert.equal(last(wordsOf(undefined, `An open [${"x".repeat(400)}`, false)).text.length, 409, "a bracket that nothing closes is a word");
	assert.equal(last(wordsOf(undefined, `See [${"a long name ".repeat(8)}here](https://x.y/z`, false)).text, `See ${"a long name ".repeat(8)}here`, "nor does the address of a long link show");
});

test("a bracket that is no link holds back no more than a few words, and none in code", () => {
	/** The most characters that wait at any moment. */
	const waits = (raw: string) => Math.max(...Array.from({ length: raw.length }, (_, end) => raw.slice(0, end + 1).replace(/[`*]/g, "").length - last(wordsOf(undefined, raw.slice(0, end + 1), false)).text.length));
	const more = " and then it goes on and on for a good while, as a thought does that has much to say about it";
	assert.ok(waits(`The range [0, n) is half open${more}`) <= 7);
	assert.ok(waits(`The log says [warn${more}`) <= 42);
	assert.ok(waits(`It writes \`\\x1b[31m\` first${more}`) <= 2);
	assert.ok(waits(`It splits on \`[\` first${more}`) <= 2);
});

test("a link is found behind brackets that nothing closes, with round brackets in its address", () => {
	const words = (raw: string) => last(wordsOf(undefined, raw, true)).text;
	assert.equal(words("[a [b [the mode](https://x.y/a_(b)) holds"), "[a [b the mode holds");
	assert.equal(words('A [titled](https://x.y "Its title") one'), "A titled one");
});

test("a stretch is one sentence, open while it is written, and starts where the one before ended", () => {
	const text = `${FIRST} ${SECOND}`;
	assert.deepEqual(stretchAt(text.slice(0, 20), 0, 100, false), { said: "The old shape held t", to: 20, whole: false });
	const first = stretchAt(text, 0, 100, false);
	assert.deepEqual(first, { said: FIRST, to: FIRST.length, whole: true });
	assert.deepEqual(stretchAt(text, first.to, 100, false), { said: SECOND, to: text.length, whole: true });
});

test("a short sentence shares the line with what is beside it", () => {
	assert.deepEqual(stretchAt("Good.", 0, 100, false), { said: "Good.", to: 5, whole: false }, "it waits for more");
	assert.equal(stretchAt("Good. The new one adds a list of entries.", 0, 100, false).said, "Good. The new one adds a list of entries.");
	assert.equal(stretchAt(`${FIRST} Good.`, 0, 100, false).said, `${FIRST} Good.`);
	assert.equal(stretchAt(`${FIRST} Good.`, 0, FIRST.length + 2, false).said, FIRST, "but only where it fits");
	assert.equal(stretchAt("one\ntwo\n", 0, 100, true).said, "one\u00a0· two", "lines without a full stop keep a mark between them");
});

test("of a sentence longer than the line only the start shows, and the next stretch is the next sentence", () => {
	const sentence = "The container keeps its children between frames, so a row that did not change is drawn once and only copied after that.";
	const text = `${sentence} ${SECOND}`;
	const first = stretchAt(text, 0, 50, false);
	assert.deepEqual(first, { said: "The container keeps its children between frames…", to: sentence.length, whole: true });
	assert.equal(nextFrom(text, first.to, false), sentence.length + 1);
	assert.equal(stretchAt(text, sentence.length + 1, 50, false).said, SECOND);
});

test("while a sentence goes on past the end of the line, nothing takes its place", () => {
	const sentence = `The container keeps its children between frames, ${"and then it goes on for a while, ".repeat(20)}until it ends.`;
	for (let end = 60; end < sentence.length; end += 7) {
		const text = sentence.slice(0, end);
		const stretch = stretchAt(text, 0, 50, false);
		assert.deepEqual(stretch, { said: "The container keeps its children between frames…", to: text.length, whole: true });
		assert.equal(nextFrom(text, stretch.to, false), undefined, "its later parts are no start");
	}
	assert.equal(nextFrom(`${sentence} ${SECOND}`, sentence.length, false), sentence.length + 1);
});

test("every stretch fits and moves on, whatever the text and the room", () => {
	const texts = [FIRST.repeat(4), "先检查缓存的世代编号是否与内存中的编号一致并且记录下来。然后重新读取最后一页。", "x".repeat(300), "👩‍💻 ".repeat(60), "a\nb\nc\n", "e.g. this, i.e. that. Good. Fine."];
	for (const text of texts) for (let room = 8; room < 90; room += 3) {
		for (let from = 0, steps = 0; from < text.trimEnd().length; steps++) {
			const stretch = stretchAt(text, from, room, true);
			assert.ok(stretch.to > from, `moves on at ${from} in ${room}`);
			assert.ok(visibleWidth(stretch.said) <= room, `fits ${room}: ${stretch.said}`);
			assert.ok(steps < 400);
			from = stretch.to;
		}
	}
});

test("the next stretch goes on where the last one ended, and jumps to the newest of equal sentences when far behind", () => {
	assert.equal(nextFrom(`${FIRST} ${SECOND}`, FIRST.length, false), FIRST.length + 1);
	assert.equal(nextFrom(`${FIRST} The`, FIRST.length, false), undefined, "a few letters wait for the rest of the sentence's start");
	assert.equal(nextFrom(`${FIRST} The new one`, FIRST.length, false), FIRST.length + 1);
	assert.equal(nextFrom(FIRST, FIRST.length, false), undefined);
	const far = `${FIRST} ${SECOND.repeat(1)} ${"It goes on for a while here. ".repeat(LAG_CHARS / 20)}It holds the newest of them all.`;
	assert.equal(far.slice(nextFrom(far, FIRST.length, false)), "It holds the newest of them all.");
	const begun = far.slice(0, far.indexOf("It holds") + 5);
	assert.equal(begun.slice(nextFrom(begun, FIRST.length, false)), "It goes on for a while here. It ho", "not one that has just begun");
});

test("far behind, the next stretch is the sentence that says most of those left out", () => {
	const bug = "The bug is in the cache key, which leaves out the width.";
	const plain = "It goes on for a while here. ".repeat(6);
	const far = `${FIRST} ${plain}${bug} ${plain}It holds the newest of them all.`;
	const at = nextFrom(far, FIRST.length, false)!;
	assert.ok(far.slice(at).startsWith(bug), far.slice(at));
	const after = nextFrom(far, at + bug.length, false)!;
	assert.equal(far.slice(after), "It holds the newest of them all.", "and then it goes on after it, never back");
	assert.ok(!far.slice(nextFrom(far, FIRST.length, true)!).startsWith(bug), "a thought that ended goes to its end");
});

test("far behind, a sentence that is all there goes before one that is still written", () => {
	const plain = "It goes on for a while here. ".repeat(6);
	const far = `${FIRST} ${plain}The bug is in the cache key, which`;
	assert.ok(far.slice(nextFrom(far, FIRST.length, false)).startsWith("It goes on for a while here. The bug"));
	const open = `${FIRST} ${"one two three four five ".repeat(20)}`;
	assert.equal(nextFrom(open, FIRST.length, false), FIRST.length + 1, "unless none is");
});

test("what a fast model wrote while a line was read is all looked through", () => {
	const bug = "The bug is in the cache key, which leaves out the width.";
	const far = `${FIRST} ${bug} ${"It goes on for a while here. ".repeat(100)}`;
	assert.ok(far.slice(nextFrom(far, FIRST.length, false)).startsWith(bug));
});

test("a sentence that ends in many brackets ends too", () => {
	const closed = `${FIRST.slice(0, -1)} (and so on (and on)).${")".repeat(40)}`;
	assert.equal(nextFrom(`${closed} ${SECOND}`, closed.length, false), closed.length + 1);
});

test("only the words the line has room for count", () => {
	const plain = "It goes on for a while here. ".repeat(6);
	const late = `The list has a row for each of the files in the folder, ${"and one more for each of the others, ".repeat(3)}and the bug is in the cache key.`;
	const far = `${FIRST} ${late} ${plain}`;
	assert.ok(far.slice(nextFrom(far, FIRST.length, false, 400)!).startsWith(late));
	assert.ok(!far.slice(nextFrom(far, FIRST.length, false, 60)!).startsWith(late));
});

test("far behind with one sentence to go, it starts where that sentence does", () => {
	const words = `${FIRST} ${"one two three four five ".repeat(200)}`;
	assert.equal(nextFrom(words, FIRST.length, false), FIRST.length + 1);
	assert.match(stretchAt(words, FIRST.length + 1, 80, false).said, /^one two three .*…$/);
});

test("a thought that ended rests on its last whole sentence", () => {
	const cut = `${FIRST} ${SECOND} So two writers on the same page`;
	assert.equal(nextFrom(cut, FIRST.length, true), FIRST.length + 1);
	assert.equal(nextFrom(cut, FIRST.length + 1 + SECOND.length, true), undefined, "a sentence that was cut off does not replace it");
	assert.equal(nextFrom("Let me run the tests now and see", 0, true), 0, "a lone fragment still shows");
	assert.equal(nextFrom(`${FIRST} Good.`, FIRST.length, true), undefined, "nor does a word alone");
});
