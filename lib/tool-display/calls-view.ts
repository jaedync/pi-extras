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
import { stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { truncateStart } from "../ansi.ts";
import { formatTime, SLOW_MS, stateGlyph, type BandPhase, type Motion, type Seg } from "../band/band.ts";
import { BULLET_GLYPH, glyphAt, JOB_ANIMATION } from "../band/glyph.ts";
import type { BandTheme } from "../band/palette.ts";
import { sanitize } from "./format.ts";

/** Hollow dot for queued / not-run items, distinct from filled done bullets. */
export const QUEUED_GLYPH = "○";

const cleanText = (text: string): string => sanitize(stripTerminalSequences(text)).replace(/\s+/g, " ").trim();
const finite = (value: number | undefined): value is number => typeof value === "number" && Number.isFinite(value);

export type ItemState = "queued" | "running" | "ok" | "error" | "cancelled" | "unfinished";
export type CompactMode = "latest" | "slowest" | "salience";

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
	/** Underlying call count when this row represents a collapsed burst (default 1). */
	readonly weight?: number;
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
	 * A collapsed row's list: when more than `compactAt` items exist, compacts according to
	 * `compactMode` (default `"latest"`): keeps the latest `compactAt` calls plus any that
	 * need an eye (with their notes), placing the `⋯ N earlier` summary above the shown calls
	 * so new calls scroll in at the bottom like a terminal tail.
	 */
	readonly compactAt?: number;
	/** `"latest"` (default): rolling tail; `"slowest"`: 2 longest; `"salience"`: collapse homogeneous read/grep bursts past `compactAt` while pinning mutations and errors. */
	readonly compactMode?: CompactMode;
	/** Show staggered waterfall bars on all multi-call lists and parallel wave (`╭│╰`) / error-recovery (`↳`) connectors at `>= 80` cols. */
	readonly showTopology?: boolean;
	/** The widest name column. */
	readonly nameMax?: number;
	/** Bars only when calls waited together: at once for OVERLAP_MS, in a list of SPAN_MS. Otherwise the target gets their room. */
	readonly quietBars?: boolean;
	/** Wrap error/failure notes across multiple lines (expanded view) instead of cutting to one line. */
	readonly wrapNotes?: boolean;
}

/** Calls shown at each end of a folded list. */
export const FOLD_EDGE = 4;
/** Longest non-eye calls shown before the summary line in a collapsed list. */
const COMPACT_FEATURED = 2;
/** Blank columns between a status/failure tag and the timing bar or time column. */
const TAG_GAP = 2;
/** The widest name column, unless the list says otherwise; longer names are cut. */
const NAME_MAX = 14;
const TIME_WIDTH = 6;
/** With `quietBars`: a list over sooner than this was not waited for, and a shorter overlap shows as nothing. */
const SPAN_MS = 1_000;
const OVERLAP_MS = 100;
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
	const safe = Number.isFinite(ms) && ms > 0 ? ms : 1;
	return AXIS_STEPS.find((step) => step >= safe) ?? Math.ceil(safe / 3_600_000) * 3_600_000;
}

const endOf = (item: ListItem, nowMs: number): number | undefined => {
	if (!finite(item.startMs)) return undefined;
	if (finite(item.endMs)) return item.endMs;
	if (item.state === "running" || item.state === "queued") return finite(nowMs) ? nowMs : item.startMs;
	return item.startMs + (finite(item.durationMs) ? item.durationMs : 0);
};

const durationOf = (item: ListItem, nowMs: number): number | undefined => {
	if (item.state === "running") return finite(item.startMs) && finite(nowMs) ? Math.max(0, nowMs - item.startMs) : undefined;
	if (finite(item.startMs) && finite(item.endMs)) return Math.max(0, item.endMs - item.startMs);
	return finite(item.durationMs) ? Math.max(0, item.durationMs) : undefined;
};

