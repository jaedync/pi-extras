/**
 * The lines of each level of the /swarm view (view.ts): the run list, a
 * run's phases with their hive grids, a phase's agents, and one agent. Each
 * level returns its lines for a width, where the selected item sits (so the
 * view keeps it in sight), and which item each line is (for a click).
 */
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { formatTime } from "../band/band.ts";
import { onBackground } from "../band/surface.ts";
import { describeTool } from "../subagents/child.ts";
import { formatMoney } from "../status-plus-logic.ts";
import { bandParts, breakdownOf, isEndText, segmentedBar } from "./band.ts";
import { endedWord, endingWord } from "./end-words.ts";
import { type CellPaint, type CellState, CELL_GLYPH, cellState, hiveRows, legend, liveFrame, paintCell, sparkline, STATE_WORD, stateCounts } from "./hive.ts";
import type { RunRates } from "./rates.ts";
import { doneText } from "./speed.ts";
import { oneLine, plainText } from "./text.ts";
import type { AgentEntry } from "./report.ts";
import type { SwarmRun } from "./run.ts";
import { afterRounds, checkText } from "./worker-check.ts";

export type ViewRun = Pick<SwarmRun, "id" | "name" | "description" | "state" | "phase" | "phases" | "startedAt" | "endedAt" | "stopReason" | "agents" | "logs"
	| "counts" | "total" | "goUse" | "outputTokens" | "caps" | "controls" | "stop"> & Partial<Pick<SwarmRun, "draining">>;

export interface ViewPaint extends CellPaint {
	bold(text: string): string;
}

export interface Lines {
	readonly lines: string[];
	/** The selected item's first line and how many lines it takes. */
	readonly focus?: { readonly line: number; readonly rows: number };
	/** The item each line belongs to, by index into the level's items. */
	readonly items: Array<number | undefined>;
}

/** The phase agents asked for before any phase() call fall under. */
export const NO_PHASE = "start";
const MARK = "›";

export const phaseOf = (entry: Pick<AgentEntry, "phase">): string => entry.phase ?? NO_PHASE;

/** A run's phases in order, with the group of agents asked for before the first phase() call first. */
export function phaseList(run: Pick<ViewRun, "phases" | "agents">): string[] {
	return [...(run.agents.some((entry) => entry.phase === undefined) ? [NO_PHASE] : []), ...run.phases];
}

const tokens = (count: number): string => (count >= 10_000 ? `${Math.round(count / 1000)}k` : count >= 1000 ? `${(count / 1000).toFixed(1)}k` : String(count));
const pad = (text: string, width: number): string => {
	const cut = truncateToWidth(text, width, "…");
	return cut + " ".repeat(Math.max(0, width - visibleWidth(cut)));
};
const padLeft = (text: string, width: number): string => " ".repeat(Math.max(0, width - visibleWidth(text))) + text;

/** An agent's cell glyph now: live cells spin. */
export function glyphOf(entry: AgentEntry, now: number): string {
	const state = cellState(entry);
	return state === "live" ? liveFrame(entry.seq, now) : CELL_GLYPH[state];
}

function cell(paint: ViewPaint, entry: AgentEntry, now: number, rates: RunRates | undefined): string {
	return paintCell(paint, cellState(entry), glyphOf(entry, now), rates?.agentRate(entry.seq) ?? 0);
}

/** "✓ 31  ⠿ 14  · 5": each state present, with its glyph. */
export function countsText(paint: ViewPaint, entries: readonly AgentEntry[]): string {
	return stateCounts(entries).map(({ state, count }) => `${paintCell(paint, state, CELL_GLYPH[state], 100)} ${paint.fg("text", String(count))}`).join("  ");
}

/** The fewest sparkline cells worth drawing; with less room the header leaves it out. */
const MIN_SPARK = 8;

