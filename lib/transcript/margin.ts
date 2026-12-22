/**
 * What the transcript draws in front of a row's text: the glyph column, the
 * rail beside a tool's output or a quote, and the rule of an open group. The
 * same characters can be the text's own: the lines of a tree, a table's
 * border. A bar is margin only in a rail's column. The sources say whose it
 * is, by whether they have the row's line with the bar or without it; where
 * they do not say, a table's bars are its own.
 */

/** An open group's rule, in the first column; the group's rows start after it. */
const RULE = /^│(?= |$)/;
const RULE_WIDTH = 2;
/** A status glyph, in the first column of its row or right after the rule. */
const GLYPH = /^((?: {2})?)[●○❯∴π✓✗■\u2800-\u28ff](?= )/;
/** Columns from the start of a row to its rail, and from the rule of a group under a reply to the rail inside it. */
const RAIL_AT = [1, 2];
const INNER_RAIL = 4;
/** A table's border from corner to corner; an open group's first and last line, `╰─ close`, have one corner. */
const BORDER = /^[┌├└╭╰][─┄].*[┐┤┘╮╯]$/;
/** A line of a tree, under a folder that has another one after it. */
const BRANCH = /^│ {3}[├└]─/;
/** Rows of a rail whose text is looked up in the sources. */
const LOOKUPS = 3;

export interface MarginRow {
	/** The row with a space for each character that is margin, so that its columns stay. */
	readonly bare: string;
	/** Bars taken out. Each takes two columns that the source does not have. */
	readonly bars: number;
}

/** A row while its bars are looked for: `at` is the column where the next one can be. */
interface Draft { readonly bare: string; readonly bars: number; readonly at: readonly number[] }

const blanked = (row: string, at: number): string => `${row.slice(0, at)} ${row.slice(at + 1)}`;
const barAt = (row: Draft): number => row.at.find((at) => row.bare[at] === "│" && row.bare.slice(0, at).trim() === "" && (row.bare[at + 1] ?? " ") === " ") ?? -1;

function draftOf(full: string): Draft {
	const ruled = RULE.test(full);
	const base = ruled ? RULE_WIDTH : 0;
	const text = ruled ? blanked(full, 0) : full;
	const glyph = GLYPH.exec(text);
	const bare = glyph && (glyph[1] ?? "").length === base ? blanked(text, base) : text;
	return { bare, bars: ruled ? 1 : 0, at: RAIL_AT.map((at) => base + at) };
}

/** Whether rows next to each other with a bar in the column `at` are a table's: a border beside them, or a border at the end of each. */
function isTable(run: readonly Draft[], at: number, beside: readonly (Draft | undefined)[]): boolean {
	if (beside.some((row) => row !== undefined && BORDER.test(row.bare.slice(at)))) return true;
	// A table in a rail has the rail's bar and then its own.
	return run.every((row) => row.bare.length > at + 1 && row.bare.endsWith("│") && !/^│(?: | {3})[│┌├└]/.test(row.bare.slice(at)));
}

function firstOf(run: readonly Draft[], fits: (row: Draft) => boolean): readonly Draft[] {
	const found: Draft[] = [];
	for (const row of run) {
		if (found.length === LOOKUPS) break;
		if (fits(row)) found.push(row);
	}
	return found;
}

/** Whether the bars in the column `at` of a run are the text's own. */
function ownBars(run: readonly Draft[], at: number, beside: readonly (Draft | undefined)[], hasLine: (line: string) => boolean): boolean {
	const lettered = firstOf(run, (row) => /[\p{L}\p{N}]/u.test(row.bare));
	const asked = lettered.length > 0 ? lettered : firstOf(run, () => true);
	const branches = run.every((row) => BRANCH.test(row.bare.slice(at)));
	const barred = asked.some((row) => hasLine(row.bare.slice(at).trim()));
	// A tree can have a file's name in two folders, so one of its lines without the bar says little.
	if (branches && barred) return true;
	if (!branches && !barred && !isTable(run, at, beside)) return false;
	return !asked.some((row) => hasLine(row.bare.slice(at + 1).trim()));
}

/** Takes out the rails in the rows' next column, one run of rows at a time. */
function withoutBars(rows: readonly Draft[], hasLine: (line: string) => boolean): Draft[] {
	const bars = rows.map(barAt);
	const done: Draft[] = [];
	while (done.length < rows.length) {
		const start = done.length;
		const at = bars[start] ?? -1;
		let end = start + 1;
		while (end < rows.length && bars[end] === at) end++;
		const run = rows.slice(start, end);
		const rail = at >= 0 && !ownBars(run, at, [rows[start - 1], rows[end]], hasLine);
		// One at a time: a selection can have more rows than a call can have arguments.
		for (const row of run) done.push(rail ? { bare: blanked(row.bare, at), bars: row.bars + 1, at: [at + INNER_RAIL] } : { ...row, at: [] });
	}
	return done;
}

/** The rows without their glyphs, rules and rails; `hasLine` says whether a text the transcript draws has this line. */
export function withoutMargin(rows: readonly string[], hasLine: (line: string) => boolean): MarginRow[] {
	return withoutBars(withoutBars(rows.map(draftOf), hasLine), hasLine).map(({ bare, bars }) => ({ bare, bars }));
}