/** True when at least two timed calls ran at the same time (overlap > 0ms, or 2+ running now). */
export function hasOverlap(items: readonly ListItem[], nowMs: number): boolean {
	if (items.filter((item) => item.state === "running" && finite(item.startMs)).length >= 2) return true;
	const spans = items
		.flatMap((item) => {
			if (!finite(item.startMs)) return [];
			const end = endOf(item, nowMs);
			return finite(end) ? [{ start: item.startMs, end }] : [];
		})
		.sort((a, b) => a.start - b.start || a.end - b.end);
	if (spans.length < 2) return false;
	let maxEnd = spans[0]?.end ?? 0;
	for (let index = 1; index < spans.length; index++) {
		const span = spans[index];
		if (!span) continue;
		if (span.start < maxEnd) return true;
		if (span.end > maxEnd) maxEnd = span.end;
	}
	return false;
}

/** True when two calls ran at once long enough, in a list long enough, for a bar to say something. */
function waitedTogether(items: readonly ListItem[], nowMs: number): boolean {
	const spans = items
		.flatMap((item) => {
			const end = endOf(item, nowMs);
			return finite(item.startMs) && finite(end) ? [{ start: item.startMs, end }] : [];
		})
		.sort((a, b) => a.start - b.start);
	let last = Number.NEGATIVE_INFINITY;
	let together = 0;
	for (const span of spans) {
		together = Math.max(together, Math.min(last, span.end) - span.start);
		last = Math.max(last, span.end);
	}
	return last >= SPAN_MS && together >= OVERLAP_MS;
}

interface DurationStats {
	readonly count: number;
	readonly medianMs: number;
	readonly maxMs: number;
}

function durationStats(items: readonly ListItem[], nowMs: number): DurationStats {
	const values = items
		.flatMap((item) => {
			const ms = durationOf(item, nowMs);
			return ms === undefined ? [] : [ms];
		})
		.sort((a, b) => a - b);
	if (values.length === 0) return { count: 0, medianMs: 0, maxMs: 0 };
	const mid = Math.floor(values.length / 2);
	const medianMs = values.length % 2 === 1 ? (values[mid] ?? 0) : ((values[mid - 1] ?? 0) + (values[mid] ?? 0)) / 2;
	return { count: values.length, medianMs, maxMs: values.at(-1) ?? 0 };
}

/** Amber highlights only real slow outliers (>= 2x median) or the single slowest call (>= 1.5x median), always >= SLOW_MS. */
function isSlowOutlier(ms: number, stats: DurationStats): boolean {
	if (ms < SLOW_MS) return false;
	if (stats.count <= 1) return true;
	if (ms >= stats.medianMs * 2) return true;
	return ms === stats.maxMs && stats.maxMs >= stats.medianMs * 1.5;
}

/** The time a call's line shows: its own so far while it runs, else how long it took. */
function timeOf(item: ListItem, nowMs: number, stats: DurationStats): Seg | undefined {
	const ms = durationOf(item, nowMs);
	if (ms === undefined) return undefined;
	if (item.state === "running") return { text: formatTime(ms), color: isSlowOutlier(ms, stats) ? "mdHeading" : "text" };
	return { text: formatTime(ms), color: item.state === "error" ? "error" : isSlowOutlier(ms, stats) ? "mdHeading" : "muted" };
}

/**
 * A bar in half-cell steps: `━` a whole cell, `╸` its left half, `╺` its
 * right half, on a faint track. A call always shows at least half a cell.
 */
export function barText(startMs: number, endMs: number, axisMs: number, cells: number): { track: string; bar: string; from: number; to: number } {
	if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || !Number.isFinite(axisMs) || !Number.isFinite(cells) || cells <= 0) {
		return { track: "─", bar: "", from: 0, to: 0 };
	}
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
	return from < 0 ? { track: "─", bar: "", from: 0, to: 0 } : { track: "─", bar, from, to };
}

