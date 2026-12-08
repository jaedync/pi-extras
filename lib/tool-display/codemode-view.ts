/**
 * The calls a codemode script made, as lines under its row. Three ways to
 * show them were drawn side by side (see the comparison page in the run's
 * report); the cells view is the default:
 *
 * - list: the newest calls, one numbered line each (the view before 0.49).
 * - ledger: one count line, then the failed calls and the newest running one.
 * - cells: one cell per call, in the order they started, colored and shaped
 *   by status, so a script's whole run is one stable line that never shifts
 *   while it streams; then the failed calls, first, one line each; then the
 *   newest running call. A cell's shape says its status without color.
 * - waterfall: each call's span on a shared time axis, so parallel calls
 *   show as bars that overlap.
 *
 * PI_EXTRAS_CODEMODE_VIEW picks one for comparison; it is not a setting.
 */
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { formatTime } from "../band/band.ts";
import type { NestedCall } from "./nested.ts";
import type { Paint } from "./kit.ts";

export type CallsView = "list" | "ledger" | "cells" | "waterfall";
export const CALLS_VIEWS: readonly CallsView[] = ["list", "ledger", "cells", "waterfall"];

export function callsView(env: NodeJS.ProcessEnv = process.env): CallsView {
	return CALLS_VIEWS.find((view) => view === env.PI_EXTRAS_CODEMODE_VIEW) ?? "cells";
}

/** A cell's shape: legible without color, and one column wide in every terminal font. */
const CELL: Record<NestedCall["status"], string> = { ok: "■", error: "✕", running: "▫", cancelled: "□", unfinished: "?" };
const CELL_COLOR = { ok: "muted", error: "error", running: "accent", cancelled: "dim", unfinished: "warning" } as const;
/** A space after each group of this many cells, so a count can be read off the line. */
const CELL_GROUP = 5;
/** Rows of cells at most: past them the oldest calls go into a count, so a long script stays short. */
export const CELL_ROWS = 2;
/** A script with this many calls or fewer shows each as a line: cells would add a line and say less. */
export const LIST_MAX = 4;

export interface CallTally {
	readonly ok: number;
	readonly error: number;
	readonly running: number;
	readonly other: number;
}

export function tally(calls: readonly NestedCall[]): CallTally {
	let ok = 0, error = 0, running = 0, other = 0;
	for (const call of calls) {
		if (call.status === "ok") ok++;
		else if (call.status === "error") error++;
		else if (call.status === "running") running++;
		else other++;
	}
	return { ok, error, running, other };
}

/** The words after the cells: `11 ok, 1 failed`, `3 running`. */
export function tallyWords(counts: CallTally): Array<{ text: string; color: "muted" | "error" | "accent" | "dim" }> {
	return [
		...(counts.running ? [{ text: `${counts.running} running`, color: "accent" as const }] : []),
		...(counts.ok ? [{ text: `${counts.ok} ok`, color: "muted" as const }] : []),
		...(counts.error ? [{ text: `${counts.error} failed`, color: "error" as const }] : []),
		...(counts.other ? [{ text: `${counts.other} stopped`, color: "dim" as const }] : []),
	];
}

/**
 * The cells, wrapped to `width` columns after `indent`, with the tally after
 * the last cell when it fits, else on a line of its own. A cell stays where it
 * is drawn: a call never moves once it has started.
 */
