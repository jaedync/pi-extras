/**
 * The /swarm view over the whole terminal (band/sheet.ts), four levels deep:
 * the session's runs, a run's phases (each with its hive grid), a phase's
 * agents, and one agent, whose chat opens over the view. Keys follow Claude Code's /workflows: arrows move,
 * Enter or right goes in, Esc or left comes back, j/k scroll; f filters the
 * agents by state, m shows what went between the script and its agents and what they posted, p holds or lets go new starts, x stops the selected agent
 * (or, pressed twice, the whole run), r restarts a live agent.
 *
 * It redraws only through the swarm's redraw gate, at most 8 times a second,
 * and only while a run it shows is live. With NO_COLOR set it draws no color
 * at all: glyphs and the selection mark carry every state.
 */
import { decodeKittyPrintable, matchesKey } from "@earendil-works/pi-tui";
import type { ShownOverlay } from "../band/modal.ts";
import { bgSgr } from "../band/color.ts";
import { paletteFrom } from "../band/palette.ts";
import { SHEET_OVERLAY, Sheet, type SheetHost, type SheetKey, type SheetSource, type SheetTheme } from "../band/sheet.ts";
import { onBackground, selectedBackground } from "../band/surface.ts";
import { everyFrame } from "../band/clock.ts";
import type { CellState } from "./hive.ts";
import { cellState, LIVE_FRAME_MS, noColor, STATE_WORD } from "./hive.ts";
import { paceOf, paceText } from "./pace.ts";
import type { RunRates } from "./rates.ts";
import type { RedrawGate } from "./redraw.ts";
import { Feed, feedItems } from "./feed.ts";
import type { AgentEntry } from "./report.ts";
import { goShareText } from "./spend.ts";
import { agentLines, countsText, detailFacts, detailLines, FILTERS, type Lines, phaseList, phaseOf, phaseLines, runHeader, runLines, splitPhaseLines, type ViewPaint, type ViewRun } from "./view-lines.ts";

export interface SwarmViewSource {
	runs(): readonly ViewRun[];
	rates(id: string): RunRates | undefined;
	/** An agent's session messages, for its tool calls. */
	messages(name: string): readonly unknown[];
	readonly gate: RedrawGate;
	now?(): number;
	/** The run to open at, such as the only one. */
	readonly run?: string;
	/** Opens an agent's chat over this view; false when it has none, as one still in line. */
	openAgent?(run: string, seq: number): boolean;
	/** Saves a run's script as the person's swarm (M3); `exists`: another script has its name, and `replace` puts this one in its place. */
	save?(run: string, replace: boolean): { ok: boolean; text: string; exists?: boolean };
}

type Level = { kind: "runs" } | { kind: "phases"; run: string } | { kind: "agents"; run: string; phase: string } | { kind: "agent"; run: string; seq: number } | { kind: "messages"; run: string };

const NOTICE_MS = 4_000;
const CONFIRM_MS = 3_000;
const SPLIT_MIN_WIDTH = 100;
const BACK = [{ key: "←/esc", label: "back" }];

/** A theme that draws no color, for NO_COLOR: bold stays, every color and background goes. */
export function colorless(theme: SheetTheme): SheetTheme {
	return { fg: (_key, text) => text, bg: (_key, text) => text, bold: (text) => theme.bold(text), getFgAnsi: () => "", getBgAnsi: () => "", getColorMode: () => theme.getColorMode() };
}


/** Whether `p` does something: a run that starts nobody any more can still be let go, for a worker that waits to go on. */
const canHold = (run: ViewRun): boolean => run.state === "running" || (run.state === "stopping" && run.controls.paused);

