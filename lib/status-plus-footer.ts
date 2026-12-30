/**
 * The status-plus footer: the Claude Code statusline grid, then one aligned
 * row per provider with spend this session.
 *
 *   12:00 ██████████░░░░░░░░░░ 112k / 272k   │ gpt-5.6-sol high │ $2.82 · 19m │ ~/projects/example-app (main) · e2e
 *   ↻ 2    12 prompts · 31 turns · 48 tools  │ 1.2M in · 310k write · 9.8M read · 48k out  │ cache 92% · 2m warm
 *   Ant   $1.84 · 12m05s │ 9.4M in · 41k out │ 5h 47% · 7d 12% · $87/$100 left │ 3pm · Sun 12:47am
 *
 * The renderer is pure: the extension assembles a FooterModel from Pi's
 * context, and this file only lays it out. Everything renders dim except the
 * model, the session total, and figures that need attention. A provider whose
 * models all cost nothing (a local or self-hosted server) gets a $0.00 row
 * after the paid ones once it has used tokens. Narrow terminals
 * remove decorative dots first, then shorten the place, drop the row reset
 * column, the token column, airtime and fourth grid column. A model-family
 * window at 0% (7d-fable) is not shown. Reported token classes never merge;
 * when necessary the tokens get their own line before truncation.
 */
import { truncateToWidth } from "@earendil-works/pi-tui";
import { overlayVisible, padEndVisible, padStartVisible, truncateStart, truncateVisible, visibleWidth } from "./ansi.ts";
import { formatDuration, formatMoney, hhmm, orderLimits, shownLimits, type LimitEntry } from "./status-plus-logic.ts";
import { spendText } from "./status-plus-spend.ts";
import { meshText, type ExtensionStatus, type MeshState } from "./status-plus-mesh.ts";
import {
	cacheState as _cacheState,
	compactionMark,
	compareProviderIds,
	contextBar,
	contextHeat,
	fadeFg,
	formatTokens,
	limitText,
	modelParts,
	providerColor,
	providerTag,
	resetLabel,
	rgb,
	thinkingTone,
	toneForPct,
	type CacheState,
	type Painter,
} from "./status-plus-render.ts";

export interface FooterRow {
	id: string;
	cost: number;
	airtimeMs: number;
	/** All input sent to this provider (fresh plus cache writes and reads) and its output; the grid line splits the classes. */
	tokens: { input: number; output: number };
	entries: LimitEntry[];
	/** Shown after the limits, e.g. "billing Zen" once a Go window is exhausted. */
	billingNote?: string;
	/** Shown instead of limits when a provider exposes none. */
	note?: string;
	/** Every model of the provider costs nothing: its row shows at $0.00 once it has done work. */
	free?: boolean;
	/** The selected model's provider: its limits show before its first request. */
	selected?: boolean;
	/**
	 * Usage outside Pi (Antigravity, which agy jobs use): this note stands in for
	 * the spend and token cells, the row shows while it has windows, and its
	 * windows are grouped by the suffix of their label (`5h-gemini`).
	 */
	external?: string;
}

export interface FooterModel {
	nowMs: number;
	/**
	 * End of the last completed API call. The clock cell shows THIS, not the
	 * wall time: the footer re-renders on a timer, so a live clock would just
	 * tick, while "when was the cache last kept warm" is the figure that
	 * matters next to the warmth tone. Undefined before the first call.
	 */
	lastApiEndMs?: number;
	cache: CacheState;
	/**
	 * usedTokens is undefined while Pi cannot size the context, as after a compaction until the next reply.
	 * limitTokens is where Pi compacts (lib/compaction-point.ts), the window when it never does; percent is of it.
	 */
	context: { usedTokens: number | undefined; limitTokens: number; percent: number | undefined };
	modelName: string;
	/** Provider of the active model; colours the model id in that provider's identity colour. */
	providerId?: string;
	thinkingLevel?: string;
	/**
	 * Figures to show in the spend cell while a counter animation plays. When
	 * absent the cell shows the row totals. `flash` is 0 to 1: how far the
	 * cell is tinted toward the error red, fading back to text as it settles.
	 * A positive `delta` overpaints airtime and neighboring cells without resizing the grid.
	 */
	spend?: { cost: number; airtimeMs: number; flash: number; delta?: number };
	/** compactions: how often main's context was compacted; shown under the clock once it is above zero. */
	counters: { prompts: number; turns: number; toolCalls: number; compactions?: number };
	cwd: string;
	gitBranch?: string | null;
	sessionName?: string | null;
	/** Fresh input, cache writes, cache reads and output, each on its own: the four billing classes. */
	tokens: { input: number; cacheWrite: number; cacheRead: number; output: number };
	cacheHitPct?: number;
	rows: FooterRow[];
	/** remote-pi's session, relay and device state, folded into one grid cell. */
	mesh?: MeshState;
	/** Every other extension's status, with its key; each still gets its own plain line. */
	extensionStatuses: ExtensionStatus[];
}