const paint = (theme: BandTheme, color: string, text: string): string => {
	if (!text) return "";
	try { return theme.fg(color, text); } catch { return text; }
};

/** `text` cut to `room` columns; from the start when `fromStart`, so a path keeps its file's name without splitting surrogate pairs. */
function fit(text: string, room: number, fromStart = false): string {
	if (room <= 0) return "";
	if (visibleWidth(text) <= room) return text;
	if (room === 1) return "…";
	return fromStart ? truncateStart(text, room, "…") : truncateToWidth(text, room, "…");
}

interface Columns {
	readonly name: number;
	readonly tag: number;
	readonly bar: number;
	readonly time: number;
	readonly axisMs: number;
	readonly durationOnlyBars: boolean;
	readonly topoGutter: number;
	readonly stats: DurationStats;
}

const READ_BURST_TOOLS = new Set(["read", "grep", "find", "ls", "glob", "fetch_content", "pull_link", "web_search", "kagi_search", "gov_search"]);
const PINNED_TOOLS = new Set(["edit", "write", "apply_patch", "bash", "shell", "subagent", "swarm", "shell_job_start", "message", "publish", "postbox_send", "postbox_ask", "postbox_publish", "artifact_publish", "artifact_ask"]);

/** Collapses consecutive runs of `>= 2` successful homogeneous read-only calls into one burst row. */
function collapseReadBursts(items: readonly ListItem[]): ListItem[] {
	const out: ListItem[] = [];
	let i = 0;
	while (i < items.length) {
		const first = items[i];
		if (!first) break;
		const tool = cleanText(first.name);
		if (first.state !== "ok" || !READ_BURST_TOOLS.has(tool)) {
			out.push(first);
			i++;
			continue;
		}
		let j = i + 1;
		while (j < items.length) {
			const next = items[j];
			if (!next || next.state !== "ok" || cleanText(next.name) !== tool) break;
			j++;
		}
		const count = j - i;
		if (count < 2) {
			out.push(first);
			i = j;
			continue;
		}
		const group = items.slice(i, j);
		const starts = group.flatMap((g) => (finite(g.startMs) ? [g.startMs] : []));
		const ends = group.flatMap((g) => {
			const e = endOf(g, 0);
			return finite(e) ? [e] : [];
		});
		const durs = group.flatMap((g) => (finite(g.durationMs) ? [g.durationMs] : []));
		const targets = group.map((g) => cleanText(g.target ?? "")).filter(Boolean);
		const firstTarget = targets[0] ?? "";
		const targetLabel = targets.length === 0 ? "" : targets.length === 1 ? firstTarget : `${firstTarget} +${targets.length - 1}`;
		const startMs = starts.length > 0 ? Math.min(...starts) : undefined;
		const endMs = ends.length > 0 ? Math.max(...ends) : undefined;
		const durationMs = startMs !== undefined && endMs !== undefined ? Math.max(0, endMs - startMs)
			// Without start times they may have run at once, so only the longest is sure.
			: durs.length > 0 ? Math.max(...durs) : undefined;
		out.push({
			key: `burst:${first.key}:${count}`,
			state: "ok",
			name: `${tool} ×${count}`,
			weight: count,
			...(targetLabel ? { target: targetLabel } : {}),
			...(startMs !== undefined ? { startMs } : {}),
			...(endMs !== undefined ? { endMs } : {}),
			...(durationMs !== undefined ? { durationMs } : {}),
		});
		i = j;
	}
	return out;
}

/** Minimum list width for 2-col topology brackets (`74` keeps them in 80-col terminals after body/sheet margins). */
const TOPO_MIN_WIDTH = 74;

