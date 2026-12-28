/**
 * The header band: one terminal line whose background says what a tool call
 * is doing. Gray while arguments stream, a filling bar while it runs against a
 * timeout (a sweep when it has none), then green, red, amber for a timeout or
 * gray for an abort. The right side is a reserved rail for status and time,
 * drawn in full; the title is cut to make room.
 *
 * Lines are built cell by cell so the background can change per column; the
 * foreground colors are the theme's own escapes.
 */
import { foregroundAnsi, rgbColor, visibleWidth } from "@earendil-works/pi-tui";
import { minutesAndUp } from "../duration.ts";
import { bgSgr, fgSgr, mix, parseAnsiColor, type ColorMode, type Rgb } from "./color.ts";
import { cellsOf, stepped } from "./cells.ts";
import { lightIsStill, motionTime } from "./clock.ts";
import type { BandTheme, Palette } from "./palette.ts";
import { BEAT_MS, BULLET_GLYPH, penGlyph, toolIndicator, toolKind } from "./glyph.ts";

export type Outcome = "ok" | "fail" | "timeout" | "aborted";
export type Motion = "full" | "reduced";

export type BandPhase =
	/** A call written now has a clock, a size so far, and whether its arguments still flow; one rebuilt from history has none. */
	| { readonly kind: "writing"; readonly elapsedMs?: number; readonly chars?: number; readonly flowing?: boolean }
	| { readonly kind: "queued" }
	/** Running out of sight, in the background: a steady tint that doesn't draw the eye. */
	| { readonly kind: "calm" }
	| { readonly kind: "running"; readonly elapsedMs: number; readonly timeoutMs?: number }
	/** Running with a known share done (a download's percent, a sleep's time): a linear fill, no heat. */
	| { readonly kind: "progress"; readonly share: number }
	| { readonly kind: "done"; readonly outcome: Outcome; readonly sinceMs: number };

export interface Seg {
	readonly text: string;
	readonly color: string;
	readonly bold?: boolean;
	/** A URL the text links to, as an OSC 8 hyperlink. */
	readonly link?: string;
}

/** How strongly the fill eases: 30 puts 5s of a 300s timeout at 12% and 30s at 40%. */
export const EASE = 30;
export const FLASH_MS = 800;
export const SWEEP_MS = 5 * BEAT_MS;
/** Times at or above this read in the warm heading color. */
export const SLOW_MS = 10_000;
/**
 * Low-lift running tints calibrated for APCA contrast: keeps dim >= 30 Lc and muted >= 45 Lc
 * even at lead/sweep pulse peaks over calibrated slim header bands.
 */
const RUN_TINT = { rest: 0.03, fill: 0.13, lead: 0.16, pulse: 0.03, sweepLow: 0.03, sweepPeak: 0.16, steady: 0.09 } as const;

const clamp = (value: number, low = 0, high = 1) => Math.min(high, Math.max(low, value));
/** The lead cell's pulse, once in two beats, in steps the eye can't tell apart; still while the clock runs slow. */
const pulse = (ms: number, motion: Motion): number =>
	motion === "full" && !lightIsStill() ? RUN_TINT.pulse * stepped(0.5 + 0.5 * Math.sin((Math.PI * ms) / BEAT_MS - Math.PI / 2), 4) : 0;

/** A sweep's shades from its trough to its peak: each differs from the next by a few of 255 levels at most. */
const SWEEP_STEPS = 7;
/** Columns the sweep's light reaches on each side of its middle. */
const SWEEP_REACH = 12;
const sweeps = new WeakMap<Palette, readonly Rgb[]>();
function sweepShades(palette: Palette): readonly Rgb[] {
	const kept = sweeps.get(palette);
	if (kept) return kept;
	const swing = RUN_TINT.sweepPeak - RUN_TINT.sweepLow;
	const shades = Array.from({ length: SWEEP_STEPS + 1 }, (_, step) => mix(palette.base, palette.accent, RUN_TINT.sweepLow + (swing * step) / SWEEP_STEPS));
	sweeps.set(palette, shades);
	return shades;
}

export function easedFill(share: number, strength = EASE): number {
	return Math.log1p(strength * clamp(share)) / Math.log1p(strength);
}

/**
 * One way to write a time on every row (tools, steps, jobs, agents): `40ms`,
 * `8.6s`, then the two coarsest units run together, `24m23s`, `1h50m`.
 */