export function cellLines(all: readonly NestedCall[], paint: Paint, width: number, indent: number): string[] {
	const room = Math.max(CELL_GROUP + 1, width - indent);
	const perLine = Math.max(CELL_GROUP, Math.floor((room + 1) / (CELL_GROUP + 1)) * CELL_GROUP);
	// Past CELL_ROWS rows, whole rows of the oldest calls drop, so the cells that stay keep their columns.
	const dropped = Math.max(0, Math.ceil((all.length - perLine * CELL_ROWS) / perLine) * perLine);
	const calls = all.slice(dropped);
	const rows: string[][] = [];
	for (let first = 0; first < calls.length; first += perLine) {
		const row = calls.slice(first, first + perLine).flatMap((call, offset) => [
			...(offset > 0 && offset % CELL_GROUP === 0 ? [" "] : []),
			paint.fg(CELL_COLOR[call.status], CELL[call.status]),
		]);
		rows.push(first === 0 && dropped > 0 ? [paint.fg("dim", `+${dropped} `), ...row] : row);
	}
	const words = tallyWords(tally(all));
	const tail = words.map((word) => paint.fg(word.color, word.text)).join(paint.fg("dim", ", "));
	const tailWidth = words.reduce((sum, word) => sum + word.text.length, 0) + 2 * Math.max(0, words.length - 1);
	const pad = " ".repeat(indent);
	const lines = rows.map((row) => pad + row.join(""));
	const last = lines.at(-1);
	const joined = last !== undefined && visibleWidth(last) + 2 + tailWidth <= width
		? [...lines.slice(0, -1), `${last}  ${tail}`] : [...lines, pad + tail];
	return joined.map((line) => truncateToWidth(line, width, "…"));
}

/** The ledger's count line: `12 calls  11 ok, 1 failed`. */
export function ledgerLine(calls: readonly NestedCall[], paint: Paint, width: number, indent: number): string {
	const words = tallyWords(tally(calls)).map((word) => paint.fg(word.color, word.text)).join(paint.fg("dim", ", "));
	const head = paint.fg("text", `${calls.length} ${calls.length === 1 ? "call" : "calls"}`);
	return truncateToWidth(`${" ".repeat(indent)}${head}  ${words}`, width, "…");
}

/** Calls that did not end well: failed, aborted, or never ended. */
export const needsEye = (call: NestedCall): boolean => call.status === "error" || call.status === "cancelled" || call.status === "unfinished";

/** Calls that did not end well first, in their order, then the newest running one. */
export function callsToShow(calls: readonly NestedCall[], expanded: boolean, failedMax: number): number[] {
	if (expanded || calls.length <= LIST_MAX) return calls.map((_, index) => index);
	const failed = calls.flatMap((call, index) => (needsEye(call) ? [index] : []));
	const running = calls.flatMap((call, index) => (call.status === "running" ? [index] : []));
	const shownFailed = failed.slice(0, failedMax);
	return [...shownFailed, ...running.slice(-1)];
}

/** Bars on one time axis from the first start to the last end; undefined when start times are not known (a saved session). */
export function waterfallBars(calls: readonly NestedCall[], now: number, columns: number): string[] | undefined {
	const spans = calls.flatMap((call) => call.startedAt === undefined ? [] : [{ call, from: call.startedAt, to: call.startedAt + (call.durationMs ?? now - call.startedAt) }]);
	if (calls.length === 0 || spans.length < calls.length) return undefined;
	const start = Math.min(...spans.map((span) => span.from));
	const span = Math.max(1, Math.max(...spans.map((item) => item.to)) - start);
	const cols = Math.max(4, columns);
	return spans.map(({ call, from: begin, to: end }) => {
		const from = Math.floor(((begin - start) / span) * cols);
		const to = Math.max(from + 1, Math.ceil(((end - start) / span) * cols));
		const bar = call.status === "error" ? "✕" : call.status === "running" ? "▒" : "█";
		return " ".repeat(Math.min(from, cols - 1)) + bar.repeat(Math.max(1, Math.min(to, cols) - Math.min(from, cols - 1))) + " ".repeat(Math.max(0, cols - Math.min(to, cols)));
	});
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

/** The first line of what a failed call said, for the line under it; undefined when it said nothing. */
export function failureGist(call: NestedCall): string | undefined {
	if (call.status !== "error") return undefined;
	const line = (call.error ?? call.output ?? "").split("\n").map((part) => part.trim()).find((part) => part.length > 0);
	return line;
}

/** Below this width the cells view leaves out `overlap`: the room goes to the command. */
export const OVERLAP_MIN_WIDTH = 100;

export const callTime = (call: NestedCall, now: number): string | undefined => {
	const ms = call.status === "running" && call.startedAt !== undefined ? now - call.startedAt : call.durationMs;
	return ms === undefined ? undefined : formatTime(ms);
};