/** Computes a 2-column topology prefix (`╭ `, `│ `, `╰ ` for concurrent overlapping waves, `↳ ` right after an error). */
function topologyPrefixes(items: readonly ListItem[], nowMs: number, enabled: boolean, width: number): readonly Seg[] | undefined {
	if (!enabled || width < TOPO_MIN_WIDTH || items.length < 2) return undefined;
	const marks: Array<Seg | undefined> = items.map(() => undefined);
	// Detect contiguous overlapping waves in display order
	let i = 0;
	while (i < items.length) {
		const cur = items[i];
		const st = cur?.startMs;
		const en = cur ? endOf(cur, nowMs) : undefined;
		if (!finite(st) || !finite(en)) { i++; continue; }
		let maxEnd = en;
		let j = i + 1;
		while (j < items.length) {
			const next = items[j];
			const nst = next?.startMs;
			const nen = next ? endOf(next, nowMs) : undefined;
			if (!finite(nst) || !finite(nen) || nst >= maxEnd) break;
			if (nen > maxEnd) maxEnd = nen;
			j++;
		}
		if (j - i >= 2) {
			marks[i] = { text: "╭ ", color: "accent" };
			for (let k = i + 1; k < j - 1; k++) marks[k] = { text: "│ ", color: "accent" };
			marks[j - 1] = { text: "╰ ", color: "accent" };
		}
		i = j;
	}
	// Mark immediate recovery calls following an error when not already inside a wave bracket
	for (let k = 1; k < items.length; k++) {
		if (items[k - 1]?.state === "error" && marks[k] === undefined) {
			marks[k] = { text: "↳ ", color: "accent" };
		}
	}
	if (!marks.some((m) => m !== undefined)) return undefined;
	return marks.map((m) => m ?? { text: "  ", color: "dim" });
}

function columnsOf(items: readonly ListItem[], options: ListOptions, topoGutter = 0): Columns {
	const nowMs = finite(options.nowMs) ? options.nowMs : 0;
	const timed = items.filter((item) => finite(item.startMs) && finite(endOf(item, nowMs)));
	const ends = timed.map((item) => endOf(item, nowMs) ?? 0).filter(finite);
	const live = items.some((item) => item.state === "running" || item.state === "queued");
	const last = Math.max(1, ...ends);
	const stats = durationStats(items, nowMs);
	const durationOnlyBars = options.showTopology === true && timed.length < 2 && items.length >= 2 && stats.maxMs > 0;
	const axisMs = durationOnlyBars ? stats.maxMs : live ? axisEnd(Math.max(last, nowMs)) : last;
	const name = Math.min(options.nameMax ?? NAME_MAX, Math.max(1, ...items.map((item) => visibleWidth(cleanText(item.name)))));
	const tag = Math.max(0, ...items.map((item) => (item.tag ? visibleWidth(cleanText(item.tag.text)) : 0)));
	const anyTime = items.some((item) => durationOf(item, nowMs) !== undefined);
	// In topology mode, show waterfall bars for any multi-call list (overlapping or staggered, plus duration-only fallback); otherwise only on overlap.
	const wantsBar = options.showTopology === true
		? (timed.length >= 2 || durationOnlyBars)
		: options.quietBars ? waitedTogether(timed, nowMs) : hasOverlap(timed, nowMs);
	let bar = wantsBar ? barWidth(options.width) : 0;
	// The target keeps at least a third of the line; the bar gives way first, then the tag.
	const fixed = () => options.indent + topoGutter + 2 + name + 2 + (tag ? tag + TAG_GAP : 0) + (bar ? bar + 2 : 0) + (anyTime ? TIME_WIDTH : 0);
	if (bar > 0 && options.width - fixed() < options.width / 3) bar = 0;
	return { name, tag: options.width - fixed() < 8 ? 0 : tag, bar, time: anyTime ? TIME_WIDTH : 0, axisMs, durationOnlyBars, topoGutter, stats };
}

