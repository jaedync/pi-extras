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
		getBgAnsi: () => "\x1b[48;2;20;20;20m",
		getColorMode: () => "truecolor" as const,
	} };
};
const plain = (lines: readonly string[]) => lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
const FIRST = "The old shape held the width and the height of every row.";
const SECOND = "The new one adds a list of entries beside them.";

test("a sentence is written over the one before; reduced motion, and a theme without colors, change it in one step", () => {
	const { theme } = makeTheme();
	const { getBgAnsi: _none, ...colorless } = theme;
	for (const [name, drawnIn, still] of [["full motion", theme, false], ["reduced motion", theme, true], ["no colors", colorless, false]] as const) {
		const live = new LiveThought();
		const frame = (now: number) => live.line(100, drawnIn, now, still);
		live.arrive(FIRST, 0, still);
		for (let now = 0; now <= 4_980; now += 60) frame(now);
		assert.deepEqual(plain(frame(4_990)), [`  ┊ ${FIRST}`], name);
		live.arrive(`${FIRST} ${SECOND}`, 5_000, still);
		const seen: string[] = [];
		for (let now = 5_000; now <= 5_000 + 4 * GLOW_MS; now += 60) seen.push(plain(frame(now))[0]!);
		assert.equal(seen.at(-1), `  ┊ ${SECOND}`, name);
		const between = seen.filter((line) => line !== `  ┊ ${FIRST}` && line !== `  ┊ ${SECOND}`);
		if (name !== "full motion") { assert.deepEqual(between, [], name); continue; }
		assert.ok(between.length > 10, "it takes as long as the words need");
		assert.ok(between.some((line) => /^ {2}┊ The new one .* of every row\.$/.test(line)), "the old words are there until the new ones reach them");
		assert.ok(frame(5_000 + 5 * GLOW_MS)[0]!.includes(`\x1b[38;2;${RGB.muted}m${SECOND}\x1b[39m`), "and it settles at the line's gray, in one run");
		assert.equal(live.moving(5_000 + 5 * GLOW_MS), false);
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

test("a new theme colors the line at once, though Pi hands out one object for every theme", (t) => {
	const PI_THEME = Symbol.for("@earendil-works/pi-coding-agent:theme");
	const slots = globalThis as Record<symbol, unknown>;
	const before = slots[PI_THEME];
	t.after(() => { slots[PI_THEME] = before; });
	const { theme: dark } = makeTheme();
	const light = { ...dark, fg: (_key: string, text: string) => `\x1b[38;2;70;70;70m${text}\x1b[39m`, getFgAnsi: (key: string) => (key === "text" ? "\x1b[38;2;10;10;10m" : "\x1b[38;2;70;70;70m"), getBgAnsi: () => "\x1b[48;2;245;245;245m" };
	const proxy = new Proxy({} as typeof dark, { get: (_target, key) => (slots[PI_THEME] as Record<PropertyKey, unknown>)[key] });
	slots[PI_THEME] = dark;
	const live = new LiveThought();
	live.arrive(FIRST, 0, false);
	for (let now = 0; now <= 5_000; now += 60) live.line(100, proxy, now, false);
	slots[PI_THEME] = light;
	assert.match(live.line(100, proxy, 5_060, false)[0]!, /38;2;70;70;70m.*The old shape/, "a line at rest too");
	live.arrive(`${FIRST} ${SECOND}`, 5_100, false);
	for (let now = 5_100; now < 7_000; now += 60) for (const [, value] of live.line(100, proxy, now, false)[0]!.matchAll(/38;2;(\d+);/g)) assert.ok(Number(value) < 246, `${value} at ${now}`);
	const written = live.line(100, proxy, 5_700, false)[0]!;
	assert.doesNotMatch(written, /38;2;(?:150|240)/);
});

test("the next block of one thought goes on after the last one, and does not say it again", () => {
	const { theme } = makeTheme();
	const live = new LiveThought();
	const frames: string[] = [];
	const run = (from: number, to: number) => { for (let now = from; now < to; now += 60) frames.push(plain(live.line(100, theme, now, false))[0]?.slice(4) ?? ""); };
	live.arrive(FIRST, 0, false);
	run(0, 3_000);
	live.end(3_000);
	run(3_000, 4_000);
	frames.length = 0;
	live.arrive(`${FIRST}\n\nThe`, 4_000, false);
	run(4_000, 4_300);
	live.arrive(`${FIRST}\n\n${SECOND}`, 4_300, false);
	run(4_300, 8_000);
	assert.equal(frames.at(-1), SECOND);
	const swapped = frames.findIndex((frame) => frame !== FIRST);
	assert.ok(frames[swapped]!.startsWith("The new") || /^T/.test(frames[swapped]!));
	assert.equal(frames.slice(swapped).filter((frame) => frame === FIRST).length, 0, "the first block is not written again");
});

test("a line that is no longer drawn asks for no more frames", () => {
	const { theme } = makeTheme();
	const live = new LiveThought();
	live.arrive(`${FIRST} ${SECOND}`, 0, false);
	for (let now = 0; now <= 300; now += 60) live.line(100, theme, now, false);
	assert.equal(live.moving(360), true);
	assert.equal(live.moving(5_000), false, "the group was opened in the middle of a word");
});

test("no drawing of the live thought is wider than the screen, also with marks that measure more beside another", () => {
	const { theme } = makeTheme();
	for (const start of ["\u103b\u0e33 words", "\u1031\u0e33".repeat(30)]) for (const still of [false, true]) for (let width = 8; width < 60; width += 3) {
		const live = new LiveThought();
		const text = `${start}${" and more of them".repeat(6)}`;
		for (let now = 0; now < 2_400; now += 120) {
			live.arrive(text.slice(0, 1 + now / 20), now, still);
			for (const line of [...live.line(width, theme, now, still), ...live.tail(width, theme, now, still)]) assert.ok(visibleWidth(line) <= width, `${visibleWidth(line)} in ${width}`);
		}
	}
});

test("a call's words take the thought's place, in one step where nothing may move, and end with a mark where they don't fit", () => {
	const { theme } = makeTheme();
	for (const still of [false, true]) {
		const live = new LiveThought();
		const at = (from: number, to: number, width = 100) => { const seen: string[] = []; for (let now = from; now <= to; now += 60) seen.push(plain(live.line(width, theme, now, still))[0] ?? ""); return seen; };
		live.arrive(FIRST, 0, still);
		at(0, 3_000);
		live.end(3_000);
		live.call(["search for kv in lib", "check git status"], true);
		const seen = at(3_060, 6_000);
		assert.equal(seen.at(-1), "  ┊ Search for kv in lib, check git status", `still: ${still}`);
		if (still) assert.equal(seen[0], seen.at(-1), "at once");
		live.call([], true);
		assert.equal(at(6_060, 6_060)[0], seen.at(-1), "a call that says nothing changes nothing");
		assert.equal(at(6_120, 6_120, 34)[0], "  ┊ Search for kv in lib, check…");
		live.arrive(SECOND, 7_000, still);
		assert.equal(at(7_000, 12_000).at(-1), `  ┊ ${SECOND}`);
		live.clear();
		assert.equal(at(12_060, 12_060)[0], "");
	}
});
