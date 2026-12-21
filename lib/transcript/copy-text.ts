/**
 * What a mouse selection over the transcript copies. The screen's rows are
 * not the text: a long line is wrapped over several, and each has the
 * transcript's margin, rail and status glyph in front. This takes the margin
 * off and puts back the line breaks the source has, by finding the letters
 * around each row's end in the source. Where no source has them, the rows
 * stay as they are.
 */
import type { CopiedAs } from "./copied-as.ts";

export interface SelectedRow {
	/** The selected part, without terminal codes and trailing spaces. */
	readonly text: string;
	/** The whole row, without terminal codes. */
	readonly full: string;
	/** Columns of the row before the selected part. */
	readonly from: number;
}

export interface CopyDeps {
	/** The texts the transcript draws, most likely first. */
	sources(): Iterable<string>;
	copiedAs(shown: string): CopiedAs | undefined;
	now(): number;
}

/** Letters compared on each side of a row's end. */
const CONTEXT = 32;
/** Fewer letters than this around a row's end may be somewhere else in the source by chance. */
const ENOUGH = 12;
/** Source text looked at around a word of the row. */
const WINDOW = 4_000;
const TRIES_PER_SOURCE = 24;
/** Time for searching the sources; a copy must feel instant, and rows past it keep their breaks. */
const BUDGET_MS = 150;

const LETTER = /[\p{L}\p{N}]/u;
const lettersOf = (text: string): string => text.replace(/[^\p{L}\p{N}]+/gu, "");
const wordsOf = (text: string): string[] => text.match(/[\p{L}\p{N}]+/gu) ?? [];
const isBlank = (row: SelectedRow): boolean => row.full.trim() === "";

/** A status glyph in front of a row's text counts as margin. */
const GLYPH = /^([ │]*)[●○❯∴π✓✗■\u2800-\u28ff](?= )/;
const marginOf = (full: string): number => /^[ │]*/.exec(full.replace(GLYPH, "$1 "))?.[0].length ?? 0;

/** The rows as the selection copies them: cut or left out where a row says so, and without the margin they share. */
function withoutMargin(rows: readonly SelectedRow[], copiedAs: CopyDeps["copiedAs"]): SelectedRow[] {
	const kept = rows.flatMap((row): SelectedRow[] => {
		const cut = copiedAs(row.full);
		if (cut === undefined) return [row];
		if (cut === null) return [];
		const full = row.full.trimEnd().slice(0, -cut).trimEnd();
		return [{ ...row, full, text: full.slice(row.from, row.from + row.text.length) }];
	});
	const margins = kept.filter((row) => !isBlank(row)).map((row) => marginOf(row.full));
	const margin = margins.length > 0 ? Math.min(...margins) : 0;
	return kept.map((row) => ({ ...row, text: row.text.slice(Math.max(0, margin - row.from)) }));
}

/** What the source has between the letters `before` and `after`, or undefined when it does not have them together. */
function between(source: string, probe: string, before: string, after: string): string | undefined {
	let at = source.indexOf(probe);
	for (let tries = 0; at >= 0 && tries < TRIES_PER_SOURCE; tries++) {
		const start = Math.max(0, at - WINDOW);
		const part = source.slice(start, at + WINDOW);
		let letters = "";
		const places: number[] = [];
		let index = 0;
		for (const char of part) {
			if (LETTER.test(char)) {
				for (let unit = 0; unit < char.length; unit++) places.push(index + unit);
				letters += char;
			}
			index += char.length;
		}
		const found = letters.indexOf(before + after);
		const end = places[found + before.length - 1];
		const next = places[found + before.length];
		if (found >= 0 && end !== undefined && next !== undefined) return part.slice(end + 1, next);
		at = source.indexOf(probe, at + WINDOW);
	}
	return undefined;
}

class Joints {
	private readonly deps: CopyDeps;
	private readonly until: number;
	private last: string | undefined;

	constructor(deps: CopyDeps) {
		this.deps = deps;
		this.until = deps.now() + BUDGET_MS;
	}