export class SwarmView implements SheetSource {
	private readonly stack: Level[] = [{ kind: "runs" }];
	/** The selected item of each level, by a key that survives new items: run id, phase title, agent seq. */
	private readonly picked = new Map<string, string | number>();
	private readonly feed = new Feed();
	private filter: CellState | undefined;
	private notified: { text: string; color: string; at: number; banner?: "danger" | "info" } | undefined;
	private armed: { run: string; at: number; what: "stop" | "save" } | undefined;
	private readonly openedDirectly: boolean;
	private lines: Lines = { lines: [], items: [] };
	private readonly theme: SheetTheme;
	private readonly source: SwarmViewSource;
	private readonly paint: ViewPaint;

	constructor(theme: SheetTheme, source: SwarmViewSource) {
		this.theme = theme;
		this.source = source;
		const palette = paletteFrom(theme);
		this.paint = { fg: (key, text) => { try { return theme.fg(key, text); } catch { return text; } }, bold: (text) => theme.bold(text), ...(palette ? { palette } : {}) };
		const only = source.run ?? (source.runs().length === 1 ? source.runs()[0]?.id : undefined);
		this.openedDirectly = only !== undefined;
		if (only) { this.picked.set("runs", only); this.stack.push({ kind: "phases", run: only }); }
	}

	private now(): number {
		return this.source.now?.() ?? Date.now();
	}

	private get level(): Level {
		return this.stack[this.stack.length - 1] ?? { kind: "runs" };
	}

	private run(id: string): ViewRun | undefined {
		return this.source.runs().find((run) => run.id === id);
	}

	/** The level's run, while it exists; a gone run takes the view back to the list. */
	private current(): ViewRun | undefined {
		const level = this.level;
		return level.kind === "runs" ? this.selectedRun() : this.run(level.run);
	}

	private selectedRun(): ViewRun | undefined {
		const runs = this.source.runs();
		return runs.find((run) => run.id === this.picked.get("runs")) ?? runs[runs.length - 1];
	}

	private agentsOf(run: ViewRun, phase: string): AgentEntry[] {
		return run.agents.filter((entry) => phaseOf(entry) === phase && (this.filter === undefined || cellState(entry) === this.filter));
	}

	/** The keys of the level's items in order, and the selected one's index. */
	private items(): { keys: Array<string | number>; at: number; key: string } {
		const level = this.level;
		const run = level.kind === "runs" ? undefined : this.run(level.run);
		const keys: Array<string | number> = level.kind === "runs" ? this.source.runs().map((each) => each.id)
			: level.kind === "phases" && run ? phaseList(run)
				: level.kind === "agents" && run ? this.agentsOf(run, level.phase).map((entry) => entry.seq)
					: level.kind === "messages" && run ? feedItems(run).map((item) => item.key) : [];
		const key = level.kind === "runs" ? "runs" : level.kind === "agents" ? `agents:${level.run}:${level.phase}` : level.kind === "agent" ? "agent" : `${level.kind}:${level.run}`;
		const chosen = this.picked.get(key);
		const found = keys.findIndex((each) => each === chosen);
		return { keys, at: found >= 0 ? found : level.kind === "runs" || level.kind === "messages" ? keys.length - 1 : 0, key };
	}

	frame(): void {
		const level = this.level;
		if (level.kind !== "runs" && !this.run(level.run)) this.stack.splice(1);
	}

	title(): string {
		const level = this.level;
		if (level.kind === "runs") return `Swarm runs · ${this.source.runs().length}`;
		const run = this.run(level.run);
		const name = run?.name ?? level.run;
		if (level.kind === "phases") return `swarm ${name}`;
		if (level.kind === "agents") return `swarm ${name} › ${level.phase}`;
		if (level.kind === "messages") return `swarm ${name} › messages`;
		const entry = run?.agents[level.seq - 1];
		return `swarm ${name} › ${entry ? phaseOf(entry) : ""} › ${entry?.label ?? `agent ${level.seq}`}`;
	}

	titleColor(): string {
		return "accent";
	}