function itemGlyph(theme: BandTheme, item: ListItem, options: ListOptions): Seg {
	const nowMs = finite(options.nowMs) ? options.nowMs : 0;
	// All running rows share one synced spinner driven by the list's clock; queued rows use a distinct hollow circle.
	if (item.state === "running") {
		return { text: options.motion === "full" ? glyphAt(JOB_ANIMATION, nowMs) : BULLET_GLYPH, color: "accent" };
	}
	if (item.state === "queued") return { text: QUEUED_GLYPH, color: "dim" };
	return stateGlyph(theme, STATE_PHASE[item.state](0), options.motion, cleanText(item.name));
}

function itemLine(theme: BandTheme, item: ListItem, columns: Columns, options: ListOptions, topo?: Seg): string {
	const nowMs = finite(options.nowMs) ? options.nowMs : 0;
	const glyph = itemGlyph(theme, item, options);
	const pad = " ".repeat(options.indent) + (topo ? paint(theme, topo.color, topo.text) : "");
	const name = fit(cleanText(item.name), columns.name);
	const right: string[] = [];
	let rightWidth = 0;
	if (columns.tag > 0) {
		const tag = item.tag ? fit(cleanText(item.tag.text), columns.tag) : "";
		right.push(" ".repeat(columns.tag - visibleWidth(tag)) + paint(theme, item.tag?.color ?? "dim", tag) + " ".repeat(TAG_GAP));
		rightWidth += columns.tag + TAG_GAP;
	}
	if (columns.bar > 0) {
		const end = endOf(item, nowMs);
		if (finite(item.startMs) && finite(end)) {
			const drawn = barText(item.startMs, end, columns.axisMs, columns.bar);
			right.push(paint(theme, "border", drawn.track.repeat(drawn.from)) + paint(theme, BAR_COLOR[item.state], drawn.bar) + paint(theme, "border", drawn.track.repeat(Math.max(0, columns.bar - drawn.to))) + "  ");
		} else if (columns.durationOnlyBars) {
			const dur = durationOf(item, nowMs);
			if (dur !== undefined) {
				const drawn = barText(0, dur, columns.axisMs, columns.bar);
				right.push(paint(theme, BAR_COLOR[item.state], drawn.bar) + paint(theme, "border", drawn.track.repeat(Math.max(0, columns.bar - drawn.to))) + "  ");
			} else right.push(" ".repeat(columns.bar + 2));
		} else right.push(" ".repeat(columns.bar + 2));
		rightWidth += columns.bar + 2;
	}
	if (columns.time > 0) {
		const time = timeOf(item, nowMs, columns.stats);
		right.push(" ".repeat(Math.max(0, columns.time - visibleWidth(time?.text ?? ""))) + (time ? paint(theme, time.color, time.text) : ""));
		rightWidth += columns.time;
	}
	const room = options.width - options.indent - columns.topoGutter - 2 - columns.name - 2 - rightWidth - 1;
	const target = fit(cleanText(item.target ?? ""), room, item.cutStart === true);
	const gap = Math.max(0, room - visibleWidth(target));
	const quiet = item.state === "cancelled" || item.state === "queued";
	const line = pad + paint(theme, glyph.color, glyph.text) + " "
		+ paint(theme, quiet ? "dim" : "muted", name) + " ".repeat(columns.name - visibleWidth(name) + 2)
		+ paint(theme, quiet ? "dim" : "toolOutput", target) + " ".repeat(gap + 1) + right.join("");
	return truncateToWidth(line, options.width, "");
}

function noteLines(theme: BandTheme, note: Seg, options: ListOptions, topoGutter = 0): string[] {
	const lead = " ".repeat(options.indent + topoGutter + 2);
	const room = Math.max(1, options.width - visibleWidth(lead) - 2 - 1);
	const clean = cleanText(note.text);
	if (options.wrapNotes) {
		const wrapped = wrapTextWithAnsi(clean, room);
		return wrapped.map((part, index) => truncateToWidth(
			lead + (index === 0 ? paint(theme, "dim", "╰ ") : "  ") + paint(theme, note.color, part),
			options.width,
			"",
		));
	}
	return [truncateToWidth(lead + paint(theme, "dim", "╰ ") + paint(theme, note.color, fit(clean, room)), options.width, "")];
}

