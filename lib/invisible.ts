/**
 * Bidi embeddings, overrides, isolates and marks, which can reorder what a
 * title shows (Trojan Source), and characters that draw nothing and so hide
 * text: zero-width spaces, invisible operators, fillers and tag characters.
 * The zero-width joiner (U+200D) stays: emoji sequences need it. An RGI tag
 * sequence (a subdivision flag) keeps its tags, captured as group 1; any other
 * tag characters can carry hidden ASCII. Built at run time: the `v` flag and
 * RGI properties are newer than the TypeScript target.
 */
const INVISIBLE = new RegExp("(\\p{RGI_Emoji_Tag_Sequence})|[\\u061c\\u115f\\u1160\\u180e\\u200b\\u200e\\u200f\\u202a-\\u202e\\u2060-\\u2064\\u2066-\\u2069\\u3164\\ufeff\\u{e0000}-\\u{e007f}]", "gv");

/** Text without the characters that reorder or hide what a terminal shows. */
export const stripInvisible = (text: string): string => text.replace(INVISIBLE, (_, flag: string | undefined) => flag ?? "");
