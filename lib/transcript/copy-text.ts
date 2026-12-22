/**
 * What a mouse selection over the transcript copies. The screen's rows are
 * not the text: a long line is wrapped over several, and each has the
 * transcript's margin, rail and status glyph in front (margin.ts). This takes
 * the margin off and puts back the line breaks the source has, by finding the
 * letters around each row's end in the source (source-gaps.ts). Where no
 * source has them, the rows stay as they are. A copy never has more line
 * breaks than the screen.
 */
import { visibleWidth } from "@earendil-works/pi-tui";
import type { CopiedAs } from "./copied-as.ts";
import { withoutRails } from "./margin.ts";
import { lettersOf, SourceGaps } from "./source-gaps.ts";

export interface SelectedRow {
	/** The selected part, without terminal codes and trailing spaces. */
	readonly text: string;
	/** The whole row, without terminal codes. */
	readonly full: string;
	/** Columns of the row before the selected part. */
	readonly from: number;
	/** Columns the screen has for the row. */
	readonly room: number;
}

export interface CopyDeps {
	/** The texts the transcript draws, most likely first. */
	sources(): Iterable<string>;
	copiedAs(shown: string): CopiedAs | undefined;
	now(): number;
}

/** Letters compared on each side of a row's end, over this many rows; then fewer, for a row with a link near its end. */
const CONTEXTS = [{ rows: 3, letters: 32 }, { rows: 1, letters: 32 }, { rows: 1, letters: 8 }] as const;
/** Columns a full row may leave free at its end beside the next word: the margins of the transcript, a card and a scrollbar. */
const SLACK = 8;
/** Time for searching the sources; a copy must feel instant, and rows past it keep their breaks. */
const BUDGET_MS = 150;

/** A row that has text, with its margin blanked and its letters. */
interface Line {
	readonly bare: string;
	readonly text: string;
	readonly room: number;
	/** The selection starts before the row's text. */
	readonly whole: boolean;
	/** Its place in the selection, counting blank rows. */
	readonly index: number;
	readonly letters: string;
}

const spacesOf = (text: string): number => /^ */.exec(text)?.[0].length ?? 0;
const wordsOf = (text: string): string[] => text.match(/[\p{L}\p{N}]+/gu) ?? [];

/** The rows as the selection copies them: cut or left out where a row says so, and without the margin they share. */
function linesOf(rows: readonly SelectedRow[], copiedAs: CopyDeps["copiedAs"]): Line[] {
	const kept = rows.flatMap((row) => {
		const cut = copiedAs(row.full);
		if (cut === null) return [];
		const full = cut === undefined ? row.full : row.full.trimEnd().slice(0, -cut).trimEnd();
		const bare = withoutRails(full);
		return [{ bare, text: bare.slice(row.from, row.from + row.text.length).trimEnd(), from: row.from, room: row.room }];
	});
	const filled = kept.map((row, index) => ({ ...row, index })).filter((row) => row.bare.trim() !== "");
	const margin = filled.reduce((least, row) => Math.min(least, spacesOf(row.bare)), Number.POSITIVE_INFINITY);
	return filled.map(({ bare, text, from, room, index }) => ({ bare, text: text.slice(Math.max(0, margin - from)), whole: from < spacesOf(bare), room, index, letters: lettersOf(bare) }));
}

/** The longest word of the rows around a joint that the wrap cannot have cut. */
function probeOf(above: string, below: string): string {
	const whole = [...wordsOf(above).slice(0, -1), ...wordsOf(below).slice(1)];
	const words = whole.length > 0 ? whole : [...wordsOf(above), ...wordsOf(below)];
	return words.reduce((longest, word) => (word.length > longest.length ? word : longest), "");
}

/** Marks without spaces, and one bullet for the three that Markdown reads alike. */
const marksOf = (text: string): string => text.replace(/\s+/g, "").replace(/[*+•]/g, "-");

/** Whether `marks` are all in `text`, in their order; the text may have more, which Markdown takes out. */
function hasInOrder(text: string, marks: string): boolean {
	let at = 0;
	for (const mark of marks) {
		at = text.indexOf(mark, at) + 1;
		if (at === 0) return false;
	}
	return true;
}

/** Whether the screen can have wrapped a line after `above`: the next word had no room there. */
function canWrap(above: Line, below: Line): boolean {
	const word = below.bare.trimStart().split(/\s/, 1)[0] ?? "";
	return below.index === above.index + 1 && visibleWidth(above.bare) + 1 + visibleWidth(word) + SLACK >= above.room;
}

/** The rows from one with letters to the next, `lines[first]` to `lines[last]`, and what the source has between those two. */
interface Stretch {
	readonly first: number;
	readonly last: number;
	readonly gap: string | undefined;
	/** The end of the line of `lines[first]`, such as `});`, that the screen wrapped onto a row of its own. */
	readonly carried: string | undefined;
	/** The indentation of `lines[first]`. */
	readonly start: string | undefined;
}

const tailOf = (line: Line | undefined): string => /[^\p{L}\p{N}]*$/u.exec(line?.bare ?? "")?.[0] ?? "";
const headOf = (line: Line | undefined): string => /^[^\p{L}\p{N}]*/u.exec(line?.bare ?? "")?.[0] ?? "";