/** Half-cell steps of the union of the items' times, as one bar. */
function mergedBar(items: readonly ListItem[], columns: Columns, nowMs: number): { text: string; color: string } | undefined {
	const cells = columns.bar;
	const safeNow = finite(nowMs) ? nowMs : 0;
	const timed = items.filter((item) => finite(item.startMs) && finite(endOf(item, safeNow)));
	if (cells === 0 || timed.length === 0 || !finite(columns.axisMs)) return undefined;
	const halves = new Array<boolean>(cells * 2).fill(false);
	const scale = columns.axisMs > 0 ? (cells * 2) / columns.axisMs : 0;
	for (const item of timed) {
		const startMs = item.startMs ?? 0;
		const endMs = endOf(item, safeNow) ?? startMs;
		const a = Math.min(cells * 2 - 1, Math.max(0, Math.floor(startMs * scale)));
		const b = Math.min(cells * 2, Math.max(a + 1, Math.ceil(endMs * scale)));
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
		const ms = durationOf(item, nowMs);
		if (ms !== undefined && (!best || ms > best.ms)) best = { item, ms };
	}
	return best;
}

function totalWeight(items: readonly ListItem[]): number {
	return items.reduce((sum, item) => sum + (item.weight ?? 1), 0);
}

/** Per-state counts for hidden items in a fold or summary line: `11 ok`, `4 running, 2 queued`, `30 ok, 3 not run`. */
function stateCounts(items: readonly ListItem[]): string {
	let ok = 0, running = 0, queued = 0, notRun = 0, failed = 0, stopped = 0, unfinished = 0;
	for (const item of items) {
		const w = item.weight ?? 1;
		switch (item.state) {
			case "ok": ok += w; break;
			case "running": running += w; break;
			case "error": failed += w; break;
			case "cancelled": stopped += w; break;
			case "unfinished": unfinished += w; break;
			case "queued":
				if (item.tag?.text === "not run") notRun += w;
				else queued += w;
				break;
		}
	}
	return [
		ok && `${ok} ok`,
		running && `${running} running`,
		queued && `${queued} queued`,
		notRun && `${notRun} not run`,
		failed && `${failed} failed`,
		stopped && `${stopped} stopped`,
		unfinished && `${unfinished} unfinished`,
	].filter(Boolean).join(", ");
}

/**
 * The line that stands for calls a collapsed list leaves out: how many, their
 * state counts, the slowest hidden call and its own duration (never the group
 * span), plus a merged bar when the list shows bars.
 */
function summaryLine(theme: BandTheme, hidden: readonly ListItem[], others: number, columns: Columns, options: ListOptions, label: "earlier" | "more" = "earlier"): string {
	const [one, many] = options.noun ?? ["call", "calls"];
	const hiddenCount = totalWeight(hidden);
	const counts = stateCounts(hidden);
	const head = others > 0 ? `${hiddenCount} ${label}` : `${hiddenCount} ${hiddenCount === 1 ? one : many}`;
	const count = counts ? `${head} · ${counts}` : head;
	const slow = slowest(hidden, options.nowMs);
	const bar = mergedBar(hidden, columns, options.nowMs);
	const time = slow === undefined ? "" : formatTime(slow.ms);
	const timeColor = slow !== undefined && isSlowOutlier(slow.ms, columns.stats) ? "mdHeading" : "muted";
	const rightWidth = (columns.tag ? columns.tag + TAG_GAP : 0) + (columns.bar ? columns.bar + 2 : 0) + columns.time;
	const room = options.width - options.indent - 2 - rightWidth - 1;
	const slowText = slow && hiddenCount > 1 ? ` · slowest ${cleanText(slow.item.name)}${slow.item.target ? ` ${cleanText(slow.item.target)}` : ""}` : "";
	const words = fit(`${count}${slowText}`, room);
	const right = (columns.tag ? " ".repeat(columns.tag + TAG_GAP) : "")
		+ (columns.bar ? (bar ? paint(theme, bar.color, bar.text) : " ".repeat(columns.bar)) + "  " : "")
		+ (columns.time ? " ".repeat(Math.max(0, columns.time - time.length)) + paint(theme, timeColor, time) : "");
	const line = " ".repeat(options.indent) + paint(theme, "dim", "⋯") + " " + paint(theme, "muted", words) + " ".repeat(Math.max(0, room - visibleWidth(words)) + 1) + right;
	return truncateToWidth(line, options.width, "");
}