/** The run's header under the title: honest segmented bar, live agents, rate with a sparkline (when it fits), spend, time, and pause. */
export function runHeader(run: ViewRun, paint: ViewPaint, width: number, now: number, rates: RunRates | undefined): string {
	const parts = bandParts(run, now, rates?.rate() ?? 0, "none", rates?.widths()).slice(1);
	const b = breakdownOf(run);
	const total = run.total();
	const room = width - 1 - visibleWidth(parts.join("  ")) - 2;
	const cells = Math.min(width >= 200 ? 60 : 30, room);
	const painted = parts.map((part) => part.startsWith("▕")
		? `${segmentedBar(b, total, paint)} ${paint.fg("text", doneText(b.ok, total))}`
		: paint.fg(part === "paused" || part.endsWith("Go cap") ? "warning" : part.endsWith(" failed") ? "error" : "muted", part));
	if (cells >= MIN_SPARK && run.state === "running") {
		const at = parts.findIndex((part) => part.endsWith("tok/s"));
		painted.splice(at >= 0 ? at + 1 : Math.min(painted.length, 2), 0, paint.fg("accent", sparkline(rates?.smoothed() ?? [], cells)));
	}
	return truncateToWidth(` ${painted.join("  ")}`, width, "…");
}

const RUN_COLOR: Readonly<Record<ViewRun["state"], string>> = { running: "accent", stopping: "warning", done: "success", failed: "error", stopped: "muted" };

/** The run list: one line for each run, then its description. */
export function runLines(runs: readonly ViewRun[], selected: number, paint: ViewPaint, width: number, now: number, rates: (id: string) => RunRates | undefined): Lines {
	const lines: string[] = [];
	const items: Array<number | undefined> = [];
	let focus: Lines["focus"];
	runs.forEach((run, index) => {
		if (index === selected) focus = { line: lines.length, rows: 2 };
		const word = run.state === "running" && run.controls.paused ? "paused" : run.state === "stopping" ? endingWord(run) : run.state === "done" && run.stopReason ? endedWord(run) : run.state;
		const state = paint.fg(run.state === "running" && run.controls.paused ? "warning" : RUN_COLOR[run.state], word);
		const speed = rates(run.id);
		const rest = bandParts(run, now, speed?.rate() ?? 0, "none", speed?.widths()).slice(1).filter((part) => part !== "paused" && !isEndText(part)).join("  ");
		const head = `${index === selected ? paint.fg("accent", MARK) : " "} ${paint.bold(paint.fg("text", run.name))}  ${paint.fg("muted", rest)}`;
		lines.push(`${truncateToWidth(head, Math.max(1, width - visibleWidth(word) - 2), "…")}${" ".repeat(Math.max(2, width - visibleWidth(truncateToWidth(head, Math.max(1, width - visibleWidth(word) - 2), "…")) - visibleWidth(word)))}${state}`);
		lines.push(`    ${paint.fg("dim", truncateToWidth(run.description ?? run.id, Math.max(1, width - 4), "…"))}`);
		items.push(index, index);
	});
	if (runs.length === 0) lines.push(paint.fg("dim", "  No swarm runs in this session. The model starts one with the swarm tool, or /swarm run <name> starts a saved one."));
	return { lines, items, ...(focus ? { focus } : {}) };
}

function phaseState(run: ViewRun, phase: string, entries: readonly AgentEntry[], index: number): { word: string; color: string } {
	const current = run.phase === undefined ? (entries.length > 0 ? 0 : -1) : phaseList(run).indexOf(run.phase);
	if (entries.some((entry) => entry.state === "live" || entry.state === "queued")) return { word: run.controls.paused ? "paused" : "running", color: run.controls.paused ? "warning" : "accent" };
	if (entries.length > 0) return entries.some((entry) => entry.state === "failed" || entry.state === "stopped") ? { word: "ended", color: "muted" } : { word: "done", color: "success" };
	if (run.state !== "running" || index < current) return { word: "no agents", color: "dim" };
	return phase === run.phase ? { word: "current", color: "accent" } : { word: "waiting", color: "dim" };
}