	band(width: number): string {
		const run = this.level.kind === "runs" ? undefined : this.current();
		if (run) return runHeader(run, this.paint, width, this.now(), this.source.rates(run.id));
		const runs = this.source.runs();
		const live = runs.filter((each) => each.state === "running" || each.state === "stopping");
		const agents = live.reduce((sum, each) => sum + each.counts().live, 0);
		return ` ${this.paint.fg("muted", [`${runs.length} run${runs.length === 1 ? "" : "s"}`, `${live.length} running`, `${agents} live agents`].join("  "))}`;
	}

	head(width: number): string[] {
		const level = this.level;
		if (level.kind === "runs") return [];
		const run = this.run(level.run);
		if (!run) return [];
		const stop = run.stopReason ? [this.paint.fg("warning", `Stop reason: ${run.stopReason}`)] : [];
		if (level.kind === "phases") {
			const caps = run.caps.limits;
			const facts = [`agents ${run.agents.length}${caps.maxAgents === undefined ? "" : `/${caps.maxAgents}`}`, `${caps.maxConcurrent} at once`, ...[goShareText(run.goUse())].filter((fact) => fact !== undefined), ...(run.controls.paused ? ["new starts held"] : [])];
			const pace = paceText(paceOf(run.agents), { window: run.goUse().window, atOnce: caps.maxConcurrent });
			return [...(run.description ? [this.paint.fg("muted", run.description)] : []), this.paint.fg("dim", facts.join("  ·  ")), ...(pace ? [this.paint.fg("dim", pace)] : []), ...stop].slice(0, Math.max(1, width));
		}
		if (level.kind === "agents") {
			const all = run.agents.filter((entry) => phaseOf(entry) === level.phase);
			const filter = this.filter ? `showing ${STATE_WORD[this.filter]}` : "showing all";
			return [`${this.paint.bold(this.paint.fg("text", level.phase))}  ${countsText(this.paint, all)}`, this.paint.fg("dim", `${filter} (f to filter)`), ...stop];
		}
		if (level.kind === "messages") return [this.paint.fg("dim", "Tasks from the script, what came back, and what agents posted on their message boards."), ...stop];
		const entry = run.agents[level.seq - 1];
		return entry ? detailFacts(entry, this.paint, this.now(), width) : [];
	}

	bodyLabel(): string {
		const level = this.level;
		return level.kind;
	}

	body(width: number): string[] {
		const highlight = selectedBackground(this.theme);
		this.lines = this.compute(width, highlight);
		const { focus } = this.lines;
		if (!focus || !highlight || this.level.kind === "agent" || (this.level.kind === "phases" && width >= SPLIT_MIN_WIDTH)) return this.lines.lines;
		const lines = [...this.lines.lines];
		lines.splice(focus.line, focus.rows, ...onBackground(lines.slice(focus.line, focus.line + focus.rows), width, highlight));
		return lines;
	}

	private compute(width: number, highlight?: string): Lines {
		const level = this.level;
		const now = this.now();
		const { at } = this.items();
		if (level.kind === "runs") return runLines(this.source.runs(), at, this.paint, width, now, (id) => this.source.rates(id));
		const run = this.run(level.run);
		if (!run) return { lines: [], items: [] };
		const rates = this.source.rates(run.id);
		if (level.kind === "phases") {
			return width >= SPLIT_MIN_WIDTH
				? splitPhaseLines(run, at, this.paint, width, now, rates, highlight)
				: phaseLines(run, at, this.paint, width, now, rates);
		}
		if (level.kind === "agents") return agentLines(this.agentsOf(run, level.phase), at, this.paint, width, now, rates, this.filter);
		if (level.kind === "messages") return this.feed.lines(feedItems(run), run, at, this.paint, width);
		const entry = run.agents[level.seq - 1];
		return entry ? detailLines(entry, entry.name ? this.source.messages(entry.name) : [], this.paint, width, now) : { lines: [], items: [] };
	}

	bodyKey(): unknown {
		return this.stack.map((level) => JSON.stringify(level)).join("/");
	}

	focus(): { line: number; rows: number } | undefined {
		return this.level.kind === "agent" ? undefined : this.lines.focus ?? { line: 0, rows: 1 };
	}

