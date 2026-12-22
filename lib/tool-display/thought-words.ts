/**
 * Which words of a live thought the one line under a closed fold group holds.
 * `wordsOf` keeps the thought as plain words, block by block; they only grow
 * at the end, so a place in them holds. `stretchAt` gives the words that go on
 * the line from a place, one sentence as a rule, and `nextFrom` the place
 * after it: right behind while the line keeps up, else the newest sentence.
 */
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { clean, FENCE, JOIN, LINE_MARKER, plainWords, SENTENCE_END, SENTENCES, SHORT_SENTENCE, WHOLE } from "./live-lines.ts";
import { headingOf } from "./reveal.ts";

/** A summary block, or the thought up to its first heading. */
export interface Block {
	readonly heading: string | undefined;
	/** Its words: no Markdown, no code, and a line break only where a line ended. */
	readonly text: string;
}

export interface ThoughtWords {
	/** The thought up to its last line break, which `settled` holds. */
	readonly done: string;
	readonly settled: readonly Block[];
	/** In a code block, which has no words. */
	readonly code: boolean;
	/** All the blocks, the open last line included. */
	readonly blocks: readonly Block[];
}

const UNTITLED: Block = { heading: undefined, text: "" };
const NOTHING: ThoughtWords = { done: "", settled: [UNTITLED], code: false, blocks: [UNTITLED] };
/** The blocks with the last one's words changed. */
const reword = (blocks: readonly Block[], change: (text: string) => string): readonly Block[] => {
	const last = blocks.at(-1) ?? UNTITLED;
	return [...blocks.slice(0, -1), { ...last, text: change(last.text) }];
};

