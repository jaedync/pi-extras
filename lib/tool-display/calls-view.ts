/**
 * A list of calls under a row, the way a browser's network panel lists
 * requests: one aligned line per call with its state glyph, its name, what it
 * worked on, a timing bar and its time. The bars share one time axis, so
 * calls that ran together overlap like a waterfall and a slow one stands out.
 * Codemode's nested calls and a swarm's agents both draw through this.
 *
 *   ● read   lib/tool-display/codemode.ts      ━╸─────────────────   40ms
 *   ● bash   git log --oneline -20             ━━━╸────────────────  394ms
 *   ⠂ fetch  https://developer.chrome.com/…    ━━━━━━━━━━━━━━━━━━━━   3.7s
 *   ● edit   lib/status-plus-footer.ts  exit 1 ╺─────────────────    30ms
 *     ╰ Could not find edits[0] in lib/status-plus-footer.ts.
 *
 * Every line keeps its columns from frame to frame: a call's line only
 * changes its glyph, bar and time, and a list never wraps. While calls run
 * the axis ends at a round time ahead of the slowest call (1s, 2s, 5s, …),
 * so bars move in steps instead of shrinking on every frame.
 */
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { formatTime, SLOW_MS, stateGlyph, type BandPhase, type Motion, type Seg } from "../band/band.ts";
import { BULLET_GLYPH, glyphAt, JOB_ANIMATION } from "../band/glyph.ts";
import type { BandTheme } from "../band/palette.ts";

export type ItemState = "queued" | "running" | "ok" | "error" | "cancelled" | "unfinished";

export interface ListItem {
	/** Stable across frames. */
	readonly key: string;
	readonly state: ItemState;
	/** The tool (`read`) or an agent's role (`scout`). */
	readonly name: string;
	/** What it worked on: a path, a command, a URL, an agent's name. */
	readonly target?: string;
	/** Paths keep their end (the file's name) when cut; commands keep their start. */
	readonly cutStart?: boolean;
	/** Milliseconds after the list started; places the call's bar. */
	readonly startMs?: number;
	/** Milliseconds after the list started; absent while it runs. */
	readonly endMs?: number;
	/** How long it took, when no start is known (a session saved before start times were kept). */
	readonly durationMs?: number;
	/** A word before the bar: `exit 2`, `verified`. */
	readonly tag?: Seg;
	/** The line under the call: what a failure said. */
	readonly note?: Seg;
}

export interface ListOptions {
	readonly width: number;
	/** Columns before the glyph. */
	readonly indent: number;
	/** Milliseconds since the list started: running calls' bars and times. */
	readonly nowMs: number;
	readonly motion: Motion;
	/** More items than this fold to the first and last FOLD_EDGE and every call that needs an eye. */
	readonly foldAt?: number;
	/** How hidden items are named in the fold line, one and many: `["call", "calls"]`, `["agent", "agents"]`. */
	readonly noun?: readonly [string, string];
	/**
	 * A collapsed row's list: more items than this show only the ones that need an eye (with
	 * their notes) and, while the list runs, the newest running one; one summary line stands
	 * for the rest, with a bar for when they ran and the slowest of them named.
	 */
	readonly compactAt?: number;
}

/** Calls shown at each end of a folded list. */
export const FOLD_EDGE = 4;
/** The widest name column; longer names are cut. */
const NAME_MAX = 14;
const TIME_WIDTH = 6;
/** Round axis ends while calls run, so bars move in steps. */
const AXIS_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1_800, 3_600].map((seconds) => seconds * 1_000);

const STATE_PHASE: Record<ItemState, (elapsedMs: number) => BandPhase> = {
	queued: () => ({ kind: "queued" }),
	running: (elapsedMs) => ({ kind: "running", elapsedMs }),
	ok: () => ({ kind: "done", outcome: "ok", sinceMs: Number.POSITIVE_INFINITY }),
	error: () => ({ kind: "done", outcome: "fail", sinceMs: Number.POSITIVE_INFINITY }),
	cancelled: () => ({ kind: "done", outcome: "aborted", sinceMs: Number.POSITIVE_INFINITY }),
	unfinished: () => ({ kind: "done", outcome: "timeout", sinceMs: Number.POSITIVE_INFINITY }),
};
const BAR_COLOR: Record<ItemState, string> = { queued: "dim", running: "accent", ok: "muted", error: "error", cancelled: "dim", unfinished: "warning" };

/** Calls that did not end well: failed, stopped, or never ended. */
export const needsEye = (item: ListItem): boolean => item.state === "error" || item.state === "cancelled" || item.state === "unfinished";

