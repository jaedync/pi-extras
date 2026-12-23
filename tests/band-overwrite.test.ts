/** New words written over old ones, column by column. */
import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { advance, begin, FADED_MS, isWritten, overwriteColors, paintOverwrite, settled, turnOver, WRITE_RATE, type Line, type Overwrite } from "../lib/band/overwrite.ts";

const RGB: Record<string, string> = { text: "240;240;240", muted: "150;150;150" };
const GROUND = 20;
const theme = {
	fg: (key: string, text: string) => `\x1b[38;2;${RGB[key]}m${text}\x1b[39m`,
	getFgAnsi: (key: string) => `\x1b[38;2;${RGB[key]}m`,
	getBgAnsi: () => `\x1b[48;2;${GROUND};${GROUND};${GROUND}m`,
	getColorMode: () => "truecolor" as const,
	bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
};
const colors = overwriteColors(theme)!;
const line = (text: string, strong = 0): Line => ({ text, strong });
const OLD = line("the previous sentence that was here");
const NEW = line("a new one goes over it");
/** The most characters that `ms` give. */
const written = (ms: number) => Math.ceil((ms * WRITE_RATE) / 1_000) + 1;

/** Each column's character and how light it is. */
function cells(painted: string): Array<{ char: string; light: number }> {
	const out: Array<{ char: string; light: number }> = [];
	let light = 0;
	for (const [, sgr, char] of painted.matchAll(/\x1b\[([0-9;]*)m|([^\x1b])/gsu)) {
		if (sgr?.startsWith("38;2;")) light = Number(sgr.split(";")[2]);
		else if (char !== undefined) out.push({ char, light: char === " " ? GROUND : light });
	}
	return out;
}
const run = (state: Overwrite, target: Line, from: number, to: number, whole = true, step = 60) => {
	let next = state;
	for (let now = from; now <= to; now += step) next = advance(next, target, whole, now);
	return next;
};
const plain = (state: Overwrite, now: number) => cells(paintOverwrite(state, now, colors)).map((cell) => cell.char).join("");

test("the new words are written from the left at a set speed, and the old ones stay ahead of them", () => {
	const old = line("the previous sentence that was here, ".repeat(3).trim());
	const next = line("a new one goes over it, word by word, until it is all there");
	let state = begin(old, 0, 0);
	let before = 0;
	for (let now = 60; now <= 300; now += 60) {
		state = advance(state, next, true, now);
		const wrote = state.arrived.length;
		assert.ok(wrote - before <= written(60), `at ${now}: ${wrote - before} new characters`);
		before = wrote;
		const text = plain(state, now);
		assert.ok(text.startsWith(next.text.slice(0, wrote)));
		assert.ok(text.endsWith(old.text.slice(wrote + 3)), text);
		assert.match(text.slice(wrote, wrote + 2), /^ +$/, "a gap keeps the two apart");
	}
	assert.ok(before >= (240 * WRITE_RATE) / 1_000 && !isWritten(state, next), `${before} characters in 300 ms`);
});

test("the old words get dimmer as the new ones go on, most of all next to them", () => {
	let state = begin(OLD, 0, 0);
	const lights: number[] = [];
	for (let now = 60; now <= 360; now += 60) {
		state = advance(state, NEW, true, now);
		const drawn = cells(paintOverwrite(state, now, colors));
		lights.push(drawn.at(-1)!.light);
		const ahead = drawn.slice(state.arrived.length + 2).filter((cell) => cell.char !== " ").map((cell) => cell.light);
		assert.ok(ahead[0]! < ahead.at(-1)!, "darkest where the new words come next");
	}
	assert.ok(lights[0]! < 150);
	lights.slice(1).forEach((light, index) => assert.ok(light <= lights[index]!, lights.join(" ")));
	assert.ok(lights.at(-1)! > GROUND + 20, "but it can still be read");
});

test("a new character comes up from dark, shines, and cools to the line's gray", () => {
	let state = begin(line(""), 0, 0);
	state = advance(state, line("x"), true, 0);
	const light = (now: number) => cells(paintOverwrite(state, now, colors))[0]!.light;
	assert.ok(light(0) < 150, `starts at ${light(0)}`);
	assert.ok(light(150) > 200, `peaks at ${light(150)}`);
	assert.ok(light(400) < light(150) && light(400) > 150);
	assert.equal(light(FADED_MS), 150);
});

test("what is left of a longer old line goes once the new words are all there", () => {
	const state = run(begin(OLD, 0, 0), NEW, 60, 60 + FADED_MS * 2);
	const end = 60 + FADED_MS * 2;
	assert.ok(isWritten(state, NEW) && settled(state, end));
	assert.equal(plain(state, end), NEW.text);
	assert.equal(paintOverwrite(state, end, colors), theme.fg("muted", NEW.text), "one run in the line's own color");
});

test("while the model still writes the sentence, the rest of the old one waits", () => {
	const state = run(begin(OLD, 0, 0), line("a new"), 60, 5_000, false);
	assert.match(plain(state, 5_000), /^a new {2,}vious sentence that was here$/);
});

test("words that come after a pause start at once, and never faster than the set speed", () => {
	const waited = run(begin(line(""), 0, 0), line("one"), 0, 3_000, false);
	const next = advance(waited, line("one two three four five six"), false, 3_060);
	assert.ok(next.arrived.length > 3 && next.arrived.length <= 3 + written(60), `${next.arrived.length - 3} characters in one frame`);
});

test("a screen that stood still for seconds does not write the whole line at once", () => {
	const state = advance(advance(begin(OLD, 0, 0), line("x".repeat(200)), true, 60), line("x".repeat(200)), true, 9_000);
	assert.ok(state.arrived.length <= written(60 + 120), `${state.arrived.length} characters`);
});

test("a heading keeps its place and weight while the words behind it change", () => {
	const lead = "Checking the layout";
	const old = line(`${lead} · the first words of it`, lead.length);
	const next = line(`${lead} · and others after them`, lead.length);
	const kept = [...`${lead} · `].length;
	const state = advance(begin(old, kept, 0), next, true, 60);
	const painted = paintOverwrite(state, 60, colors);
	assert.ok(painted.startsWith(`\x1b[1m\x1b[38;2;${RGB.text}m${lead}\x1b[39m\x1b[22m`), "the heading rests");
	assert.ok(plain(state, 60).startsWith(`${lead} · and`));
});

/** The frames of a line that turns over, one each 20 ms. */
function turned(old: Line, next: Line, kept = 0) {
	const frames: Array<{ now: number; text: string; lights: number[] }> = [];
	let state = begin(old, kept, 0, true);
	for (let now = 0; now <= 2_000; now += 20) {
		state = advance(state, next, true, now);
		const drawn = cells(paintOverwrite(state, now, colors));
		frames.push({ now, text: drawn.map((cell) => cell.char).join(""), lights: drawn.filter((cell) => cell.char !== " ").map((cell) => cell.light) });
	}
	return { frames, state };
}

test("a line that is ready turns over whole: the old words, an edge, then all the new words", () => {
	const { frames, state } = turned(OLD, NEW);
	const looks = frames.map((frame) => frame.text).filter((text, index, all) => text !== all[index - 1]);
	assert.deepEqual(looks, [OLD.text, OLD.text.replace(/\S/g, "─"), NEW.text], "nothing in between, and nothing of the old words after");
	const edge = frames.filter((frame) => frame.text.includes("─"));
	assert.ok(edge.length >= 3, "a screen drawn each 60 ms shows the edge once");
	for (const { lights } of frames) assert.equal(new Set(lights).size, 1, "all of the line has one light");
	const first = frames.find((frame) => frame.text === NEW.text)!;
	assert.ok(first.now <= 200, `the new words are there after ${first.now} ms`);
	assert.ok(first.lights[0]! < 150 && Math.max(...frames.map((frame) => frame.lights[0]!)) > 200, "they come up from dark and shine");
	assert.equal(frames.at(-1)!.lights[0], 150);
	assert.ok(settled(state, 2_000));
});

test("what both lines begin with stays still while the rest turns over", () => {
	const lead = "Checking the layout";
	const { frames } = turned(line(`${lead} · the first words of it`, lead.length), line(`${lead} · and others after them`, lead.length), [...`${lead} · `].length);
	for (const frame of frames) assert.ok(frame.text.startsWith(`${lead} · `), frame.text);
	assert.ok(frames.some((frame) => frame.text === `${lead} · ─── ───── ───── ── ──`));
});

test("a line can turn over from where it is written to: what is written stays, and the old words never get brighter", () => {
	const old = line("the previous sentence that was here, and all the words after it"), next = line("a new one goes over it, word by word, until it is all there");
	let state = run(begin(old, 0, 0), next, 60, 180);
	const wrote = next.text.slice(0, state.arrived.length);
	const rest = (now: number) => cells(paintOverwrite(state, now, colors)).slice(wrote.length + 14).filter((cell) => cell.char !== " " && cell.char !== "─").map((cell) => cell.light);
	const before = Math.max(...rest(180));
	state = turnOver(state, 180);
	const looks: string[] = [];
	for (let now = 200; now <= 400; now += 20) {
		state = advance(state, next, true, now);
		const text = plain(state, now);
		assert.ok(text.startsWith(wrote), text);
		if (text !== next.text) assert.ok(Math.max(0, ...rest(now)) <= before, `at ${now}`);
		looks.push(text === next.text ? "new" : text.includes("─") ? "edge" : "old");
	}
	assert.deepEqual(looks.filter((look, index) => look !== looks[index - 1]), ["old", "edge", "new"]);
	const bare = turnOver(run(begin(line(""), 0, 0), next, 0, 60), 60);
	assert.equal(plain(advance(bare, next, true, 80), 80), next.text, "with no old words ahead the rest is there at once");
});

test("old words that went already do not come back as an edge", () => {
	const old = line("the previous sentence that was here, and it went on for a while");
	const done = run(begin(old, 0, 0), line("a new one."), 60, 2_000);
	const more = turnOver(done, 2_000);
	for (let now = 2_000; now <= 2_300; now += 20) assert.doesNotMatch(plain(advance(more, line("a new one. Good."), true, now), now), /─|previous|while/);
	assert.ok(advance(more, line("a new one. Good."), true, 2_000).arrived.length === "a new one. Good.".length, "nor does the line wait for them");
	const past = run(begin(line("short"), 0, 0), NEW, 60, 120);
	assert.ok(past.arrived.length > "short".length && past.arrived.length < NEW.text.length);
	assert.equal(plain(advance(turnOver(past, 120), NEW, true, 140), 140), NEW.text, "old words behind the pen are gone too");
});

test("the old words dim before the edge, a heading too, and the edge is thin", () => {
	const old = line("Heading of it and words", 7);
	const state = advance(begin(old, 0, 0, true), NEW, true, 60);
	assert.ok(cells(paintOverwrite(state, 60, colors))[0]!.light < cells(paintOverwrite(state, 0, colors))[0]!.light - 40);
	const edge = paintOverwrite(state, 120, colors);
	assert.ok(edge.includes("─") && !edge.includes("\x1b[1m"));
});

test("the edge has a gap for every kind of blank", () => {
	const edge = turned(line("a point\u00a0· and\u3000more"), NEW).frames.find((frame) => frame.text.includes("─"))!;
	assert.equal(edge.text, "─ ───── ─ ───  ────");
});

test("with nothing to turn over, a line that is ready is there at once", () => {
	assert.equal(turned(line(""), NEW).frames[0]!.text, NEW.text);
});

test("the edge of wide characters is as wide as they are", () => {
	const old = line("先检查 ab");
	const edge = turned(old, NEW).frames.find((frame) => frame.text.includes("─"))!;
	assert.equal(edge.text, "────── ──");
});

test("wide characters and emoji never shift the old words or split", () => {
	const old = line("先检查缓存的世代编号是否一致"), next = line("ab 👩‍💻 重新读取 cd");
	let state = begin(old, 0, 0);
	for (let now = 0; now < 2_000; now += 60) {
		state = advance(state, next, true, now);
		const text = plain(state, now);
		assert.ok(!text.includes("\ufffd"));
		assert.ok(visibleWidth(text) <= Math.max(visibleWidth(old.text), visibleWidth(next.text)));
	}
	assert.equal(plain(state, 5_000).trimEnd(), next.text);
});

test("a theme whose colors cannot be read gives none", () => {
	assert.equal(overwriteColors({ fg: theme.fg }), undefined);
	assert.equal(overwriteColors({ ...theme, getFgAnsi: () => "\x1b[39m" }), undefined);
	assert.equal(overwriteColors({ ...theme, getBgAnsi: () => { throw new Error("Unknown theme color"); } }), undefined);
});
