/**
 * Rows that show more than their text, such as a code card's header with its
 * `copy` label: what a mouse selection over them copies. Kept by the row's
 * own text and where it ends, because a row passes through several components
 * (a gutter, the transcript) before the screen has it.
 */

/** The columns a selection leaves out at the row's end; null leaves out the whole row. */
export type CopiedAs = number | null;

interface Kept { readonly as: CopiedAs; readonly end: number }

const LIMIT = 2_000;
/** Columns those components put in front of a row, at most. */
const GUTTERS = 8;
// On globalThis: each extension loads its own copy of this module.
const KEY = Symbol.for("pi-extras.copied-as.v2");

function kept(): Map<string, Kept> {
	const global = globalThis as Record<symbol, Map<string, Kept> | undefined>;
	return (global[KEY] ??= new Map());
}

/** The row without the margin, rail and glyph that the components around it put in front. */
const keyOf = (shown: string): string => shown.replace(/^[ │●]+/, "").trimEnd();

/** Notes what a selection copies for a drawn row; `shown` is the row without terminal codes. */
export function noteCopiedAs(shown: string, as: CopiedAs): void {
	const rows = kept();
	const key = keyOf(shown);
	if (key === "") return;
	rows.delete(key);
	rows.set(key, { as, end: shown.trimEnd().length });
	// A Map keeps insertion order, so its first key is the row noted longest ago.
	const oldest = rows.size > LIMIT ? rows.keys().next().value : undefined;
	if (oldest !== undefined) rows.delete(oldest);
}

/** What a selection copies for the row `shown`, when it is a noted one: a word `copy` further left is text. */
export function copiedAs(shown: string): CopiedAs | undefined {
	const found = kept().get(keyOf(shown));
	const before = found ? shown.trimEnd().length - found.end : -1;
	return before >= 0 && before <= GUTTERS ? found?.as : undefined;
}
