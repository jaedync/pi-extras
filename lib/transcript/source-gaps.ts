/**
 * Finds what a source text has between two rows the screen drew from it, by
 * the letters around the rows' ends: wrapping and Markdown change the spaces
 * and the marks between words, and leave the letters.
 */

const RUNS = /[\p{L}\p{N}]+/gu;
/** A line that can open or close a code block, also as the first line of a list's item. */
const FENCES = /^[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)*(`{3,}|~{3,})(.*)$/gm;
const BAR = "│";
/** Fewer letters than this around a row's end may be somewhere else in a source by chance. */
const ENOUGH = 12;
/** With this many, it is the right place also when the screen has other line breaks there, as it has around a code block. */
const SURE = 24;
const TRIES_PER_SOURCE = 24;
/** Longer texts are not searched; reading one takes about 20 ms per million characters. */
const MAX_SOURCE = 2_000_000;
/** A line with fewer letters is on too many lines to say which one it is. */
const ENOUGH_FOR_LINE = 3;

export const lettersOf = (text: string): string => text.match(RUNS)?.join("") ?? "";

/** The place between two rows, by what is around it. */
export interface Seam {
	/** A word near it; a source without it is passed over at once. */
	readonly probe: string;
	readonly before: string;
	readonly after: string;
	/** Letters the source has between those and the screen does not show there: a code block's language. */
	readonly hidden: string;
	/** Whether the rows can have come from a source with this between them. */
	fits(gap: string): boolean;
	/** Whether it is all that the screen shows between them, line breaks too. */
	matches(gap: string): boolean;
}

export interface SourceDeps {
	/** The texts the transcript draws, most likely first. */
	sources(): Iterable<string>;
	/** The time for finding joints is over. */
	late(): boolean;
	/** The time for looking up single lines is over; shorter, so that joints keep most of it. */
	lateForLines(): boolean;
}

/** A source's letters in one string, and where each run of them is in it. */
interface Letters {
	readonly source: string;
	readonly text: string;
	readonly starts: readonly number[];
	readonly places: readonly number[];
	/** Where the lines start that open or close a Markdown code block. */
	readonly fences: readonly number[];
}

/** Where code blocks open and close. Backticks with more behind them are inline code, and a block ends at a bare fence that is as long as its first. */
function fencesIn(source: string): number[] {
	const found: number[] = [];
	let open = "";
	for (const { 1: marks = "", 2: rest = "", index } of source.matchAll(FENCES)) {
		const turns = open === "" ? !(marks.startsWith("`") && rest.includes("`")) : marks.startsWith(open) && rest.trim() === "";
		if (!turns) continue;
		open = open === "" ? marks : "";
		found.push(index);
	}
	return found;
}

function lettersIn(source: string): Letters {
	const runs = [...source.matchAll(RUNS)];
	let length = 0;
	const starts = runs.map((run) => {
		const start = length;
		length += run[0].length;
		return start;
	});
	return { source, text: runs.map((run) => run[0]).join(""), starts, places: runs.map((run) => run.index), fences: fencesIn(source) };
}

/** A joint in a source, by its letters. */
interface Place {
	readonly letters: Letters;
	/** Where the letters around it start. */
	readonly at: number;
	/** Where the row above it ends, and where the row under it starts. */
	readonly end: number;
	readonly next: number;
	readonly gap: string;
	/** Another source has no better one. */
	readonly sure: boolean;
}

/** Where the letter `at` is in the source. */
function placeOf({ starts, places }: Letters, at: number): number {
	let low = 0;
	let high = starts.length - 1;
	while (low < high) {
		const middle = (low + high + 1) >> 1;
		if ((starts[middle] ?? 0) <= at) low = middle;
		else high = middle - 1;
	}
	return (places[low] ?? 0) + at - (starts[low] ?? 0);
}

/** The source's text from after the letter in front of `from` to the letter `to`. */
function gapAt(letters: Letters, from: number, to: number): string {
	const start = from === 0 ? 0 : placeOf(letters, from - 1) + 1;
	return letters.source.slice(start, to < letters.text.length ? placeOf(letters, to) : undefined);
}

/** The indentation of the source line that is exactly `line`, or undefined when there is none. */
function lineIndent(source: string, line: string): string | undefined {
	let at = source.indexOf(line);
	for (let tries = 0; at >= 0 && tries < TRIES_PER_SOURCE; tries++) {
		const start = at === 0 ? 0 : source.lastIndexOf("\n", at - 1) + 1;
		const end = source.indexOf("\n", at);
		const before = source.slice(start, at);
		if (before.trim() === "" && source.slice(at, end < 0 ? undefined : end).trimEnd() === line) return before;
		at = source.indexOf(line, at + line.length);
	}
	return undefined;
}

/** The first place that is like the screen in full, else the first that fits: a source can have nearly the same text twice. */
function placeOfSeam(letters: Letters, { before, hidden, after, fits, matches }: Seam, from: number): Place | undefined {
	const wanted = before + hidden + after;
	let best: Place | undefined;
	let at = letters.text.indexOf(wanted, from);
	for (let tries = 0; at >= 0 && tries < TRIES_PER_SOURCE; tries++) {
		const end = at + before.length;
		const next = end + hidden.length;
		const gap = gapAt(letters, end, next);
		if (fits(gap)) {
			const full = matches(gap);
			if (full || !best) best = { letters, at, end, next, gap, sure: full || before.length + after.length >= SURE };
			if (full) break;
		}
		at = letters.text.indexOf(wanted, at + 1);
	}
	return best;
}

function placeIn(letters: Letters, seams: readonly Seam[], from: number): Place | undefined {
	for (const seam of seams) {
		const place = placeOfSeam(letters, seam, from);
		if (place) return place;
	}
	return undefined;
}

/** Searches the sources of one selection. Its rows follow each other in a source, so each search starts where the last one ended. */
export class SourceGaps {
	private readonly deps: SourceDeps;
	private readonly read = new Map<string, Letters>();
	/** The last joint found. */
	private last: Place | undefined;
	private barred: readonly string[] | undefined;

	constructor(deps: SourceDeps) {
		this.deps = deps;
	}

	/**
	 * The source's text between the letters of two rows; undefined when no source has them together. `seams` are one
	 * place with more and then less around it: a source is searched for all of them before the next one is read.
	 */
	find(seams: readonly Seam[]): string | undefined {
		const usable = seams.filter((seam) => seam.probe !== "" && seam.before.length + seam.after.length >= ENOUGH);
		let best: Place | undefined;
		for (const place of this.placesOf(usable)) {
			best = place.sure ? place : best ?? place;
			if (place.sure) break;
		}
		if (best) this.last = best;
		return best?.gap;
	}

	/** The joint in each source that has it, the source of the last one first. */
	private *placesOf(seams: readonly Seam[]): Generator<Place> {
		const [first] = seams;
		if (!first || this.deps.late()) return;
		const { last } = this;
		const next = last && (placeIn(last.letters, seams, last.at) ?? placeIn(last.letters, seams, 0));
		if (next) yield next;
		for (const source of this.deps.sources()) {
			if (this.deps.late()) return;
			if (source === last?.letters.source || source.length > MAX_SOURCE || !source.includes(first.probe)) continue;
			const letters = this.read.get(source) ?? lettersIn(source);
			this.read.set(source, letters);
			const place = placeIn(letters, seams, 0);
			if (place) yield place;
		}
	}

	/** Whether the rows above and under the last joint found are in a Markdown code block. */
	codeAround(): { readonly above: boolean; readonly below: boolean } {
		const { last } = this;
		if (!last) return { above: false, below: false };
		const within = (at: number) => last.letters.fences.filter((fence) => fence < placeOf(last.letters, at)).length % 2 === 1;
		return { above: within(Math.max(0, last.end - 1)), below: within(last.next) };
	}

	/** Whether a source has this line, whatever its indentation. */
	hasLine(line: string): boolean {
		if (line === "") return false;
		for (const source of line.startsWith(BAR) ? this.withBars() : this.deps.sources()) {
			if (this.deps.lateForLines()) return false;
			if (lineIndent(source, line) !== undefined) return true;
		}
		return false;
	}

	/** The sources that have a bar at all: few do, and every rail is looked up in them. */
	private withBars(): readonly string[] {
		if (this.barred) return this.barred;
		const barred: string[] = [];
		for (const source of this.deps.sources()) {
			if (this.deps.lateForLines()) break;
			if (source.includes(BAR)) barred.push(source);
		}
		this.barred = barred;
		return barred;
	}

	/** The indentation in front of the row with `letters` above the last joint found; empty when the row starts inside a line. */
	indentAbove(letters: string): string | undefined {
		if (!this.last) return undefined;
		const { letters: found, end } = this.last;
		const from = end - letters.length;
		if (from < 0 || found.text.slice(from, end) !== letters) return undefined;
		const place = placeOf(found, from);
		const front = found.source.slice(place === 0 ? 0 : found.source.lastIndexOf("\n", place - 1) + 1, place);
		return lettersOf(front) === "" ? /^[ \t]*/.exec(front)?.[0] : "";
	}

	/** The indentation the source gives a row that is a whole line of it, as code is. */
	indentOf(line: string): string | undefined {
		if (lettersOf(line).length < ENOUGH_FOR_LINE || this.deps.late()) return undefined;
		const next = this.last && lineIndent(this.last.letters.source, line);
		if (next !== undefined) return next;
		for (const source of this.deps.sources()) {
			if (this.deps.late()) return undefined;
			const found = lineIndent(source, line);
			if (found !== undefined) return found;
		}
		return undefined;
	}
}
