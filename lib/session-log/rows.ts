/**
 * Query rows as the model and a script get them. The text is one JSON array a
 * line under the column names: compact, and a newline or a quote in a message
 * can't be taken for the end of a row. Long cells are cut before a row is left
 * out, since the hits matter more than the whole text of one.
 */

/** All the text of a result. */
export const MAX_CHARS = 20_000;
/** Rows a query may return; more means that it lacks a LIMIT. */
export const MAX_ROWS = 1_000;
/** What the longest cells are cut to, until the rows fit. */
const CELL_CHARS = [16_000, 10_000, 6_000, 4_000, 2_500, 1_500, 1_000, 700, 450, 300];
/** Room for the note under the rows. */
const NOTE_CHARS = 300;

export type Cell = string | number | null;

export interface Table {
	readonly columns: readonly string[];
	readonly rows: readonly (readonly Cell[])[];
	/** The query had more rows than were read. */
	readonly more: boolean;
}

export interface Fitted {
	readonly text: string;
	readonly rows: readonly Readonly<Record<string, Cell>>[];
	/** What was cut or left out; it is in `text` too. */
	readonly note?: string;
}

/** A value of SQLite as JSON can hold it. */
export function plainCell(value: unknown): Cell {
	if (value === null || value === undefined) return null;
	if (typeof value === "bigint") return Number.isSafeInteger(Number(value)) ? Number(value) : String(value);
	if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
	return value instanceof Uint8Array ? `<${value.length} bytes>` : String(value);
}

/** Without half of a character at its end. */
const head = (text: string, chars: number): string => text.slice(0, /[\uD800-\uDBFF]/.test(text.charAt(chars - 1)) ? chars - 1 : chars);

export function cutCell(cell: Cell, chars: number): Cell {
	return typeof cell === "string" && cell.length > chars ? `${head(cell, chars)}…[+${cell.length - chars} characters]` : cell;
}

/** Each column by a name of its own: a second `text` is `text_2`. */
function uniqueNames(columns: readonly string[]): string[] {
	return columns.reduce<string[]>((names, column) => {
		let name = column;
		for (let n = 2; names.includes(name); n++) name = `${column}_${n}`;
		return [...names, name];
	}, []);
}

export function fitRows({ columns, rows, more }: Table): Fitted {
	if (rows.length === 0) return { text: "No rows.", rows: [] };
	const room = MAX_CHARS - NOTE_CHARS - JSON.stringify(columns).length;
	const cutTo = (chars: number) => rows.map((row) => row.map((cell) => cutCell(cell, chars)));
	const size = (all: readonly (readonly Cell[])[]): number => all.reduce((sum, row) => sum + JSON.stringify(row).length + 1, 0);
	const smallest = CELL_CHARS.at(-1) ?? 0;
	const chars = CELL_CHARS.find((limit) => size(cutTo(limit)) <= room) ?? smallest;
	const cut = cutTo(chars);
	let used = 0;
	const past = cut.findIndex((row) => (used += JSON.stringify(row).length + 1) > room);
	// One row with very many columns still shows.
	const shown = past < 0 ? cut : cut.slice(0, Math.max(1, past));
	const left = more ? `The first ${shown.length} rows; there are more. Add a WHERE, a LIMIT or an OFFSET.`
		: shown.length < rows.length ? `The first ${shown.length} of ${rows.length} rows; the rest do not fit. Add a LIMIT or an OFFSET.` : undefined;
	const isCut = rows.slice(0, shown.length).some((row) => row.some((cell) => typeof cell === "string" && cell.length > chars));
	const note = [left, isCut ? `Cells are cut at ${chars} characters. To read on in one: substr(text, ${chars} + 1).` : undefined].filter((part) => part !== undefined).join(" ");
	const names = uniqueNames(columns);
	return {
		text: [JSON.stringify(columns), ...shown.map((row) => JSON.stringify(row)), ...(note ? [`(${note})`] : [])].join("\n"),
		rows: shown.map((row) => Object.fromEntries(row.map((cell, index) => [names[index] ?? String(index), cell]))),
		...(note ? { note } : {}),
	};
}