/** The start of a line whose next characters say what it is: a heading, a list marker or a fence. */
const UNDECIDED = /^(?:#{1,6}(?:\s.*)?|(\*\*|__)(?:(?!\1).)*(?:\1:?|[*_])?|[-*+>`~]+\s*|\d+[.)]?)$/;

/** The end of a line that can still turn into a mark, or into a link; a bracket that nothing closes soon is a word. */
const OPEN_MARK = /(?<![*_~])[*_~]+$/;
const OPEN_LINK = /\[[^[\]()]{0,40}\]?$/;
/** A link whose address is still written: its text is known. */
const OPEN_ADDRESS = /\[([^[\]]{0,200})\]\([^()]{0,2000}(?:\([^()]{0,200}\)?[^()]{0,200})?$/;
/** Code has no links: `\x1b[31m`. */
const inCode = (line: string, at: number): boolean => line.slice(0, at).split("`").length % 2 === 0;

/** The part of an unfinished line that stays as it is, whatever comes. */
function knownPart(line: string): string {
	const address = OPEN_ADDRESS.exec(line);
	if (address && !inCode(line, address.index)) return line.slice(0, address.index) + (address[1] ?? "");
	const link = OPEN_LINK.exec(line);
	return (link && !inCode(line, link.index) ? line.slice(0, link.index) : line).replace(OPEN_MARK, "");
}

type Reading = Pick<ThoughtWords, "settled" | "code">;

/** `end`: what comes after the line: a line break, nothing any more, or perhaps more of it. */
function addLine({ settled, code }: Reading, raw: string, end: "break" | "over" | "open"): Reading {
	if (FENCE.test(raw)) return { settled, code: !code };
	const line = clean(raw).trim();
	if (code || (end === "open" && UNDECIDED.test(line))) return { settled, code };
	const heading = headingOf(line);
	if (heading !== undefined) return { settled: [...settled, { heading, text: "" }], code };
	const known = end === "open" ? knownPart(line) : line;
	const words = plainWords(known.replace(LINE_MARKER, "")).trim();
	if (!words) return { settled, code };
	return { settled: reword(settled, (text) => `${text}${words}${end === "break" ? "\n" : ""}`), code };
}

/** The words of `raw`, all of the thought so far; each step costs what arrived. `ended`: nothing more comes. */
export function wordsOf(prev: ThoughtWords | undefined, raw: string, ended: boolean): ThoughtWords {
	const kept = prev && raw.startsWith(prev.done) ? prev : NOTHING;
	const rest = raw.slice(kept.done.length);
	const cut = rest.lastIndexOf("\n") + 1;
	const { settled, code } = cut === 0 ? kept : rest.slice(0, cut - 1).split("\n").reduce<Reading>((reading, line) => addLine(reading, line, "break"), kept);
	const blocks = addLine({ settled, code }, rest.slice(cut), ended ? "over" : "open").settled;
	return { done: raw.slice(0, kept.done.length + cut), settled, code, blocks };
}

/** What the line holds from one place on. */
export interface Stretch {
	readonly said: string;
	/** Where the next one starts. */
	readonly to: number;
	/** Nothing more joins it. */
	readonly whole: boolean;
}

/** Marks a side where the sentence was cut. */
const CUT = "…";
const spaced = (text: string | undefined): boolean => text !== undefined && /\s/.test(text);
const enough = (said: string): boolean => said.length >= SHORT_SENTENCE;

/** `line` in `room` columns with a mark at its end: how much of it, up to a word's end unless that is early in the line. */
function cutLine(line: string, room: number): { said: string; length: number } {
	const fits = stripTerminalSequences(truncateToWidth(line, Math.max(0, room - 1), ""));
	const word = spaced(line[fits.length]) ? fits.length : fits.lastIndexOf(" ");
	const length = word > fits.length / 2 ? word : fits.length;
	return { said: `${line.slice(0, length).replace(/[\s,;:·]+$/, "")}${CUT}`, length };
}

/**
 * The words from `from` in at most `room` columns: a sentence, and with it a
 * short one beside it ("Good."), which says little alone. A sentence too long
 * for the line is cut, and the next stretch goes on with it. One column stays
 * free for the mark, so the words already there never move for it.
 */
export function stretchAt(text: string, from: number, room: number, ended: boolean): Stretch {
	const lead = from > 0 && !WHOLE.test(text.slice(Math.max(0, from - SHORT_SENTENCE), from).trimEnd()) && text[from - 1] !== "\n" ? CUT : "";
	let said = lead;
	let to = from;
	for (const match of text.slice(from).matchAll(SENTENCES)) {
		const [sentence] = match;
		const start = from + match.index;
		const words = sentence.trimEnd();
		const whole = WHOLE.test(sentence);
		const broke = text[to - 1] === "\n";
		const gap = said === lead ? "" : broke ? (SENTENCE_END.test(said) ? " " : JOIN) : start > to ? " " : "";
		const joined = `${said}${gap}${words}`;
		const fits = visibleWidth(joined) < room;
		if (enough(said) && !(whole && fits && !enough(words))) return { said, to, whole: true };
		if (!fits) {
			const cut = cutLine(joined, room);
			const taken = cut.length - (joined.length - words.length);
			if (taken > 0) return { said: cut.said, to: start + taken, whole: true };
			if (said !== lead) return { said, to, whole: true };
			// Not even one character fits: it goes by.
			return { said: CUT, to: start + Math.max(1, [...words][0]?.length ?? 1), whole: true };
		}
		said = joined;
		to = start + sentence.length;
		if (!whole) return { said, to, whole: ended };
	}
	return { said: said === lead ? "" : said, to, whole: ended || enough(said) };
}

/** Characters the line may be behind before it leaves some out: about two seconds of writing. */
export const LAG_CHARS = 120;
/** Characters a new sentence has before it goes on the line; until then it may be a word that joins the one before. */
const STARTS_CHARS = 8;
/** Only the end of a long block is searched for its newest sentence. */
const SEARCHED_CHARS = 1_200;

/** Where each sentence starts and ends in the last part of `text`, from `from` on; one cut by the start of that part is left out. */
function sentencesNear(text: string, from: number): Array<{ readonly start: number; readonly end: number; readonly whole: boolean }> {
	const base = Math.max(from, text.length - SEARCHED_CHARS);
	const found = [...text.slice(base).matchAll(SENTENCES)].map((match) => ({ start: base + match.index, end: base + match.index + match[0].trimEnd().length, whole: WHOLE.test(match[0]) }));
	return base > from ? found.slice(1) : found;
}

/**
 * Where the stretch after one that ended at `to` starts; undefined while
 * there is too little to start one. A thought that ended leaves out a last
 * sentence that was cut off.
 */
export function nextFrom(text: string, to: number, ended: boolean): number | undefined {
	const start = to + (/^\s*/.exec(text.slice(to))?.[0].length ?? 0);
	const sentences = sentencesNear(text, start);
	const near = ended && sentences.some((sentence) => sentence.whole) ? sentences.filter((sentence) => sentence.whole) : ended && to > 0 ? [] : sentences;
	const end = ended ? near.at(-1)?.end ?? start : text.length;
	if (end - start < (ended ? SHORT_SENTENCE : STARTS_CHARS)) return undefined;
	if (end - start <= LAG_CHARS) return start;
	// The newest sentence; once nothing more comes, one that says enough alone.
	const newest = near.findLast((sentence) => sentence.start > start && (!ended || end - sentence.start >= SHORT_SENTENCE));
	if (newest) return newest.start;
	if (end - start <= 3 * LAG_CHARS) return start;
	const word = text.slice(end - LAG_CHARS).search(/\s\S/);
	return end - LAG_CHARS + (word < 0 ? 0 : word + 1);
}
