/**
 * Which words of a live thought the one line under a closed fold group holds.
 * `wordsOf` keeps the thought as plain words, block by block; they only grow
 * at the end, so a place in them holds. `stretchAt` gives the words that go on
 * the line from a place, the start of one sentence as a rule, and `nextFrom`
 * the place after it: the next sentence while the line keeps up, else the one
 * that says most of those that came since (thought-worth.ts).
 */
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { clean, FENCE, JOIN, LINE_MARKER, plainWords, SENTENCE_END, SENTENCES, SHORT_SENTENCE, WHOLE } from "./live-lines.ts";
import { headingOf } from "./reveal.ts";
import { mostTelling } from "./thought-worth.ts";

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

/** Marks the end of a sentence that goes on. */
const CUT = "…";
const spaced = (text: string | undefined): boolean => text !== undefined && /\s/.test(text);
const enough = (said: string): boolean => said.length >= SHORT_SENTENCE;

/** `line` in `room` columns with a mark at its end, cut after a word unless that is early in the line. */
export function cutLine(line: string, room: number): string {
	const fits = stripTerminalSequences(truncateToWidth(line, Math.max(0, room - 1), ""));
	const word = spaced(line[fits.length]) ? fits.length : fits.lastIndexOf(" ");
	return `${line.slice(0, word > fits.length / 2 ? word : fits.length).replace(/[\s,;:·]+$/, "")}${CUT}`;
}

/**
 * The words from `from`, where a sentence starts, in at most `room` columns:
 * that sentence, and with it a short one beside it ("Good."), which says
 * little alone. Of one too long for the line only the start shows. One column
 * stays free for the mark, so the words already there never move for it.
 */
export function stretchAt(text: string, from: number, room: number, ended: boolean): Stretch {
	let said = "";
	let to = from;
	for (const match of text.slice(from).matchAll(SENTENCES)) {
		const [sentence] = match;
		const start = from + match.index;
		const words = sentence.trimEnd();
		const whole = WHOLE.test(sentence);
		const broke = text[to - 1] === "\n";
		const gap = said === "" ? "" : broke ? (SENTENCE_END.test(said) ? " " : JOIN) : start > to ? " " : "";
		const joined = `${said}${gap}${words}`;
		const fits = visibleWidth(joined) < room;
		if (enough(said) && !(whole && fits && !enough(words))) return { said, to, whole: true };
		to = start + sentence.length;
		if (!fits) return { said: cutLine(joined, room), to, whole: true };
		said = joined;
		if (!whole) return { said, to, whole: ended };
	}
	return { said, to, whole: ended || enough(said) };
}

/** Characters the line may be behind before it leaves some out: about a second of writing. */
export const LAG_CHARS = 120;
/** Characters a new sentence has before it goes on the line; until then it may be a word that joins the one before. */
const STARTS_CHARS = 8;
/** A sentence's end, with the brackets and quotes it closes, is found in so many characters. */
const END_CHARS = 200;
/** Only the end of a long block is searched for the next sentence: what a fast model writes while a line is read. */
const SEARCHED_CHARS = 4_000;

/** Where each sentence starts and ends in the last part of `text`, from `from` on; one cut by the start of that part is left out. */
function sentencesNear(text: string, from: number): Array<{ readonly start: number; readonly end: number; readonly whole: boolean }> {
	const base = Math.max(from, text.length - SEARCHED_CHARS);
	const found = [...text.slice(base).matchAll(SENTENCES)].map((match) => ({ start: base + match.index, end: base + match.index + match[0].trimEnd().length, whole: WHOLE.test(match[0]) }));
	return base > from ? found.slice(1) : found;
}

/**
 * Where the stretch after one that ended at `to` starts: at the start of a
 * sentence. Undefined while the sentence before still goes on, or there is
 * too little of the next one. Far behind, it is the sentence that says most in
 * the `room` columns it gets, of those that are all there. A thought that ended goes to its last sentence,
 * without one that was cut off.
 */
export function nextFrom(text: string, to: number, ended: boolean, room = Number.POSITIVE_INFINITY): number | undefined {
	if (to > 0 && !WHOLE.test(text.slice(Math.max(0, to - END_CHARS), to))) return undefined;
	const start = to + (/^\s*/.exec(text.slice(to))?.[0].length ?? 0);
	const sentences = sentencesNear(text, start);
	const near = ended && sentences.some((sentence) => sentence.whole) ? sentences.filter((sentence) => sentence.whole) : ended && to > 0 ? [] : sentences;
	const end = ended ? near.at(-1)?.end ?? start : text.length;
	if (end - start < (ended ? SHORT_SENTENCE : STARTS_CHARS)) return undefined;
	if (end - start <= LAG_CHARS) return start;
	// Once nothing more comes, the newest sentence that says enough alone.
	if (ended) return near.findLast((sentence) => sentence.start > start && end - sentence.start >= SHORT_SENTENCE)?.start ?? start;
	const there = near.filter((sentence) => sentence.whole);
	return there[mostTelling(there.map((sentence) => text.slice(sentence.start, Math.min(sentence.end, sentence.start + room))))]?.start ?? start;
}