/** A vote phase's verdicts; `compact` leaves out a count of zero, for a narrow line. */
function tallyText(run: ViewRun, phase: string, paint: ViewPaint, compact = false): string {
	const tally = run.controls.tally(phase === NO_PHASE ? undefined : phase);
	if (tally.verified + tally.refuted + tally.unverified === 0) return "";
	const parts: Array<[number, string, string]> = [[tally.verified, "verified", "success"], [tally.refuted, "refuted", "warning"], [tally.unverified, "unverified", "muted"]];
	return parts.filter(([count]) => !compact || count > 0).map(([count, word, color]) => paint.fg(color, `${count} ${word}`)).join(paint.fg("dim", " · "));
}

/** A run's phases: each with its counts, its vote tally, its state, and its hive grid. */
export function phaseLines(run: ViewRun, selected: number, paint: ViewPaint, width: number, now: number, rates: RunRates | undefined): Lines {
	const phases = phaseList(run);
	const lines: string[] = [];
	const items: Array<number | undefined> = [];
	let focus: Lines["focus"];
	const titleWidth = Math.min(28, Math.max(8, ...phases.map((phase) => visibleWidth(phase))));
	phases.forEach((phase, index) => {
		const entries = run.agents.filter((entry) => phaseOf(entry) === phase);
		const state = phaseState(run, phase, entries, index);
		const step = phase === NO_PHASE ? "" : `${run.phases.indexOf(phase) + 1}/${run.phases.length}`;
		const line = (compact: boolean, limits: boolean) => {
			const cut = !limits ? 0 : entries.filter((entry) => entry.atTurnLimit !== undefined).length;
			const facts = [countsText(paint, entries), cut > 0 ? paint.fg("warning", `${cut} at turn limit`) : "", tallyText(run, phase, paint, compact)].filter(Boolean).join("   ");
			return `${index === selected ? paint.fg("accent", MARK) : " "} ${paint.bold(paint.fg("text", pad(phase, titleWidth)))}  ${paint.fg("dim", pad(step, 5))} ${facts}`;
		};
		const room = Math.max(1, width - visibleWidth(state.word) - 2);
		const left = [line(false, true), line(true, true)].find((text) => visibleWidth(text) <= room) ?? line(true, false);
		const cut = truncateToWidth(left, room, "…");
		const start = lines.length;
		lines.push(`${cut}${" ".repeat(Math.max(2, width - visibleWidth(cut) - visibleWidth(state.word)))}${paint.fg(state.color, state.word)}`);
		for (const row of hiveRows(entries.map((entry) => cell(paint, entry, now, rates)), width, 4)) lines.push(row);
		for (let line = start; line < lines.length; line++) items.push(index);
		// The highlight covers the phase and its grid, not the blank line between phases.
		if (index === selected) focus = { line: start, rows: lines.length - start };
		lines.push("");
		items.push(undefined);
	});
	const present = new Set<CellState>(run.agents.map((entry) => cellState(entry)));
	if (present.size > 0) { lines.push(`  ${legend(paint, present, Math.max(1, width - 2))}`); items.push(undefined); }
	return { lines, items, ...(focus ? { focus } : {}) };
}

/** The states the agent list's filter steps through; undefined shows all. */
export const FILTERS: ReadonlyArray<CellState | undefined> = [undefined, "live", "queued", "done", "failed", "refuted", "stopped", "not-run"];

function spendText(entry: AgentEntry): string {
	return entry.kind === "local" ? "free" : `$${formatMoney(entry.usage.cost)}`;
}

function elapsed(entry: AgentEntry, now: number): string {
	if (entry.startedAt === undefined) return "–";
	return formatTime((entry.endedAt ?? now) - entry.startedAt);
}

/** The agent list's columns at this width: the narrower, the fewer. */
function columns(width: number): { model: boolean; tokens: boolean; spend: boolean; tools: boolean } {
	return { model: width >= 66, tokens: width >= 76, spend: width >= 90, tools: width >= 104 };
}

/** The agent's state in the 7 cells of its row. */
function stateWord(entry: AgentEntry, state: CellState): string {
	if (state === "live") return entry.checking ? "check" : STATE_WORD.live;
	// Done, but out of turns: its reply may be incomplete.
	if (state === "done" && entry.atTurnLimit !== undefined) return "limit";
	return state === "done" && entry.check ? "passed" : STATE_WORD[state];
}

