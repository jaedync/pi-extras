/**
 * Query rows as the model and a script get them. The text is one JSON array a
 * line under the column names: compact, and a newline or a quote in a message
 * can't be taken for the end of a row. Long cells are cut before a row is left
 * out, since the hits matter more than the whole text of one.
 */
import { PlainError } from "./protocol.ts";

/** All the text of a result. */
export const MAX_CHARS = 20_000;
/** Rows a query may return; more means that it lacks a LIMIT. */
export const MAX_ROWS = 1_000;
/** What the longest cells are cut to, until the rows fit. */
const CELL_CHARS = [16_000, 10_000, 6_000, 4_000, 2_500, 1_500, 1_000, 700, 450, 300];
const SHORTEST = CELL_CHARS.at(-1) ?? 0;
/** Room for the note under the rows. */
const NOTE_CHARS = 300;

/** As a result has it. */
export type Cell = string | number | null;
/** As a query gives it: of a long text, the start that a result can hold, and the length of the whole. */
export type Value = Cell | LongText;
interface LongText {
	readonly start: string;
	/** In code points, as SQLite counts characters, so that substr() can go on from a cut. */
	readonly length: number;
}

export interface Table {
	readonly columns: readonly string[];
	readonly rows: readonly (readonly Value[])[];
	/** The query had more rows than were read. */
	readonly more: boolean;
}

export interface Fitted {
	readonly text: string;
	readonly rows: readonly Readonly<Record<string, Cell>>[];
	/** What was cut or left out; it is in `text` too. */
	readonly note?: string;
}

const PAIRS = /[\uD800-\uDBFF][\uDC00-\uDFFF]/g;

/** The first `count` code points of `text`. */
function head(text: string, count: number): string {
	let end = 0;
	for (let n = 0; n < count && end < text.length; n++) end += (text.codePointAt(end) ?? 0) > 0xffff ? 2 : 1;
	return text.slice(0, end);
}

/** A value of SQLite as JSON can hold it. */
export function plainValue(value: unknown): Value {
	if (value === null || value === undefined) return null;
	if (typeof value === "bigint") return Number.isSafeInteger(Number(value)) ? Number(value) : String(value);
	if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
	if (value instanceof Uint8Array) return `<${value.length} bytes>`;
	const text = String(value);
	return text.length > SHORTEST ? { start: head(text, MAX_CHARS), length: text.length - (text.match(PAIRS)?.length ?? 0) } : text;
}

const isCutAt = (value: Value, chars: number): boolean => value !== null && typeof value === "object" && value.length > chars;

function cellOf(value: Value, chars: number): Cell {
	if (value === null || typeof value !== "object") return value;
	return value.length > chars ? `${head(value.start, chars)}…[+${value.length - chars} characters]` : value.start;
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
	const cutTo = (chars: number): Cell[][] => rows.map((row) => row.map((value) => cellOf(value, chars)));
	const size = (all: readonly Cell[][]): number => all.reduce((sum, row) => sum + JSON.stringify(row).length + 1, 0);
	const chars = CELL_CHARS.find((limit) => size(cutTo(limit)) <= room) ?? SHORTEST;
	const cut = cutTo(chars);
	let used = 0;
	const past = cut.findIndex((row) => (used += JSON.stringify(row).length + 1) > room);
	if (past === 0) throw new PlainError(`One row of this query does not fit in ${MAX_CHARS.toLocaleString("en-US")} characters, also with short cells. Select fewer columns.`);
	const shown = past < 0 ? cut : cut.slice(0, past);
	const left = more ? `The first ${shown.length} rows; there are more. Add a WHERE, a LIMIT or an OFFSET.`
		: shown.length < rows.length ? `The first ${shown.length} of ${rows.length} rows; the rest do not fit. Add a LIMIT or an OFFSET.` : undefined;
	const isCut = rows.slice(0, shown.length).some((row) => row.some((value) => isCutAt(value, chars)));
	const note = [left, isCut ? `Cells are cut at ${chars} characters. To read on in one: substr(text, ${chars} + 1).` : undefined].filter((part) => part !== undefined).join(" ");
	const names = uniqueNames(columns);
	return {
		text: [JSON.stringify(columns), ...shown.map((row) => JSON.stringify(row)), ...(note ? [`(${note})`] : [])].join("\n"),
		rows: shown.map((row) => Object.fromEntries(row.map((cell, index) => [names[index] ?? String(index), cell]))),
		...(note ? { note } : {}),
	};
}
