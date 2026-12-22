/**
 * The pieces the /swarm view draws a run with (M2): one cell for each agent
 * in a honeycomb grid, a glyph for each state (they differ without color),
 * a live cell's spinner whose brightness follows its tok/s, a sparkline of
 * the run's tok/s, and the legend. Pure functions, so every width and the
 * colorless terminal can be checked without a terminal.
 */
import { visibleWidth } from "@earendil-works/pi-tui";
import { fgSgr, mix, type Rgb } from "../band/color.ts";
import type { Palette } from "../band/palette.ts";
import type { AgentEntry } from "./report.ts";

/** NO_COLOR (no-color.org): any value but empty asks for no color at all. */
export const noColor = (env: NodeJS.ProcessEnv = process.env): boolean => (env.NO_COLOR ?? "") !== "";

export type CellState = "queued" | "live" | "done" | "failed" | "refuted" | "stopped" | "not-run";

/** The still glyph of each state; a live cell spins through LIVE_FRAMES instead. */
export const CELL_GLYPH: Readonly<Record<CellState, string>> = { queued: "·", live: "⠿", done: "✓", failed: "✗", refuted: "◆", stopped: "■", "not-run": "○" };
/** The theme color of each state; a live cell is drawn between muted and accent by its rate. */
export const CELL_COLOR: Readonly<Record<CellState, string>> = { queued: "dim", live: "accent", done: "success", failed: "error", refuted: "warning", stopped: "muted", "not-run": "dim" };
export const STATE_WORD: Readonly<Record<CellState, string>> = { queued: "queued", live: "live", done: "done", failed: "failed", refuted: "refuted", stopped: "stopped", "not-run": "not run" };
export const CELL_ORDER: readonly CellState[] = ["live", "queued", "done", "refuted", "failed", "stopped", "not-run"];

/** The braille spinner of live cells; each cell starts at its own frame, so a grid of them does not pulse as one. */
export const LIVE_FRAMES: readonly string[] = [..."⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"];
/** One spinner step: slower than the swarm's redraw limit (8 a second) and on the frame grid, so no step is skipped. */
export const LIVE_FRAME_MS = 180;
/** Output tokens a second at which a live cell is at full brightness (a DeepSeek flash worker decodes about 110). */
export const FULL_RATE = 100;

/** All live cells share one synced spinner frame so the hive grid reads calmly instead of jittering. */
export const liveFrame = (_seq: number, now: number): string => LIVE_FRAMES[Math.floor(now / LIVE_FRAME_MS) % LIVE_FRAMES.length] ?? "⠿";

/** An agent's cell: a voter whose verdict was false is refuted. */
export function cellState(entry: Pick<AgentEntry, "state" | "vote" | "result">): CellState {
	if (entry.state === "done" && entry.vote && (entry.result as { verdict?: unknown } | null | undefined)?.verdict === false) return "refuted";
	return entry.state;
}

export interface CellPaint {
	fg(key: string, text: string): string;
	/** The palette when colors can be mixed; none on a colorless terminal or a theme that can't be read back. */
	readonly palette?: Palette;
}

/** A live cell's color: from muted toward accent as its rate rises. */
export function liveColor(palette: Palette, rate: number): Rgb {
	return mix(palette.muted, palette.accent, 0.25 + 0.75 * Math.min(1, Math.max(0, rate) / FULL_RATE));
}

export function paintCell(paint: CellPaint, state: CellState, glyph: string, rate = 0): string {
	if (state === "live" && paint.palette) return `${fgSgr(liveColor(paint.palette, rate), paint.palette.mode)}${glyph}\x1b[39m`;
	return paint.fg(CELL_COLOR[state], glyph);
}

/** Cells in honeycomb rows: one space between cells, every other row set in by one column. */
export function hiveRows(cells: readonly string[], width: number, indent = 2): string[] {
	const perRow = Math.max(1, Math.floor((width - indent - 1) / 2));
	const rows: string[] = [];
	for (let at = 0, row = 0; at < cells.length; at += perRow, row++) rows.push(`${" ".repeat(indent + (row % 2))}${cells.slice(at, at + perRow).join(" ")}`);
	return rows;
}

const BARS = [..."▁▂▃▄▅▆▇█"];

/** `values` (oldest first) in `cells` bars, each the mean of its share, scaled to the largest; empty history draws flat. */
export function sparkline(values: readonly number[], cells: number): string {
	if (cells <= 0) return "";
	const padded = values.length >= cells ? values : [...Array<number>(cells - values.length).fill(0), ...values];
	const size = padded.length / cells;
	const means = Array.from({ length: cells }, (_, index) => {
		const part = padded.slice(Math.floor(index * size), Math.max(Math.floor(index * size) + 1, Math.floor((index + 1) * size)));
		return part.reduce((sum, value) => sum + value, 0) / part.length;
	});
	const top = Math.max(...means);
	return means.map((mean) => BARS[top <= 0 ? 0 : Math.min(BARS.length - 1, Math.round((mean / top) * (BARS.length - 1)))] ?? "▁").join("");
}

/** The states present, each as its glyph and word, for a legend that fits `width`. */
export function legend(paint: CellPaint, states: Iterable<CellState>, width: number): string {
	const present = new Set(states);
	const parts = CELL_ORDER.filter((state) => present.has(state)).map((state) => `${paintCell(paint, state, CELL_GLYPH[state], FULL_RATE)} ${paint.fg("dim", STATE_WORD[state])}`);
	let line = "";
	for (const part of parts) {
		const next = line ? `${line}   ${part}` : part;
		if (visibleWidth(next) > width) break;
		line = next;
	}
	return line;
}

/** Counts of each state among `entries`, in legend order, with the glyph that stands for it. */
export function stateCounts(entries: readonly Pick<AgentEntry, "state" | "vote" | "result">[]): Array<{ state: CellState; count: number }> {
	const counts = new Map<CellState, number>();
	for (const entry of entries) counts.set(cellState(entry), (counts.get(cellState(entry)) ?? 0) + 1);
	return CELL_ORDER.filter((state) => counts.has(state)).map((state) => ({ state, count: counts.get(state) ?? 0 }));
}