/**
 * Announced on Pi's event bus with `{ key }` when a left click lands on the
 * footer line of the extension status set with that key (fullscreen only:
 * in regular mode the terminal keeps the mouse).
 */
export const STATUS_CLICK_EVENT = "status-plus:click";

const MODEL_CELL_MAX = 26;
/** Below this the fourth column (place / cache) is dropped rather than mangled. */
const TAIL_CELL_MIN = 8;
/** Decoration is optional: keep it only with a full layout and breathing room. */
const DECORATION_SPARE = 8;
const ELLIPSIS = "…";
/** A custom provider's id is its tag; past this width it is cut, so one long id can't push every row across. */
const TAG_MAX = 15;
/** Each variant also drops everything the earlier ones dropped. */
// Reset times go first: a hot window keeps an inline countdown, while the tokens have no stand-in.
type RowVariant = "full" | "no-resets" | "no-tokens" | "no-airtime";
const ROW_VARIANTS: RowVariant[] = ["full", "no-resets", "no-tokens", "no-airtime"];

function rowKeeps(variant: RowVariant, cell: "tokens" | "resets" | "airtime"): boolean {
	const dropped = { resets: 1, tokens: 2, airtime: 3 }[cell];
	return ROW_VARIANTS.indexOf(variant) < dropped;
}

function joiner(paint: Painter): string {
	return paint.fg("dim", " │ ");
}

function fieldSeparator(compact: boolean): string {
	return compact ? " " : " · ";
}

/** Everything is dim unless it needs attention; the context figure turns at 70 and 90 percent of the compaction point (contextHeat). */
function contextText(paint: Painter, model: FooterModel): string {
	const used = model.context.usedTokens === undefined ? "?" : formatTokens(model.context.usedTokens);
	const text = `${used} / ${formatTokens(model.context.limitTokens)}`;
	const pct = model.context.percent ?? 0;
	return paint.fg(contextHeat(pct), text);
}

/**
 * Keep reported writes separate at every width, but omit them when zero.
 * Pi normalizes absent cache fields to zero; omission avoids both placeholder
 * noise and a claim that writes were explicitly reported as zero. Input is
 * never relabeled as writes. Reads remain the normalized recorded total.
 */
function tokensCell(model: FooterModel, compact: boolean): string {
	const { input, cacheWrite, cacheRead, output } = model.tokens;
	return [
		`${formatTokens(input)} in`,
		...(cacheWrite > 0 ? [`${formatTokens(cacheWrite)} write`] : []),
		`${formatTokens(cacheRead)} read`,
		`${formatTokens(output)} out`,
	].join(fieldSeparator(compact));
}

function countersText(model: FooterModel, compact: boolean): string {
	const { prompts, turns } = model.counters;
	return [`${prompts} prompts`, `${turns} turns`, toolsText(model)].join(fieldSeparator(compact));
}

function toolsText(model: FooterModel): string {
	return `${model.counters.toolCalls} tools`;
}

/** The counters, dim like the rest; a click on the tool figure changes how it counts, not how it looks. */
function countersCell(paint: Painter, model: FooterModel, compact: boolean): string {
	return paint.fg("dim", countersText(model, compact));
}

/** How often main's context was compacted, short enough for the gap under the clock; nothing before the first one. */
function compactionsCell(paint: Painter, model: FooterModel): string {
	const count = model.counters.compactions ?? 0;
	return count > 0 ? paint.fg("dim", compactionMark(count)) : "";
}

/** Where the tool figure was drawn: a row of the footer and its columns, end exclusive. */
export interface Span {
	y: number;
	x0: number;
	x1: number;
}

/** Where the extension status set with `key` is drawn: a row of the footer and its columns, end exclusive. */
export interface StatusRow {
	y: number;
	x0: number;
	x1: number;
	key: string;
}

export function statusKeyAt(rows: readonly StatusRow[], y: number, x: number): string | undefined {
	return rows.find((row) => row.y === y && x >= row.x0 && x < row.x1)?.key;
}

/** Blank columns between a row's own cells and a status at its right. */
const STATUS_GAP = 2;
const STATUS_JOIN = " · ";
/** Minimum width a status keeps when every row is completely packed with no free space. */
const STATUS_FALLBACK_MIN = 12;