	pickBody(line: number): boolean {
		const item = this.lines.items[line];
		if (item === undefined || this.level.kind === "agent") return false;
		const { keys, key } = this.items();
		const chosen = keys[item];
		if (chosen === undefined) return false;
		this.picked.set(key, chosen);
		this.open();
		return true;
	}

	/** The footer: only the keys that do something here and now. */
	keys(): readonly SheetKey[] {
		const level = this.level;
		const run = this.current();
		const live = run?.state === "running" || run?.state === "stopping";
		const pause = run && canHold(run) ? [{ key: "p", label: run.controls.paused ? "resume" : "pause" }] : [];
		const stopRun = live ? [{ key: "x x", label: "stop run" }] : [];
		const target = this.agent();
		const entry = target ? target.run.agents[target.seq - 1] : undefined;
		const stopAgent = entry && (entry.state === "live" || entry.state === "queued") ? [{ key: "x", label: "stop agent" }] : [];
		const restart = entry?.state === "live" ? [{ key: "r", label: "restart" }] : [];
		const save = this.source.save && run ? [{ key: "s", label: "save" }] : [];
		if (level.kind === "runs") return [{ key: "↑↓", label: "select" }, { key: "enter", label: "open" }, ...pause, ...stopRun, ...save, { key: "esc", label: "close" }];
		if (level.kind === "phases") return [{ key: "↑↓", label: "select" }, { key: "enter/→", label: "agents" }, { key: "m", label: "messages" }, ...BACK, ...pause, ...stopRun, ...save, { key: "j/k", label: "scroll" }];
		if (level.kind === "agents") return [{ key: "↑↓", label: "select" }, { key: "enter/→", label: "open" }, { key: "m", label: "messages" }, ...BACK, { key: "f", label: "filter" }, ...stopAgent, ...restart, ...pause];
		if (level.kind === "messages") return [{ key: "↑↓", label: "select" }, { key: "enter/→", label: "open agent" }, ...BACK, ...stopAgent, { key: "j/k", label: "scroll" }];
		return [{ key: "j/k ↑↓", label: "scroll" }, ...BACK, ...stopAgent, ...restart, ...pause];
	}

	/** Notices sit in foot() above the key footer so key hints never disappear for 4 seconds. */
	foot(width: number): string[] {
		if (!this.notified || this.now() - this.notified.at > NOTICE_MS) return [];
		const text = this.paint.fg(this.notified.color, this.notified.text);
		if (this.notified.banner === "danger" && this.paint.palette) {
			return onBackground([text], width, bgSgr(this.paint.palette.fail, this.paint.palette.mode));
		}
		return [text];
	}

	/** Never replace the persistent keybinding footer; notices draw above it via foot(). */
	notice(): { text: string; color: string } | undefined {
		return undefined;
	}

	/** Never: the view redraws through the swarm's gate (openSwarmView), not the sheet's own frames. */
	live(): boolean {
		return false;
	}

	/** Whether a run the view shows is live, so its spinners and numbers move. */
	moving(): boolean {
		const level = this.level;
		const runs = level.kind === "runs" ? this.source.runs() : [this.run(level.run)].filter((run): run is ViewRun => run !== undefined);
		return runs.some((run) => run.state === "running" || run.state === "stopping");
	}

	key(data: string): boolean {
		const letter = decodeKittyPrintable(data) ?? data;
		const level = this.level;
		if (matchesKey(data, "escape") || matchesKey(data, "left")) return this.back(matchesKey(data, "escape"));
		if (matchesKey(data, "enter") || matchesKey(data, "right")) { if (level.kind !== "agent") this.open(); return true; }
		if (matchesKey(data, "up") || matchesKey(data, "down")) return level.kind === "agent" ? false : this.move(matchesKey(data, "up") ? -1 : 1);
		if (letter === "m") return this.toggleMessages();
		if (letter === "f") return this.cycleFilter();
		if (letter === "p") return this.togglePause();
		if (letter === "X") return this.stopWholeRun();
		if (letter === "x") return this.stop();
		if (letter === "r") return this.restart();
		if (letter === "s") return this.save();
		return false;
	}

