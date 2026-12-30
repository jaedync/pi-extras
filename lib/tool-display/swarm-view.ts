/**
 * A swarm run in the transcript, in the grammar of a codemode row: the band
 * names the run and carries its live facts (phase, progress, live agents,
 * tok/s, spend), then the plan the run started with (phases, agent
 * estimate, models with their allowance estimates, caps, sandbox, web, the
 * files it may touch, its warnings), one line for the phases, and the agents
 * as the shared aligned list (calls-view.ts): model, task, a word when it
 * did not end well, a bar on the run's time axis and its time.
 *
 * The types here are the part of lib/swarm (feat/swarm, design 4.5) that the
 * row reads, by shape, so this file needs no more of the swarm than its words
 * for what a run spent.
 */
import { formatTime, type Motion, type Seg } from "../band/band.ts";
import type { BandTheme } from "../band/palette.ts";
import { stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { listLines, type ItemState, type ListItem } from "./calls-view.ts";
import { sanitize } from "./format.ts";
import { endedWord, endingWord } from "../swarm/end-words.ts";
import { doneText, liveText, NO_WIDTHS, speedText, type Widths } from "../swarm/speed.ts";
import { nearCapText, spendText } from "../swarm/spend.ts";
import { afterRounds } from "../swarm/worker-check.ts";

export type SwarmRunState = "running" | "stopping" | "done" | "failed" | "stopped";
export type SwarmAgentState = "queued" | "live" | "done" | "failed" | "stopped" | "not-run";

/** AgentEntry (lib/swarm/report.ts), the fields the row reads. */
export interface SwarmAgentView {
	readonly seq: number;
	readonly label: string;
	readonly phase: string | undefined;
	readonly model: string;
	readonly modelLabel?: string;
	readonly vote: boolean;
	readonly prompt?: string;
	readonly state: SwarmAgentState;
	readonly name?: string;
	readonly reason?: string;
	readonly units: number;
	readonly usage?: { readonly input: number; readonly output: number; readonly cacheRead?: number; readonly cacheWrite?: number; readonly cost: number };
	readonly startedAt?: number;
	readonly endedAt?: number;
	readonly wrapped?: boolean;
	readonly atTurnLimit?: number;
	readonly check?: { readonly passed: boolean; readonly verdict: string; readonly rounds: number };
	readonly checking?: boolean;
	readonly replay?: "reused" | "rerun" | "changed" | "new";
	readonly restarts?: number;
}

/** RunPlan (lib/swarm/plan.ts): plain text, one field for each part of the plan. */
export interface SwarmPlanView {
	readonly name: string;
	readonly description?: string;
	readonly phases: readonly string[];
	readonly agents: string;
	readonly models: readonly string[];
	readonly caps: string;
	readonly files: string;
	readonly web: string;
	readonly sandbox: string;
	readonly warnings: readonly string[];
	readonly args?: string;
	readonly resume?: string;
	readonly origin?: string;
}

/** SwarmRun (lib/swarm/run.ts), read only. */
export interface SwarmRunView {
	readonly id: string;
	readonly name: string;
	readonly description?: string;
	readonly state: SwarmRunState;
	readonly phase: string | undefined;
	readonly phases: readonly string[];
	readonly startedAt: number;
	readonly endedAt?: number;
	readonly stopReason?: string;
	readonly scriptError?: string;
	readonly interrupted?: boolean;
	/** Asked to start no more agents and let those at work finish. */
	readonly draining?: boolean;
	readonly agents: readonly SwarmAgentView[];
	readonly plan?: SwarmPlanView;
	counts(): { done: number; total: number; live: number };
	total(): number;
	goUse(): { units: number; cap?: number };
	readonly controls?: { readonly paused: boolean; tally?(phase: string): { verified: number; refuted: number; unverified: number } };
}

export interface SwarmLineOptions {
	readonly width: number;
	/** Columns before each line. */
	readonly indent: number;
	readonly now: number;
	readonly motion: Motion;
	/** Pi's expand key: the whole plan and every agent. */
	readonly expanded: boolean;
}

// An agent a cap kept from starting is not a failure to look at: it waits in the summary line, and the phases line counts it.
const AGENT_STATE: Record<SwarmAgentState, ItemState> = { queued: "queued", live: "running", done: "ok", failed: "error", stopped: "cancelled", "not-run": "queued" };
const AGENT_WORD: Partial<Record<SwarmAgentState, Seg>> = {
	failed: { text: "failed", color: "error" },
	stopped: { text: "stopped", color: "muted" },
	"not-run": { text: "not run", color: "dim" },
};
/** A collapsed row lists this many agents one per line, as a codemode row lists its calls. */
const COMPACT_AT = 3;

export const isLive = (run: Pick<SwarmRunView, "state">): boolean => run.state === "running" || run.state === "stopping";

export const flat = (text: string) => sanitize(stripTerminalSequences(text)).replace(/\s+/g, " ").trim();

/** The band's title: what kind of row, then the run's name. */
export function swarmTitle(run: Pick<SwarmRunView, "name">): Seg[] {
	return [{ text: "swarm ", color: "accent", bold: true }, { text: flat(run.name), color: "text", bold: true }];
}

/**
 * The rail before the time: progress, live agents, rate, spend, and a
 * word when the run is paused or ended. The phase is on the phases line, so
 * the rail leaves the run's name room at 80 columns.
 */
export function swarmLead(run: SwarmRunView, rate = 0, widths: Widths = NO_WIDTHS): Seg[] {
	const { live } = run.counts();
	// As the band counts: an agent that failed or never started is not done.
	const done = run.agents.filter(({ state }) => state === "done").length;
	const total = run.total();
	const agents = liveText(live, !isLive(run), widths);
	const speed = speedText(rate, live, !isLive(run), widths);
	const spent = spendText(run.agents);
	const near = nearCapText(run.goUse());
	const parts: Seg[] = [
		{ text: doneText(done, total), color: "text" },
		...(agents ? [{ text: agents, color: "accent" }] : []),
		...(run.controls?.paused && run.state === "running" ? [{ text: "paused", color: "warning" }] : []),
		...(speed ? [{ text: speed, color: "muted" }] : []),
		...(spent ? [{ text: spent, color: "muted" }] : []),
		...(near && isLive(run) ? [{ text: near, color: "warning" }] : []),
		...(run.state === "stopping" ? [{ text: endingWord(run), color: "warning" }] : []),
		...(run.state === "done" && run.stopReason ? [{ text: endedWord(run), color: "warning" }] : []),
		...(run.state === "stopped" ? [{ text: run.interrupted ? "interrupted" : "stopped", color: "muted" }] : []),
		...(run.state === "failed" ? [{ text: "failed", color: "error" }] : []),
	];
	return parts.flatMap((part, at) => (at === 0 ? [part] : [{ text: "  ", color: "dim" }, part]));
}

/** One label and its text, the label in a column of its own; cut to `maxLines` (default 1) collapsed, or wrapped in full expanded. */
function field(theme: BandTheme, label: string, text: string, options: SwarmLineOptions, color = "toolOutput", maxLines = 1): string[] {
	if (options.width <= 0) return [];
	const clean = flat(text);
	const lead = `${" ".repeat(options.indent)}${label.padEnd(LABEL_WIDTH)}`;
	const leadWidth = visibleWidth(lead);
	const room = Math.max(1, options.width - leadWidth);
	let parts: string[];
	if (visibleWidth(clean) <= room) {
		parts = [clean];
	} else if (options.expanded) {
		parts = wrapTextWithAnsi(clean, room);
	} else if (maxLines > 1) {
		const wrapped = wrapTextWithAnsi(clean, room);
		if (wrapped.length <= maxLines) {
			parts = wrapped;
		} else {
			const tail = wrapped.slice(maxLines - 1).join(" ");
			parts = [...wrapped.slice(0, maxLines - 1), truncateToWidth(tail, room, "…")];
		}
	} else {
		parts = [truncateToWidth(clean, room, "…")];
	}
	return parts.map((part, index) => truncateToWidth(`${paint(theme, "dim", index === 0 ? lead : " ".repeat(leadWidth))}${paint(theme, color, part)}`, options.width, ""));
}

const LABEL_WIDTH = 9;

const paint = (theme: BandTheme, color: string, text: string): string => {
	if (!text) return "";
	try { return theme.fg(color, text); } catch { return text; }
};

/** The name of a model line (lib/swarm/plan.ts), for the collapsed view: `flash (opencode-go/…): …` -> `flash`. */
const compactModel = (model: string): string => flat(model).split(/ \(|: /, 1)[0] ?? "";

/** `off: workers get no web tools` -> `web off`. */
const webState = (web: string): string => flat(web).replace(/^(on|off):.*$/, "web $1");

/** `read-only: workers can read what you can, …` -> `read-only`. */
const filesState = (files: string): string => flat(files).replace(/^read-only:.*$/, "read-only");

/** How many agents, with the word: `about 52, cap 60` -> `about 52 agents, cap 60`. */
const agentCount = (agents: string): string => flat(agents).replace(/(\d+)( or more)?/, (count, n) => `${count} ${n === "1" ? "agent" : "agents"}`);

/**
 * The plan the run started with. Collapsed: how big it is and what it may
 * touch (agents, files, web) on one line, compacted models on one line, what a
 * resume reuses, and every warning. Expanded: every part in full, wrapped.
 */
export function planLines(theme: BandTheme, plan: SwarmPlanView, options: SwarmLineOptions): string[] {
	if (options.width <= 0) return [];
	const models = options.expanded
		? plan.models.flatMap((model, index) => field(theme, index === 0 ? "models" : "", flat(model), options))
		: plan.models.length > 0 ? field(theme, "models", plan.models.map(compactModel).join(" · "), options) : [];
	const lines = [
		// The phases have lines of their own below; this one says how big the run is and what it may touch.
		...field(theme, "plan", [agentCount(plan.agents), filesState(plan.files), webState(plan.web)].filter(Boolean).join(" · "), options),
		...models,
		// A resume says what it reuses even collapsed: the counts on the band are this run's.
		...(plan.resume ? field(theme, "resume", flat(plan.resume), options) : []),
	];
	const more = options.expanded ? [
		...field(theme, "caps", flat(plan.caps), options),
		...field(theme, "files", flat(plan.files), options),
		...field(theme, "web", flat(plan.web), options),
		...field(theme, "sandbox", flat(plan.sandbox), options),
		...(plan.args ? field(theme, "args", flat(plan.args), options) : []),
		...(plan.origin ? field(theme, "from", flat(plan.origin), options) : []),
		...(plan.description ? field(theme, "about", flat(plan.description), options) : []),
	] : [];
	const warnings = plan.warnings.flatMap((warning) => field(theme, "", `⚠ ${flat(warning)}`, options, "warning"));
	return [...lines, ...more, ...warnings];
}

/** Agents of one phase by how they stand. */
function phaseCounts(run: SwarmRunView, phase: string): { done: number; total: number; failed: number; stopped: number; notRun: number } {
	const agents = run.agents.filter((agent) => agent.phase === phase);
	const count = (state: SwarmAgentState) => agents.filter((agent) => agent.state === state).length;
	return { total: agents.length, done: count("done"), failed: count("failed"), stopped: count("stopped"), notRun: count("not-run") };
}

/** One or more indented lines for the phases: each with progress, current marker, and compact verified/refuted/unverified vote counts. */
export function phaseLines(theme: BandTheme, run: SwarmRunView, options: SwarmLineOptions): string[] {
	if (run.phases.length === 0 || options.width <= 0) return [];
	const current = run.phase ? run.phases.indexOf(run.phase) : -1;
	const parts = run.phases.map((phase, index) => {
		const count = phaseCounts(run, phase);
		const tally = run.controls?.tally?.(phase);
		const hasVotes = tally !== undefined && tally.verified + tally.refuted + tally.unverified > 0;
		const votes = hasVotes
			? ` ${paint(theme, "success", `✓${tally.verified}`)} ${paint(theme, "error", `✗${tally.refuted}`)} ${paint(theme, "warning", `?${tally.unverified}`)}`
			: "";
		const now = index === current && isLive(run);
		// A phase no agent reached, ahead of a live run or left by an ended one.
		const unreached = count.total === 0 && !now;
		const bad = [count.failed && `${count.failed} failed`, count.stopped && `${count.stopped} stopped`, count.notRun && `${count.notRun} not run`].filter(Boolean).join(" ");
		const glyph = unreached ? "○" : now ? "◆" : "✓";
		const color = unreached ? "dim" : now ? "accent" : "muted";
		const figures = count.total > 0 ? ` ${count.done}/${count.total}` : "";
		return paint(theme, color, `${glyph} ${flat(phase)}`) + paint(theme, now ? "text" : "dim", figures)
			+ (bad ? paint(theme, count.failed ? "error" : "warning", ` ${bad}`) : "") + votes;
	});
	const lead = " ".repeat(options.indent) + paint(theme, "dim", "phases".padEnd(LABEL_WIDTH));
	const cont = " ".repeat(options.indent + LABEL_WIDTH);
	const gap = paint(theme, "dim", "  ");
	const gapWidth = 2;
	const rows: string[] = [];
	let currentRow = "";
	let currentWidth = 0;
	const budget = Math.max(1, options.width - options.indent - LABEL_WIDTH);
	for (const part of parts) {
		const partWidth = visibleWidth(part);
		if (currentRow && currentWidth + gapWidth + partWidth > budget) {
			rows.push(currentRow);
			currentRow = part;
			currentWidth = partWidth;
		} else {
			currentRow = currentRow ? `${currentRow}${gap}${part}` : part;
			currentWidth += (currentWidth > 0 ? gapWidth : 0) + partWidth;
		}
	}
	if (currentRow) rows.push(currentRow);
	return rows.map((row, index) => truncateToWidth(`${index === 0 ? lead : cont}${row}`, options.width, paint(theme, "dim", "…")));
}

/** Single-line helper kept for callers expecting the first phase line. */
export function phaseLine(theme: BandTheme, run: SwarmRunView, options: SwarmLineOptions): string | undefined {
	return phaseLines(theme, run, options)[0];
}

/** How a writer's check goes or ended; nothing for one that was cut short by something else. */
function checkWord({ state, checking, check, replay }: SwarmAgentView): Seg | undefined {
	if (state === "live" && checking) return { text: "check runs", color: "accent" };
	if (!check?.verdict || replay === "reused" || (state !== "done" && state !== "failed")) return undefined;
	if (check.passed) return state === "done" ? { text: `check passed${afterRounds(check)}`, color: "success" } : undefined;
	return { text: `check failed${afterRounds(check)}`, color: "error" };
}

/** One agent as a line of the list: its model, its task, a word when it did not end well, its time on the run's axis. */
export function agentItem(agent: SwarmAgentView, runStart: number): ListItem {
	const startMs = agent.startedAt !== undefined ? Math.max(0, agent.startedAt - runStart) : undefined;
	const endMs = startMs !== undefined && agent.endedAt !== undefined && agent.state !== "live" ? Math.max(startMs, agent.endedAt - runStart) : undefined;
	const word = checkWord(agent) ?? AGENT_WORD[agent.state]
		?? (agent.wrapped ? { text: "cut short", color: "warning" } : agent.atTurnLimit !== undefined ? { text: "at turn limit", color: "warning" } : agent.replay === "reused" ? { text: "reused", color: "dim" }
			: agent.restarts ? { text: `restarted ×${agent.restarts}`, color: "muted" } : undefined);
	const task = flat(agent.label);
	return {
		key: String(agent.seq), state: AGENT_STATE[agent.state], name: flat(agent.modelLabel ?? agent.model), cutStart: false,
		...(task ? { target: task } : {}),
		...(startMs !== undefined ? { startMs } : {}),
		...(endMs !== undefined ? { endMs } : {}),
		...(word ? { tag: word } : {}),
		...(agent.reason && agent.state !== "done" ? { note: { text: flat(agent.reason), color: agent.state === "failed" ? "error" : "muted" } } : {}),
	};
}

/** Combined findings tally across all phases once a run ends, when votes were recorded. */
function findingsText(run: SwarmRunView): string | undefined {
	if (isLive(run) || !run.controls?.tally) return undefined;
	let verified = 0, refuted = 0, unverified = 0;
	for (const phase of run.phases) {
		const tally = run.controls.tally(phase);
		verified += tally.verified;
		refuted += tally.refuted;
		unverified += tally.unverified;
	}
	return verified + refuted + unverified > 0 ? `${verified} verified · ${refuted} refuted · ${unverified} unverified` : undefined;
}

/** The lines under a swarm row's band: the plan, the phases, the agents, findings summary, and how the run ended. */
export function swarmLines(theme: BandTheme, run: SwarmRunView, options: SwarmLineOptions): string[] {
	if (options.width <= 0) return [];
	const plan = run.plan ? planLines(theme, run.plan, options) : [];
	const phases = phaseLines(theme, run, options);
	const agents = listLines(theme, run.agents.map((agent) => agentItem(agent, run.startedAt)), {
		width: options.width, indent: options.indent, nowMs: (run.endedAt ?? options.now) - run.startedAt, motion: options.motion,
		noun: ["agent", "agents"], ...(options.expanded ? { wrapNotes: true } : { compactAt: COMPACT_AT }),
	});
	const findings = findingsText(run);
	const findingsRow = findings ? field(theme, "findings", findings, options, "toolOutput", 2) : [];
	const endReason = run.stopReason ?? run.scriptError;
	const ended = !isLive(run) && endReason
		? field(theme, run.state === "done" ? "ended" : run.interrupted ? "stopped" : run.state, `${flat(endReason)}${run.endedAt ? ` after ${formatTime(run.endedAt - run.startedAt)}` : ""}`, options, run.state === "failed" ? "error" : "muted", 2)
		: [];
	return [...plan, ...phases, ...(agents.length > 0 ? ["", ...agents] : []), ...findingsRow, ...ended];
}
