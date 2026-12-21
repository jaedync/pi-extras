/** The clock between thinking that arrived and thinking that shows. */
import assert from "node:assert/strict";
import test from "node:test";
import { DROP_CHARS, noteArrival, publishShown, revealed, REVEAL_MAX_MS, shownOf, type Reveal } from "../lib/tool-display/reveal.ts";

const WORDS = "the reader opens the index and seeks to the last page before it checks the generation number again and ";
const prose = (length: number) => WORDS.repeat(Math.ceil(length / WORDS.length)).slice(0, length).trimEnd() + ".";

test("a token stream shows as it arrives, one whole word at a time", () => {
	let state: Reveal | undefined;
	let text = "";
	for (const [index, token] of ["The", " wri", "ter", " bumps", " the", " gener", "ation", "."].entries()) {
		text += token;
		state = noteArrival(state, text, index * 20);
		const shown = revealed(state, index * 20);
		assert.ok(text.startsWith(shown));
		assert.ok(text.length - shown.length <= " generation".length, `${JSON.stringify(shown)} of ${JSON.stringify(text)}`);
		assert.ok(shown === "" || /[\s.]$/.test(text.slice(0, shown.length + 1)), `whole words: ${JSON.stringify(shown)}`);
	}
	assert.equal(revealed(state!, 140), "The writer bumps the generation.");
});

test("a word that stops half way shows once the stream is quiet", () => {
	const state = noteArrival(undefined, "Checking the gener", 0);
	assert.equal(revealed(state, 0), "Checking the");
	assert.equal(revealed(state, 1_000), "Checking the gener");
});

test("text without spaces shows as it arrives", () => {
	const text = "キャッシュの世代番号を確認してからページを読み込みます".repeat(3);
	assert.equal(revealed(noteArrival(undefined, text, 0), 0), text);
});

test("a dropped block is revealed word by word and is whole within the limit, whatever its length", () => {
	for (const length of [300, 700, 1_500, 6_000]) {
		const text = prose(length);
		const state = noteArrival(undefined, text, 1_000);
		assert.ok(revealed(state, 1_000).length < 40, `${length}: nothing jumps in`);
		let last = 0;
		for (let now = 1_000; now <= 1_000 + REVEAL_MAX_MS; now += 40) {
			const shown = revealed(state, now);
			assert.ok(shown.length >= last && text.startsWith(shown));
			assert.ok(shown === "" || shown === text || /[\s.]/.test(text[shown.length]!), "it ends at a word's end");
			last = shown.length;
		}
		assert.equal(revealed(state, 1_000 + REVEAL_MAX_MS), text);
	}
});

test("chunks that come close together never queue up: each is out before the next but one", () => {
	let text = "";
	let state: Reveal | undefined;
	let worst = 0;
	for (let index = 0; index < 40; index++) {
		const now = index * 500;
		text += `${prose(DROP_CHARS + 60)} `;
		if (state && index > 2) worst = Math.max(worst, state.text.length - revealed(state, now).length);
		state = noteArrival(state, text.trimEnd(), now);
	}
	assert.equal(worst, 0);
});

test("tokens after a drop do not hold it back, nor does the drop hold them back for long", () => {
	let text = prose(900);
	let state = noteArrival(undefined, text, 0);
	for (let now = 20; now <= REVEAL_MAX_MS + 500; now += 20) {
		text += " more";
		state = noteArrival(state, text, now);
	}
	assert.ok(text.length - revealed(state, REVEAL_MAX_MS + 500).length <= 5);
});

test("a heading line shows whole, so it never reads as half a title", () => {
	const text = `${prose(200)}\n\n**Checking the layout of the container**\n\n${prose(300)}`;
	const state = noteArrival(undefined, text, 0);
	for (let now = 0; now < REVEAL_MAX_MS; now += 20) {
		const shown = revealed(state, now);
		if (shown.includes("**")) assert.ok(shown.includes("**Checking the layout of the container**"), JSON.stringify(shown.slice(-50)));
	}
});

test("another text starts again; reduced motion shows everything at once", () => {
	const first = noteArrival(undefined, prose(400), 0);
	const second = noteArrival(first, `Another thought. ${prose(400)}`, 5_000);
	assert.ok(revealed(second, 5_000).length < 40);
	const still = noteArrival(undefined, prose(900), 0, true);
	assert.equal(revealed(still, 0), prose(900));
});

test("the transcript draws the live thought by the same clock, and every other text whole", (t) => {
	t.after(() => publishShown(undefined));
	assert.equal(shownOf("one two three"), "one two three", "no clock runs");
	publishShown({ text: "one two three", shown: "one" });
	assert.equal(shownOf("one two three"), "one");
	assert.equal(shownOf("one two three four"), "one", "the transcript is ahead");
	assert.equal(shownOf("one two"), "one", "the transcript is a step behind");
	assert.equal(shownOf("on"), "on", "never more than it has");
	assert.equal(shownOf("another thought"), "another thought");
});