	/** A notice above the persistent key footer; a control that settles later asks for its own redraw. */
	private say(text: string, color = "muted", banner?: "danger" | "info"): void {
		this.notified = { text, color, at: this.now(), ...(banner ? { banner } : {}) };
		this.source.gate.request();
	}

	private back(escape: boolean): boolean {
		// Single Esc closes directly when /swarm opened straight into the session's only run.
		if (escape && this.stack.length === 2 && this.openedDirectly && this.source.runs().length <= 1) return false;
		if (this.stack.length <= 1) return !escape;
		this.stack.pop();
		return true;
	}

	private move(step: number): boolean {
		const { keys, at, key } = this.items();
		const next = keys[Math.min(keys.length - 1, Math.max(0, at + step))];
		if (next !== undefined) this.picked.set(key, next);
		return true;
	}

	private open(): void {
		const level = this.level;
		const { keys, at } = this.items();
		const chosen = keys[at];
		if (chosen === undefined) return;
		if (level.kind === "runs") this.stack.push({ kind: "phases", run: String(chosen) });
		else if (level.kind === "phases") this.stack.push({ kind: "agents", run: level.run, phase: String(chosen) });
		else if (level.kind === "agents") this.openAgent(level.run, Number(chosen));
		else if (level.kind === "messages") this.openAgent(level.run, this.agent()?.seq ?? 0);
	}

	/** The agent's chat, or its task and state here while it has none. */
	private openAgent(run: string, seq: number): void {
		if (!this.source.openAgent?.(run, seq)) this.stack.push({ kind: "agent", run, seq });
	}

	private toggleMessages(): boolean {
		if (this.level.kind === "messages") { this.stack.pop(); return true; }
		const run = this.current();
		if (run) this.stack.push({ kind: "messages", run: run.id });
		return true;
	}

	private cycleFilter(): boolean {
		if (this.level.kind !== "agents") { this.say("f filters the agent list: open a phase first."); return true; }
		this.filter = FILTERS[(FILTERS.indexOf(this.filter) + 1) % FILTERS.length];
		this.say(this.filter ? `Showing ${STATE_WORD[this.filter]} agents.` : "Showing all agents.");
		return true;
	}

	private togglePause(): boolean {
		const run = this.current();
		if (!run || !canHold(run)) { this.say("No running swarm here to pause."); return true; }
		if (run.controls.paused) { run.controls.resume(); this.say(`Swarm ${run.name} starts agents again.`, "accent"); }
		else { run.controls.pause(); this.say(`Swarm ${run.name} holds new starts; live agents go on.`, "warning"); }
		return true;
	}

	/** The agent the level is on: the one shown, or the one selected in the list. */
	private agent(): { run: ViewRun; seq: number } | undefined {
		const level = this.level;
		const run = level.kind === "runs" ? undefined : this.run(level.run);
		if (!run) return undefined;
		if (level.kind === "agent") return { run, seq: level.seq };
		if (level.kind !== "agents" && level.kind !== "messages") return undefined;
		const { keys, at } = this.items();
		return keys[at] === undefined ? undefined : { run, seq: Number.parseInt(String(keys[at]), 10) };
	}

	private stopWholeRun(): boolean {
		const run = this.current();
		if (!run || (run.state !== "running" && run.state !== "stopping")) { this.say("No live swarm here to stop."); return true; }
		if (this.confirmed(run.id, "stop")) {
			this.say(`Stopping swarm ${run.name}; its report goes to main.`, "warning", "danger");
			this.settle(run.stop("the user stopped it in the swarm view").then(() => undefined), `Can't stop swarm ${run.name}`);
		} else {
			this.armed = { run: run.id, at: this.now(), what: "stop" };
			this.say(`Press x or X again to stop swarm ${run.name} and all its agents.`, "error", "danger");
		}
		return true;
	}