/** The end of the line of `above` in the gap, when it is all that the row `next` has; with the space in front of it. */
function carriedIn(gap: string, above: Line | undefined, next: Line | undefined): string | undefined {
	if (!above || !next || !canWrap(above, next)) return undefined;
	const end = (gap.split("\n", 1)[0] ?? "").trimEnd();
	const marks = next.bare.trim();
	// The line's end is what the row above shows of it, and then this row.
	if (!end.endsWith(marks) || marksOf(end) !== marksOf(tailOf(above) + marks)) return undefined;
	return (/\s$/.test(end.slice(0, -marks.length)) ? " " : "") + marks;
}

const letterless = (line: Line | undefined): boolean => line?.letters === "";

/** The stretch the joint above `lines[at]` is in; past either end of the selection there may be no row with letters. */
function stretchAt(lines: readonly Line[], at: number, gaps: SourceGaps): Stretch {
	let first = at - 1;
	while (letterless(lines[first])) first--;
	let last = at;
	while (letterless(lines[last])) last++;
	const [above, below] = [lines[first], lines[last]];
	const between = lines.slice(first + 1, last);
	const marks = marksOf([tailOf(above), ...between.map((line) => line.bare), headOf(below)].join(""));
	// All on one line of the source, at most one of the rows without letters: `??` between two long names.
	const wrapped = above !== undefined && below !== undefined && between.length <= 1 && [...between, below].every((line, index) => canWrap(index === 0 ? above : between[0] ?? above, line));
	const fits = (gap: string) => (wrapped || gap.includes("\n")) && hasInOrder(marksOf(gap), marks);
	const probe = probeOf(above?.bare ?? "", below?.bare ?? "");
	const lettersFrom = (from: number, to: number) => lines.slice(Math.max(0, from), Math.max(0, to)).map((line) => line.letters).join("");
	for (const { rows, letters } of CONTEXTS) {
		const gap = gaps.find({ probe, before: lettersFrom(first + 1 - rows, first + 1).slice(-letters), after: lettersFrom(last, last + rows).slice(0, letters), fits });
		if (gap === undefined) continue;
		const carried = carriedIn(gap, above, last > first + 1 ? lines[first + 1] : undefined);
		return { first, last, gap: withoutFences(gap), carried, start: above && gaps.indentAbove(above.letters) };
	}
	return { first, last, gap: undefined, carried: undefined, start: undefined };
}

/** The gap without the lines that open and close a code block, which the screen does not draw. */
const withoutFences = (gap: string): string => gap.replace(/\n[ \t>]*(?:`{3,}|~{3,})[ \t]*(?=\n)/g, "");

const blanksOf = (line: string): string => /^[ \t]*/.exec(line)?.[0] ?? "";

/** The indentation the source has for `line`, the row `at` of the stretch, from the text around it. */
function indentIn(gap: string, { first, last, carried }: Stretch, at: number, line: Line): string | undefined {
	const parts = gap.split("\n");
	if (at === last) return blanksOf(parts.at(-1) ?? "");
	// Rows without letters are the gap's own lines, counted from the end that has letters; its last part is that end's line.
	const own = parts.slice(1, first >= 0 ? undefined : -1).filter((each) => each.trim() !== "");
	const same = first >= 0 ? own[at - first - (carried === undefined ? 1 : 2)] : own[own.length - (last - at)];
	return same?.trim() === line.bare.trim() ? blanksOf(same) : undefined;
}

/** A row that starts a line, with the source's indentation in place of the one Pi draws: a nested item, a tab, code in a card. */
const indented = (line: Line, source: string | undefined): string => (line.whole && source !== undefined ? source + line.text.trimStart() : line.text);

/** The row `at` of a selection as it follows the row above it. */
function joined(lines: readonly Line[], at: number, stretch: Stretch, gaps: SourceGaps): string {
	const line = lines[at];
	const above = lines[at - 1];
	if (!line || !above) return "";
	const { first, gap, carried } = stretch;
	const shown = line.index - above.index;
	if (gap === undefined) return "\n".repeat(shown) + indented(line, gaps.indentOf(line.bare.trim()));
	if (carried !== undefined && at === first + 1) return carried;
	if (!gap.includes("\n")) return (/\s/.test(gap) ? " " : "") + line.text.trimStart();
	return "\n".repeat(Math.min(shown, gap.split("\n").length - 1)) + indented(line, indentIn(gap, stretch, at, line));
}

/** The first row, with the indentation it has where the joint under it was found. */
function top(line: Line, under: Stretch | undefined, gaps: SourceGaps): string {
	if (under?.gap === undefined) return indented(line, gaps.indentOf(line.bare.trim()));
	return indented(line, under.first === 0 ? under.start : indentIn(under.gap, under, 0, line));
}

/** The text a selection of `rows` copies; blank rows at its ends are left out. */
export function copyText(rows: readonly SelectedRow[], deps: CopyDeps): string {
	const until = deps.now() + BUDGET_MS;
	const gaps = new SourceGaps({ sources: deps.sources, late: () => deps.now() > until });
	const lines = linesOf(rows, deps.copiedAs);
	let stretch = lines.length > 1 ? stretchAt(lines, 1, gaps) : undefined;
	return lines.map((line, at) => {
		if (at === 0 || !stretch) return top(line, stretch, gaps);
		// Rows without letters share one stretch, and one search.
		if (at > stretch.last) stretch = stretchAt(lines, at, gaps);
		return joined(lines, at, stretch, gaps);
	}).join("");
}
