/**
 * The clock between thinking that arrived and thinking that shows. Local
 * models and opencode stream a thought token by token, and it shows as it
 * comes. Claude and Codex send a summary block whole, seconds apart; drawn
 * at once it scrolls past unread, so a block that drops in is revealed word
 * by word, over less time than the last gap between blocks and never more
 * than REVEAL_MAX_MS. The clock holds back only what is drawn: thinking that
 * ends stops showing at once, so nothing after it waits.
 */

/** Text that grows by more than this in one step dropped in; less is a token stream. */
export const DROP_CHARS = 160;
/** The longest a drop takes to show in full. */
export const REVEAL_MAX_MS = 2_500;
const REVEAL_MIN_MS = 250;
/** The share of the last gap between arrivals that a drop may take, so drops never queue up. */
const GAP_SHARE = 0.8;
/** The slowest reveal, in characters a second: a short drop is not drawn out. */
const MIN_RATE = 180;
/** A half-written word waits this long for its rest, so a line does not move it once it is whole. */
const WORD_WAIT_MS = 300;
/** A longer run without a space is not a word (CJK, a path); it shows as it comes. */
const WORD_MAX = 24;
const PARTIAL_WORD = /[\p{L}\p{M}\p{N}_'’-]+$/u;
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}]/u;

export interface Reveal {
	/** All that arrived. */
	readonly text: string;
	/** Characters shown at `at`, and how many more show each second. */
	readonly shown: number;
	readonly rate: number;
	readonly at: number;
}

const shownAt = (state: Reveal, now: number): number =>
	Math.min(state.text.length, state.shown + Math.max(0, now - state.at) * state.rate / 1_000);

/** The clock after `text` (all of it so far) arrived; `still` shows it at once, for reduced motion. */
export function noteArrival(state: Reveal | undefined, text: string, now: number, still = false): Reveal {
	if (state && state.text === text) return state;
	const kept = state && text.startsWith(state.text) ? state : undefined;
	const before = kept ? shownAt(kept, now) : 0;
	const added = text.length - (kept?.text.length ?? 0);
	if (still) return { text, shown: text.length, rate: 0, at: now };
	// Tokens pass straight through, and leave an unfinished drop as far behind as it was.
	if (added <= DROP_CHARS) return { text, shown: before + added, rate: kept?.rate ?? 0, at: now };
	const gap = kept ? (now - kept.at) * GAP_SHARE : REVEAL_MAX_MS;
	const over = Math.max(REVEAL_MIN_MS, Math.min(REVEAL_MAX_MS, gap));
	return { text, shown: before, rate: Math.max(MIN_RATE, (text.length - before) * 1_000 / over), at: now };
}

/** The characters shown now: up to a word's end, and never part of a heading. */
function cutAt(state: Reveal, now: number): number {
	const { text } = state;
	const at = Math.floor(shownAt(state, now));
	const quiet = now - state.at >= WORD_WAIT_MS;
	if (at >= text.length && quiet) return text.length;
	const lineStart = text.lastIndexOf("\n", at - 1) + 1;
	const lineEnd = text.indexOf("\n", at);
	const line = text.slice(lineStart, lineEnd < 0 ? undefined : lineEnd);
	if (at > lineStart && headingOf(line) !== undefined) return lineStart + line.length;
	const next = text[at];
	if (next !== undefined && /\s/.test(next)) return at;
	const word = PARTIAL_WORD.exec(text.slice(Math.max(0, at - WORD_MAX - 1), at))?.[0] ?? "";
	// A run cut out of the middle of a word also ends where the word began.
	if (word.length > WORD_MAX || UNSPACED.test(word)) return at;
	return word === "" && next === undefined ? at : Math.max(0, at - word.length);
}

/** The part of the text that shows now. */
export const revealed = (state: Reveal, now: number): string => state.text.slice(0, cutAt(state, now)).trimEnd();

/** The words of a line that is only a heading: `## Title`, or a whole line in bold, as summaries title their blocks. */
export function headingOf(line: string): string | undefined {
	const trimmed = line.trim();
	const hash = /^#{1,6}\s+(\S.*?)\s*#*$/.exec(trimmed)?.[1];
	const bold = /^(\*\*|__)(?=\S)((?:(?!\1).)+)\1:?$/.exec(trimmed)?.[2];
	const words = hash ?? bold;
	return words === undefined ? undefined : words.replace(/(\*\*|__|`)/g, "").trim() || undefined;
}

/** The live thought of this process, and how much of it shows. Global: the phase spinner runs the clock, and the transcript, another copy of this module, draws by it. */
const SHOWN = Symbol.for("pi-extras.thinking.shown.v1");
interface Shown { readonly text: string; readonly shown: string }

export function publishShown(shown: Shown | undefined): void {
	(globalThis as Record<symbol, unknown>)[SHOWN] = shown;
}

/** The part of `text` that shows: by the clock when it is the live thought, else all of it. */
export function shownOf(text: string): string {
	const live = (globalThis as Record<symbol, unknown>)[SHOWN] as Shown | undefined;
	if (!live || live.text === "") return text;
	if (text.startsWith(live.text)) return live.shown;
	// The spinner hears of new text a moment before the transcript has it.
	return live.text.startsWith(text) && live.shown.length < text.length ? live.shown : text;
}