/** Shortens verbose plain-text statuses cleanly before ever truncating with "…" or cutting existing footer cells. */
function shortenStatus(text: string): string {
	if (text.includes("\x1b")) return text;
	const autoUpdate = /^auto-update:\s*downloading\s+(.+)$/i.exec(text);
	if (autoUpdate) return `↓${autoUpdate[1]}`;
	const voiceRec = /^voice:\s*recording\s+(.+)$/i.exec(text);
	if (voiceRec) return `rec ${voiceRec[1]}`;
	const voiceDl = /^voice:\s*downloading\b.*?(\d+%.*)$/i.exec(text);
	if (voiceDl) return `↓voice ${voiceDl[1]}`;
	const anyDl = /^([a-z0-9_-]+):\s*downloading\s+(.+)$/i.exec(text);
	if (anyDl) return `↓${anyDl[1]} ${anyDl[2]}`;
	const anyRec = /^([a-z0-9_-]+):\s*recording\s+(.+)$/i.exec(text);
	if (anyRec) return `rec ${anyRec[2]}`;
	return text;
}

/** Candidate forms of a status from fullest to most compact. */
function statusForms({ key, text }: { readonly key: string; readonly text: string }): string[] {
	// Cut in the middle, "Pi 1.11.0 → 1.12.0, … ready: restart Pi to use it" would lose what to do.
	const updateBy = key === "auto-update" ? /(\/reload|\brestart)(?: Pi)? to use it\)?\.?$/i.exec(text)?.[1] : undefined;
	if (updateBy) {
		return updateBy === "/reload" ? [text, "update: /reload", "/reload"] : [text, "update: restart Pi", "restart Pi", "restart"];
	}
	const forms = [text];
	const short = shortenStatus(text);
	if (short !== text) forms.push(short);
	const noParen = short.replace(/\s*\([^)]*\)\s*$/, "").trim();
	if (noParen && noParen !== short) forms.push(noParen);
	return forms;
}

/**
 * Other extensions' statuses (a download's progress, a recorder) at the right
 * end of footer rows, never as a line of their own: a status that comes and
 * goes must not move the screen. Statuses fit into existing free space first —
 * shortening verbose phrases cleanly ("↓pi 1.11.0 40%", "rec 0:04") and
 * sharing roomy rows before ever touching a tight row's cells. Existing cells
 * (out, warm, resets) are never cut while any row has free space.
 */