/** One row of the agent list. */
function agentRow(entry: AgentEntry, selected: boolean, paint: ViewPaint, width: number, now: number, rates: RunRates | undefined): string {
	const show = columns(width);
	const state = cellState(entry);
	const word = stateWord(entry, state);
	const right = [
		...(show.model ? [paint.fg("muted", pad(entry.modelLabel ?? entry.model, 7))] : []),
		paint.fg(word === "limit" ? "warning" : state === "live" ? "accent" : "muted", pad(word, 7)),
		paint.fg("muted", padLeft(elapsed(entry, now), 7)),
		...(show.tokens ? [paint.fg("muted", padLeft(`${tokens(entry.usage.output)} out`, 9))] : []),
		...(show.spend ? [paint.fg("muted", padLeft(spendText(entry), 9))] : []),
		...(show.tools ? [paint.fg("dim", padLeft(`${entry.toolCalls} tools`, 8))] : []),
	].join("  ");
	const head = `${selected ? paint.fg("accent", MARK) : " "} ${cell(paint, entry, now, rates)}  `;
	const label = Math.max(4, width - visibleWidth(head) - visibleWidth(right) - 2);
	return `${head}${paint.fg("text", pad(`${entry.label}${afterRounds(entry.check)}`, label))}  ${right}`;
}

/** A phase's agents, filtered by state. */
export function agentLines(entries: readonly AgentEntry[], selected: number, paint: ViewPaint, width: number, now: number, rates: RunRates | undefined, filter: CellState | undefined): Lines {
	if (entries.length === 0) return { lines: [paint.fg("dim", filter ? `  No ${STATE_WORD[filter]} agents in this phase. Press f for the next filter.` : "  No agents in this phase yet.")], items: [undefined] };
	const lines = entries.map((entry, index) => agentRow(entry, index === selected, paint, width, now, rates));
	return { lines, items: entries.map((_, index) => index), focus: { line: Math.max(0, selected), rows: 1 } };
}

/** Split inspector (>= 100 cols): phases + hive on left, selected phase's agents on right, with no wasted void. */
export function splitPhaseLines(
	run: ViewRun,
	selectedPhase: number,
	paint: ViewPaint,
	width: number,
	now: number,
	rates: RunRates | undefined,
	highlight?: string,
): Lines {
	const leftW = Math.min(48, Math.max(36, Math.floor(width * 0.40)));
	const rightW = Math.max(20, width - leftW - 3);
	const left = phaseLines(run, selectedPhase, paint, leftW, now, rates);
	const leftRows = [...left.lines];
	if (highlight && left.focus) {
		leftRows.splice(left.focus.line, left.focus.rows, ...onBackground(leftRows.slice(left.focus.line, left.focus.line + left.focus.rows), leftW, highlight));
	}
	const phases = phaseList(run);
	const activePhase = phases[selectedPhase] ?? phases[0];
	const entries = activePhase ? run.agents.filter((entry) => phaseOf(entry) === activePhase) : [];
	const rightHeader = activePhase
		? `${paint.bold(paint.fg("text", activePhase))}  ${countsText(paint, entries)}`
		: paint.fg("dim", "agents");
	const rightBody = entries.length > 0
		? entries.map((entry) => agentRow(entry, false, paint, rightW, now, rates))
		: [paint.fg("dim", "No agents in this phase yet.")];
	const rightLines = [rightHeader, ...rightBody];
	const rows = Math.max(leftRows.length, rightLines.length);
	const divider = paint.fg("border", " │ ");
	const resetBg = highlight ? "\x1b[49m" : "";
	const merged: string[] = [];
	const items: Array<number | undefined> = [];
	for (let r = 0; r < rows; r++) {
		const l = pad(leftRows[r] ?? "", leftW);
		const rt = truncateToWidth(rightLines[r] ?? "", rightW, "…");
		merged.push(truncateToWidth(`${l}${resetBg}${divider}${rt}`, width, ""));
		items.push(left.items[r]);
	}
	return { lines: merged, items, ...(left.focus ? { focus: left.focus } : {}) };
}