export function formatTime(ms: number): string {
	if (ms < 1_000) return `${Math.max(1, Math.round(ms))}ms`;
	if (ms < 60_000) return `${(Math.floor(ms / 100) / 10).toFixed(1)}s`;
	return minutesAndUp(Math.floor(ms / 1_000));
}

/**
 * A limit or a time left in the same units, but in whole seconds, rounded up
 * so it never reads 0s while something is left: `30s`, `30m00s`, `1h30m`.
 */
export function formatWhole(ms: number): string {
	const seconds = Math.max(1, Math.ceil(ms / 1_000));
	return seconds < 60 ? `${seconds}s` : minutesAndUp(seconds);
}

/** A finished time for the rail, warm when the call was slow. */
export const timeSeg = (ms: number): Seg => ({ text: formatTime(ms), color: ms >= SLOW_MS ? "mdHeading" : "muted" });

const HUE: Record<Outcome, keyof Palette> = { ok: "success", fail: "error", timeout: "warning", aborted: "muted" };

/** The band's background at each column. */
export function bandBackground(palette: Palette, phase: BandPhase, width: number, clockMs: number, motion: Motion): (x: number) => Rgb {
	const { base, accent } = palette, at = Number.isFinite(clockMs) ? clockMs : 0;
	switch (phase.kind) {
		case "writing": return () => base;
		case "queued": { const shade = mix(base, palette.muted, 0.05); return () => shade; }
		case "calm": { const shade = mix(base, accent, 0.06); return () => shade; }
		case "done": {
			const settled = palette[phase.outcome];
			if (motion === "reduced" || !(phase.sinceMs < FLASH_MS)) return () => settled;
			const flashed = mix(settled, palette[HUE[phase.outcome]] as Rgb, 0.3 * (1 - phase.sinceMs / FLASH_MS));
			return () => flashed;
		}
		case "progress": {
			// The cell the fill is crossing takes the fraction of it that is done, so a long
			// job visibly creeps instead of holding still for the half minute a cell can take.
			const exact = clamp(phase.share) * width;
			const whole = Math.floor(exact);
			const filled = mix(base, accent, RUN_TINT.fill);
			const rest = mix(base, accent, RUN_TINT.rest);
			const lead = mix(base, accent, RUN_TINT.lead + pulse(at, motion));
			const crossing = mix(rest, lead, stepped(exact - whole, 16));
			return (x) => (x < whole ? filled : x === whole ? crossing : rest);
		}
		case "running": {
			if (!phase.timeoutMs) {
				if (motion === "reduced" || lightIsStill()) { const steady = mix(base, accent, RUN_TINT.steady); return () => steady; }
				const center = ((((at % SWEEP_MS) + SWEEP_MS) % SWEEP_MS) / SWEEP_MS) * (width + 30) - 15;
				const shades = sweepShades(palette);
				return (x) => shades[Math.round(SWEEP_STEPS * Math.pow(clamp(1 - Math.abs(x - center) / SWEEP_REACH), 1.4))] ?? base;
			}
			const share = clamp(phase.elapsedMs / phase.timeoutMs);
			const edge = Math.max(1, Math.ceil(easedFill(share) * width));
			// The heat follows the real share of the timeout, so amber means a kill is actually close.
			const hue = mix(accent, palette.warning, clamp((share - 0.5) / 0.4));
			const filled = mix(base, hue, RUN_TINT.fill);
			const lead = mix(base, hue, RUN_TINT.lead + pulse(at, motion));
			const rest = mix(base, accent, RUN_TINT.rest);
			return (x) => (x === edge - 1 ? lead : x < edge ? filled : rest);
		}
	}
}

/** The theme background a band uses when the palette can't be derived. */
export function fallbackKey(phase: BandPhase): string {
	if (phase.kind !== "done") return "toolPendingBg";
	return phase.outcome === "ok" ? "toolSuccessBg" : phase.outcome === "aborted" ? "toolPendingBg" : "toolErrorBg";
}

interface Glyph { readonly text: string; readonly width: number; readonly color: string; readonly bold: boolean; readonly link?: string }