function placeStatuses(lines: readonly string[], statuses: ReadonlyArray<{ key: string; text: string }>, width: number, paint: Painter, providerRows: number): { lines: string[]; rows: StatusRow[] } {
	if (statuses.length === 0 || lines.length === 0 || width <= 0) return { lines: [...lines], rows: [] };
	const free = lines.map((line) => width - visibleWidth(line));
	const availAt = (y: number) => Math.max(0, (free[y] ?? 0) - STATUS_GAP);
	const all = lines.map((_, index) => index);
	const victims = providerRows > 0 ? all.slice(-providerRows) : all.length > 1 ? all.slice(1) : all;
	const MIN_CLEAN_SHARE = 8;

	type Placed = { key: string; text: string; raw: string };
	// Try fitting all statuses into free space only; tier 0 allows full forms, tier 1 prefers shortened forms, tier 2 uses compact forms.
	const tryFitFree = (minFormIndex: number): Array<Placed[]> | undefined => {
		const groups = lines.map((): Placed[] => []);
		const used = lines.map(() => 0);
		const roomAt = (y: number) => (free[y] ?? 0) - STATUS_GAP - (used[y] ?? 0) - ((groups[y]?.length ?? 0) > 0 ? STATUS_JOIN.length : 0);
		const most = (indices: readonly number[]) => indices.reduce((best, y) => (roomAt(y) > roomAt(best) ? y : best), indices[0] ?? 0);
		const unheld = (indices: readonly number[]) => indices.filter((y) => (groups[y]?.length ?? 0) === 0);
		for (const status of statuses) {
			const forms = statusForms(status);
			const startAt = Math.min(minFormIndex, forms.length - 1);
			let placed = false;
			for (let f = startAt; f < forms.length; f++) {
				const form = forms[f] ?? status.text;
				const want = visibleWidth(form);
				const open = unheld(all);
				const candidate = open.length > 0 && roomAt(most(open)) >= want ? most(open) : most(all);
				if (roomAt(candidate) >= want) {
					used[candidate] = (used[candidate] ?? 0) + want + ((groups[candidate]?.length ?? 0) > 0 ? STATUS_JOIN.length : 0);
					groups[candidate]?.push({ key: status.key, text: form, raw: status.text });
					placed = true;
					break;
				}
			}
			if (!placed) return undefined;
		}
		return groups;
	};

	let groups = tryFitFree(0) ?? tryFitFree(1) ?? tryFitFree(2);
	if (!groups) {
		const placed = lines.map((): Placed[] => []);
		const used = lines.map(() => 0);
		const roomAt = (y: number) => (free[y] ?? 0) - STATUS_GAP - (used[y] ?? 0) - ((placed[y]?.length ?? 0) > 0 ? STATUS_JOIN.length : 0);
		const most = (indices: readonly number[]) => indices.reduce((best, y) => (roomAt(y) > roomAt(best) ? y : best), indices[0] ?? 0);
		const unheld = (indices: readonly number[]) => indices.filter((y) => (placed[y]?.length ?? 0) === 0);
		const fallback = () => {
			// Share rows that have enough free space for another readable status (>= 8 cols each) before cutting a tight row.
			const canAbsorb = all.filter((y) => {
				const nextCount = (placed[y]?.length ?? 0) + 1;
				return availAt(y) >= MIN_CLEAN_SHARE * nextCount + STATUS_JOIN.length * (nextCount - 1);
			});
			if (canAbsorb.length > 0) {
				const openAbsorb = unheld(canAbsorb);
				return openAbsorb.length > 0 ? openAbsorb : canAbsorb;
			}
			return [unheld(victims), unheld(all.slice(1)), victims].find((indices) => indices.length > 0) ?? victims;
		};
		for (const status of statuses) {
			const forms = statusForms(status);
			let chosenText = forms.at(-1) ?? status.text;
			let chosenY: number | undefined;
			for (const form of forms) {
				const want = visibleWidth(form);
				const open = unheld(all);
				const candidate = open.length > 0 && roomAt(most(open)) >= want ? most(open) : most(all);
				if (roomAt(candidate) >= want) {
					chosenText = form;
					chosenY = candidate;
					break;
				}
			}
			const y = chosenY ?? most(fallback());
			used[y] = (used[y] ?? 0) + visibleWidth(chosenText) + ((placed[y]?.length ?? 0) > 0 ? STATUS_JOIN.length : 0);
			placed[y]?.push({ key: status.key, text: chosenText, raw: status.text });
		}
		groups = placed;
	}

	const out = [...lines];
	const rows: StatusRow[] = [];
	groups.forEach((group, y) => {
		if (group.length === 0) return;
		const joins = STATUS_JOIN.length * (group.length - 1);
		const avail = availAt(y);
		const groupUsed = group.reduce((sum, status) => sum + visibleWidth(status.text), 0) + joins;
		// Keep existing cells untouched whenever the row has clean free space; only borrow when no row had enough free space.
		const fitsCleanly = avail >= MIN_CLEAN_SHARE * group.length + joins;
		const budget = fitsCleanly ? avail : Math.max(avail, STATUS_FALLBACK_MIN * group.length + joins);
		const cell = Math.max(0, Math.min(groupUsed, width, budget));
		const shares = fairShares(group.map((status) => visibleWidth(status.text)), cell - joins);
		const parts: Array<{ key: string; rendered: string; width: number }> = [];
		for (const [index, status] of group.entries()) {
			const share = shares[index] ?? 0;
			if (share <= 0) continue;
			const forms = statusForms({ key: status.key, text: status.raw });
			const best = forms.find((form) => visibleWidth(form) <= share) ?? forms.at(-1) ?? status.text;
			const rendered = cutStatus(best, share, paint);
			parts.push({ key: status.key, rendered, width: visibleWidth(rendered) });
		}
		if (parts.length === 0) return;
		const actualWidth = parts.reduce((sum, part) => sum + part.width, 0) + STATUS_JOIN.length * (parts.length - 1);
		const x0 = Math.max(0, width - actualWidth);
		let x = x0;
		let shown = "";
		for (const part of parts) {
			const join = shown ? STATUS_JOIN : "";
			const start = x + join.length;
			rows.push({ y, x0: start, x1: start + part.width, key: part.key });
			shown += paint.fg("dim", join) + part.rendered;
			x = start + part.width;
		}
		const own = lines[y] ?? "";
		const kept = visibleWidth(own) + STATUS_GAP <= x0 ? own : truncateVisible(own, Math.max(0, x0 - STATUS_GAP), paint.fg("dim", ELLIPSIS));
		out[y] = padEndVisible(kept, x0) + shown;
	});
	return { lines: out, rows: rows.toSorted((a, b) => statuses.findIndex((status) => status.key === a.key) - statuses.findIndex((status) => status.key === b.key)) };
}

function placeText(model: FooterModel, compact: boolean): string {
	const branch = model.gitBranch ? ` (${model.gitBranch})` : "";
	const session = model.sessionName ? `${fieldSeparator(compact)}${model.sessionName}` : "";
	return `${model.cwd}${branch}${session}`;
}