function foldLine(theme: BandTheme, hidden: readonly ListItem[], options: ListOptions): string {
	const hiddenCount = totalWeight(hidden);
	const counts = stateCounts(hidden);
	const words = counts ? `${hiddenCount} more · ${counts}` : `${hiddenCount} more`;
	return truncateToWidth(`${" ".repeat(options.indent)}${paint(theme, "dim", `⋯ ${words}`)}`, options.width, "");
}

/** Which items a list shows: all of them, or past `foldAt` the first and last FOLD_EDGE and every one that needs an eye or runs. */
export function shownItems(items: readonly ListItem[], foldAt: number | undefined): boolean[] {
	if (foldAt === undefined || items.length <= foldAt) return items.map(() => true);
	return items.map((item, index) => index < FOLD_EDGE || index >= items.length - FOLD_EDGE || needsEye(item) || item.state === "running");
}

/**
 * Which items a collapsed list shows on their own lines:
 * - `"latest"` (default): every item that needs an eye plus the latest `compactAt`
 *   non-queued calls (falling back to queued items if fewer than `compactAt` have started).
 * - `"slowest"`: every item that needs an eye plus up to COMPACT_FEATURED of the longest
 *   remaining calls (running calls first while live), leaving at least two items hidden.
 */
export function featuredItems(items: readonly ListItem[], compactAt: number | undefined, nowMs = 0, mode: CompactMode = "latest"): boolean[] {
	if (compactAt === undefined || items.length <= compactAt) return items.map(() => true);
	const picked = items.map((item) => needsEye(item));
	if (mode === "slowest") {
		const candidates = items
			.map((item, index) => ({ index, running: item.state === "running", ms: durationOf(item, nowMs) ?? -1 }))
			.filter((entry) => !picked[entry.index]);
		candidates.sort((a, b) => Number(b.running) - Number(a.running) || b.ms - a.ms || a.index - b.index);
		const want = Math.min(COMPACT_FEATURED, Math.max(0, candidates.length - 2));
		for (const entry of candidates.slice(0, want)) picked[entry.index] = true;
		return picked;
	}
	if (compactAt <= 0) return picked;
	const activeIndices: number[] = [];
	const waitingIndices: number[] = [];
	const notRunIndices: number[] = [];
	for (let index = 0; index < items.length; index++) {
		const item = items[index];
		if (!item) continue;
		if (item.state !== "queued") activeIndices.push(index);
		else if (item.tag?.text === "not run") notRunIndices.push(index);
		else waitingIndices.push(index);
	}
	const latestActive = activeIndices.slice(-compactAt);
	for (const index of latestActive) picked[index] = true;
	let remaining = compactAt - latestActive.length;
	if (remaining > 0) {
		const padWaiting = waitingIndices.slice(-remaining);
		for (const index of padWaiting) picked[index] = true;
		remaining -= padWaiting.length;
	}
	if (remaining > 0) {
		for (const index of notRunIndices.slice(-remaining)) picked[index] = true;
	}
	return picked;
}

