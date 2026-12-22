/**
 * The indentation of copied rows. The screen has the last word on how rows
 * are indented against each other, so a copy never changes what code means;
 * the source says how many columns Pi put in front of a block, and whether
 * its indentation is tabs. Pi draws a nested list deeper than most sources
 * have it, so a list takes the source's own depths where they are in the same
 * order as the screen's. Indentation that all rows share is left out.
 */

/** Columns Pi draws for a tab. */
const TAB = 3;

/** A copied row that starts a line. */
export interface LineStart {
	/** The column of its text on the screen, without the columns of rails. */
	readonly column: number;
	/** The indentation the source has for it, where that is known. */
	readonly source: string | undefined;
	/** A code block starts or ends between the row before it and this one. */
	readonly opens: boolean;
	/** Its text starts with a bullet or a number. */
	readonly item: boolean;
	/** It is known to be in a code block. */
	readonly code: boolean;
}

const widthOf = (blanks: string): number => [...blanks].reduce((sum, char) => sum + (char === "\t" ? TAB : 1), 0);
const blanksFor = (columns: number, tabs: boolean): string => (tabs ? "\t".repeat(Math.floor(columns / TAB)) + " ".repeat(columns % TAB) : " ".repeat(columns));

/** The columns in front of a block that its source does not have: what most of its rows say, or its first column. */
function offsetOf(block: readonly LineStart[]): number {
	const first = block.reduce((least, row) => Math.min(least, row.column), Number.POSITIVE_INFINITY);
	const counts = new Map<number, number>();
	for (const { column, source } of block) {
		const offset = source === undefined ? -1 : column - widthOf(source);
		if (offset >= 0 && offset <= first) counts.set(offset, (counts.get(offset) ?? 0) + 1);
	}
	const [most] = [...counts].sort(([a, times], [b, more]) => more - times || b - a);
	return most?.[0] ?? first;
}

/** The source's depth for each column of a list, when deeper rows are deeper there too; undefined otherwise, as for code. */
function listDepths(block: readonly LineStart[]): ReadonlyMap<number, number> | undefined {
	if (block.some((row) => row.code) || !block.some((row) => row.item)) return undefined;
	const depths = new Map<number, number>();
	for (const { column, source } of block) {
		if (source === undefined) continue;
		const depth = widthOf(source);
		if ((depths.get(column) ?? depth) !== depth) return undefined;
		depths.set(column, depth);
	}
	const rising = [...depths].sort(([a], [b]) => a - b).every(([, depth], index, all) => index === 0 || depth > (all[index - 1]?.[1] ?? 0));
	return rising && block.every((row) => depths.has(row.column)) ? depths : undefined;
}

/** `blanks` without its first `columns` columns; undefined when a tab spans the cut. */
function cut(blanks: string, columns: number): string | undefined {
	let width = 0;
	for (let at = 0; at <= blanks.length; at++) {
		if (width === columns) return blanks.slice(at);
		width += blanks[at] === "\t" ? TAB : 1;
	}
	return undefined;
}

/** The blocks of the rows: code, and the text before and after it, each with its own margin. */
function blocksOf(rows: readonly LineStart[]): LineStart[][] {
	const starts = rows.flatMap((row, at) => (at === 0 || row.opens ? [at] : []));
	return starts.map((from, index) => rows.slice(from, starts[index + 1]));
}

/** The indentation each row is copied with. */
export function indentsOf(rows: readonly LineStart[]): string[] {
	const placed = blocksOf(rows).flatMap((block) => {
		const offset = offsetOf(block);
		const list = listDepths(block);
		// A row found in another block like this one can have that one's tabs, but not at this one's columns.
		const tabs = block.some((row) => row.source?.includes("\t") && widthOf(row.source) === (list?.get(row.column) ?? row.column - offset));
		return block.map((row) => {
			const depth = list?.get(row.column) ?? row.column - offset;
			return { depth, tabs, exact: row.source !== undefined && widthOf(row.source) === depth ? row.source : undefined };
		});
	});
	const shared = placed.reduce((least, row) => Math.min(least, row.depth), Number.POSITIVE_INFINITY);
	return placed.map(({ depth, tabs, exact }) => (exact === undefined || shared < 0 ? undefined : cut(exact, shared)) ?? blanksFor(depth - shared, tabs));
}
