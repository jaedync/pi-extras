/**
 * Which sentence of a thought says most to someone who watches. A model that
 * is far ahead of the line leaves most of its sentences out, so the one that
 * shows should be a finding, a change of mind or a decision rather than "Let
 * me check that". Only words are compared: it costs no tokens and no wait. In
 * a language without known words all sentences are equal, and the newest wins.
 */
import { SHORT_SENTENCE } from "./live-lines.ts";

interface Tell { readonly in: RegExp; readonly worth: number }

const TELLS: readonly Tell[] = [
	// A finding, or what it follows from.
	{ in: /\b(?:bug|problem|issue|cause|culprit|reason|catch|mistake|mismatch|race|leak|regression|difference)\b[^.?!]{0,40}\b(?:is|was|are|comes?|lies)\b/i, worth: 3 },
	{ in: /\b(?:turns out|which means|(?:that|this) means|that'?s why|explains|proves?|shows? that|I(?:'ve| have)? found|concluding|looks like|fail(?:s|ed)|broken|breaks|crash(?:es|ed)?|hangs?|doesn'?t (?:work|exist|match)|only (?:when|if))\b/i, worth: 2 },
	{ in: /\b(?:confirm(?:s|ed|ing)|reveal(?:s|ed)|exposes?|missing|wrong|never|risk(?:s|ing)?|bug|race|regression)\b/i, worth: 1 },
	// A change of mind.
	{ in: /^(?:actually|wait|but wait|hmm, (?:but|no|wait)|no,|however|on second thought)/i, worth: 2 },
	{ in: /^but /i, worth: 1 },
	// A decision, and what comes next.
	{ in: /\b(?:(?:I'll|I will|we'll|I'm going to|I should|we should) (?!(?:\w+ )?(?:check|look|see|read|confirm|verify|scan|compare|think)\b)|I'm (?:deciding|settling|keeping|leaning|switching|dropping|changing|rejecting|removing)|decided?|decision|better to|instead of|rather than|the (?:best|right|simplest|safest|cleanest|real|proper|fix) \w+)\b/i, worth: 2 },
	{ in: /^(?:so|next|now|first|finally|therefore)\b/i, worth: 1 },
	{ in: /\b(?:since|because|so that)\b/i, worth: 1 },
	// A step beside the main one, and words that lean on the sentence before.
	{ in: /^(?:then|also)\b|\balso\b/i, worth: -2 },
	{ in: /^(?:so )?(?:that|this|these|those|they|both)\b/i, worth: -1 },
	// What it is about: a file, a name in code, a measure.
	{ in: /\b[\w-]+\.[a-z]{1,5}\b|\b\w+_\w+|\b[a-z]+[A-Z]\w*|\b\d[\d.,]*\s?(?:ms|s|%|[KMG]i?B|x|times|seconds|minutes)(?!\w)/, worth: 1 },
	// Talk to itself.
	{ in: /^(?:let me|let's (?:see|check|look|think)|ok(?:ay)?\b|good\b|great\b|perfect\b|hmm\b|alright\b|right\b|sure\b|yes\b|I think (?:that'?s|this|I)\b|looks? good|that'?s (?:fine|it|ok|good|all)\b)/i, worth: -2 },
	{ in: /\?$/, worth: -1 },
];
/** Too short, or not words. */
const SAYS_LITTLE = -4;
const NOT_WORDS = /[^\p{L}\p{M}\s'’,.-]/gu;
const WORDS_SHARE = 0.75;

const isProse = (sentence: string): boolean => sentence.replace(NOT_WORDS, "").length >= sentence.length * WORDS_SHARE;

/** How much `sentence` says; a plain one is 0. */
export function worth(sentence: string): number {
	const said = sentence.trim();
	const little = said.length < SHORT_SENTENCE || !isProse(said) ? SAYS_LITTLE : 0;
	return TELLS.reduce((sum, tell) => sum + (tell.in.test(said) ? tell.worth : 0), little);
}

/** Which of `sentences` says most, the newest of equals; -1 for none. */
export function mostTelling(sentences: readonly string[]): number {
	return sentences.reduce<{ readonly at: number; readonly worth: number }>((best, sentence, at) => {
		const own = worth(sentence);
		return own >= best.worth ? { at, worth: own } : best;
	}, { at: -1, worth: Number.NEGATIVE_INFINITY }).at;
}
