/**
 * Rows that show more than their text, such as a code card's header with its
 * `copy` label: what a mouse selection over them copies. Kept by the row's
 * own text, because a row passes through several components (a gutter, the
 * transcript) before the screen has it.
 */

/** The columns a selection leaves out at the row's end; null leaves out the whole row. */
export type CopiedAs = number | null;

const LIMIT = 2_000;
// On globalThis: each extension loads its own copy of this module.
const KEY = Symbol.for("pi-extras.copied-as.v1");

function kept(): Map<string, CopiedAs> {
	const global = globalThis as Record<symbol, Map<string, CopiedAs> | undefined>;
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
	rows.set(key, as);
	// A Map keeps insertion order, so its first key is the row noted longest ago.
	const oldest = rows.size > LIMIT ? rows.keys().next().value : undefined;
	if (oldest !== undefined) rows.delete(oldest);
}

export const copiedAs = (shown: string): CopiedAs | undefined => kept().get(keyOf(shown));