/** Bar columns for a list this wide; narrow lists leave the bar out and give the room to the target. */
export function barWidth(width: number): number {
	return width >= 110 ? 20 : width >= 90 ? 16 : width >= 70 ? 10 : 0;
}

/** The round time at or after `ms`, for a live axis. */
export function axisEnd(ms: number): number {
	return AXIS_STEPS.find((step) => step >= ms) ?? Math.ceil(ms / 3_600_000) * 3_600_000;
}

const endOf = (item: ListItem, nowMs: number): number | undefined =>
	item.startMs === undefined ? undefined : item.endMs ?? (item.state === "running" || item.state === "queued" ? nowMs : item.startMs + (item.durationMs ?? 0));

/** The time a call's line shows: its own so far while it runs, else how long it took. */
function timeOf(item: ListItem, nowMs: number): Seg | undefined {
	if (item.state === "running") return item.startMs === undefined ? undefined : { text: formatTime(Math.max(0, nowMs - item.startMs)), color: "text" };
	const ms = item.endMs !== undefined && item.startMs !== undefined ? item.endMs - item.startMs : item.durationMs;
	if (ms === undefined) return undefined;
	return { text: formatTime(ms), color: item.state === "error" ? "error" : ms >= SLOW_MS ? "mdHeading" : "muted" };
}

/**
 * A bar in half-cell steps: `━` a whole cell, `╸` its left half, `╺` its
 * right half, on a faint track. A call always shows at least half a cell.
 */
export function barText(startMs: number, endMs: number, axisMs: number, cells: number): { track: string; bar: string; from: number; to: number } {
	const halves = cells * 2;
	const scale = axisMs > 0 ? halves / axisMs : 0;
	const a = Math.min(halves - 1, Math.max(0, Math.floor(startMs * scale)));
	const b = Math.min(halves, Math.max(a + 1, Math.ceil(endMs * scale)));
	let bar = "";
	let from = -1;
	let to = -1;
	for (let cell = 0; cell < cells; cell++) {
		const left = 2 * cell >= a && 2 * cell < b;
		const right = 2 * cell + 1 >= a && 2 * cell + 1 < b;
		if (left || right) {
			if (from < 0) from = cell;
			to = cell + 1;
			bar += left && right ? "━" : left ? "╸" : "╺";
		}
	}
	return { track: "─", bar, from, to };
}

const paint = (theme: BandTheme, color: string, text: string): string => {
	if (!text) return "";
	try { return theme.fg(color, text); } catch { return text; }
};

/** `text` cut to `room` columns; from the start when `fromStart`, so a path keeps its file's name. */
function fit(text: string, room: number, fromStart = false): string {
	if (room <= 0) return "";
	if (visibleWidth(text) <= room) return text;
	if (room === 1) return "…";
	if (!fromStart) return truncateToWidth(text, room, "…");
	let kept = text;
	while (kept.length > 0 && visibleWidth(kept) > room - 1) kept = kept.slice(1);
	return `…${kept}`;
}

interface Columns {
	readonly name: number;
	readonly tag: number;
	readonly bar: number;
	readonly time: number;
	readonly axisMs: number;
}

function columnsOf(items: readonly ListItem[], options: ListOptions): Columns {
	const timed = items.filter((item) => item.startMs !== undefined);
	const ends = timed.map((item) => endOf(item, options.nowMs) ?? 0);
	const live = items.some((item) => item.state === "running" || item.state === "queued");
	const last = Math.max(1, ...ends);
	const axisMs = live ? axisEnd(Math.max(last, options.nowMs)) : last;
	const name = Math.min(NAME_MAX, Math.max(1, ...items.map((item) => visibleWidth(item.name))));
	const tag = Math.max(0, ...items.map((item) => (item.tag ? visibleWidth(item.tag.text) : 0)));
	const anyTime = items.some((item) => item.startMs !== undefined || item.durationMs !== undefined);
	// A bar needs start times; without them the list keeps only the times.
	let bar = timed.length > 0 ? barWidth(options.width) : 0;
	// The target keeps at least a third of the line; the bar gives way first, then the tag.
	const fixed = () => options.indent + 2 + name + 2 + (tag ? tag + 1 : 0) + (bar ? bar + 2 : 0) + (anyTime ? TIME_WIDTH : 0);
	if (bar > 0 && options.width - fixed() < options.width / 3) bar = 0;
	return { name, tag: options.width - fixed() < 8 ? 0 : tag, bar, time: anyTime ? TIME_WIDTH : 0, axisMs };
}

