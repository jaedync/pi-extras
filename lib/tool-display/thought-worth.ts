/**
 * Which sentence of a thought says most to someone who watches. A model that
 * is far ahead of the line leaves most of its sentences out, so the one that
 * shows should be a finding, a change of mind or a decision rather than "Let
 * me check that". Only words are compared: it costs no tokens and no wait. The
 * words are English; in another language the newest sentence wins.
 */
import { SHORT_SENTENCE } from "./live-lines.ts";

interface Tell { readonly in: RegExp; readonly worth: number }

/** Before a word that names a fault: there is none. */
const NONE = String.raw`(?<!\b(?:no|not an?|any|without) )`;
const FAULT = "bug|race|regression";

const TELLS: readonly Tell[] = [
	// A finding, or what it follows from.
	{ in: new RegExp(String.raw`${NONE}\b(?:${FAULT}|problem|issue|cause|culprit|reason|catch|mistake|mismatch|leak|difference)\b[^.?!,;:]{0,40}\b(?:is|was|are|comes?|lies)\b`, "i"), worth: 3 },
	{ in: /\b(?:turns out|which means|(?:that|this) means|that'?s why|explains|proves?|shows? that|I(?:'ve| have)? found|concluding|looks like|fail(?:s|ed)|broken|breaks|crash(?:es|ed)?|hangs?|doesn'?t (?:work|exist|match)|only (?:when|if))\b/i, worth: 2 },
	{ in: new RegExp(String.raw`${NONE}\b(?:${FAULT}|confirm(?:s|ed|ing)|reveal(?:s|ed)|exposes?|missing|wrong|never|risk(?:s|ing)?)\b`, "i"), worth: 1 },
	// A change of mind.
	{ in: /^(?:actually|wait|but wait|hmm, (?:but|no|wait)|no(?=,)|however|on second thought)\b/i, worth: 2 },
	{ in: /^but /i, worth: 1 },
	// A decision, and what comes next.
	{ in: /\b(?:(?:I'll|I will|we'll|I'm going to|I should|we should) (?!(?:\w+ )?(?:check|look|see|read|confirm|verify|scan|compare|think)\b)|I'm (?:deciding|settling|keeping|leaning|switching|dropping|changing|rejecting|removing)|decided?|decision|better to|instead of|rather than|the (?:best|right|simplest|safest|cleanest|real|proper|fix) \w+)\b/i, worth: 2 },
	{ in: /^(?:so|next|now|first|finally|therefore)\b/i, worth: 1 },
	{ in: /\b(?:since|because|so that)\b/i, worth: 1 },
	// A step beside the main one, and words that lean on the sentence before.
	{ in: /^(?:then|also)\b|^(?:I|we)(?:'\w+)? (?:\w+ )?also\b/i, worth: -2 },
	{ in: /^(?:so )?(?:that|this|these|those|they|both)\b/i, worth: -1 },
	// What it is about: a file, a name in code, a measure.
	{ in: /\b\w[\w-]{0,40}\.[a-z]{1,5}\b|\b\w{1,40}_\w|\b[a-z]{1,40}[A-Z]\w|\b\d[\d.,]{0,20}\s?(?:ms|s|%|[KMG]i?B|x|times|seconds|minutes)(?!\w)/, worth: 1 },
	// Talk to itself, also after a word that leads in.
	{ in: /^(?:(?:wait|actually|but|so|now|ok(?:ay)?|hmm|well)[,.]? )?(?:let me|let's (?:see|check|look|think)|ok(?:ay)?\b|good\b|great\b|perfect\b|hmm\b|alright\b|right\b|sure\b|yes\b|I think (?:that'?s|this|I)\b|looks? good|that'?s (?:fine|it|ok|good|all)\b)/i, worth: -2 },
	{ in: /\?$/, worth: -1 },
];
/** Too short, or not words. */
const SAYS_LITTLE = -4;
const NOT_WORDS = /[^\p{L}\p{M}\s'’,.-]/gu;
const WORDS_SHARE = 0.75;

const isProse = (sentence: string): boolean => sentence.replace(NOT_WORDS, "").length >= sentence.length * WORDS_SHARE;

/** Words that every English text has, and few others do. */
const ENGLISH = /\b(?:the|and|of|to|is|are|with|that|for|it)\b/gi;
const WORD = /[\p{L}\p{M}]+/gu;
/** One word in so many is such a word, at least. */
const ENGLISH_EACH = 14;
const isEnglish = (text: string): boolean => (text.match(ENGLISH)?.length ?? 0) * ENGLISH_EACH >= (text.match(WORD)?.length ?? 0);

/** How much an English `sentence` says; a plain one is 0. */
export function worth(sentence: string): number {
	const said = sentence.trim().replace(/[\u2018\u2019]/g, "'");
	const little = said.length < SHORT_SENTENCE || !isProse(said) ? SAYS_LITTLE : 0;
	return TELLS.reduce((sum, tell) => sum + (tell.in.test(said) ? tell.worth : 0), little);
}

/** Which of `sentences` says most, the newest of equals; -1 for none. */
export function mostTelling(sentences: readonly string[]): number {
	if (!isEnglish(sentences.join(" "))) return sentences.length - 1;
	return sentences.reduce<{ readonly at: number; readonly worth: number }>((best, sentence, at) => {
		const own = worth(sentence);
		return own >= best.worth ? { at, worth: own } : best;
	}, { at: -1, worth: Number.NEGATIVE_INFINITY }).at;
}
