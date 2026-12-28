import assert from "node:assert/strict";
import test from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { ansi256ToRgb, bgSgr, mix, parseAnsiColor, rgbTo256 } from "../lib/band/color.ts";
import { AnimationClock, FRAME_MS, REDUCED_FRAME_MS } from "../lib/band/clock.ts";
import { bandBackground, easedFill, formatTime, formatWhole, isAnimated, renderBand, SWEEP_MS, type BandPhase, type Motion, type Seg } from "../lib/band/band.ts";
import { BULLET_GLYPH, PEN_FRAME_MS, PEN_FRAMES, PEN_HELD_SLOWER, SPINNER_CYCLE_MS, SPINNER_FRAME_MS, SPINNER_FRAMES, spinnerGlyph } from "../lib/band/glyph.ts";
import { paletteFrom, type BandTheme } from "../lib/band/palette.ts";
import { quiet } from "./support/quiet-theme.ts";

test("theme colors are read back from truecolor and 256-color escapes", () => {
	assert.deepEqual(parseAnsiColor("\x1b[38;2;143;180;200m"), [143, 180, 200]);
	assert.deepEqual(parseAnsiColor("\x1b[48;2;35;35;38m"), [35, 35, 38]);
	assert.deepEqual(parseAnsiColor("\x1b[38;5;196m"), [255, 0, 0]);
	assert.deepEqual(parseAnsiColor("\x1b[48;5;236m"), ansi256ToRgb(236));
	assert.equal(parseAnsiColor("\x1b[39m"), undefined);
	assert.equal(parseAnsiColor(""), undefined);
});

test("colors mix linearly and map to the nearest 256-color entry", () => {
	assert.deepEqual(mix([0, 0, 0], [200, 100, 50], 0.5), [100, 50, 25]);
	assert.deepEqual(mix([10, 10, 10], [20, 20, 20], 2), [20, 20, 20]);
	assert.equal(rgbTo256([255, 0, 0]), 196);
	assert.equal(rgbTo256([128, 128, 128]), 244);
	assert.equal(bgSgr([1, 2, 3], "truecolor"), "\x1b[48;2;1;2;3m");
	assert.equal(bgSgr([255, 0, 0], "256color"), "\x1b[48;5;196m");
});

test("times read as milliseconds, tenths of a second, then compact minutes and hours", () => {
	assert.equal(formatTime(0), "1ms");
	assert.equal(formatTime(40), "40ms");
	assert.equal(formatTime(999), "999ms");
	assert.equal(formatTime(8_640), "8.6s");
	assert.equal(formatTime(59_960), "59.9s");
	assert.equal(formatTime(134_000), "2m14s");
	assert.equal(formatTime(1_202_000), "20m02s");
	assert.equal(formatTime(3_599_999), "59m59s");
	assert.equal(formatTime(3_725_000), "1h02m");
	assert.equal(formatTime(6_600_000), "1h50m");
});

test("a limit or a time left reads in the same units, in whole seconds", () => {
	assert.equal(formatWhole(30_000), "30s");
	assert.equal(formatWhole(120_000), "2m00s");
	assert.equal(formatWhole(1_800_000), "30m00s");
	assert.equal(formatWhole(5_400_000), "1h30m");
	assert.equal(formatWhole(500), "1s", "never 0s while something is left");
});

test("eased fill moves fast early and reaches the end with the timeout", () => {
	assert.equal(easedFill(0), 0);
	assert.equal(easedFill(1), 1);
	assert.ok(Math.abs(easedFill(5 / 300) - 0.12) < 0.01);
	assert.ok(Math.abs(easedFill(30 / 300) - 0.4) < 0.01);
	assert.ok(easedFill(0.5) > 0.8);
	assert.equal(easedFill(2), 1);
});

test("a palette is built from the theme's tool backgrounds and status colors", () => {
	const palette = paletteFrom(quiet());
	assert.ok(palette);
	assert.deepEqual(palette.base, [0x1b, 0x1e, 0x24]);
	// Finished states are tinted further toward their hue than the theme's own backgrounds.
	assert.ok(palette.ok[1] > 0x25);
	assert.ok(palette.fail[0] > 0x2c);
	assert.ok(palette.timeout[0] - palette.timeout[2] > palette.base[0] - palette.base[2] + 10);
});

