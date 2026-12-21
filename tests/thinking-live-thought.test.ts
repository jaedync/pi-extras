/** The live thought as the phase spinner draws it, frame by frame. */
import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { GLOW_MS } from "../lib/band/glow.ts";
import { LiveThought } from "../lib/tool-display/live-thought.ts";
import { shownOf } from "../lib/tool-display/reveal.ts";

const RGB: Record<string, string> = { text: "240;240;240", muted: "150;150;150", dim: "90;90;90" };
const makeTheme = () => {
	const calls = { painted: 0 };
	return { calls, theme: {
		fg: (key: string, text: string) => { calls.painted++; return `\x1b[38;2;${RGB[key] ?? "1;1;1"}m${text}\x1b[39m`; },
		getFgAnsi: (key: string) => `\x1b[38;2;${RGB[key] ?? "1;1;1"}m`,
		getColorMode: () => "truecolor" as const,
	} };
};
const plain = (lines: readonly string[]) => lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
const FIRST = "The old shape held the width and the height of every row.";
const SECOND = "The new one adds a list of entries beside them.";

test("a sentence that replaces another fades up from dim; reduced motion changes it in one step", () => {
	for (const still of [false, true]) {
		const { theme } = makeTheme();
		const live = new LiveThought();
		live.arrive(FIRST, 0, still);
		live.line(100, theme, 400, still);
		live.arrive(`${FIRST} ${SECOND}`, 5_000, still);
		live.line(100, theme, 5_000, still);
		const drawn = live.line(100, theme, 5_310, still);
		assert.deepEqual(plain(drawn), [`  ┊ ${SECOND}`]);
		const settled = live.line(100, theme, 5_310 + GLOW_MS, still);
		assert.ok(settled[0]?.includes(`\x1b[38;2;${RGB.muted}mThe new`), "it settles at muted");
		assert.equal(drawn[0] === settled[0], still);
		assert.ok(!drawn[0]?.includes(RGB.text ?? ""), "a new sentence never flashes");
	}
});

test("a line that does not fit ends after a whole word, at every width", () => {
	const { theme } = makeTheme();
	const live = new LiveThought();
	live.arrive(`**Comparing the two versions**\n\n${FIRST}`, 0, true);
	for (let width = 0; width < 100; width++) {
		const lines = plain(live.line(width, theme, 1_000, true));
		assert.ok(lines.length <= 1 && lines.every((line) => visibleWidth(line) <= width), `width ${width}`);
	}
	assert.deepEqual(plain(live.line(60, theme, 1_000, true)), ["  ┊ Comparing the two versions · The old shape held the…"]);
});

test("frames that change nothing cost no drawing", () => {
	const { theme, calls } = makeTheme();
	const live = new LiveThought();
	live.arrive(FIRST, 0, false);
	const frame = (now: number) => [live.tail(100, theme, now, false), live.shownLength(now)];
	frame(400);
	frame(400 + GLOW_MS + 100);
	const painted = calls.painted;
	for (let now = 2_000; now < 6_000; now += 80) frame(now);
	assert.equal(calls.painted, painted);
});

test("the transcript follows the clock while the thought streams, and has all of it once it ends", () => {
	const live = new LiveThought();
	const text = `${FIRST} ${SECOND} `.repeat(6).trim();
	live.arrive(text, 0, false);
	assert.ok(shownOf(text).length < 20);
	const half = live.shownLength(1_000);
	assert.equal(shownOf(text).length, half);
	assert.ok(half > 100 && half < text.length);
	live.end(1_100);
	assert.equal(shownOf(text), text);
});
