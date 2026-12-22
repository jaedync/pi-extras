/**
 * What a mouse selection over the transcript copies. The screen's rows are
 * not the text: a long line is wrapped over several, and each has the
 * transcript's margin, rail and status glyph in front (margin.ts). This takes
 * those off and puts back the line breaks the source has, by finding the
 * letters around each row's end in the source (source-gaps.ts). Where no
 * source has them, the rows stay as they are. A copy never has more line
 * breaks than the screen, and its rows are indented against each other as on
 * the screen (indents.ts).
 */
import { visibleWidth } from "@earendil-works/pi-tui";
import type { CopiedAs } from "./copied-as.ts";
import { indentsOf } from "./indents.ts";
import { withoutMargin } from "./margin.ts";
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
/** Columns a bar in front of a row takes: itself and a space. */
const BAR_WIDTH = 2;
/** A row that is an item of a list, as Pi draws one. */
const ITEM = /^ *(?:[-•]|\d+[.)]) /;
/** Time for searching the sources; a copy must feel instant, and rows past it keep their breaks. */
const BUDGET_MS = 150;
/** The part of it for telling rails from the text's own bars. */
const LINES_MS = 40;

/** A row that has text, with its margin blanked. */
interface Line {
	readonly bare: string;
	readonly text: string;
	readonly from: number;
	readonly room: number;
	/** The column of its text, without the columns of bars in front. */
	readonly column: number;
	/** Its place in the selection, counting blank rows. */
	readonly index: number;
	readonly letters: string;
	/** A card's header or foot is between the row before it and this one; the letters of the language it names. */
	readonly card: string | undefined;
}

const spacesOf = (text: string): number => /^ */.exec(text)?.[0].length ?? 0;
const wordsOf = (text: string): string[] => text.match(/[\p{L}\p{N}]+/gu) ?? [];
/** A card's header is its language, a wide gap and its label; a foot has the label alone. */
const languageIn = (header: string): string => /^(\S+) {2,}\S/.exec(header.trim())?.[1] ?? "";