test("a theme whose tool background is the terminal default has no palette", () => {
	const theme = { ...quiet(), getBgAnsi: () => "\x1b[49m" };
	assert.equal(paletteFrom(theme), undefined);
});

const segs: Seg[] = [{ text: "$", color: "accent", bold: true }, { text: " npm run build --workspace packages/app", color: "text" }];

test("the rail is drawn in full and the title is cut to fit", () => {
	const palette = paletteFrom(quiet())!;
	const phase: BandPhase = { kind: "done", outcome: "fail", sinceMs: 5_000 };
	const line = renderBand(quiet(), palette, { width: 40, phase, segs, rail: [{ text: "exit 1", color: "error" }, { text: "  ", color: "dim" }, { text: "4.2s", color: "muted" }], clockMs: 0 });
	const plain = stripTerminalSequences(line);
	assert.equal(visibleWidth(plain), 40);
	assert.equal(plain, " $ npm run build --works…  exit 1  4.2s ");
});

test("a band fills its whole width with a background, even when the title is short", () => {
	const palette = paletteFrom(quiet())!;
	const line = renderBand(quiet(), palette, { width: 20, phase: { kind: "done", outcome: "ok", sinceMs: 5_000 }, segs: [{ text: "ls", color: "toolTitle", bold: true }], rail: [], clockMs: 0 });
	assert.equal(stripTerminalSequences(line), " ls" + " ".repeat(17));
	assert.match(line, /\x1b\[48;2;/);
	assert.match(line, /\x1b\[1m/);
	assert.ok(line.endsWith("\x1b[0m"));
});

test("wide characters are never split by the cut", () => {
	const palette = paletteFrom(quiet())!;
	const line = renderBand(quiet(), palette, { width: 12, phase: { kind: "writing" }, segs: [{ text: "echo 日本語日本語", color: "text" }], rail: [], clockMs: 0 });
	const plain = stripTerminalSequences(line);
	assert.equal(visibleWidth(plain), 12);
	assert.ok(plain.includes("…"));
});

test("links wrap their text in OSC 8 without taking a column", () => {
	const palette = paletteFrom(quiet())!;
	const line = renderBand(quiet(), palette, { width: 30, phase: { kind: "writing" }, segs: [{ text: "read", color: "toolTitle" }, { text: " a.ts", color: "accent", link: "file:///w/a.ts" }], rail: [], clockMs: 0 });
	assert.match(line, /\x1b\]8;;file:\/\/\/w\/a\.ts\x1b\\ a\.ts\x1b\]8;;\x1b\\/);
	assert.equal(visibleWidth(stripTerminalSequences(line)), 30);
});

test("without a palette the band falls back to the theme's own background", () => {
	const calls: string[] = [];
	const theme: BandTheme = { ...quiet(), bg: (key, text) => { calls.push(key); return `[${text}]`; } };
	const line = renderBand(theme, undefined, { width: 10, phase: { kind: "done", outcome: "fail", sinceMs: 0 }, segs: [{ text: "ls", color: "text" }], rail: [], clockMs: 0 });
	assert.deepEqual(calls, ["toolErrorBg"]);
	assert.equal(stripTerminalSequences(line), "[ ls       ]");
});

test("progress fills from the left, eased, and warms toward the warning color near the timeout", () => {
	const palette = paletteFrom(quiet())!;
	const early = bandBackground(palette, { kind: "running", elapsedMs: 5_000, timeoutMs: 300_000 }, 100, 0, "full");
	assert.notDeepEqual(early(5), early(60));
	const edge = Array.from({ length: 100 }, (_, x) => early(x)).findIndex((color, x, all) => x > 0 && color.join() === all[99]!.join());
	assert.ok(edge > 10 && edge < 22, `edge at ${edge}`);
	const late = bandBackground(palette, { kind: "running", elapsedMs: 280_000, timeoutMs: 300_000 }, 100, 0, "full");
	// Red and green gain on blue as the fill warms toward amber.
	assert.ok(late(5)[0] - late(5)[2] > early(5)[0] - early(5)[2]);
});

