/**
 * The /swarm view's pieces (M2): hive cells by state, honeycomb rows that
 * fit any width, the tok/s sparkline and history, the legend, and the gate
 * that holds redraws to 8 a second.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { visibleWidth } from "@earendil-works/pi-tui";
import { paletteFrom } from "../lib/band/palette.ts";
import { CELL_GLYPH, cellState, hiveRows, legend, liveColor, LIVE_FRAME_MS, liveFrame, LIVE_FRAMES, paintCell, sparkline, stateCounts } from "../lib/swarm/hive.ts";
import { FRAME_MS } from "../lib/band/clock.ts";
import { RunRates } from "../lib/swarm/rates.ts";
import { REDRAW_MS, RedrawGate } from "../lib/swarm/redraw.ts";
import { quiet } from "./support/quiet-theme.ts";

const plain = { fg: (_key: string, text: string) => text };
const usage = (output: number) => ({ input: 0, output, cacheRead: 0, cacheWrite: 0, cost: 0 });

test("each state has its own glyph, so states differ without color", () => {
	const glyphs = Object.values(CELL_GLYPH);
	assert.equal(new Set(glyphs).size, glyphs.length);
	for (const glyph of [...glyphs, ...LIVE_FRAMES]) assert.equal(visibleWidth(glyph), 1, glyph);
	assert.ok(!LIVE_FRAMES.some((frame) => glyphs.includes(frame)), "a spinner frame is never a still glyph");
	assert.equal(cellState({ state: "done", vote: true, result: { verdict: false, reason: "no" } }), "refuted");
	assert.equal(cellState({ state: "done", vote: true, result: { verdict: true, reason: "yes" } }), "done");
	assert.equal(cellState({ state: "done", vote: false, result: { verdict: false } }), "done", "only voters are refuted");
	assert.equal(cellState({ state: "stopped", vote: false }), "stopped");
	assert.equal(liveFrame(1, 0), liveFrame(2, 0), "live cells spin in sync");
	assert.notEqual(liveFrame(1, 0), liveFrame(1, LIVE_FRAME_MS));
	assert.equal(LIVE_FRAME_MS % FRAME_MS, 0, "on the frame grid, so each step shows for equally long");
});

test("honeycomb rows fit every width and set every other row in by one", () => {
	const cells = Array.from({ length: 100 }, (_, index) => CELL_GLYPH[index % 2 ? "done" : "queued"]);
	for (const width of [20, 60, 80, 120, 200]) {
		const rows = hiveRows(cells, width);
		for (const row of rows) assert.ok(visibleWidth(row) <= width, `${visibleWidth(row)} > ${width}`);
		assert.equal(rows.join("").replace(/\s/g, "").length, 100);
		if (rows.length > 1) assert.equal(rows[1]!.indexOf(rows[1]!.trim()), rows[0]!.indexOf(rows[0]!.trim()) + 1);
	}
	assert.equal(hiveRows(cells, 80)[0], `  ${cells.slice(0, 38).join(" ")}`);
});

test("a live cell brightens with its rate; color is optional", () => {
	const palette = paletteFrom(quiet());
	assert.ok(palette);
	const slow = liveColor(palette, 0);
	const fast = liveColor(palette, 500);
	assert.deepEqual(fast, palette.accent);
	assert.notDeepEqual(slow, fast);
	assert.match(paintCell({ fg: plain.fg, palette }, "live", "⠋", 50), /^\x1b\[38;2;\d+;\d+;\d+m⠋\x1b\[39m$/);
	assert.equal(paintCell(plain, "live", "⠋", 50), "⠋", "no palette, no escape");
	assert.equal(paintCell(plain, "failed", "✗"), "✗");
});

test("the sparkline packs a minute into the cells it has, scaled to its peak", () => {
	assert.equal(sparkline([], 6), "▁▁▁▁▁▁");
	assert.equal(sparkline([0, 0, 10, 20], 4), "▁▁▅█");
	assert.equal(sparkline(Array.from({ length: 60 }, (_, index) => index), 12).length, 12);
	assert.equal(sparkline([5, 5, 5], 6), "▁▁▁███", "missing history is flat at the start");
	assert.equal(sparkline([1, 2], 0), "");
});

test("the legend names only the states present and fits its width", () => {
	assert.equal(legend(plain, ["done", "live", "queued"], 80), "⠿ live   · queued   ✓ done");
	assert.equal(legend(plain, ["done", "live", "queued"], 18), "⠿ live   · queued");
	assert.deepEqual(stateCounts([{ state: "done", vote: false }, { state: "live", vote: false }, { state: "done", vote: false }]), [{ state: "live", count: 1 }, { state: "done", count: 2 }]);
});

test("run rates keep a minute of per-second rates and each live agent's own", () => {
	const rates = new RunRates();
	const entry = (seq: number, state: "live" | "done", output: number) => ({ seq, state, usage: usage(output) });
	rates.sample(0, [entry(1, "live", 0), entry(2, "live", 0)]);
	rates.sample(1_000, [entry(1, "live", 100), entry(2, "live", 20)]);
	rates.sample(2_000, [entry(1, "live", 300), entry(2, "done", 20)]);
	assert.deepEqual(rates.history(), [120, 200]);
	assert.deepEqual(rates.smoothed(), [120, 160], "each sparkline value is the mean of up to five seconds");
	assert.equal(rates.rate(), 160);
	assert.equal(rates.agentRate(1), 150);
	assert.equal(rates.agentRate(2), 0, "an agent that ended has no rate");
	for (let at = 3_000; at <= 80_000; at += 1_000) rates.sample(at, [entry(1, "live", 300)]);
	assert.equal(rates.history().length, 60);
});

test("a run's rates remember how wide its speed and its live count have been", () => {
	const rates = new RunRates();
	const entry = (seq: number, state: "live" | "done", output: number) => ({ seq, state, usage: usage(output) });
	const live = (count: number, output: number) => Array.from({ length: count }, (_, seq) => entry(seq, "live", output / count));
	assert.deepEqual(rates.widths(), { rate: 0, live: 0 }, "nothing shown yet, so nothing to keep");
	rates.sample(0, live(12, 0));
	assert.deepEqual(rates.widths(), { rate: 0, live: 2 });
	rates.sample(1_000, live(12, 1_300));
	assert.equal(rates.widths().rate, "1.3k".length);
	for (let at = 2_000; at <= 20_000; at += 1_000) rates.sample(at, live(3, 1_300));
	assert.equal(rates.rate(), 0);
	assert.deepEqual(rates.widths(), { rate: 4, live: 2 }, "a slower run with fewer agents keeps the width");
	rates.sample(21_000, live(3, 200_000));
	assert.equal(rates.widths().rate, "19.9k".length, "and a faster one takes more");
});

test("the redraw gate asks at most once each 125 ms, and never loses the last request", () => {
	let now = 0;
	const pending: Array<{ fn: () => void; at: number }> = [];
	const gate = new RedrawGate(() => now, { set: (fn, ms) => { pending.push({ fn, at: now + ms }); return pending.length; }, clear: () => undefined });
	let renders = 0;
	gate.request();
	assert.equal(renders, 0, "nothing to draw on yet");
	gate.bind(() => renders++);
	for (let at = 0; at < 1_000; at += 5) {
		now = at;
		while (pending[0] && pending[0].at <= now) pending.shift()!.fn();
		gate.request();
	}
	now = 2_000;
	while (pending[0]) pending.shift()!.fn();
	assert.ok(renders <= Math.ceil(1_000 / REDRAW_MS) + 1, `${renders} renders in one second`);
	assert.ok(renders >= 8);
	const before = renders;
	now = 3_000;
	gate.request();
	assert.equal(renders, before + 1, "after a quiet spell a request draws at once");
	gate.dispose();
	gate.request();
	assert.equal(renders, before + 1);
});