/** Model id in its provider's colour, effort level in Pi's thinking-level ramp. */
function modelCell(paint: Painter, model: FooterModel): string {
	const parts = modelParts(model.modelName, model.thinkingLevel, MODEL_CELL_MAX);
	const color = providerColor(model.providerId);
	const id = color ? rgb(parts.id, color) : paint.fg("text", parts.id);
	return parts.level ? `${id} ${paint.fg(thinkingTone(parts.level), parts.level)}` : id;
}

function cacheText(paint: Painter, model: FooterModel, room: number, compact: boolean): string {
	const label = paint.fg(model.cache.tone, model.cache.label);
	if (model.cacheHitPct === undefined) return label;
	const pct = `${Math.round(model.cacheHitPct)}%`;
	const sep = fieldSeparator(compact);
	const full = `${paint.fg("dim", `cache ${pct}${sep}`)}${label}`;
	if (visibleWidth(full) <= room) return full;
	const short = `${paint.fg("dim", `${pct}${sep}`)}${label}`;
	return visibleWidth(short) <= room ? short : label;
}

/**
 * The statusline grid. Column widths are negotiated like the shell version:
 * every cell hugs its content, the first column is the wider of the clock
 * line (last completed call, toned by cache warmth) and the counters, and the token totals on line two may widen the
 * cost cell so separators still line up. Whatever width is left goes to the place and cache cell.
 */
interface Grid {
	lines: string[];
	tools: Span;
	/** True when the mesh cell needs its own line because the tail had no room. */
	meshOverflow: boolean;
}

function gridLines(model: FooterModel, paint: Painter, width: number, compact: boolean): Grid {
	const sep = joiner(paint);
	const clock = paint.fg(model.cache.tone, model.lastApiEndMs ? hhmm(model.lastApiEndMs) : "--:--");
	const clockContent = `${clock} ${contextBar(paint, model.context.percent ?? 0)} ${contextText(paint, model)}`;
	const counters = countersCell(paint, model, compact);
	const compactions = compactionsCell(paint, model);
	// Left under the clock, one space at least from the counters; with no room it widens the column.
	const lead = compactions ? visibleWidth(compactions) + 1 : 0;
	const firstWidth = Math.max(visibleWidth(clockContent), lead + visibleWidth(counters));
	const modelText = modelCell(paint, model);
	const modelWidth = visibleWidth(modelText);
	// The settled total decides the digit count; a moving figure borrows it so the cell never changes width mid-tween.
	const settledCost = model.rows.reduce((sum, row) => sum + row.cost, 0);
	const totalCost = model.spend?.cost ?? settledCost;
	const totalAirtime = model.spend?.airtimeMs ?? model.rows.reduce((sum, row) => sum + row.airtimeMs, 0);
	const costText = spendText(totalCost, settledCost, totalAirtime, compact);
	// Money leaving: the moving figure fades through the error red, not a neutral accent.
	const costCell = fadeFg(paint, "error", "text", model.spend?.flash ?? 0, costText.trimEnd());
	const midBase = modelWidth + visibleWidth(sep) + visibleWidth(costText);
	const tokensText = tokensCell(model, compact);
	const midWidth = Math.max(midBase, visibleWidth(tokensText));
	const costWidth = midWidth - modelWidth - visibleWidth(sep);

	const first = [padEndVisible(clockContent, firstWidth), modelText, padEndVisible(costCell, costWidth)];
	// Counters end where the context figure ends, right-aligned under the bar.
	const second = [`${compactions}${padStartVisible(counters, firstWidth - visibleWidth(compactions))}`, padEndVisible(paint.fg("dim", tokensText), midWidth)];
	const room = width - firstWidth - midWidth - 3 * visibleWidth(sep);
	let meshPlaced = false;
	if (room >= TAIL_CELL_MIN) {
		first.push(paint.fg("dim", truncateStart(placeText(model, compact), room, ELLIPSIS)));
		const cache = cacheText(paint, model, room, compact);
		const mesh = meshText(paint, model.mesh, compact);
		// The mesh cell shares the tail with the cache figure when both fit.
		const joined = mesh ? `${cache}${sep}${mesh}` : cache;
		meshPlaced = Boolean(mesh) && visibleWidth(joined) <= room;
		second.push(meshPlaced ? joined : cache);
	}
	const meshOverflow = Boolean(model.mesh) && !meshPlaced;
	// A narrow terminal may need a third header line. Preserve reported token
	// figures rather than quietly folding writes or cutting off the output.
	const secondLine = second.join(sep).trimEnd();
	const baseline = first.join(sep);
	const increment = spendText(totalCost, settledCost, totalAirtime, compact, model.spend?.delta);
	const overlayStart = firstWidth + modelWidth + 2 * visibleWidth(sep);
	const paddedIncrement = padEndVisible(increment, visibleWidth(costText));
	// Leave one blank column when a positive delta extends past the cost cell into the path tail.
	const needsGap = visibleWidth(paddedIncrement) > costWidth && overlayStart + visibleWidth(paddedIncrement) < width;
	const overlayText = needsGap ? `${paddedIncrement} ` : paddedIncrement;
	// Paint after layout: even a covered separator and the surviving path suffix keep their resting positions.
	const topLine = increment === costText ? baseline : overlayVisible(
		baseline, overlayStart,
		fadeFg(paint, "error", "text", model.spend?.flash ?? 0, overlayText),
	);
	const wide = visibleWidth(secondLine) <= width;
	const alone = compactions ? `${compactions} ${counters}` : counters;
	const lines = wide ? [topLine, secondLine] : [topLine, alone, paint.fg("dim", tokensText)];
	// The counters end at the first column's edge, or at their own end on a line of their own.
	const end = wide ? firstWidth : visibleWidth(alone);
	return { lines, meshOverflow, tools: { y: 1, x0: end - visibleWidth(toolsText(model)), x1: end } };
}