function glyphs(segs: readonly Seg[]): Glyph[] {
	const out: Glyph[] = [];
	for (const seg of segs) {
		for (const { text, width } of cellsOf(seg.text)) {
			if (width === 0) continue;
			out.push({ text, width, color: seg.color, bold: seg.bold === true, ...(seg.link ? { link: seg.link } : {}) });
		}
	}
	return out;
}

/** Glyphs that fit in `room` columns, ending in an ellipsis when cut. */
function fit(all: readonly Glyph[], room: number): Glyph[] {
	const total = all.reduce((sum, glyph) => sum + glyph.width, 0);
	if (total <= room) return [...all];
	const out: Glyph[] = [];
	let used = 0;
	for (const glyph of all) {
		if (used + glyph.width > room - 1) break;
		out.push(glyph);
		used += glyph.width;
	}
	if (room >= 1) out.push({ text: "…", width: 1, color: "muted", bold: false });
	return out;
}

export interface LineSpec {
	readonly width: number;
	readonly left: readonly Seg[];
	/** Where the left segments start. */
	readonly indent?: number;
	/** Drawn in full at the right edge, one column in. */
	readonly rail?: readonly Seg[];
	/**
	 * Columns of the left segments the rail must leave; past that the rail
	 * drops its first parts. 0 (the default) keeps the whole rail, for rows
	 * whose rail is their data (a compaction's token counts).
	 */
	readonly leftKeep?: number;
	/** Background per column; undefined leaves the terminal's own. */
	readonly bgAt?: (x: number) => Rgb | undefined;
	/** The theme background for the whole line when there is no palette. */
	readonly fallbackBg?: string;
}

/**
 * A segment color is a theme key, a raw escape, or `#rrggbb` for a color
 * that means the same in every theme (a provider's), set in whatever color
 * mode the terminal uses.
 */
function fgCode(theme: BandTheme, color: string): string {
	if (color.startsWith("\x1b[")) return color;
	const fixed = HEX.exec(color);
	if (fixed) return fgSgr([1, 2, 3].map((group) => parseInt(fixed[group]!, 16)) as unknown as Rgb, theme.getColorMode?.() ?? "truecolor");
	try { return theme.getFgAnsi(color); } catch { return ""; }
}

const HEX = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i;

const OSC8 = (url: string) => `\x1b]8;;${url}\x1b\\`;

/** Columns of a writing band's title its rail leaves: the call's name matters more than its size so far. */
export const WRITING_TITLE_KEEP = 16;

const segsWidth = (segs: readonly Seg[]) => segs.reduce((sum, seg) => sum + (seg.text ? visibleWidth(seg.text) : 0), 0);

/**
 * The rail's last parts that fit `room`. Rails end with what matters most
 * (the time, the outcome), so parts go from the front, with the gap after
 * them; the last part stays and is cut when nothing else fits.
 */
function railThatFits(rail: readonly Seg[], room: number): readonly Seg[] {
	let segs = rail;
	while (segs.length > 1 && segsWidth(segs) > room) {
		segs = segs.slice(1);
		while (segs.length > 1 && segs[0]?.text.trim() === "") segs = segs.slice(1);
	}
	return segs;
}

const BLANK: Glyph = { text: " ", width: 1, color: "", bold: false };

/** Background escapes by color and mode: a sweep repeats the same few shades on every frame. */
const bgCodes = new Map<number, string>();
function bgSgrCached(rgb: Rgb, mode: ColorMode): string {
	// What is no color has the key of black, and would take its place for good.
	if (!Number.isFinite(rgb[0] + rgb[1] + rgb[2])) return "\x1b[49m";
	const key = (rgb[0] << 17) | (rgb[1] << 9) | (rgb[2] << 1) | (mode === "truecolor" ? 1 : 0);
	let code = bgCodes.get(key);
	if (code === undefined) {
		code = bgSgr(rgb, mode);
		// Bounded: a theme has a few hundred shades between its colors at most.
		if (bgCodes.size >= 4_096) bgCodes.clear();
		bgCodes.set(key, code);
	}
	return code;
}