/** A tool call in a few words; a codemode call names the tools its code calls, with counts. */
export function describeCall(name: string, args: unknown): string {
	const code = name === "codemode" && args && typeof args === "object" ? (args as { code?: unknown }).code : undefined;
	if (typeof code !== "string") return describeTool(name, args);
	const counts = new Map<string, number>();
	for (const match of code.matchAll(/\btools\.(\w+)\s*\(/g)) counts.set(match[1] ?? "", (counts.get(match[1] ?? "") ?? 0) + 1);
	return counts.size ? `codemode: ${[...counts].map(([tool, count]) => (count > 1 ? `${tool} ×${count}` : tool)).join(", ")}` : "codemode";
}

export interface ToolCallLine { readonly label: string; readonly state: "running" | "ok" | "error" }

function nestedCallLabel(call: { name?: unknown; args?: unknown; arguments?: unknown }): string {
	const name = oneLine(String(call.name ?? "tool")) || "tool";
	const rawArgs: unknown = call.arguments ?? call.args;
	let parsed: unknown = rawArgs;
	if (typeof rawArgs === "string" && rawArgs.trimStart().startsWith("{")) {
		try {
			parsed = JSON.parse(rawArgs) as unknown;
		} catch {
			parsed = rawArgs;
		}
	}
	if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
		const rec = parsed as Record<string, unknown>;
		for (const key of ["path", "file_path", "pattern", "command", "query", "url", "title"]) {
			const val = rec[key];
			if (typeof val === "string") {
				const cleanVal = oneLine(val);
				if (cleanVal) return `${name} ${cleanVal}`;
			}
		}
	}
	return oneLine(describeTool(name, parsed));
}

/** The agent's tool calls, newest last, unpacking codemode `nestedCalls` into real tool targets when present. */
export function toolCalls(messages: readonly unknown[], limit = 12): ToolCallLine[] {
	type Rec = { id: string; label: string; state: ToolCallLine["state"]; expanded?: ToolCallLine[] };
	const calls: Rec[] = [];
	const byId = new Map<string, Rec>();
	for (const message of messages as Array<{ role?: string; content?: unknown; toolCallId?: string; isError?: boolean; nestedCalls?: { calls?: unknown[] }; details?: { calls?: unknown[] } }>) {
		if (message?.role === "assistant" && Array.isArray(message.content)) {
			for (const part of message.content as Array<{ type?: string; id?: string; name?: string; arguments?: unknown }>) {
				if (part?.type !== "toolCall" || !part.id) continue;
				const call: Rec = { id: part.id, label: describeCall(String(part.name ?? "tool"), part.arguments), state: "running" };
				calls.push(call);
				byId.set(part.id, call);
			}
		} else if (message?.role === "toolResult" && message.toolCallId) {
			const call = byId.get(message.toolCallId);
			if (call) {
				call.state = message.isError ? "error" : "ok";
				const nested = Array.isArray(message.nestedCalls?.calls)
					? message.nestedCalls.calls
					: Array.isArray(message.details?.calls) ? message.details.calls : undefined;
				if (nested && nested.length > 0) {
					call.expanded = nested
						.filter((n): n is { name?: unknown; args?: unknown; arguments?: unknown; status?: unknown } => typeof n === "object" && n !== null)
						.map((n) => ({
							label: nestedCallLabel(n),
							state: n.status === "error" ? "error" : n.status === "running" ? "running" : "ok",
						}));
				}
			}
		}
	}
	const flat = calls.flatMap((c) => (c.expanded && c.expanded.length > 0 ? c.expanded : [{ label: c.label, state: c.state }]));
	return flat.slice(-limit);
}

const resultText = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? "");

function section(paint: ViewPaint, title: string, width: number): string {
	return `${paint.fg("border", "─")} ${paint.fg("muted", title)} ${paint.fg("border", "─".repeat(Math.max(0, width - visibleWidth(title) - 3)))}`;
}

