/**
 * What every animated line asks for on each frame, worked out once: where a text's characters are and how wide,
 * and a few even steps of light in place of a value for each column. Fewer steps mean fewer color changes in a
 * line, and so fewer bytes; there are enough of them that the eye sees no edge between two.
 */
import { visibleWidth } from "@earendil-works/pi-tui";

export interface Cell {
	readonly text: string;
	/** Columns it takes; 0 for a mark on its own. */
	readonly width: number;
	/** Where it starts in the text, in UTF-16 units. */
	readonly index: number;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** Each of these is one column and one unit, so no segmenter is needed. */
const PLAIN = /^[\x20-\x7e]*$/;
/** Lines on screen have a few hundred parts at most; past this the oldest is dropped. */
const KEPT = 512;
const kept = new Map<string, readonly Cell[]>();

function split(text: string): readonly Cell[] {
	if (PLAIN.test(text)) return Array.from(text, (char, index) => ({ text: char, width: 1, index }));
	return Array.from(graphemes.segment(text), ({ segment, index }) => ({ text: segment, width: visibleWidth(segment), index }));
}

/** The characters of `text` as a reader counts them. */
export function cellsOf(text: string): readonly Cell[] {
	const known = kept.get(text);
	if (known) return known;
	const cells = split(text);
	if (kept.size >= KEPT) {
		const oldest = kept.keys().next();
		if (!oldest.done) kept.delete(oldest.value);
	}
	kept.set(text, cells);
	return cells;
}

/** `amount` (0 to 1) on the nearest of `steps` even steps. */
export const stepped = (amount: number, steps: number): number => Math.round(Math.min(1, Math.max(0, amount)) * steps) / steps;

/** Runs of color side by side, without the reset between them: the next color replaces the last one anyway. */
export const joinRuns = (line: string): string => line.replaceAll("\x1b[39m\x1b[38;", "\x1b[38;");