function itemLine(theme: BandTheme, item: ListItem, columns: Columns, options: ListOptions): string {
	const elapsed = item.startMs === undefined ? 0 : Math.max(0, options.nowMs - item.startMs);
	const shared = stateGlyph(theme, STATE_PHASE[item.state](elapsed), options.motion, item.name);
	// A row's own band shows that it runs; a line in a list has only its glyph, so a still dot turns, as a shell job's does.
	const glyph = item.state === "running" && options.motion === "full" && shared.text === BULLET_GLYPH ? { ...shared, text: glyphAt(JOB_ANIMATION, elapsed) } : shared;
	const pad = " ".repeat(options.indent);
	const name = fit(item.name, columns.name);
	const right: string[] = [];
	let rightWidth = 0;
	if (columns.tag > 0) {
		const tag = item.tag ? fit(item.tag.text, columns.tag) : "";
		right.push(" ".repeat(columns.tag - visibleWidth(tag)) + paint(theme, item.tag?.color ?? "dim", tag) + " ");
		rightWidth += columns.tag + 1;
	}
	if (columns.bar > 0) {
		const end = endOf(item, options.nowMs);
		if (item.startMs !== undefined && end !== undefined) {
			const drawn = barText(item.startMs, end, columns.axisMs, columns.bar);
			right.push(paint(theme, "border", drawn.track.repeat(drawn.from)) + paint(theme, BAR_COLOR[item.state], drawn.bar) + paint(theme, "border", drawn.track.repeat(columns.bar - drawn.to)) + "  ");
		} else right.push(" ".repeat(columns.bar + 2));
		rightWidth += columns.bar + 2;
	}
	if (columns.time > 0) {
		const time = timeOf(item, options.nowMs);
		right.push(" ".repeat(Math.max(0, columns.time - visibleWidth(time?.text ?? ""))) + (time ? paint(theme, time.color, time.text) : ""));
		rightWidth += columns.time;
	}
	const room = options.width - options.indent - 2 - columns.name - 2 - rightWidth - 1;
	const target = fit((item.target ?? "").replace(/\s+/g, " ").trim(), room, item.cutStart === true);
	const gap = Math.max(0, room - visibleWidth(target));
	const quiet = item.state === "cancelled" || item.state === "queued";
	const line = pad + paint(theme, glyph.color, glyph.text) + " "
		+ paint(theme, quiet ? "dim" : "muted", name) + " ".repeat(columns.name - visibleWidth(name) + 2)
		+ paint(theme, quiet ? "dim" : "toolOutput", target) + " ".repeat(gap + 1) + right.join("");
	return truncateToWidth(line, options.width, "");
}

function noteLine(theme: BandTheme, note: Seg, options: ListOptions): string {
	const lead = " ".repeat(options.indent + 2);
	const room = options.width - visibleWidth(lead) - 2 - 1;
	return truncateToWidth(lead + paint(theme, "dim", "╰ ") + paint(theme, note.color, fit(note.text.replace(/\s+/g, " ").trim(), room)), options.width, "");
}

/** Half-cell steps of the union of the items' times, as one bar. */
function mergedBar(items: readonly ListItem[], columns: Columns, nowMs: number): { text: string; color: string } | undefined {
	const cells = columns.bar;
	const timed = items.filter((item) => item.startMs !== undefined);
	if (cells === 0 || timed.length === 0) return undefined;
	const halves = new Array<boolean>(cells * 2).fill(false);
	const scale = columns.axisMs > 0 ? (cells * 2) / columns.axisMs : 0;
	for (const item of timed) {
		const startMs = item.startMs ?? 0;
		const a = Math.min(cells * 2 - 1, Math.max(0, Math.floor(startMs * scale)));
		const b = Math.min(cells * 2, Math.max(a + 1, Math.ceil((endOf(item, nowMs) ?? startMs) * scale)));
		for (let half = a; half < b; half++) halves[half] = true;
	}
	let text = "";
	for (let cell = 0; cell < cells; cell++) {
		const left = halves[2 * cell] === true, right = halves[2 * cell + 1] === true;
		text += left && right ? "━" : left ? "╸" : right ? "╺" : "─";
	}
	return { text, color: items.some((item) => item.state === "running") ? "accent" : "muted" };
}

/** The slowest of some items and how long it took (so far, while it runs). */
function slowest(items: readonly ListItem[], nowMs: number): { item: ListItem; ms: number } | undefined {
	let best: { item: ListItem; ms: number } | undefined;
	for (const item of items) {
		const ms = item.startMs !== undefined ? (endOf(item, nowMs) ?? item.startMs) - item.startMs : item.durationMs;
		if (ms !== undefined && (!best || ms > best.ms)) best = { item, ms };
	}
	return best;
}

/**
 * The line that stands for calls a collapsed list leaves out: how many, the
 * slowest of them, one bar for when they ran, and the time they spanned.
 */