/** Text wrapped at words to `width`, at most `maxLines` lines; a cut ends with an ellipsis line. */
function wrapped(text: string, width: number, maxLines: number): string[] {
	const out = plainText(text).split("\n").flatMap((line) => (line ? wrapTextWithAnsi(line, Math.max(1, width)) : [""]));
	return out.length > maxLines ? [...out.slice(0, maxLines - 1), `… ${out.length - maxLines + 1} more lines`] : out;
}

/** One agent: its prompt, its recent tool calls with their state, and its result or why it ended. */
export function detailLines(entry: AgentEntry, messages: readonly unknown[], paint: ViewPaint, width: number, now: number): Lines {
	const lines = [section(paint, "prompt", width), ...wrapped(entry.prompt ?? "(not kept)", width, 30).map((line) => paint.fg("text", line)), ""];
	const calls = toolCalls(messages);
	lines.push(section(paint, `tool calls (${entry.toolCalls})`, width));
	if (calls.length === 0) lines.push(paint.fg("dim", entry.state === "queued" ? "not started" : "none yet"));
	for (const call of calls) {
		const glyph = call.state === "running" ? paintCell(paint, "live", liveFrame(entry.seq, now), 100) : call.state === "ok" ? paint.fg("success", "✓") : paint.fg("error", "✗");
		lines.push(`${glyph} ${paint.fg("text", truncateToWidth(oneLine(call.label), Math.max(1, width - 2), "…"))}`);
	}
	lines.push("");
	if (entry.reason && entry.state !== "done") lines.push(section(paint, "why it ended", width), ...wrapped(entry.reason, width, 10).map((line) => paint.fg("warning", line)), "");
	lines.push(section(paint, "result", width));
	if (entry.state === "done" || entry.result !== undefined && entry.result !== null) lines.push(...wrapped(resultText(entry.result), width, 200).map((line) => paint.fg("text", line)));
	else lines.push(paint.fg("dim", entry.state === "live" ? "working" : entry.state === "queued" ? "waiting to start" : "none"));
	return { lines, items: lines.map(() => undefined) };
}

/** An agent's replies so far, and whether its turn limit ended it; a reused one took none in this run. */
function turnsText(entry: AgentEntry): string[] {
	const turns = entry.turns ? `${entry.turns} turn${entry.turns === 1 ? "" : "s"}` : undefined;
	const limit = entry.atTurnLimit === undefined ? undefined : `ended at its ${entry.atTurnLimit}-turn limit`;
	const text = [turns, limit].filter((part) => part !== undefined).join(", ");
	return text ? [text] : [];
}

/** The facts line of one agent, for the view's head: the model's full reference only when it fits. */
export function detailFacts(entry: AgentEntry, paint: ViewPaint, now: number, width = Number.POSITIVE_INFINITY): string[] {
	const state = cellState(entry);
	const usage = `${tokens(entry.usage.input + entry.usage.cacheRead)} in, ${tokens(entry.usage.output)} out`;
	const check = entry.checking ? ["check runs"] : entry.check && entry.endedAt !== undefined ? [checkText(entry.check)] : [];
	const facts = (model: string) => [STATE_WORD[state], ...check, model, elapsed(entry, now), usage, spendText(entry), `${entry.toolCalls} tool calls`, ...turnsText(entry), ...(entry.restarts ? [`restarted ${entry.restarts}×`] : [])];
	const full = entry.modelLabel && entry.modelLabel !== entry.model ? `${entry.modelLabel} (${entry.model})` : entry.model;
	const parts = visibleWidth(facts(full).join(" · ")) + 1 <= width ? facts(full) : facts(entry.modelLabel ?? entry.model);
	const line = parts.map((part, index) => paint.fg(index === 0 && state === "live" ? "accent" : "muted", part)).join(paint.fg("dim", " · "));
	return [`${paint.bold(paint.fg("text", entry.label))}  ${paint.fg("dim", `agent ${entry.seq}`)}`, line];
}