/** An external reading older than this shows its age: the poller may have stopped, or work moved it since. */
const EXTERNAL_AGE_MS = 10 * 60_000;

/** The window that limits first: a full one, else the most used. */
function tightestWindow(entries: readonly LimitEntry[]): LimitEntry | undefined {
	return [...entries].sort((a, b) => Number(Boolean(b.exhausted)) - Number(Boolean(a.exhausted)) || (b.usedPct ?? 0) - (a.usedPct ?? 0))[0];
}

/**
 * "gemini 5h 23% 7d 7% · claude-gpt 5h full (4pm) 7d 57%": windows by group, in
 * the order the groups first appear, shortest window first. The tightest window
 * carries its reset, so the row needs no reset column; the reading age follows
 * once it is over 10 minutes.
 */
function groupedLimits(paint: Painter, entries: readonly LimitEntry[], now: number): string {
	const groups = new Map<string, LimitEntry[]>();
	for (const entry of entries) {
		const dash = entry.label.indexOf("-");
		const group = dash > 0 ? entry.label.slice(dash + 1) : "";
		groups.set(group, [...groups.get(group) ?? [], entry]);
	}
	const tight = tightestWindow(entries.filter((entry) => entry.usedPct !== undefined && entry.resetMs !== undefined && entry.resetMs > now));
	const parts = [...groups].map(([group, windows]) => {
		const shown = orderLimits(windows).filter((entry) => entry.usedPct !== undefined).map((entry) => {
			const dash = entry.label.indexOf("-");
			const span = dash > 0 ? entry.label.slice(0, dash) : entry.label;
			const figure = entry.exhausted ? "full" : `${entry.approximate ? "~" : ""}${Math.round(entry.usedPct as number)}%`;
			const text = paint.fg(entry.exhausted ? "error" : toneForPct(entry.usedPct as number), `${span} ${figure}`);
			return entry === tight ? `${text} ${paint.fg("dim", `(${resetLabel(entry.resetMs as number, now, entry.resetApprox)})`)}` : text;
		});
		return shown.length ? `${group ? paint.fg("dim", `${group} `) : ""}${shown.join(" ")}` : "";
	}).filter(Boolean);
	const sampled = Math.min(...entries.map((entry) => entry.sampledMs ?? Infinity));
	if (Number.isFinite(sampled) && now - sampled > EXTERNAL_AGE_MS) parts.push(paint.fg("dim", `read ${formatDuration(now - sampled, false)} ago`));
	// The dot separates groups, so compact layouts keep it: without it "7d 7% claude-gpt" reads as one window.
	return parts.join(paint.fg("dim", fieldSeparator(false)));
}

interface RowCells {
	tag: string;
	/** Set for an external row: its note, in place of the cost, airtime and token cells. */
	external?: string;
	cost: string;
	airtime: string;
	tokens: string;
	limits: string;
	resets: string;
}

function externalCells(row: FooterRow, paint: Painter, now: number): RowCells {
	return {
		tag: truncateVisible(providerTag(paint, row.id), TAG_MAX, ELLIPSIS),
		external: paint.fg("dim", row.external ?? ""),
		cost: "", airtime: "", tokens: "", resets: "",
		limits: groupedLimits(paint, row.entries, now),
	};
}

/** An external row too wide to line up: tag and limits only, so its full windows stay on screen. */
function externalShort(row: FooterRow, paint: Painter, now: number): string {
	return `${truncateVisible(providerTag(paint, row.id), TAG_MAX, ELLIPSIS)}  ${groupedLimits(paint, row.entries, now)}`;
}