	/**
	 * The source's text between the letters of two rows; undefined when no source has them together. The source must
	 * have the word `probe`, so most are passed over at once.
	 */
	find(probe: string, before: string, after: string): string | undefined {
		if (probe === "" || before.length + after.length < ENOUGH) return undefined;
		const kept = this.last === undefined ? undefined : between(this.last, probe, before, after);
		if (kept !== undefined) return kept;
		for (const source of this.deps.sources()) {
			if (this.deps.now() > this.until) return undefined;
			const found = source === this.last ? undefined : between(source, probe, before, after);
			if (found === undefined) continue;
			this.last = source;
			return found;
		}
		return undefined;
	}

	/** The indentation the source gives a row that is a whole line of it, as code is. */
	indentOf(line: string): string | undefined {
		if (line === "") return undefined;
		const kept = this.last === undefined ? undefined : lineIndent(this.last, line);
		if (kept !== undefined) return kept;
		for (const source of this.deps.sources()) {
			if (this.deps.now() > this.until) return undefined;
			const found = lineIndent(source, line);
			if (found !== undefined) return found;
		}
		return undefined;
	}
}

/** The indentation of the source line that is exactly `line`, or undefined when there is none. */
function lineIndent(source: string, line: string): string | undefined {
	for (let at = source.indexOf(line); at >= 0; at = source.indexOf(line, at + line.length)) {
		const start = source.lastIndexOf("\n", at - 1) + 1;
		const end = source.indexOf("\n", at);
		const before = at === 0 ? "" : source.slice(start, at);
		if (before.trim() === "" && source.slice(at, end < 0 ? undefined : end).trimEnd() === line) return before;
	}
	return undefined;
}

/** The longest word of the rows around a joint that the wrap cannot have cut. */
function probeOf(above: string, below: string): string {
	const whole = [...wordsOf(above).slice(0, -1), ...wordsOf(below).slice(1)];
	const words = whole.length > 0 ? whole : [...wordsOf(above), ...wordsOf(below)];
	return words.reduce((longest, word) => (word.length > longest.length ? word : longest), "");
}

/** A row that starts a line, with the source's indentation where Pi draws a deeper one: a nested item, a tab, code in a card. */
function indented(text: string, source: string | undefined): string {
	const own = /^[ │]*/.exec(text)?.[0] ?? "";
	return source !== undefined && source.length < own.length ? source + text.slice(own.length) : text;
}

/** The blanks after a gap's last line break. */
const indentAfter = (gap: string): string => /^[ \t]*/.exec(gap.split("\n").at(-1) ?? "")?.[0] ?? "";

/** The text a selection of `rows` copies; blank rows at its ends are left out. */
export function copyText(rows: readonly SelectedRow[], deps: CopyDeps): string {
	const shown = withoutMargin(rows, deps.copiedAs);
	const joints = new Joints(deps);
	const text = shown.filter((row) => !isBlank(row));
	let copied = "";
	let previous: { readonly row: SelectedRow; readonly index: number } | undefined;
	let filled = -1;
	shown.forEach((row, index) => {
		if (isBlank(row)) return;
		filled++;
		if (!previous) {
			copied = row.text;
			previous = { row, index };
			return;
		}
		const above = previous.row;
		const letters = (part: readonly SelectedRow[]) => lettersOf(part.map((each) => each.full).join(" "));
		const before = letters(text.slice(Math.max(0, filled - 3), filled)).slice(-CONTEXT);
		const after = letters(text.slice(filled, filled + 3)).slice(0, CONTEXT);
		const probe = probeOf(above.full, row.full);
		const gap = joints.find(probe, before, after)
			?? joints.find(probe, lettersOf(above.full).slice(-CONTEXT), lettersOf(row.full).slice(0, CONTEXT));
		const breaks = gap === undefined ? index - previous.index : gap.split("\n").length - 1;
		if (breaks > 0) copied += "\n".repeat(breaks) + indented(row.text, gap === undefined ? joints.indentOf(row.full.trim()) : indentAfter(gap));
		else copied += (/\s/.test(gap ?? "") ? " " : "") + row.text.replace(/^[ │]+/, "");
		previous = { row, index };
	});
	return copied;
}