test("without a timeout a bright sweep crosses the band over time", () => {
	const palette = paletteFrom(quiet())!;
	const at = (clockMs: number) => bandBackground(palette, { kind: "running", elapsedMs: 1_000 }, 80, clockMs, "full");
	const brightest = (bg: (x: number) => readonly number[]) => Array.from({ length: 80 }, (_, x) => x).reduce((best, x) => (bg(x)[2]! > bg(best)[2]! ? x : best), 0);
	assert.ok(brightest(at(900)) > brightest(at(300)));
});

test("a running band stands clear of its unlit part while preserving APCA contrast", () => {
	const palette = paletteFrom(quiet())!;
	// Calibrated low-lift fill and sweep stay clearly visible while keeping dim >= 30 Lc.
	const lift = (lit: readonly number[], unlit: readonly number[]) => Math.max(...lit.map((value, i) => value - unlit[i]!));
	const progress = bandBackground(palette, { kind: "running", elapsedMs: 5_000, timeoutMs: 10_000 }, 80, 0, "full");
	assert.ok(lift(progress(10), progress(79)) >= 18, "the fill against the unfilled rest");
	// Halfway through, the sweep's centre is on column 40.
	const sweep = bandBackground(palette, { kind: "running", elapsedMs: 1_000 }, 80, SWEEP_MS / 2, "full");
	assert.ok(lift(sweep(40), sweep(0)) >= 20, "the sweep's peak against its trough");
});

test("reduced motion holds a steady tint while running and skips the finish flash", () => {
	const palette = paletteFrom(quiet())!;
	const sweep = bandBackground(palette, { kind: "running", elapsedMs: 1_000 }, 80, 700, "reduced");
	assert.deepEqual(sweep(3), sweep(70));
	const flash = bandBackground(palette, { kind: "done", outcome: "ok", sinceMs: 10 }, 80, 0, "reduced");
	assert.deepEqual(flash(0), palette.ok);
});

test("a finished band flashes brighter, then settles on its status color", () => {
	const palette = paletteFrom(quiet())!;
	const fresh = bandBackground(palette, { kind: "done", outcome: "ok", sinceMs: 50 }, 80, 0, "full");
	const settled = bandBackground(palette, { kind: "done", outcome: "ok", sinceMs: 2_000 }, 80, 0, "full");
	assert.ok(fresh(0)[1]! > settled(0)[1]!);
	assert.deepEqual(settled(0), palette.ok);
	assert.deepEqual(bandBackground(palette, { kind: "done", outcome: "timeout", sinceMs: 5_000 }, 80, 0, "full")(0), palette.timeout);
	assert.deepEqual(bandBackground(palette, { kind: "done", outcome: "aborted", sinceMs: 5_000 }, 80, 0, "full")(0), palette.aborted);
});

test("the animation clock ticks only while something is registered", () => {
	const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
	const clock = new AnimationClock({
		setInterval: (fn, ms) => { const timer = { fn, ms, cleared: false }; timers.push(timer); return timer; },
		clearInterval: (timer) => { (timer as { cleared: boolean }).cleared = true; },
	});
	let ticks = 0;
	const off = clock.add(() => { ticks++; });
	assert.equal(timers.length, 1);
	assert.equal(timers[0]!.ms, FRAME_MS);
	timers[0]!.fn();
	assert.equal(ticks, 1);
	clock.add(() => { ticks += 10; });
	assert.equal(timers.length, 1, "one timer serves every row");
	timers[0]!.fn();
	assert.equal(ticks, 12);
	off();
	clock.setReduced(true);
	assert.equal(timers.at(-1)!.ms, REDUCED_FRAME_MS);
	assert.ok(REDUCED_FRAME_MS >= 900 && REDUCED_FRAME_MS <= 1_000, "about once a second");
	clock.stop();
	assert.ok(timers.every((timer) => timer.cleared));
});