function rowCells(row: FooterRow, paint: Painter, now: number, variant: RowVariant, compact: boolean): RowCells {
	if (row.external !== undefined) return externalCells(row, paint, now);
	const inline = !rowKeeps(variant, "resets");
	const entries = shownLimits(row.entries);
	const limitParts = entries.map((entry) => limitText(paint, entry, now, inline)).filter(Boolean);
	let limits = limitParts.length ? limitParts.join(paint.fg("dim", fieldSeparator(compact))) : paint.fg("dim", row.note ?? "");
	if (row.billingNote) limits += `   ${paint.fg("warning", row.billingNote)}`;
	// Windows often share a reset (7d and 7d-fable); say it once.
	const resets = rowKeeps(variant, "resets")
		? [...new Set(entries
			.filter((entry) => entry.resetMs && entry.resetMs > now)
			.map((entry) => resetLabel(entry.resetMs as number, now, entry.resetApprox))
			.filter(Boolean))]
			.join(fieldSeparator(compact))
		: "";
	return {
		tag: truncateVisible(providerTag(paint, row.id), TAG_MAX, ELLIPSIS),
		cost: paint.fg("dim", `$${formatMoney(row.cost)}`),
		// No time was measured, as for a swarm run of before 0.52.0: the cell stays empty.
		airtime: rowKeeps(variant, "airtime") && row.airtimeMs > 0 ? paint.fg("dim", formatDuration(row.airtimeMs, true)) : "",
		tokens: rowKeeps(variant, "tokens")
			? paint.fg("dim", `${formatTokens(row.tokens.input)} in${fieldSeparator(compact)}${formatTokens(row.tokens.output)} out`)
			: "",
		limits,
		resets: paint.fg("dim", resets),
	};
}

function rowLines(rows: FooterRow[], paint: Painter, now: number, variant: RowVariant, compact: boolean): string[] {
	const cells = rows.map((row) => rowCells(row, paint, now, variant, compact));
	const width = (pick: (cell: RowCells) => string) => Math.max(0, ...cells.map((cell) => visibleWidth(pick(cell))));
	const tagWidth = width((cell) => cell.tag);
	const costWidth = width((cell) => cell.cost);
	const airWidth = width((cell) => cell.airtime);
	const tokensWidth = width((cell) => cell.tokens);
	// An external row's long grouped limits must not push the Pi rows' resets across: it sets no width.
	const limitsWidth = Math.max(0, ...cells.filter((cell) => cell.external === undefined).map((cell) => visibleWidth(cell.limits)));
	const anyResets = cells.some((cell) => visibleWidth(cell.resets) > 0);
	const fieldSep = paint.fg("dim", fieldSeparator(compact));
	// An external row's note fills the spend and token cells, so its limits line up with the Pi rows' limits.
	const lead = (cell: RowCells): string => {
		if (cell.external !== undefined) return cell.external;
		let text = padStartVisible(cell.cost, costWidth);
		if (airWidth > 0) text += cell.airtime ? `${fieldSep}${padStartVisible(cell.airtime, airWidth)}` : " ".repeat(visibleWidth(fieldSep) + airWidth);
		if (rowKeeps(variant, "tokens")) text += `${joiner(paint)}${padEndVisible(cell.tokens, tokensWidth)}`;
		return text;
	};
	const leadWidth = Math.max(0, ...cells.map((cell) => visibleWidth(lead(cell))));
	return cells.map((cell) => {
		let line = `${padEndVisible(cell.tag, tagWidth)}  ${padEndVisible(lead(cell), leadWidth)}`;
		// A row with no limits and no resets (a local server) ends here, without empty cells.
		if (!visibleWidth(cell.limits) && !visibleWidth(cell.resets)) return line.trimEnd();
		if (cell.external !== undefined) return `${line}${joiner(paint)}${cell.limits}`.trimEnd();
		line += `${joiner(paint)}${padEndVisible(cell.limits, limitsWidth)}`;
		if (anyResets) line += visibleWidth(cell.resets) ? `${joiner(paint)}${cell.resets}` : paint.fg("dim", " │");
		return line.trimEnd();
	});
}

function fits(lines: string[], width: number): boolean {
	return lines.every((line) => visibleWidth(line) <= width);
}

/**
 * `loose[i]` holds a short form for a line that must not choose a narrower
 * variant for all rows (an external row): it is used when the line does not fit.
 */
function firstFitting(candidates: string[][], width: number, paint: Painter, loose: ReadonlyArray<string | undefined> = []): string[] {
	const chosen = candidates.find((lines) => fits(lines.filter((_line, index) => loose[index] === undefined), width)) ?? candidates[candidates.length - 1];
	return chosen
		.map((line, index) => (visibleWidth(line) > width ? loose[index] ?? line : line))
		.map((line) => truncateVisible(line, width, paint.fg("dim", ELLIPSIS)));
}

