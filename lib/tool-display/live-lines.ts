/**
 * Live thinking as a few plain lines. `LiveLines` gives the newest lines of a
 * thought while it grows: a line that is full never changes again, so text
 * only scrolls, and each step costs what arrived, not the whole thought. A
 * summary block's heading has a line of its own and stays above its text.
 * `noteThought` gives the one line a closed fold group has room for: the
 * heading and a sentence, held long enough to read.
 */
import { stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { sanitize } from "./format.ts";
import { headingOf } from "./reveal.ts";

/** Joins a paragraph or list item to the text before it; the no-break space keeps `·` off the start of a line. */
export const JOIN = "\u00a0· ";
/** Markdown that marks a line (a heading, list item or quote) rather than being part of what it says. */
export const LINE_MARKER = /^(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)+/;
/** A code fence line. */
export const FENCE = /^\s*(?:`{3,}|~{3,})/;
/** A line that ends so needs no mark before the next one. */
export const SENTENCE_END = /[.!?:;,]$/;
/** Lines kept behind the newest ones; more than any caller shows. */
const KEPT_LINES = 8;

/** A line's words without its Markdown: bold, code and strikethrough marks go, and a link keeps its text. */
export const plainWords = (line: string): string =>
	line.replace(/\[([^[\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, "$1").replace(/(\*\*|__|~~|`)/g, "").replace(/[ \t]+/g, " ");

/** `line` in `width` columns. Some marks measure more beside their neighbor than alone, and Pi stops at a line that is too wide. */
export function fitted(line: string, width: number): string {
	for (let room = width; room > 0; room--) {
		const cut = truncateToWidth(line, room, "");
		if (visibleWidth(cut) <= width) return cut;
	}
	return "";
}

export interface LiveLine {
	readonly text: string;
	readonly heading: boolean;
}

interface Layout {
	/** The newest full lines. */
	readonly full: readonly LiveLine[];
	/** The line that still grows. */
	readonly open: string;
	readonly heading: string | undefined;
	/** Lines since the heading's own; its own when 0. */
	readonly since: number;
	/** The next line starts a paragraph. */
	readonly fresh: boolean;
	readonly code: boolean;
}

const EMPTY: Layout = { full: [], open: "", heading: undefined, since: 0, fresh: true, code: false };

function push(layout: Layout, lines: readonly LiveLine[]): Layout {
	if (lines.length === 0) return layout;
	return { ...layout, full: [...layout.full, ...lines].slice(-KEPT_LINES), since: layout.since + lines.length };
}

const body = (text: string): LiveLine => ({ text, heading: false });

/** The layout after one more line of the thought. */
function addLine(layout: Layout, raw: string, width: number): Layout {
	if (FENCE.test(raw)) return { ...layout, code: !layout.code, fresh: true };
	const trimmed = raw.trim();
	const heading = layout.code ? undefined : headingOf(trimmed);
	if (heading !== undefined) {
		const above = push(layout, layout.open ? [body(layout.open)] : []);
		return { ...push(above, [{ text: heading, heading: true }]), open: "", heading, since: 0, fresh: true };
	}
	const words = plainWords(layout.code ? trimmed : trimmed.replace(LINE_MARKER, "")).trim();
	if (!words) return { ...layout, fresh: true };
	const starts = layout.fresh || layout.code || LINE_MARKER.test(trimmed);
	const joined = layout.open === "" ? words : `${layout.open}${!starts || SENTENCE_END.test(layout.open) ? " " : JOIN}${words}`;
	const wrapped = wrapTextWithAnsi(joined, width);
	return { ...push(layout, wrapped.slice(0, -1).map(body)), open: wrapped.at(-1) ?? "", fresh: layout.code };
}

export class LiveLines {
	private width = 0;
	/** The thought up to its last line break, which `settled` lays out. */
	private done = "";
	private settled: Layout = EMPTY;
	private now: { readonly text: string; readonly layout: Layout } | undefined;

	/** The newest `max` lines of `text` at `width`; the block's heading first once it would scroll away. */
	lines(text: string, width: number, max: number): readonly LiveLine[] {
		const { full, open, heading, since } = this.layout(text, Math.max(1, width));
		const all = open ? [...full, body(open)] : full;
		const newest = all.slice(-max);
		const scrolled = heading !== undefined && since + (open ? 1 : 0) >= max;
		return scrolled && max > 1 ? [{ text: heading, heading: true }, ...all.slice(1 - max)] : newest;
	}

	private layout(raw: string, width: number): Layout {
		if (this.width === width && this.now?.text === raw) return this.now.layout;
		if (this.width !== width || !raw.startsWith(this.done)) {
			this.width = width;
			this.done = "";
			this.settled = EMPTY;
		}
		const rest = raw.slice(this.done.length);
		const cut = rest.lastIndexOf("\n") + 1;
		if (cut > 0) {
			const lines = clean(rest.slice(0, cut - 1)).split("\n");
			this.settled = lines.reduce((layout, line) => addLine(layout, line, width), this.settled);
			this.done = raw.slice(0, this.done.length + cut);
		}
		const layout = addLine(this.settled, clean(rest.slice(cut)), width);
		this.now = { text: raw, layout };
		return layout;
	}
}

