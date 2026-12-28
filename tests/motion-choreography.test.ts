import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { CADENCE_MS, FRAME_MS } from "../lib/band/clock.ts";
import { BAR_MS, BEAT_MS, FALLBACK_ANIMATION, JOB_ANIMATION, JOB_STOPPING_ANIMATION, MODE_SPINNERS, PEN_FRAMES, PEN_FRAME_MS, TOOL_ORBIT_ANIMATION, animationCycle, glyphAt, type GlyphAnimation } from "../lib/band/glyph.ts";

const LOOPS: Record<string, GlyphAnimation> = { ...MODE_SPINNERS, job: JOB_ANIMATION, stopping: JOB_STOPPING_ANIMATION, orbit: TOOL_ORBIT_ANIMATION };
const drawings = (value: GlyphAnimation, every = FRAME_MS, from = 0): string[] =>
	Array.from({ length: animationCycle(value) / every }, (_, at) => glyphAt(value, from + at * every, { rateElapsedMs: from + at * every }));
const dots = (frame: string): number => [...frame].reduce((sum, cell) => sum + (cell.codePointAt(0)! - 0x2800).toString(2).replaceAll("0", "").length, 0);
const isBraille = (frame: string): boolean => [...frame].every((cell) => cell >= "\u2800" && cell <= "\u28ff");
/** Dots that differ between two drawings. */
const apart = (a: string, b: string): number => [...a].reduce((sum, cell, at) => sum + dots(String.fromCharCode(0x2800 + ((cell.codePointAt(0)! ^ b.codePointAt(at)!) & 0xff))), 0);

/** The shortest time after which a loop looks the same again, give or take 6% of its dots. */
function repeatMs(value: GlyphAnimation): number {
	const all = drawings(value), lit = all.reduce((sum, frame) => sum + (isBraille(frame) ? dots(frame) : 1), 0);
	const same = (a: string, b: string) => (isBraille(a) ? apart(a, b) : a === b ? 0 : 1);
	const alike = (shift: number) => all.reduce((sum, frame, at) => sum + same(frame, all[(at + shift) % all.length]!), 0) <= lit * 0.06;
	let shift = 1;
	// A slow loop's next drawing is like the one before it: the repeat is where it comes back after it went away.
	while (shift < all.length && alike(shift)) shift++;
	while (shift < all.length && !alike(shift)) shift++;
	return shift * FRAME_MS;
}

test("every state has a motion of its own, and a still drawing of its own for reduced motion", () => {
	const states = Object.entries(MODE_SPINNERS);
	assert.equal(new Set(states.map(([, value]) => value.frames.join("|"))).size, states.length);
	assert.equal(new Set(states.map(([, value]) => glyphAt(value, 0, { reduced: true }))).size, states.length);
	assert.notEqual(MODE_SPINNERS.fallback, undefined);
	assert.equal(MODE_SPINNERS.fallback, FALLBACK_ANIMATION);
});

test("a loop lasts whole beats and at least a bar, so no freeze under 960 ms can make it look as if it ran backward", () => {
	assert.equal(BEAT_MS, CADENCE_MS.at(-1));
	assert.equal(BAR_MS, 4 * BEAT_MS);
	for (const [name, value] of Object.entries(LOOPS)) {
		assert.equal(animationCycle(value) % BEAT_MS, 0, `${name}: whole beats`);
		// The heartbeat of a stall only rises and falls, so it has no direction to lose.
		if (value !== MODE_SPINNERS.stalled) assert.ok(repeatMs(value) >= BAR_MS, `${name} looks the same again after ${repeatMs(value)} ms`);
	}
	assert.equal((PEN_FRAMES.length * PEN_FRAME_MS) % BEAT_MS, 0);
});

test("at every cadence the clock can slow down to, a loop shows drawings of the smooth one, and still moves", () => {
	for (const [name, value] of Object.entries(LOOPS)) {
		const smooth = new Set(drawings(value));
		for (const cadence of CADENCE_MS) for (const from of [0, FRAME_MS, 3 * FRAME_MS, 5 * FRAME_MS]) {
			const shown = drawings(value, cadence, from);
			assert.ok(shown.every((frame) => smooth.has(frame)), `${name} at ${cadence} ms`);
			assert.ok(new Set(shown).size >= 2, `${name} at ${cadence} ms from ${from}: ${[...new Set(shown)].join(" ")}`);
		}
	}
});

test("nothing flashes: no drawing is blank, light changes a few dots at a time, and it never swells more than 3 times a second", () => {
	for (const [name, value] of Object.entries(LOOPS)) {
		const all = drawings(value);
		if (!all.every(isBraille)) continue;
		if (value.kind !== "fraction") for (const frame of all) assert.ok(dots(frame) > 0, `${name}: a blank drawing`);
		all.forEach((frame, at) => {
			const next = all[(at + 1) % all.length]!;
			if (value.kind === "fraction" && at === all.length - 1) return;
			assert.ok(apart(frame, next) <= 10, `${name}: ${apart(frame, next)} dots change from ${frame} to ${next}`);
		});
		const mass = all.map(dots), middle = (Math.max(...mass) + Math.min(...mass)) / 2;
		const swells = mass.filter((lit, at) => lit > middle && mass[(at + mass.length - 1) % mass.length]! <= middle).length;
		if (Math.min(...mass) < Math.max(...mass) / 2) assert.ok(swells / (animationCycle(value) / 1_000) <= 3, `${name}: ${swells} swells in ${animationCycle(value)} ms`);
	}
});

test("all drawings of a state fill the same cells", () => {
	for (const [name, value] of Object.entries(MODE_SPINNERS)) for (const frame of value.frames) assert.equal(visibleWidth(frame), 3, name);
	for (const value of [JOB_ANIMATION, JOB_STOPPING_ANIMATION, TOOL_ORBIT_ANIMATION]) for (const frame of value.frames) assert.equal(visibleWidth(frame), 1);
});

test("the waits read apart: a reply that is due pulses, a slow one breathes, and a stalled one all but holds still", () => {
	const moves = (value: GlyphAnimation) => { const all = drawings(value); return all.filter((frame, at) => frame !== all[(at + 1) % all.length]).length / (animationCycle(value) / 1_000); };
	const { first_token, slow_api, stalled } = MODE_SPINNERS;
	assert.ok(moves(first_token) > moves(slow_api) * 0.9 && moves(slow_api) >= 2 * moves(stalled), [first_token, slow_api, stalled].map(moves).join(" "));
	const still = drawings(stalled), rest = still.filter((frame) => frame === glyphAt(stalled, 0, { reduced: true })).length;
	assert.ok(rest >= still.length / 2, "a stalled request rests on one drawing over half the time");
});
