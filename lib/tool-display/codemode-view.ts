/**
 * The calls a codemode script made, as lines under its row. A script of more
 * than LIST_MAX calls gets one strip of cells, one per call in the order the
 * calls started, colored and shaped by status, with a count. Under the strip
 * go the calls that did not end well (FAILED_SHOWN at most) and the newest
 * running call. So a 12-call parallel script with one failure takes a few
 * lines on a phone, and the failure shows without ctrl+o.
 *
 * A cell keeps its place while the script runs. Past CELL_ROWS rows, whole
 * rows of the oldest calls leave the strip and the count says how many, so
 * the strip then moves up one row at a time.
 */
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { NestedCall } from "./nested.ts";
import type { Paint } from "./kit.ts";

/**
 * A cell's shape says its status without color. All are East Asian Width N
 * and have no emoji form, so a terminal set to draw ambiguous glyphs wide
 * still draws them one column. `■` is not used: it means stopped elsewhere.
 */
export const CELL: Readonly<Record<NestedCall["status"], string>> = { ok: "▮", error: "✕", running: "▯", cancelled: "-", unfinished: "?" };
const CELL_COLOR = { ok: "muted", error: "error", running: "accent", cancelled: "dim", unfinished: "warning" } as const;
/** A space after each group of this many cells, so a count can be read off the line. */
const CELL_GROUP = 5;
/** Rows of cells at most. */
export const CELL_ROWS = 2;
/** A script with this many calls or fewer shows each as a line: cells would add a line and say less. */
export const LIST_MAX = 4;
/** Calls that did not end well a collapsed row lists, one line each; more are counted. */
export const FAILED_SHOWN = 3;
/** Below this width a call line under the strip leaves out `overlap`: the strip shows the calls ran together, and the room goes to the command. */
export const OVERLAP_MIN_WIDTH = 100;

type CountColor = "muted" | "error" | "accent" | "dim" | "warning";
const COUNT_WORDS: ReadonlyArray<[NestedCall["status"], string, CountColor]> = [
	["running", "running", "accent"], ["ok", "ok", "muted"], ["error", "failed", "error"], ["cancelled", "stopped", "dim"], ["unfinished", "unfinished", "warning"],
];

/** The words after the cells: `+30 earlier, 11 ok, 1 failed`. The counts are of every call. */
export function countWords(calls: readonly NestedCall[], earlier = 0): Array<{ text: string; color: CountColor }> {
	const counts = new Map<NestedCall["status"], number>();
	for (const call of calls) counts.set(call.status, (counts.get(call.status) ?? 0) + 1);
	return [
		...(earlier > 0 ? [{ text: `+${earlier} earlier`, color: "dim" as const }] : []),
		...COUNT_WORDS.flatMap(([status, word, color]) => (counts.get(status) ? [{ text: `${counts.get(status)} ${word}`, color }] : [])),
	];
}

/**
 * The strip, wrapped to `width` after `indent`, with the count after the
 * last cell when it fits, else on a line of its own. Rows hold whole groups
 * of CELL_GROUP cells, so a cell's column depends only on its place in its row.
 */
export function cellLines(all: readonly NestedCall[], paint: Paint, width: number, indent: number): string[] {
	const room = Math.max(CELL_GROUP + 1, width - indent);
	const perLine = Math.max(CELL_GROUP, Math.floor((room + 1) / (CELL_GROUP + 1)) * CELL_GROUP);
	const dropped = Math.max(0, Math.ceil((all.length - perLine * CELL_ROWS) / perLine) * perLine);
	const calls = all.slice(dropped);
	const pad = " ".repeat(indent);
	const lines: string[] = [];
	for (let first = 0; first < calls.length; first += perLine) {
		lines.push(pad + calls.slice(first, first + perLine).map((call, offset) =>
			`${offset > 0 && offset % CELL_GROUP === 0 ? " " : ""}${paint.fg(CELL_COLOR[call.status], CELL[call.status])}`).join(""));
	}
	const words = countWords(all, dropped);
	const tail = words.map((word) => paint.fg(word.color, word.text)).join(paint.fg("dim", ", "));
	const tailWidth = words.reduce((sum, word) => sum + word.text.length, 0) + 2 * Math.max(0, words.length - 1);
	const last = lines.at(-1);
	const joined = last !== undefined && visibleWidth(last) + 2 + tailWidth <= width
		? [...lines.slice(0, -1), `${last}  ${tail}`] : [...lines, pad + tail];
	return joined.map((line) => truncateToWidth(line, width, "…"));
}

/** Calls that did not end well: failed, stopped, or never ended. */
export const needsEye = (call: NestedCall): boolean => call.status === "error" || call.status === "cancelled" || call.status === "unfinished";

export interface CallsPlan {
	/** Whether the row draws the strip of cells. */
	readonly strip: boolean;
	/** The calls that get a line, by index, in the order drawn. */
	readonly shown: readonly number[];
	/** Calls that did not end well and got no line. */
	readonly hidden: number;
}

/** What a row draws of its calls: every call when short or expanded; else the strip, the calls that did not end well first, then the newest running one. */
export function planCalls(calls: readonly NestedCall[], expanded: boolean): CallsPlan {
	const strip = calls.length > LIST_MAX;
	if (!strip || expanded) return { strip, shown: calls.map((_, index) => index), hidden: 0 };
	const trouble = calls.flatMap((call, index) => (needsEye(call) ? [index] : []));
	const running = calls.flatMap((call, index) => (call.status === "running" ? [index] : []));
	return { strip, shown: [...trouble.slice(0, FAILED_SHOWN), ...running.slice(-1)], hidden: Math.max(0, trouble.length - FAILED_SHOWN) };
}

/** Argument keys that say what a call acts on, in the order they are tried. */
const GIST_KEYS = ["command", "path", "file_path", "pattern", "query", "url", "id", "code"] as const;

/** A call's arguments as a person reads them: `ls -la` for `{"command":"ls -la"}`; other shapes stay as given. */
export function argGist(args: string | undefined): string | undefined {
	if (args === undefined || !args.startsWith("{")) return args;
	let parsed: unknown;
	try { parsed = JSON.parse(args); } catch { return args; }
	if (!parsed || typeof parsed !== "object") return args;
	const record = parsed as Record<string, unknown>;
	const key = GIST_KEYS.find((name) => typeof record[name] === "string");
	return key ? record[key] as string : args;
}

/** The first line a failed call said, for the line under it; undefined when it said nothing. */
export function failureGist(call: NestedCall): string | undefined {
	if (call.status !== "error") return undefined;
	return (call.error ?? call.output ?? "").split("\n").map((part) => part.trim()).find((part) => part.length > 0);
}