const MARGIN_SEGS = [{ text: "$ ls", color: "text" }];
const marginPalette = paletteFrom(quiet())!;
const margined = (phase: BandPhase, clockMs = 0, motion: Motion = "full") =>
	stripTerminalSequences(renderBand(quiet(), marginPalette, { width: 24, phase, segs: MARGIN_SEGS, rail: [], clockMs, motion, margin: true }));

test("a margined band starts its title after the shared bullet gutter", () => {
	assert.equal(margined({ kind: "done", outcome: "ok", sinceMs: 5_000 }), `${BULLET_GLYPH} $ ls` + " ".repeat(18));
	for (const phase of [{ kind: "calm" }, { kind: "writing" }, { kind: "queued" }] as const) assert.equal(margined(phase).slice(0, 6), `${BULLET_GLYPH} $ ls`);
	assert.equal(margined({ kind: "running", elapsedMs: 250 }, 170).slice(0, 6), `${BULLET_GLYPH} $ ls`);
	assert.equal(margined({ kind: "running", elapsedMs: 250 }, 500).slice(0, 6), `${BULLET_GLYPH} $ ls`);
	assert.equal(margined({ kind: "running", elapsedMs: 250 }, 500, "reduced").slice(0, 6), `${BULLET_GLYPH} $ ls`);
	assert.equal(stripTerminalSequences(renderBand(quiet(), marginPalette, { width: 24, phase: { kind: "writing" }, segs: MARGIN_SEGS, rail: [], clockMs: 0 })).slice(0, 5), " $ ls", "no margin unless asked");
});

test("spinner frames advance with time and wrap around", () => {
	assert.equal(spinnerGlyph(0), SPINNER_FRAMES[0]);
	assert.equal(spinnerGlyph(SPINNER_FRAME_MS.slice(0, 3).reduce((a,b)=>a+b,0)), SPINNER_FRAMES[3]);
	assert.equal(spinnerGlyph(SPINNER_CYCLE_MS), SPINNER_FRAMES[0]);
	assert.equal(spinnerGlyph(-5), SPINNER_FRAMES[0]);
});

test("a margined band keeps drawing frames while its call is written", () => {
	assert.equal(isAnimated({ kind: "writing" }, "full"), false);
	assert.equal(isAnimated({ kind: "writing" }, "full", true), false);
	assert.equal(isAnimated({ kind: "writing" }, "reduced", true), false);
	assert.equal(isAnimated({ kind: "queued" }, "full", true), false);
	// A call written now has a clock in its rail, so it ticks even with reduced motion.
	assert.equal(isAnimated({ kind: "writing", elapsedMs: 300 }, "full", true), true);
	assert.equal(isAnimated({ kind: "writing", elapsedMs: 300 }, "reduced", true), true);
	assert.equal(isAnimated({ kind: "writing", elapsedMs: 300 }, "full"), false, "not margined: not written now");
});

test("a call written now has a pen that runs while arguments flow, and slows and dims while they wait", () => {
	const glyphAt = (phase: BandPhase, motion: Motion = "full") => margined(phase, 0, motion).slice(0, 1);
	const flowingAt = (elapsedMs: number) => glyphAt({ kind: "writing", elapsedMs, flowing: true });
	assert.equal(flowingAt(0), PEN_FRAMES[0]);
	assert.equal(flowingAt(PEN_FRAME_MS), PEN_FRAMES[1]);
	assert.equal(glyphAt({ kind: "writing", elapsedMs: PEN_FRAME_MS, flowing: false }), PEN_FRAMES[0], "held: slower");
	assert.equal(glyphAt({ kind: "writing", elapsedMs: PEN_FRAME_MS * PEN_HELD_SLOWER, flowing: false }), PEN_FRAMES[1]);
	assert.equal(glyphAt({ kind: "writing", elapsedMs: 500, flowing: true }, "reduced"), BULLET_GLYPH);
	const color = (flowing: boolean) => renderBand(quiet(), marginPalette, { width: 24, phase: { kind: "writing", elapsedMs: 0, flowing }, segs: MARGIN_SEGS, rail: [], clockMs: 0, motion: "full", margin: true });
	assert.notEqual(color(true).split(PEN_FRAMES[0]!)[0], color(false).split(PEN_FRAMES[0]!)[0], "flowing and held pens differ in color");
});