	private stop(): boolean {
		const run = this.current();
		if (run && this.armed?.run === run.id && this.armed.what === "stop" && this.now() - this.armed.at < CONFIRM_MS) {
			return this.stopWholeRun();
		}
		const target = this.agent();
		if (target) {
			this.settle(target.run.controls.stopAgent(target.seq), "Can't stop it", `Stopped agent ${target.seq}.`);
			return true;
		}
		return this.stopWholeRun();
	}

	/** Whether this press is the second of two within CONFIRM_MS for the same run and action; it uses the first up. */
	private confirmed(run: string, what: "stop" | "save"): boolean {
		const yes = this.armed?.run === run && this.armed.what === what && this.now() - this.armed.at < CONFIRM_MS;
		if (yes) this.armed = undefined;
		return yes;
	}

	/** s: saves the run's script (M3); a second s replaces another script of its name. */
	private save(): boolean {
		const run = this.current();
		if (!run || !this.source.save) { this.say("s saves a run's script: select a run first."); return true; }
		const result = this.source.save(run.id, this.confirmed(run.id, "save"));
		if (result.exists) {
			this.armed = { run: run.id, at: this.now(), what: "save" };
			this.say(`${result.text} Press s again to replace it.`, "warning");
		} else this.say(result.text, result.ok ? "accent" : "warning");
		return true;
	}

	private restart(): boolean {
		const target = this.agent();
		if (!target) { this.say("r restarts an agent: select one in a phase."); return true; }
		this.settle(target.run.controls.restartAgent(target.seq), "Can't restart it", `Restarting agent ${target.seq}; it counts against the agent cap.`);
		return true;
	}

	/** Shows how a control ended: `done` once it did, or why it could not (a refusal or an error). */
	private settle(action: Promise<string | undefined>, failed: string, done?: string): void {
		action.then(
			(refused) => { if (refused) this.say(`${failed}: ${refused}.`, "warning"); else if (done) this.say(done, "accent"); },
			(error: unknown) => this.say(`${failed}: ${error instanceof Error ? error.message : String(error)}.`, "warning"),
		);
	}
}

export type ViewHost = SheetHost;

/**
 * Opens the view; while a run it shows is live, it asks the gate for a
 * redraw at the spinner's pace. Not openSheet: with NO_COLOR the sheet's own
 * frame must draw without color too.
 */
export interface ViewOptions {
	readonly env?: NodeJS.ProcessEnv;
	/** Calls `fn` every `ms` until the returned stop; tests drive it by hand. */
	readonly frames?: (fn: () => void, ms: number) => () => void;
}

export function openSwarmView(ui: ViewHost, source: SwarmViewSource, options: ViewOptions = {}): ShownOverlay {
	const env = options.env ?? process.env;
	const frames = options.frames ?? everyFrame;
	let sheet: Sheet | undefined;
	let view: SwarmView | undefined;
	let stopFrames: (() => void) | undefined;
	const closed = ui.custom<void>((tui, theme, _keybindings, done) => {
		const drawn = noColor(env) ? colorless(theme) : theme;
		view = new SwarmView(drawn, source);
		source.gate.bind(() => tui.requestRender());
		stopFrames = frames(() => {
			if (sheet && !sheet.isOpen()) { stopFrames?.(); stopFrames = undefined; return; }
			if (view?.moving()) source.gate.request();
		}, LIVE_FRAME_MS);
		sheet = new Sheet(tui, drawn, view, () => done(undefined));
		return sheet;
	}, { overlay: true, overlayOptions: SHEET_OVERLAY, onHandle: (handle) => sheet?.attach(handle) });
	const end = () => { stopFrames?.(); stopFrames = undefined; };
	closed.then(end, end);
	return { closed, isOpen: () => sheet?.isOpen() ?? false };
}
