/**
 * Finds what a source text has between two rows the screen drew from it, by
 * the letters around the rows' ends: wrapping and Markdown change the spaces
 * and the marks between words, and leave the letters.
 */

const RUNS = /[\p{L}\p{N}]+/gu;
/** Fewer letters than this around a row's end may be somewhere else in a source by chance. */
const ENOUGH = 12;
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
	/** The time for searching is over. */
	late(): boolean;
}

/** A source's letters in one string, and where each run of them is in it. */
interface Letters {
	readonly source: string;
	readonly text: string;
	readonly starts: readonly number[];
	readonly places: readonly number[];
}

function lettersIn(source: string): Letters {
	const runs = [...source.matchAll(RUNS)];
	let length = 0;
	const starts = runs.map((run) => {
		const start = length;
		length += run[0].length;
		return start;
	});
	return { source, text: runs.map((run) => run[0]).join(""), starts, places: runs.map((run) => run.index) };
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

/** Searches the sources of one selection. Its rows follow each other in a source, so each search starts where the last one ended. */
export class SourceGaps {
	private readonly deps: SourceDeps;
	private readonly read = new Map<string, Letters>();
	private last: Letters | undefined;
	/** The letters of the last joint found, in `last`: where they start, and where the row above it ends. */
	private at = 0;
	private end = 0;

	constructor(deps: SourceDeps) {
		this.deps = deps;
	}

	/** The source's text between the letters of two rows; undefined when no source has them together. */
	find(seam: Seam): string | undefined {
		if (seam.probe === "" || seam.before.length + seam.after.length < ENOUGH || this.deps.late()) return undefined;
		const next = this.last && (this.within(this.last, seam, this.at) ?? this.within(this.last, seam, 0));
		if (next !== undefined) return next;
		for (const source of this.deps.sources()) {
			if (this.deps.late()) return undefined;
			if (source === this.last?.source || source.length > MAX_SOURCE || !source.includes(seam.probe)) continue;
			const letters = this.read.get(source) ?? lettersIn(source);
			this.read.set(source, letters);
			const found = this.within(letters, seam, 0);
			if (found !== undefined) return found;
		}
		return undefined;
	}

	/** The first place that is like the screen in full, else the first that fits: a source can have nearly the same text twice. */
	private within(letters: Letters, { before, hidden, after, fits, matches }: Seam, from: number): string | undefined {
		const wanted = before + hidden + after;
		let best: { readonly at: number; readonly gap: string } | undefined;
		let at = letters.text.indexOf(wanted, from);
		for (let tries = 0; at >= 0 && tries < TRIES_PER_SOURCE; tries++) {
			const end = at + before.length;
			const gap = gapAt(letters, end, end + hidden.length);
			if (fits(gap)) {
				const full = matches(gap);
				if (full || !best) best = { at, gap };
				if (full) break;
			}
			at = letters.text.indexOf(wanted, at + 1);
		}
		if (!best) return undefined;
		this.last = letters;
		this.at = best.at;
		this.end = best.at + before.length;
		return best.gap;
	}

	/** Whether a source has exactly these characters. */
	has(text: string): boolean {
		for (const source of this.deps.sources()) {
			if (this.deps.late()) return false;
			if (source.includes(text)) return true;
		}
		return false;
	}

	/** The indentation in front of the row with `letters` above the last joint found; empty when the row starts inside a line. */
	indentAbove(letters: string): string | undefined {
		const from = this.end - letters.length;
		if (!this.last || from < 0 || this.last.text.slice(from, this.end) !== letters) return undefined;
		const place = placeOf(this.last, from);
		const front = this.last.source.slice(place === 0 ? 0 : this.last.source.lastIndexOf("\n", place - 1) + 1, place);
		return lettersOf(front) === "" ? /^[ \t]*/.exec(front)?.[0] : "";
	}

	/** The indentation the source gives a row that is a whole line of it, as code is. */
	indentOf(line: string): string | undefined {
		if (lettersOf(line).length < ENOUGH_FOR_LINE || this.deps.late()) return undefined;
		const next = this.last && lineIndent(this.last.source, line);
		if (next !== undefined) return next;
		for (const source of this.deps.sources()) {
			if (this.deps.late()) return undefined;
			const found = lineIndent(source, line);
			if (found !== undefined) return found;
		}
		return undefined;
	}
}