/** Lays out one line: the left segments cut to fit, then the rail at the right edge. */
export function paintLine(theme: BandTheme, palette: Palette | undefined, spec: LineSpec): string {
	const width = Math.max(1, spec.width);
	const indent = spec.indent ?? 1;
	const keep = Math.min(segsWidth(spec.left), spec.leftKeep ?? 0);
	const fitted = spec.leftKeep ? railThatFits(spec.rail ?? [], Math.max(0, width - indent - 1 - keep - 2)) : spec.rail ?? [];
	const rail = fit(glyphs(fitted), Math.max(0, width - indent - 1));
	const railWidth = rail.reduce((sum, glyph) => sum + glyph.width, 0);
	const room = Math.max(0, width - 1 - (railWidth ? railWidth + 2 : 0) - indent);
	const cols: Array<Glyph | null | undefined> = Array.from({ length: width }, () => undefined);
	const put = (items: readonly Glyph[], start: number) => {
		let x = start;
		for (const glyph of items) {
			if (x + glyph.width > width) break;
			cols[x] = glyph;
			for (let k = 1; k < glyph.width; k++) cols[x + k] = null;
			x += glyph.width;
		}
	};
	put(fit(glyphs(spec.left), room), indent);
	put(rail, width - 1 - railWidth);

	const withPalette = palette !== undefined;
	// A line has a few colors and a few hundred cells: each color's escape is read from the theme once.
	const codes = new Map<string, string>();
	const codeOf = (color: string): string => {
		let code = codes.get(color);
		// A key that the theme does not know ends the color before it, or its text would take that one on.
		if (code === undefined) { code = fgCode(theme, color) || "\x1b[39m"; codes.set(color, code); }
		return code;
	};
	let lastBg: Rgb | undefined;
	let lastBgCode = "\x1b[49m";
	let out = "";
	let runBg: string | undefined;
	let runFg = "";
	let runBold = false;
	let runText = "";
	let runLink: string | undefined;
	let runColor = "";
	const flush = () => {
		if (!runText) return;
		const text = runLink ? `${OSC8(runLink)}${runText}${OSC8("")}` : runText;
		out += withPalette ? text : runColor ? paintFg(theme, runColor, text) : text;
		runText = "";
	};
	// A band is drawn on every animation frame: a column that looks like the one before joins its run, with no new string.
	for (let x = 0; x < width; x++) {
		const cell = cols[x];
		if (cell === null) continue;
		const glyph = cell ?? BLANK;
		const bg = palette && spec.bgAt ? spec.bgAt(x) : undefined;
		if (bg !== lastBg) { lastBgCode = bg && palette ? bgSgrCached(bg, palette.mode) : "\x1b[49m"; lastBg = bg; }
		const bgCode = lastBgCode;
		const fg = glyph.color ? (withPalette ? codeOf(glyph.color) : glyph.color) : withPalette ? "\x1b[39m" : "";
		if (bgCode !== runBg || fg !== runFg || glyph.bold !== runBold || glyph.link !== runLink) {
			flush();
			// Only what changed is written: in a sweep the background changes on every column and the text color does not.
			if (withPalette) {
				const first = runBg === undefined;
				if (first || bgCode !== runBg) out += bgCode;
				if (first || fg !== runFg) out += fg;
				if (first || glyph.bold !== runBold) out += glyph.bold ? "\x1b[1m" : "\x1b[22m";
			}
			runBg = bgCode;
			runFg = fg;
			runBold = glyph.bold;
			runLink = glyph.link;
			runColor = glyph.color;
		}
		runText += glyph.text;
	}
	flush();
	if (!withPalette) return spec.fallbackBg ? safeBg(theme, spec.fallbackBg, out) : out;
	return `${out}\x1b[0m`;
}

/** Text in a segment color, outside a painted line; an unknown theme key leaves it plain. */
export function paintFg(theme: BandTheme, key: string, text: string): string {
	if (key.startsWith("\x1b[") || HEX.test(key)) return `${fgCode(theme, key)}${text}\x1b[39m`;
	try { return theme.fg(key, text); } catch { return text; }
}

function safeBg(theme: BandTheme, key: string, text: string): string {
	try { return theme.bg(key, text); } catch { return text; }
}

export interface BandSpec {
	readonly width: number;
	readonly phase: BandPhase;
	readonly segs: readonly Seg[];
	readonly rail: readonly Seg[];
	readonly clockMs: number;
	readonly motion?: Motion;
	readonly toolName?: string;
	readonly indent?: number;
	/** A transcript row: the title starts `ROW_MARGIN` columns later, after the call's spinner; `blank` keeps the columns empty. */
	readonly margin?: boolean | "blank";
	/** The phase the margin shows, when the band is colored as another (purple rows stay purple while written). */
	readonly marginPhase?: BandPhase;
}

