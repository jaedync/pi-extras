/**
 * A line of new words written over the old ones. The new words come in from
 * the left at a set speed, however fast they arrive: each comes up from dark,
 * shines, and cools to the line's gray. The old words get dimmer as the new
 * ones go on and go out just ahead of them, so both can be read meanwhile.
 * Columns, not characters, are what the two lines share. A line that was ready
 * before its turn came is not written: it turns over, all of it at once, like a
 * card seen from its edge. So live words and words that waited look different.
 */
import { visibleWidth } from "@earendil-works/pi-tui";
import { fgSgr, mix, type ColorMode, type Rgb } from "./color.ts";
import { colorOf } from "./glow.ts";
import { paletteFrom, type BandTheme } from "./palette.ts";

/** Columns written each second: quick, and the eye can still follow the edge. */
export const WRITE_RATE = 120;
const COLUMN_MS = 1_000 / WRITE_RATE;
/** A screen that stood still longer catches up by this much, not by all it missed. */
const STEP_MAX_MS = 120;
/** A new character comes up over this, then cools over the next. */
const RISE_MS = 150;
const COOL_MS = 700;
/** The rest of a longer old line goes over this, once the new words are all there. */
const LEAVE_MS = 300;
/** How long after its last character a written line stands still. */
export const FADED_MS = RISE_MS + COOL_MS;
/** How lit a character is as it appears. */
const RISE_FROM = 0.35;
/** What the old words lose at once, and what more by the time the new ones are across. */
const OLD_DROP = 0.4;
const OLD_DROP_MS = 300;
const OLD_FADE = 0.35;
/** A line that turns over: the old words go, then only its edge shows, for a frame at least. */
const TURN_FADE_MS = 70;
const TURN_MS = TURN_FADE_MS + 100;
/** What is left of the old words' light as they go, and the light of the edge. */
const TURN_DARK = 0.25;
const EDGE_LIGHT = 0.45;
const EDGE = "─";
const BLANK = /^\s+$/;
/** Empty columns ahead of the new words, then columns over which the old ones come back. */
const GAP = 2;
const SOFT = 10;
/** Shades between two colors: few enough for short runs, enough that a fade looks smooth. */
const SHADES = 12;

export interface Line {
	readonly text: string;
	/** So many of its first characters are a heading: bold, in the text color. */
	readonly strong: number;
}