/** The rows with text as the selection copies them: cut or left out where a row says so, and without margin. */
function linesOf(rows: readonly SelectedRow[], deps: CopyDeps, gaps: SourceGaps): Line[] {
	let card: string | undefined;
	const kept = rows.flatMap((row) => {
		const cut = deps.copiedAs(row.full);
		if (cut === null) {
			card = (card ?? "") + lettersOf(languageIn(row.full));
			return [];
		}
		const full = cut === undefined ? row.full : row.full.trimEnd().slice(0, -cut).trimEnd();
		const made = { ...row, full, card };
		if (full.trim() !== "") card = undefined;
		return [made];
	});
	const bare = withoutMargin(kept.map((row) => row.full), (line) => gaps.hasLine(line));
	return kept.flatMap(({ text, from, room, card: opened }, index) => {
		const row = bare[index];
		if (!row || row.bare.trim() === "") return [];
		const column = spacesOf(row.bare) - BAR_WIDTH * row.bars;
		return [{ bare: row.bare, text: row.bare.slice(from, from + text.length).trimEnd(), from, room, column, index, letters: lettersOf(row.bare), card: opened }];
	});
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

/** A line of the source between two rows with letters: its text there, its indentation, and the line breaks in front of it. */
interface GapLine {
	readonly text: string;
	readonly indent: string;
	readonly breaks: number;
	/** The line in front of it opens or closes a code block. */
	readonly opens: boolean;
}
interface Gap {
	readonly text: string;
	/** The end of the first row's line. */
	readonly head: string;
	/** Lines without letters between the two rows. */
	readonly between: readonly GapLine[];
	/** The start of the second row's line. */
	readonly tail: GapLine;
}

const FENCE = /^[ \t>]*(?:`{3,}|~{3,})/;

/** The gap by lines, without the lines that open and close a code block, which the screen does not draw as text. */
function gapOf(text: string): Gap {
	const [head = "", ...rest] = text.split("\n");
	let opens = false;
	let breaks = 0;
	const lines = rest.flatMap((line): GapLine[] => {
		if (FENCE.test(line)) {
			opens = true;
			return [];
		}
		breaks++;
		const made = { text: line.trim(), indent: /^[ \t]*/.exec(line)?.[0] ?? "", breaks, opens };
		if (made.text !== "") opens = false;
		return [made];
	});
	const last = lines.at(-1);
	return { text, head, between: lines.slice(0, -1).filter((line) => line.text !== ""), tail: { text: last?.text ?? "", indent: last?.indent ?? "", breaks, opens: opens || last?.opens === true } };
}

/** The rows from one with letters to the next, `lines[first]` to `lines[last]`, and what the source has between those two. */
interface Stretch {
	readonly first: number;
	readonly last: number;
	readonly gap: Gap | undefined;
	/** The row after `lines[first]` has only the end of its line, such as `});`, which the screen wrapped. */
	readonly carried: boolean;
	/** The indentation of `lines[first]`. */
	readonly start: string | undefined;
	/** Whether those two rows are in a code block. */
	readonly code: { readonly above: boolean; readonly below: boolean };
}

const tailOf = (line: Line | undefined): string => /[^\p{L}\p{N}]*$/u.exec(line?.bare ?? "")?.[0] ?? "";
const headOf = (line: Line | undefined): string => /^[^\p{L}\p{N}]*/u.exec(line?.bare ?? "")?.[0] ?? "";
const letterless = (line: Line | undefined): boolean => line?.letters === "";

/** Whether `next` is the end of the line of `above`: what the row above shows of it, and then this row. */
const isCarried = (gap: Gap, above: Line | undefined, next: Line | undefined): boolean =>
	above !== undefined && next !== undefined && canWrap(above, next) && gap.head.trimEnd().endsWith(next.bare.trim()) && marksOf(gap.head) === marksOf(tailOf(above) + next.bare);

/** Whether the gap has as many line breaks as the screen, from `above` or the first row without letters to `below` or the last one. */
function hasBreaksOf(gap: Gap, above: Line | undefined, between: readonly Line[], below: Line | undefined): boolean {
	const [from, to] = [above ?? between[0], below ?? between.at(-1)];
	const start = above ? 0 : gap.between[gap.between.length - between.length]?.breaks;
	const end = below ? gap.tail.breaks : gap.between[between.length - 1]?.breaks;
	return from !== undefined && to !== undefined && start !== undefined && end !== undefined && end - start === to.index - from.index;
}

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
	const hidden = lines.slice(Math.max(0, first + 1), last + 1).map((line) => line.card ?? "").join("");
	const seam = {
		hidden, probe: probeOf(above?.bare ?? "", below?.bare ?? ""),
		fits: (gap: string) => (wrapped || gap.includes("\n")) && hasInOrder(marksOf(gap), marks),
		matches: (gap: string) => wrapped || hasBreaksOf(gapOf(gap), above, between, below),
	};
	// The source has a card's language in front of its first row; in front of `lines[last]` it is `hidden`.
	const lettersFrom = (from: number, to: number) => lines.slice(Math.max(0, from), Math.max(0, to)).map((line, index) => (from + index === last ? "" : line.card ?? "") + line.letters).join("");
	const found = gaps.find(CONTEXTS.map(({ rows, letters }) => ({ ...seam, before: lettersFrom(Math.max(0, first + 1 - rows), first + 1).slice(-letters), after: lettersFrom(last, last + rows).slice(0, letters) })));
	if (found === undefined) return { first, last, gap: undefined, carried: false, start: undefined, code: { above: false, below: false } };
	const gap = gapOf(found);
	return { first, last, gap, carried: between.length > 0 && isCarried(gap, above, lines[first + 1]), start: above && gaps.indentAbove(above.letters), code: gaps.codeAround() };
}

/** What the source says of the line that the row `at` of a stretch starts; undefined where it does not have the row. */
function sourceLine({ first, last, gap, carried, start }: Stretch, at: number, line: Line): GapLine | undefined {
	if (!gap) return undefined;
	if (at === first) return start === undefined ? undefined : { text: "", indent: start, breaks: 0, opens: false };
	if (at === last) return gap.tail;
	// Rows without letters are the gap's own lines, counted from the end that has letters.
	const same = first >= 0 ? gap.between[at - first - (carried ? 2 : 1)] : gap.between[gap.between.length - (last - at)];
	return same?.text === line.bare.trim() ? same : undefined;
}

/** A row as it follows the one above it: on the same line after `space`, or `breaks` line breaks later. */
interface Joint { readonly line: Line; readonly space: string | undefined; readonly breaks: number; readonly source: GapLine | undefined; readonly code: boolean }

function jointAt(lines: readonly Line[], at: number, line: Line, stretch: Stretch | undefined, gaps: SourceGaps): Joint {
	const above = at > 0 ? lines[at - 1] : undefined;
	const gap = stretch?.gap;
	const known = stretch && sourceLine(stretch, at, line);
	const whole = gap ? undefined : gaps.indentOf(line.bare.trim());
	const source = known ?? (whole === undefined ? undefined : { text: "", indent: whole, breaks: 0, opens: false });
	const code = stretch !== undefined && ((at === stretch.first && stretch.code.above) || (at === stretch.last && stretch.code.below));
	if (!above) return { line, space: undefined, breaks: 0, source, code };
	const shown = line.index - above.index;
	if (!gap || !stretch) return { line, space: undefined, breaks: shown, source, code };
	if (stretch.carried && at === stretch.first + 1) return { line, space: /\s/.test(gap.head.trimEnd().slice(0, -line.bare.trim().length).slice(-1)) ? " " : "", breaks: 0, source: undefined, code };
	// Pi draws a link as its text and then its address in brackets, with a space the source does not have.
	if (gap.tail.breaks === 0) return { line, space: /\s|\]\(/.test(gap.text) ? " " : "", breaks: 0, source: undefined, code };
	const before = sourceLine(stretch, at - 1, above)?.breaks ?? 0;
	return { line, space: undefined, breaks: Math.max(1, Math.min(shown, (known?.breaks ?? gap.tail.breaks) - before)), source, code };
}

/** The text a selection of `rows` copies; blank rows at its ends are left out. */
export function copyText(rows: readonly SelectedRow[], deps: CopyDeps): string {
	const started = deps.now();
	const gaps = new SourceGaps({ sources: deps.sources, late: () => deps.now() > started + BUDGET_MS, lateForLines: () => deps.now() > started + LINES_MS });
	const lines = linesOf(rows, deps, gaps);
	let stretch = lines.length > 1 ? stretchAt(lines, 1, gaps) : undefined;
	const joints = lines.map((line, at) => {
		// Rows without letters share one stretch, and one search.
		if (stretch && at > stretch.last) stretch = stretchAt(lines, at, gaps);
		return jointAt(lines, at, line, stretch, gaps);
	});
	const starts = joints.filter((joint) => joint.space === undefined);
	const indents = indentsOf(starts.map(({ line, source, code }) => ({ column: line.column, source: source?.indent, opens: line.card !== undefined || source?.opens === true, item: ITEM.test(line.bare), code })));
	const indentOf = new Map(starts.map(({ line }, index) => [line, indents[index] ?? ""]));
	return joints.map(({ line, space, breaks }) => {
		if (space !== undefined) return space + line.text.trimStart();
		// A selection that starts inside a row's text has none of its indentation.
		const indent = line.text.trim() !== "" && line.from <= spacesOf(line.bare) ? indentOf.get(line) ?? "" : "";
		return "\n".repeat(breaks) + indent + (line.from <= spacesOf(line.bare) ? line.text.trimStart() : line.text);
	}).join("");
}
