/**
 * What the transcript draws in front of a row's text: the glyph column, the
 * rail beside a tool's output or a quote, and the rule of an open group. They
 * are margin only in their own columns. The same characters further in are
 * the text's own: a `✓` in a test's output, the lines of a tree.
 */

/** An open group's rule, in the first column. */
const RULE = /^│(?= |$)/;
/** A status glyph, in the first column of its row. */
const GLYPH = /^[●○❯∴π✓✗■\u2800-\u28ff](?= )/;
/** A rail in the column where text starts. A table's row starts the same way and ends with its border, unless a rail is in front of it. */
const RAIL = /^( {0,2})│(?= [│┌├└]|(?: |$)(?!.*│$))/;
/** The rail of a row inside a group that hangs under a reply. */
const INNER_RAIL = /^( {6})│(?= |$)/;
const RULE_WIDTH = 2;

/** The row with a space for each character that is margin, so its columns stay. */
export function withoutRails(full: string): string {
	if (RULE.test(full)) return `  ${withoutRails(full.slice(RULE_WIDTH))}`;
	if (GLYPH.test(full)) return ` ${full.slice(1)}`;
	const bare = full.replace(RAIL, "$1 ");
	return bare === full ? full : bare.replace(INNER_RAIL, "$1 ");
}