export function renderFooter(model: FooterModel, width: number, paint: Painter): string[] {
	return footerLayout(model, width, paint).lines;
}

/**
 * A paid provider shows once it costs something; a free one once it has sent or made tokens (a failed request made none).
 * The selected paid provider shows as soon as it has limits, so a switch to it shows its headroom before the first request.
 */
function shown(row: FooterRow): boolean {
	if (row.external !== undefined) return row.entries.some((entry) => entry.usedPct !== undefined);
	if (row.cost > 0) return true;
	if (row.selected && !row.free && (row.entries.length > 0 || Boolean(row.note))) return true;
	return row.tokens.input > 0 || row.tokens.output > 0;
}

/** The footer's lines, where its tool figure landed and which rows show which status, so a click on them can be recognized. */
/**
 * What a layout depends on, as one string: the model with its clock cut to
 * the second. The grid shows times in minutes and airtime from the rows, so
 * two models with one key draw the same lines, and a footer can keep its last
 * layout while the key stays (Pi draws the footer on every frame).
 */
export function footerKey(model: FooterModel): string {
	return JSON.stringify({ ...model, nowMs: Math.floor(model.nowMs / 1_000) });
}

/**
 * A status cut to `width`. Plain text keeps its last word (a download's
 * `40%`, a recorder's `0:05`) and is cut before it; colored text, or a
 * last word too long to keep, is cut at its end.
 */
function cutStatus(text: string, width: number, paint: Painter): string {
	const mark = paint.fg("dim", ELLIPSIS);
	if (visibleWidth(text) <= width || text.includes("\x1b")) return truncateVisible(text, width, mark);
	const space = text.lastIndexOf(" ");
	const last = space > 0 ? text.slice(space + 1) : "";
	const lastWidth = visibleWidth(last);
	const head = width - lastWidth - 1;
	if (!last || lastWidth > Math.max(4, Math.floor(width / 3)) || head < 4) return truncateVisible(text, width, mark);
	return `${truncateVisible(text.slice(0, space), head, mark)} ${last}`;
}

/** Columns for each width out of `room`: a narrow one takes what it needs, the rest share what is left evenly. */
function fairShares(widths: readonly number[], room: number): number[] {
	const shares = widths.map(() => 0);
	let left = Math.max(0, room);
	const order = widths.map((want, index) => ({ want, index })).toSorted((a, b) => a.want - b.want);
	order.forEach(({ want, index }, at) => {
		const share = Math.min(want, Math.floor(left / (order.length - at)));
		shares[index] = share;
		left -= share;
	});
	return shares;
}

export function footerLayout(model: FooterModel, width: number, paint: Painter): { lines: string[]; tools: Span; statusRows: StatusRow[] } {
	const rows = model.rows
		.filter(shown)
		.sort((left, right) => Number(left.external !== undefined) - Number(right.external !== undefined)
			|| Number(Boolean(left.free)) - Number(Boolean(right.free)) || compareProviderIds(left.id, right.id));
	// Decoration is negotiated from the resting grid, never from the temporary overpaint.
	const settledModel = model.spend ? { ...model, spend: { ...model.spend, delta: undefined } } : model;
	const decorated = [...gridLines(settledModel, paint, Infinity, false).lines, ...rowLines(rows, paint, model.nowMs, "full", false)];
	const compact = !fits(decorated, width - DECORATION_SPARE);
	const { lines: gridRaw, meshOverflow, tools } = gridLines(model, paint, width, compact);
	const grid = gridRaw.map((line) => truncateVisible(line.trimEnd(), width, paint.fg("dim", ELLIPSIS)));
	const rowBlock = rows.length
		? firstFitting(
			ROW_VARIANTS.map((variant) => rowLines(rows, paint, model.nowMs, variant, compact)),
			width, paint, rows.map((row) => (row.external === undefined ? undefined : externalShort(row, paint, model.nowMs))),
		)
		: [];
	const meshLine = meshOverflow ? [truncateVisible(meshText(paint, model.mesh, compact), width, paint.fg("dim", ELLIPSIS))] : [];
	const statuses = model.extensionStatuses
		.map(({ key, text }) => ({ key, text: text.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim() }))
		.filter(({ text }) => text);
	const placed = placeStatuses([...grid, ...meshLine, ...rowBlock], statuses, width, paint, rowBlock.length);
	// The cells above are sized to fit; this is the last guard, since Pi exits on a line wider than the terminal.
	const lines = placed.lines.map((line) => (visibleWidth(line) <= width ? line : truncateToWidth(line, width, "")));
	return { lines, tools, statusRows: placed.rows };
}

export { _cacheState as cacheState };