export interface Overwrite {
	readonly under: Line;
	readonly line: Line;
	/** When each character that shows was written. */
	readonly arrived: readonly number[];
	/** The next character may come from here on. */
	readonly nextAt: number;
	readonly startedAt: number;
	/** The last step. */
	readonly at: number;
	/** When all of a whole line was there. */
	readonly doneAt?: number;
	/** Since when the line turns over: what is not written yet comes at once. */
	readonly turnsFrom?: number;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

interface Cell { readonly char: string; readonly column: number; readonly width: number; readonly strong: boolean }

/** A line is drawn in many frames; its characters are measured once. */
const measured = new WeakMap<Line, readonly Cell[]>();

function cellsOf(line: Line): readonly Cell[] {
	const known = measured.get(line);
	if (known) return known;
	const cells: Cell[] = [];
	let column = 0;
	for (const { segment, index } of graphemes.segment(line.text)) {
		const width = visibleWidth(segment);
		cells.push({ char: segment, column, width, strong: index < line.strong });
		column += width;
	}
	measured.set(line, cells);
	return cells;
}

/** The columns the cells take. */
function widthOf(cells: readonly Cell[]): number {
	const last = cells.at(-1);
	return last ? last.column + last.width : 0;
}

/** Starts to write over `under`, or to turn it over; the first `kept` characters are the same in both lines and stay. */
export function begin(under: Line, kept: number, now: number, turns = false): Overwrite {
	const state = { under, line: under, arrived: Array.from({ length: kept }, () => Number.NEGATIVE_INFINITY), nextAt: now, startedAt: now, at: now };
	return turns ? turnOver(state, now) : state;
}

/** What is not written yet turns over at once: old words that still show go first. */
export function turnOver(state: Overwrite, now: number): Overwrite {
	const head = widthOf(cellsOf(state.line).slice(0, state.arrived.length));
	const old = cellsOf(state.under);
	const covers = shade(oldLight(state, head, widthOf(old), now)) > 0 && old.some((cell) => cell.column >= head && !BLANK.test(cell.char));
	return { ...state, turnsFrom: now, nextAt: covers ? now + TURN_MS : now };
}

/** All of `line` shows. */
export const isWritten = (state: Overwrite, line: Line = state.line): boolean =>
	state.line.text === line.text && state.arrived.length >= cellsOf(line).length;

/** The state at `now` with `line` as the words so far; `whole`: nothing more joins them. */
export function advance(state: Overwrite, line: Line, whole: boolean, now: number): Overwrite {
	// A line that was whole can still get more words: "0.51." is a sentence until the 2 comes.
	if (state.doneAt !== undefined && isWritten(state, line)) return now > state.at ? { ...state, at: now } : state;
	const cells = cellsOf(line);
	const arrived = state.arrived.slice(0, cells.length);
	let next = Math.max(state.nextAt, state.at, now - STEP_MAX_MS);
	for (const cell of cells.slice(arrived.length)) {
		if (next > now) break;
		arrived.push(next);
		if (state.turnsFrom === undefined) next += Math.max(1, cell.width) * COLUMN_MS;
	}
	const done = whole && arrived.length === cells.length;
	const doneAt = state.doneAt ?? (done ? now : undefined);
	return { ...state, line, arrived, nextAt: next, at: now, ...(doneAt !== undefined ? { doneAt } : {}) };
}

/** When its last character was written; when it started, with none yet. */
export const lastWritten = (state: Overwrite): number => Math.max(state.startedAt, state.arrived.at(-1) ?? 0);

/** Nothing moves any more: a drawing can be kept. */
export const settled = (state: Overwrite, now: number): boolean =>
	isWritten(state) && now - lastWritten(state) >= FADED_MS && (state.under.text === "" || (state.doneAt !== undefined ? now - state.doneAt >= LEAVE_MS : now - state.startedAt >= OLD_DROP_MS));

export interface OverwriteColors {
	readonly bright: Rgb;
	readonly rest: Rgb;
	/** What words fade to: near the screen's own background. */
	readonly ground: Rgb;
	readonly mode: ColorMode;
	/** Words that no longer fade, painted as the rest of the screen's are. */
	readonly plain: (strong: boolean, text: string) => string;
	readonly bold: (text: string) => string;
}

/** Pi's theme has all of it; a theme that lacks some gets no fade. */
export type OverwriteTheme = Pick<BandTheme, "fg"> & Partial<BandTheme> & { bold?(text: string): string };

/** The colors to fade between; undefined when the theme can't give them. */
export function overwriteColors(theme: OverwriteTheme): OverwriteColors | undefined {
	const bright = colorOf(theme, "text"), rest = colorOf(theme, "muted");
	const palette = paletteFrom(theme as BandTheme);
	if (!bright || !rest || !palette) return undefined;
	const bold = (text: string) => theme.bold?.(text) ?? text;
	return { bright, rest, ground: palette.base, mode: palette.mode, bold, plain: (strong, text) => (strong ? bold(theme.fg("text", text)) : theme.fg("muted", text)) };
}

const ramp = (value: number): number => Math.min(1, Math.max(0, value));
const shade = (amount: number): number => Math.round(ramp(amount) * SHADES) / SHADES;

/** The color of a character written `age` ago; undefined once it rests. */
function newColor(age: number, strong: boolean, colors: OverwriteColors): Rgb | undefined {
	const { bright, rest, ground } = colors;
	if (age < RISE_MS) return mix(ground, bright, shade(RISE_FROM + (1 - RISE_FROM) * (age / RISE_MS)));
	if (strong) return undefined;
	const warmth = shade((1 - (age - RISE_MS) / COOL_MS) ** 2);
	return age >= FADED_MS || warmth === 0 ? undefined : mix(rest, bright, warmth);
}

/** How much of the old words' own color is left, before the gap ahead of the new ones. */
function oldLight(state: Overwrite, column: number, width: number, now: number): number {
	const drop = OLD_DROP * ramp((now - state.startedAt) / OLD_DROP_MS) + OLD_FADE * ramp(column / Math.max(1, width));
	const leaves = state.doneAt === undefined ? 0 : ramp((now - state.doneAt) / LEAVE_MS);
	return (1 - drop) * (1 - leaves);
}

/** An old character as the line turns over: it goes, then stands on its edge until the new one is there. */
function turned(state: Overwrite, from: number, cell: Cell, left: number, now: number): ReadonlyArray<Cell & { readonly left: number }> {
	if (now >= state.nextAt) return [];
	const gone = (now - from) / TURN_FADE_MS;
	return gone < 1 ? [{ ...cell, left: shade(left * (1 - gone * (1 - TURN_DARK))) }] : [{ ...cell, char: EDGE.repeat(cell.width), strong: false, left: shade(EDGE_LIGHT) }];
}

/** The line as it looks at `now`. */
export function paintOverwrite(state: Overwrite, now: number, colors: OverwriteColors): string {
	const cells = cellsOf(state.line).slice(0, state.arrived.length);
	const head = widthOf(cells);
	let out = "", run = "", key = "", paint = (text: string) => text;
	const flush = () => { if (run) out += paint(run); run = ""; };
	const put = (char: string, strong: boolean, color: Rgb | undefined) => {
		const next = `${strong}|${color ?? ""}`;
		if (next !== key) {
			flush();
			key = next;
			paint = (text) => {
				if (!color) return colors.plain(strong, text);
				const lit = `${fgSgr(color, colors.mode)}${text}\x1b[39m`;
				return strong ? colors.bold(lit) : lit;
			};
		}
		run += char;
	};
	cells.forEach((cell, index) => put(cell.char, cell.strong, newColor(now - (state.arrived[index] ?? now), cell.strong, colors)));
	const old = cellsOf(state.under);
	const light = oldLight(state, head, widthOf(old), now);
	const { turnsFrom } = state;
	// Before the first new character there is nothing to make room for.
	const apart = cells.length > 0 && turnsFrom !== state.startedAt;
	const shown = old.flatMap((cell) => {
		const ahead = cell.column - head;
		const left = light * (apart ? ramp((ahead - GAP + 1) / SOFT) : 1);
		if (ahead < 0 || shade(left) === 0 || BLANK.test(cell.char)) return [];
		return turnsFrom === undefined ? [{ ...cell, left: shade(left) }] : turned(state, turnsFrom, cell, left, now);
	});
	if (shown.length === 0) { flush(); return out; }
	let column = head;
	flush();
	key = "";
	for (const cell of shown) {
		if (cell.column > column) run += " ".repeat(cell.column - column);
		put(cell.char, cell.strong, mix(colors.ground, cell.strong ? colors.bright : colors.rest, cell.left));
		column = cell.column + cell.width;
	}
	flush();
	return out;
}
