/**
 * A live folded line's words rest on the settled line's gray, and a soft
 * band of light crosses them left to right, as a highlight crosses the phase
 * spinner's word. So a working line is no brighter than the rest, and still
 * reads as live.
 */
import type { Color } from "@earendil-works/pi-tui";
import { cellsOf, joinRuns } from "../band/cells.ts";
import { lightIsStill } from "../band/clock.ts";
import { blend } from "../band/color.ts";

export interface ShimmerTheme {
	fg(key: string, text: string): string;
	readonly colors?: Readonly<Record<string, Color | undefined>>;
	style?(text: string, options: { fg?: Color }): string;
}

/** Columns a second the band moves: under one a frame, slow enough to read as calm. */
export const SHIMMER_SPEED = 12;
/** Half the band's width in columns; its light falls off softly to nothing there. */
export const SHIMMER_REACH = 5;
/** Columns of rest, off the words, between passes. */
const SHIMMER_REST = 12;
/** How far the band's middle leans from the gray toward the text color. */
export const SHIMMER_PEAK = 0.55;
/** Light levels a run of columns shares, so columns away from the band are one run. */
const LEVELS = 8;

/** Columns `text` takes. */
const widthOf = (text: string): number => cellsOf(text).reduce((sum, cell) => sum + cell.width, 0);

/** Where the band's middle is, in columns from the first, at `ms`, over words `length` columns wide. */
export function shimmerAt(length: number, ms: number): number {
	const cycle = length + 2 * SHIMMER_REACH + SHIMMER_REST;
	const at = ((ms / 1_000) * SHIMMER_SPEED) % cycle;
	return (at < 0 ? at + cycle : at) - SHIMMER_REACH;
}

/** How lit column `at` is, from 0 to 1, with the band's middle at `center`. */
export function lightAt(at: number, center: number, reach = SHIMMER_REACH): number {
	const distance = Math.abs(at - center);
	return distance >= reach ? 0 : 0.5 + 0.5 * Math.cos((Math.PI * distance) / reach);
}

/** Whether any of `length` columns is lit at `ms`: between two passes, and while the clock runs slow, none is. */
export function shimmers(length: number, ms: number): boolean {
	const center = shimmerAt(length, ms);
	return !lightIsStill() && center > -SHIMMER_REACH && center < length - 1 + SHIMMER_REACH;
}

/**
 * The segments painted at `ms`: those in `tone` and the `lit` ones lit by the
 * band, each from its own color, and the rest in theirs. While the clock runs
 * slow the light stays off: in steps this coarse it would jump, not pass.
 * Undefined when the theme can't give the colors to mix.
 */
export function shimmerWords(segments: readonly { key: string; text: string; lit?: boolean }[], tone: string, ms: number, theme: ShimmerTheme): string | undefined {
	const base = theme.colors?.[tone];
	const top = theme.colors?.text;
	const style = theme.style?.bind(theme);
	if (!base || !top || !style) return undefined;
	const length = segments.reduce((sum, segment) => sum + widthOf(segment.text), 0);
	const center = shimmers(length, ms) ? shimmerAt(length, ms) : Number.NEGATIVE_INFINITY;
	const colorAt = (from: Color, level: number) => (level === 0 ? from : blend(from, top, (SHIMMER_PEAK * level) / LEVELS));
	let column = 0;
	let out = "";
	for (const segment of segments) {
		const from = segment.key === tone ? base : segment.lit ? theme.colors?.[segment.key] : undefined;
		if (!from) {
			out += theme.fg(segment.key, segment.text);
			column += widthOf(segment.text);
			continue;
		}
		let run = "";
		let runLevel = -1;
		for (const { text: grapheme, width } of cellsOf(segment.text)) {
			const level = Math.round(lightAt(column, center) * LEVELS);
			if (level !== runLevel && run) out += style(run, { fg: colorAt(from, runLevel) });
			if (level !== runLevel) run = "";
			run += grapheme;
			runLevel = level;
			column += width;
		}
		if (run) out += style(run, { fg: colorAt(from, runLevel) });
	}
	return joinRuns(out);
}