function salienceFeatured(items: readonly ListItem[], compactAt: number): boolean[] {
	const picked = items.map((item) => needsEye(item));
	if (compactAt <= 0) return picked;
	// Prefer mutations/exec/agent calls and running items over reads, capped cleanly at compactAt (most recent first if > compactAt).
	const priority: number[] = [];
	const secondary: number[] = [];
	for (let i = 0; i < items.length; i++) {
		if (picked[i]) continue;
		const item = items[i];
		if (!item) continue;
		if (item.state === "running" || PINNED_TOOLS.has(cleanText(item.name))) priority.push(i);
		else secondary.push(i);
	}
	const keepPriority = priority.slice(-compactAt);
	for (const idx of keepPriority) picked[idx] = true;
	const left = compactAt - keepPriority.length;
	if (left > 0) {
		for (const idx of secondary.slice(-left)) picked[idx] = true;
	}
	return picked;
}

/** A summary takes a line of its own, so it never stands for a single one. */
const showLoneHidden = (picked: readonly boolean[]): readonly boolean[] => (picked.filter((shown) => !shown).length === 1 ? picked.map(() => true) : picked);

export function listLines(theme: BandTheme, items: readonly ListItem[], options: ListOptions): string[] {
	if (items.length === 0 || options.width <= 0) return [];
	const mode = options.compactMode ?? "latest";
	const working = options.compactAt !== undefined && items.length > options.compactAt && mode === "salience"
		? collapseReadBursts(items)
		: items;
	const nowMs = finite(options.nowMs) ? options.nowMs : 0;
	if (options.compactAt !== undefined && working.length > options.compactAt) {
		const featured = mode === "salience"
			? showLoneHidden(salienceFeatured(working, options.compactAt))
			: featuredItems(working, options.compactAt, options.nowMs, mode);
		const visible = working.filter((_, index) => featured[index]);
		const hidden = working.filter((_, index) => !featured[index]);
		// Compute topology brackets strictly on visible rows so brackets never dangle into a collapsed summary.
		const topo = topologyPrefixes(visible, nowMs, options.showTopology === true, options.width);
		const columns = columnsOf(working, options, topo ? 2 : 0);
		const lines = visible.flatMap((item, visIndex) => [
			itemLine(theme, item, columns, options, topo?.[visIndex]),
			...(item.note ? noteLines(theme, item.note, options, columns.topoGutter) : []),
		]);
		if (hidden.length === 0) return lines;
		if (mode === "slowest") return [...lines, summaryLine(theme, hidden, visible.length, columns, options, "more")];
		return [summaryLine(theme, hidden, visible.length, columns, options, "earlier"), ...lines];
	}
	const shown = shownItems(working, options.foldAt);
	// Compute topology brackets per contiguous visible segment so brackets never cross a fold line.
	const topoByIndex: Array<Seg | undefined> = working.map(() => undefined);
	let anyTopo = false;
	let segStart = 0;
	while (segStart < working.length) {
		if (!shown[segStart]) { segStart++; continue; }
		let segEnd = segStart;
		while (segEnd < working.length && shown[segEnd]) segEnd++;
		const segTopo = topologyPrefixes(working.slice(segStart, segEnd), nowMs, options.showTopology === true, options.width);
		if (segTopo) {
			anyTopo = true;
			for (let k = 0; k < segTopo.length; k++) topoByIndex[segStart + k] = segTopo[k];
		}
		segStart = segEnd;
	}
	const padSeg: Seg = { text: "  ", color: "dim" };
	const columns = columnsOf(working, options, anyTopo ? 2 : 0);
	const lines: string[] = [];
	let hidden: ListItem[] = [];
	working.forEach((item, index) => {
		if (!shown[index]) { hidden.push(item); return; }
		if (hidden.length > 0) { lines.push(foldLine(theme, hidden, options)); hidden = []; }
		lines.push(itemLine(theme, item, columns, options, anyTopo ? (topoByIndex[index] ?? padSeg) : undefined));
		if (item.note) lines.push(...noteLines(theme, item.note, options, columns.topoGutter));
	});
	if (hidden.length > 0) lines.push(foldLine(theme, hidden, options));
	return lines;
}
