import assert from "node:assert/strict";
import test from "node:test";
import { parseColor, styleText, type Color } from "@earendil-works/pi-tui";
import { renderBand, SWEEP_MS } from "../lib/band/band.ts";
import { joinRuns } from "../lib/band/cells.ts";
import { FRAME_MS, everyFrame, lightIsStill, motionTier } from "../lib/band/clock.ts";
import { paletteFrom } from "../lib/band/palette.ts";
import { TOOL_ORBIT_ANIMATION } from "../lib/band/glyph.ts";
import { FoldRow } from "../lib/fold/row.ts";
import { FG, quiet } from "./support/quiet-theme.ts";
import { VirtualLoop } from "./support/virtual-loop.ts";

const theme = {
	...quiet(),
	colors: Object.fromEntries(Object.entries(FG).map(([key, value]) => [key, parseColor(value)])) as Record<string, Color>,
	style: (text: string, options: { fg?: Color }) => styleText(text, options, "truecolor"),
};
const backgrounds = (line: string): number => new Set(line.match(/\x1b\[48;2;[\d;]+m/g)).size;
const sweep = (now: number): string => renderBand(theme, paletteFrom(theme), {
	width: 100, phase: { kind: "running", elapsedMs: now }, segs: [{ text: "web_search terminals", color: "toolTitle" }], rail: [], clockMs: now, margin: true, toolName: "read",
});
/** Stalls until the clock runs at a quarter of its rate. */
const slowDown = (loop: VirtualLoop): void => { while (motionTier() < 2) { loop.stall(700); loop.run(200); } };

test("a band's sweep holds still as one even tint while the clock runs slow, and moves again after", (t) => {
	const loop = new VirtualLoop(t);
	t.after(everyFrame(() => {}));
	loop.run(SWEEP_MS / 2);
	assert.ok(backgrounds(sweep(SWEEP_MS / 2)) > 4, "smooth: a light with soft sides");
	slowDown(loop);
	assert.equal(lightIsStill(), true);
	assert.equal(backgrounds(sweep(loop.now)), 1);
	for (let at = 0; at < 60 && lightIsStill(); at++) loop.run(1_000);
	assert.equal(lightIsStill(), false);
});

test("a live folded line asks for a redraw on each frame that its spinner or its light moves, and on no other", (t) => {
	const loop = new VirtualLoop(t);
	const row = new FoldRow({ theme: () => theme as never, now: () => loop.now, reduced: () => false, redraw() {} } as never);
	row.update({ tools: [], live: true, tokens: 0, begun: true, phase: "think" } as never);
	let frames = 0, moved = 0;
	const drawn = new Set<string>();
	t.after(everyFrame(() => { frames++; if (row.moved()) { moved++; drawn.add(row.render(80).join("\n")); } }));
	loop.run(3_840);
	assert.ok(moved > frames * 0.9, `${moved} of ${frames} frames: the braid moves on nearly every one`);
	assert.ok(drawn.size > 32, "and the light adds drawings to the spinner's own");
	loop.run(FRAME_MS / 2);
	assert.equal(row.moved(), false, "nothing is new between two frames");
});

test("between two frames a live folded line keeps its drawing, whatever the wall clock reads", (t) => {
	const loop = new VirtualLoop(t);
	loop.readMs = 0.05;
	const row = new FoldRow({ theme: () => theme as never, now: () => Math.floor(loop.now), reduced: () => false, redraw() {} } as never);
	row.update({ tools: [], live: true, tokens: 0, begun: true, phase: "think" } as never);
	let frames = 0, checks = 0, moved = 0, drawnAgain = 0;
	const drawn = new Set<string>();
	t.after(everyFrame(() => frames++));
	for (let at = 0; at < 128; at++) {
		loop.run(FRAME_MS / 2);
		const frame = frames, lines = row.render(80);
		drawn.add(lines.join("\n"));
		for (let check = 0; check < 4; check++) {
			loop.run(3);
			if (frames !== frame) break;
			checks++;
			if (row.moved()) moved++;
			if (row.render(80) !== lines) drawnAgain++;
		}
	}
	assert.ok(checks > 300, `${checks} checks`);
	assert.deepEqual({ moved, drawnAgain }, { moved: 0, drawnAgain: 0 }, `of ${checks} checks between frames`);
	assert.ok(drawn.size > 32, `${drawn.size} drawings: it does move from frame to frame`);
});

test("with no frames running, a folded line's light still moves a frame at a time, and its key with it", (t) => {
	const loop = new VirtualLoop(t);
	const row = new FoldRow({ theme: () => theme as never, now: () => loop.now, reduced: () => false, redraw() {} } as never);
	row.update({ tools: [], live: true, tokens: 0, begun: true, phase: "think" } as never);
	loop.now = 50 * FRAME_MS;
	const lines = row.render(80);
	for (let ms = 1; ms < FRAME_MS; ms++) { loop.now = 50 * FRAME_MS + ms; assert.equal(row.moved(), false, `${ms} ms on`); assert.equal(row.render(80), lines); }
	loop.now = 51 * FRAME_MS;
	assert.equal(row.moved(), true);
	assert.notDeepEqual(row.render(80), lines);
});

test("rows that count from Date.now() never turn back, and a redraw between two frames shows the same drawing", (t) => {
	const loop = new VirtualLoop(t), { frames: orbit } = TOOL_ORBIT_ANIMATION;
	loop.readMs = 0.037;
	loop.run(0.6);
	let frames = 0;
	t.after(everyFrame(() => frames++));
	const starts = Array.from({ length: 60 }, () => { loop.run(1); return Math.floor(loop.now); });
	const draw = (startedAt: number): string => {
		const now = Math.floor(loop.now);
		return renderBand(theme, paletteFrom(theme), {
			width: 60, phase: { kind: "running", elapsedMs: now - startedAt }, segs: [{ text: "subagent", color: "toolTitle" }], rail: [], clockMs: now, margin: true, toolName: "subagent",
		});
	};
	const turn = (line: string): number => orbit.findIndex((glyph) => line.includes(glyph));
	const last = starts.map(draw), seen = new Set(last.map(turn));
	let lastFrame = frames, back = 0, flips = 0, redraws = 0;
	for (let at = 0; at < 250; at++) {
		loop.run(5 + (at % 3));
		const frame = frames;
		starts.forEach((startedAt, row) => {
			const line = draw(startedAt), step = (turn(line) - turn(last[row]!) + orbit.length) % orbit.length;
			if (step > orbit.length / 2) back++;
			if (frame === lastFrame && frames === frame) { redraws++; if (line !== last[row]) flips++; }
			last[row] = line;
			seen.add(turn(line));
		});
		lastFrame = frame;
	}
	assert.equal(seen.size, orbit.length, "the orbit goes all the way round");
	assert.ok(redraws > 10_000, `${redraws} redraws between frames`);
	assert.deepEqual({ back, flips }, { back: 0, flips: 0 }, `of ${redraws} redraws`);
});

test("colors side by side need no reset between them, and nothing else is touched", () => {
	const red = "\x1b[38;2;200;0;0m", blue = "\x1b[38;2;0;0;200m", end = "\x1b[39m";
	assert.equal(joinRuns(`${red}a${end}${blue}b${end} c`), `${red}a${blue}b${end} c`);
});