/**
 * The columns a transcript row keeps at its left for a spinner while the model
 * writes or runs the call. Rows indent their lines by as much, so every row lines up.
 */
export const ROW_MARGIN = 2;

const BLANK_MARGIN: Seg = { text: " ".repeat(ROW_MARGIN), color: "" };

/**
 * The margin: a spinner while the call is written or runs, a still dot while
 * it waits, else blank. Frames follow the clock, not the call, so every
 * spinner on screen (the divider's too) turns in step.
 */
function indicatorColor(theme: BandTheme, blend: number): string {
	const dim = parseAnsiColor(fgCode(theme, "dim")), accent = parseAnsiColor(fgCode(theme, "accent"));
	if (!dim || !accent) return blend < .5 ? "dim" : "accent";
	const [r,g,b] = mix(dim, accent, blend);
	return foregroundAnsi(rgbColor(r,g,b), theme.getColorMode?.() ?? "truecolor");
}
/**
 * A call's state as one glyph: the pen while written, the tool's spinner
 * while it runs, a still dot while it waits, then a dot in its outcome's hue.
 * Transcript rows draw it in their margin and nested call lists before each
 * call, so the two read the same.
 */
export function stateGlyph(theme: BandTheme, phase: BandPhase, motion: Motion, toolName: string): Seg {
	switch (phase.kind) {
		case "writing":
			if (phase.elapsedMs === undefined || motion === "reduced") return { text: BULLET_GLYPH, color: "dim" };
			return { text: penGlyph(motionTime(phase.elapsedMs), phase.flowing === true), color: phase.flowing ? "accent" : "dim" };
		case "running": {
			if (motion === "reduced") return { text: BULLET_GLYPH, color: "accent" };
			const fraction = phase.timeoutMs ? phase.elapsedMs / phase.timeoutMs : undefined;
			const indicator = toolIndicator(motionTime(phase.elapsedMs), fraction, toolKind(toolName, fraction));
			return { text: indicator.glyph, color: indicatorColor(theme, indicator.blend) };
		}
		case "queued": return { text: BULLET_GLYPH, color: "dim" };
		case "done": return { text: BULLET_GLYPH, color: phase.outcome === "ok" ? "success" : phase.outcome === "fail" ? "error" : phase.outcome === "timeout" ? "warning" : "muted" };
		default: return { text: BULLET_GLYPH, color: "dim" };
	}
}

function marginSeg(theme: BandTheme, phase: BandPhase, motion: Motion, toolName: string): Seg {
	const glyph = stateGlyph(theme, phase, motion, toolName);
	return { text: `${glyph.text}${" ".repeat(ROW_MARGIN - 1)}`, color: glyph.color };
}

export function renderBand(theme: BandTheme, palette: Palette | undefined, spec: BandSpec): string {
	const motion = spec.motion ?? "full";
	const bgAt = palette ? bandBackground(palette, spec.phase, spec.width, motionTime(spec.clockMs), motion) : undefined;
	return paintLine(theme, palette, {
		width: spec.width,
		left: spec.margin ? [spec.margin === "blank" ? BLANK_MARGIN : marginSeg(theme, spec.marginPhase ?? spec.phase, motion, spec.toolName ?? ""), ...spec.segs] : spec.segs,
		rail: spec.rail,
		// A writing rail says `writing` (the pen says it too) and a size: both matter less than the call's name.
		...(spec.phase.kind === "writing" ? { leftKeep: WRITING_TITLE_KEEP } : {}),
		...(spec.indent !== undefined ? { indent: spec.indent } : spec.margin ? { indent: 0 } : {}),
		...(bgAt ? { bgAt } : {}),
		fallbackBg: fallbackKey(spec.phase),
	});
}

/** Running, a call written now (its clock ticks) and the brief finish flash need animation ticks. */
export function isAnimated(phase: BandPhase, motion: Motion, margined = false): boolean {
	if (phase.kind === "running" || phase.kind === "progress") return true;
	if (phase.kind === "writing") return margined && phase.elapsedMs !== undefined;
	return phase.kind === "done" && motion === "full" && phase.sinceMs < FLASH_MS;
}