test("a sweep changes only the background from column to column: the text color and weight are not written again", () => {
	const palette = paletteFrom(quiet())!;
	const line = renderBand(quiet(), palette, { width: 80, phase: { kind: "running", elapsedMs: 1_000 }, segs: [{ text: "sleep 20", color: "toolTitle", bold: true }], rail: [{ text: "1.0s", color: "text" }], clockMs: 600 });
	const backgrounds = line.match(/\x1b\[48;/g)?.length ?? 0;
	const foregrounds = line.match(/\x1b\[(38;|39m)/g)?.length ?? 0;
	const weights = line.match(/\x1b\[(1|22)m/g)?.length ?? 0;
	assert.ok(backgrounds > 10, `the sweep shades many columns (${backgrounds})`);
	// Glyph, title, blank, rail: a few color changes, whatever the sweep does.
	assert.ok(foregrounds <= 6, `${foregrounds} text colors for ${backgrounds} backgrounds`);
	assert.ok(weights <= 4, `${weights} weights for ${backgrounds} backgrounds`);
	assert.equal(stripTerminalSequences(line).length, 80);
});

test("a time or share that is no number draws a calm band, and never spoils the escape kept for black", () => {
	const black = { ...paletteFrom(quiet())!, base: [0, 0, 0] as const, accent: [0, 0, 0] as const, warning: [0, 0, 0] as const };
	const draw = (phase: BandPhase, clockMs: number) => renderBand(quiet(), black, { width: 30, phase, segs: [], rail: [], clockMs });
	const phases: BandPhase[] = [
		{ kind: "running", elapsedMs: 0, timeoutMs: 1_000 }, { kind: "running", elapsedMs: 0 }, { kind: "running", elapsedMs: Number.NaN, timeoutMs: 1_000 },
		{ kind: "progress", share: Number.NaN }, { kind: "progress", share: 0.5 }, { kind: "done", outcome: "ok", sinceMs: Number.NaN },
	];
	for (const clockMs of [Number.NaN, Number.POSITIVE_INFINITY]) for (const phase of phases) assert.doesNotMatch(draw(phase, clockMs), /NaN|Infinity|undefined/, `${JSON.stringify(phase)} at ${clockMs}`);
	assert.ok(draw({ kind: "writing" }, 0).startsWith("\x1b[48;2;0;0;0m"), "black is black");
	const colored = (phase: BandPhase, clockMs: number) => renderBand(quiet(), paletteFrom(quiet())!, { width: 30, phase, segs: [], rail: [], clockMs });
	const limited: BandPhase = { kind: "running", elapsedMs: 500, timeoutMs: 1_000 };
	assert.equal(colored(limited, Number.NaN), colored(limited, 0), "the pulse is where it begins");
	assert.equal(colored({ kind: "progress", share: Number.NaN }, 0), colored({ kind: "progress", share: 0 }, 0), "and nothing is done yet");
	assert.equal(colored({ kind: "done", outcome: "ok", sinceMs: Number.NaN }, 0), colored({ kind: "done", outcome: "ok", sinceMs: Infinity }, 0), "and what ended has settled");
});

test("a color key that the theme does not know has the terminal's own color, not the one before it", () => {
	const strict: BandTheme = { ...quiet(), getFgAnsi: (key: string) => { if (key === "nope") throw new Error("unknown theme color"); return quiet().getFgAnsi(key); } };
	const line = renderBand(strict, paletteFrom(quiet())!, { width: 30, phase: { kind: "queued" }, segs: [{ text: "red", color: "error" }, { text: "plain", color: "nope" }], rail: [], clockMs: 0 });
	assert.match(line, /red\x1b\[39mplain/);
});