function summaryLine(theme: BandTheme, hidden: readonly ListItem[], others: number, columns: Columns, options: ListOptions): string {
	const [one, many] = options.noun ?? ["call", "calls"];
	const running = hidden.filter((item) => item.state === "running").length;
	const count = `${hidden.length}${others > 0 ? " more" : ""} ${hidden.length === 1 ? one : many}${running > 0 ? `, ${running} running` : ""}`;
	const slow = hidden.length > 1 ? slowest(hidden, options.nowMs) : undefined;
	const bar = mergedBar(hidden, columns, options.nowMs);
	const starts = hidden.flatMap((item) => (item.startMs === undefined ? [] : [item.startMs]));
	const ends = hidden.flatMap((item) => { const end = endOf(item, options.nowMs); return end === undefined ? [] : [end]; });
	const span = starts.length > 0 && ends.length > 0 ? Math.max(...ends) - Math.min(...starts) : slow?.ms;
	const time = span === undefined ? "" : formatTime(span);
	const rightWidth = (columns.tag ? columns.tag + 1 : 0) + (columns.bar ? columns.bar + 2 : 0) + columns.time;
	const room = options.width - options.indent - 2 - rightWidth - 1;
	const slowText = slow ? ` · slowest ${slow.item.name}${slow.item.target ? ` ${slow.item.target.replace(/\s+/g, " ").trim()}` : ""}` : "";
	const words = fit(`${count}${slowText}`, room);
	const right = (columns.tag ? " ".repeat(columns.tag + 1) : "")
		+ (columns.bar ? (bar ? paint(theme, bar.color, bar.text) : " ".repeat(columns.bar)) + "  " : "")
		+ (columns.time ? " ".repeat(Math.max(0, columns.time - time.length)) + paint(theme, "muted", time) : "");
	const line = " ".repeat(options.indent) + paint(theme, "dim", "⋯") + " " + paint(theme, "muted", words) + " ".repeat(Math.max(0, room - visibleWidth(words)) + 1) + right;
	return truncateToWidth(line, options.width, "");
}

function foldLine(theme: BandTheme, hidden: readonly ListItem[], options: ListOptions): string {
	const running = hidden.filter((item) => item.state === "running").length;
	const [one, many] = options.noun ?? ["call", "calls"];
	const words = `${hidden.length} more ${hidden.length === 1 ? one : many}${running > 0 ? `, ${running} running` : ""}`;
	return truncateToWidth(`${" ".repeat(options.indent)}${paint(theme, "dim", `⋯ ${words}`)}`, options.width, "");
}

/** Which items a list shows: all of them, or past `foldAt` the first and last FOLD_EDGE and every one that needs an eye or runs. */
export function shownItems(items: readonly ListItem[], foldAt: number | undefined): boolean[] {
	if (foldAt === undefined || items.length <= foldAt) return items.map(() => true);
	return items.map((item, index) => index < FOLD_EDGE || index >= items.length - FOLD_EDGE || needsEye(item) || item.state === "running");
}

/** Which items a collapsed list shows on their own lines: the ones that need an eye, then the newest running one. */
export function featuredItems(items: readonly ListItem[], compactAt: number | undefined): boolean[] {
	if (compactAt === undefined || items.length <= compactAt) return items.map(() => true);
	const newest = items.findLastIndex((item) => item.state === "running");
	return items.map((item, index) => needsEye(item) || index === newest);
}

export function listLines(theme: BandTheme, items: readonly ListItem[], options: ListOptions): string[] {
	if (items.length === 0 || options.width <= 0) return [];
	const columns = columnsOf(items, options);
	if (options.compactAt !== undefined && items.length > options.compactAt) {
		const featured = featuredItems(items, options.compactAt);
		const lines = items.flatMap((item, index) => !featured[index] ? [] : [itemLine(theme, item, columns, options), ...(item.note ? [noteLine(theme, item.note, options)] : [])]);
		const hidden = items.filter((_, index) => !featured[index]);
		return hidden.length > 0 ? [...lines, summaryLine(theme, hidden, items.length - hidden.length, columns, options)] : lines;
	}
	const shown = shownItems(items, options.foldAt);
	const lines: string[] = [];
	let hidden: ListItem[] = [];
	items.forEach((item, index) => {
		if (!shown[index]) { hidden.push(item); return; }
		if (hidden.length > 0) { lines.push(foldLine(theme, hidden, options)); hidden = []; }
		lines.push(itemLine(theme, item, columns, options));
		if (item.note) lines.push(noteLine(theme, item.note, options));
	});
	if (hidden.length > 0) lines.push(foldLine(theme, hidden, options));
	return lines;
}
