import assert from "node:assert/strict";
import test from "node:test";
import { parseColor, styleText, type Color } from "@earendil-works/pi-tui";
import { renderBand, SWEEP_MS } from "../lib/band/band.ts";
import { joinRuns } from "../lib/band/cells.ts";
import { FRAME_MS, everyFrame, lightIsStill, motionTier } from "../lib/band/clock.ts";
import { paletteFrom } from "../lib/band/palette.ts";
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

test("colors side by side need no reset between them, and nothing else is touched", () => {
	const red = "\x1b[38;2;200;0;0m", blue = "\x1b[38;2;0;0;200m", end = "\x1b[39m";
	assert.equal(joinRuns(`${red}a${end}${blue}b${end} c`), `${red}a${blue}b${end} c`);
});