/** The text without escape sequences or characters that draw nothing. */
export const clean = (text: string): string => sanitize(stripTerminalSequences(text));

/** What the one line says. */
export interface Thought {
	readonly heading: string | undefined;
	readonly said: string;
	/** `said` is a sentence still being written. */
	readonly growing: boolean;
	/** When it began to say it; it holds until it could be read. */
	readonly at: number;
}

/** Only the end of a long block is searched for its newest sentence. */
const SEARCHED_CHARS = 1_200;
/** A shorter sentence ("Good.") says little alone, so the one before it comes with it. */
export const SHORT_SENTENCE = 24;
const READ_MS_PER_CHAR = 18;
const READ_MIN_MS = 1_200;
const READ_MAX_MS = 3_500;
/** Where a sentence ends: a full stop before a space (but not `e.g.`), a CJK one, or the line's end. */
const END = String.raw`(?:(?<!\b(?:e\.g|i\.e|vs|cf))[.!?…]+["'”’)\]]*(?=\s|$)|[。！？]+[”’」』）]*|\n)`;
/** Each sentence of a text, or what there is of the last one. */
export const SENTENCES = new RegExp(String.raw`\S.*?(?:${END}|$)`, "gs");
/** The text ends where a sentence does. */
export const WHOLE = new RegExp(`${END}$`);
const FENCES = /^\s*(?:`{3,}|~{3,})/gm;

const readMs = (said: string): number => Math.max(READ_MIN_MS, Math.min(READ_MAX_MS, said.length * READ_MS_PER_CHAR));

interface Block { readonly heading: string | undefined; readonly text: string }

/** The first whole sentence of a line that was cut, else its first whole word. */
const startOf = (line: string): string => {
	const sentence = /[.!?]\s+(\S.*)$/s.exec(line)?.[1];
	return sentence ?? line.replace(/^\S*\s+/, "");
};

function withoutCode(lines: readonly string[], inCode: boolean): readonly string[] {
	return lines.reduce<{ code: boolean; kept: readonly string[] }>(({ code, kept }, line) =>
		(FENCE.test(line) ? { code: !code, kept } : { code, kept: code ? kept : [...kept, line] }), { code: inCode, kept: [] }).kept;
}

/** The block the thought is in: its heading, and the end of its text with each line's Markdown gone. */
function blockOf(text: string, last: string | undefined): Block {
	const lines = text.slice(-SEARCHED_CHARS).split("\n");
	const cut = text.length > SEARCHED_CHARS;
	const at = lines.findLastIndex((line) => headingOf(line) !== undefined);
	// The first line can be the end of a longer one, and starts mid-sentence.
	const own = at >= 0 ? lines.slice(at + 1) : cut ? [startOf(lines[0] ?? ""), ...lines.slice(1)] : lines;
	const inCode = at < 0 && cut && (text.slice(0, -SEARCHED_CHARS).match(FENCES)?.length ?? 0) % 2 === 1;
	return {
		heading: at >= 0 ? headingOf(lines[at]!) : cut ? last : undefined,
		text: withoutCode(own, inCode).map((line) => plainWords(clean(line).trim().replace(LINE_MARKER, "")).trim()).join("\n"),
	};
}

/** The newest whole sentence, with the one before when it is short; else the words so far, which are all of it once it ended. */
function newest(text: string, ended: boolean): { said: string; growing: boolean } {
	const all = (text.match(SENTENCES) ?? []).map((sentence) => ({ said: sentence.trim(), whole: WHOLE.test(sentence) }));
	const whole = all.filter((sentence) => sentence.whole);
	const last = whole.at(-1);
	if (!last) return { said: all.at(-1)?.said ?? "", growing: !ended };
	const before = last.said.length < SHORT_SENTENCE ? whole.at(-2)?.said : undefined;
	return { said: before ? `${before} ${last.said}` : last.said, growing: false };
}

/**
 * The line after `text` (what shows of the thought) grew. A new heading and a
 * growing first sentence show at once; a newer sentence waits until the one
 * before could be read. `ended`: the thinking is over, so its last whole
 * sentence shows now.
 */
export function noteThought(prev: Thought | undefined, text: string, now: number, ended = false): Thought | undefined {
	if (!text.trim()) return prev;
	const block = blockOf(text, prev?.heading);
	const next = newest(block.text, ended);
	if (!block.heading && !next.said) return prev;
	const moved = !prev || prev.heading !== block.heading;
	// Only code since, or a line so long that its start is out of reach: what it says stands.
	if (!moved && (!next.said || (next.growing && text.length > SEARCHED_CHARS))) return prev;
	if (!moved && prev.said === next.said && prev.growing === next.growing) return prev;
	const reading = !moved && !prev.growing && !ended && now - prev.at < readMs(prev.said);
	if (reading) return prev;
	// Its first sentence is whole now: it has been read since it began.
	const same = !moved && prev.growing && next.said.startsWith(prev.said);
	return { heading: block.heading, ...next, at: same && next.growing ? prev.at : now };
}
