/**
 * The approval card: what a proposed swarm will do and what it may spend,
 * for a person to run or cancel. The model proposes; only a key press in
 * the terminal starts a run. The cursor starts on Cancel, so a stray Enter
 * while the card appears starts nothing.
 */
import { matchesKey, truncateToWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { hints, rule, type Paint } from "../computer-use/paint.ts";
import { estimateUnits, type GoWindow } from "./allowance.ts";
import { HARD_MAX, type SwarmConfig } from "./config.ts";
import { localHoursText, localOpen, resolveWorkerModel, type WorkerModel } from "./models.ts";
import type { SandboxLevel } from "./sandbox-level.ts";
import { type ParsedScript, stripCode } from "./script.ts";
import { plainText } from "./text.ts";

export type CardAnswer = "run" | "cancel";

/** What a resume reuses (M3): the earlier run, how it ended, its done results and the ones that run again. */
export interface ResumeNote {
	readonly from: string;
	readonly state: string;
	readonly reusable: number;
	readonly unfinished: number;
	/** The model gave an edited script: calls from the first changed one on run again. */
	readonly edited?: boolean;
}

export interface CardInput {
	readonly script: ParsedScript;
	readonly config: SwarmConfig;
	readonly mainModel: string | undefined;
	readonly goWindow: GoWindow;
	/** The agent count the model expects, if it gave one. */
	readonly expected?: number;
	/** Where `expected` comes from when the model did not give it (M3): a resumed run's journal, or a bundled script's limit; `atMost` for a limit. */
	readonly expectedFrom?: { readonly text: string; readonly atMost?: boolean };
	readonly now: number;
	readonly windowPct: (provider: string) => number | undefined;
	/** What keeps the script's process in on this host (sandbox-level.ts). */
	readonly sandbox: SandboxLevel;
	/** A resume's journal (M3). */
	readonly resume?: ResumeNote;
	/** Where a saved or bundled script came from (M3). */
	readonly origin?: string;
}

export interface Card {
	readonly title: string;
	readonly description?: string;
	readonly phases: readonly string[];
	readonly agents: string;
	/** One line for each model, with its provider's allowance estimate and cap. */
	readonly models: readonly string[];
	readonly caps: string;
	/** Whether workers only read, or some write in worktrees. */
	readonly files: string;
	/** Whether workers get the web tools (meta web). */
	readonly web: string;
	/** The script process's sandbox level and what each part is. */
	readonly sandbox: string;
	readonly warnings: readonly string[];
	readonly script: string;
	/** What a resume reuses, and where a saved or bundled script came from (M3). */
	readonly resume?: string;
	readonly origin?: string;
}

/** The agents the run is expected to start: the model's count, else what the script text shows. */
export function expectedAgents(input: Pick<CardInput, "script" | "expected" | "config">): number {
	return Math.min(input.config.maxAgents, input.expected ?? input.script.estimate.agents);
}

function agentsText(input: CardInput): string {
	const { estimate } = input.script;
	const shown = `the script shows ${estimate.agents} agent call${estimate.agents === 1 ? "" : "s"}${estimate.open ? " inside a fan-out" : ""}`;
	const from = input.expectedFrom;
	const about = input.expected === undefined ? `${estimate.agents}${estimate.open ? " or more" : ""}`
		: from ? `${from.atMost ? "at most" : "about"} ${input.expected} (${from.text})` : `about ${input.expected} (the model's estimate; ${shown})`;
	return `${about}, cap ${input.config.maxAgents}`;
}

/** The models the run may use: those the script names, and the default. */
function modelsOf(input: CardInput): { models: WorkerModel[]; problems: string[] } {
	const models: WorkerModel[] = [];
	const problems: string[] = [];
	for (const query of [...input.script.models, input.config.defaultModel]) {
		const resolved = resolveWorkerModel(query, input.config, input.mainModel);
		if (!resolved.ok) problems.push(resolved.error);
		else if (!models.some((model) => model.ref === resolved.model.ref)) models.push(resolved.model);
	}
	return { models, problems };
}

function modelLine(model: WorkerModel, input: CardInput): string {
	const name = model.label === model.ref ? model.ref : `${model.label} (${model.ref})`;
	const { config } = input;
	if (model.kind === "go") {
		const cap = input.goWindow.units * config.allowanceShare;
		const units = estimateUnits(expectedAgents(input), config.maxTurns, input.goWindow.multiplier);
		return `${name}: Go allowance up to about ${units.toFixed(2)} units; cap ${cap.toFixed(2)} units (${Math.round(config.allowanceShare * 100)}% of a ${input.goWindow.units.toFixed(1)}-unit 5-hour window, from the ${input.goWindow.source})`;
	}
	if (model.kind === "local") {
		const open = localOpen(input.now, config.local) ? "open now" : "closed now: local agents are refused";
		return `${name}: free, at most ${config.local.maxConcurrent} at a time, and ${HARD_MAX.local} on this machine across all runs and sessions, ${localHoursText(config.local)} (${open})`;
	}
	const pct = input.windowPct(model.provider);
	if (pct === undefined) return `${name}: ${model.provider} 5-hour window: no reading now, so the run may spend up to $${config.fallbackCostUsd.toFixed(2)} list on it (swarm.fallbackCostUsd)`;
	return `${name}: ${model.provider} 5-hour window ${Math.round(pct)}% now; no agent starts after it rises ${config.windowRisePct} points or reaches ${config.windowMaxPct}%`;
}

function resumeText(note: ResumeNote): string {
	const edited = note.edited ? "; the script was edited, so calls from the first changed one on run again" : "";
	return `of ${note.from} (${note.state}): up to ${note.reusable} saved agent results are reused where their calls are the same; ${note.unfinished} that stopped or failed run again${edited}`;
}

/** Model text on the card has no terminal escapes or control characters (review round 2, M-d). */
export { plainText };

const WRITES = /\breadOnly\s*:\s*false\b/;

export function buildCard(input: CardInput): Card {
	const { script, config } = input;
	const { models, problems } = modelsOf(input);
	const warnings = [...config.warnings.map((warning) => `pi-extras.json swarm: ${warning}`), ...problems.map((problem) => `${problem} That call fails.`)];
	// Only a run that config let through without a network guard gets here with one open (tool.ts).
	if (!input.sandbox.network) warnings.push(`reduced sandbox (swarm.allowReducedSandbox): ${input.sandbox.gaps.join("; ")}`);
	if (models.some((model) => model.kind === "go") && input.goWindow.multiplier > 1) warnings.push(`OpenCode peak hours now: Go counts each token ${input.goWindow.multiplier} times.`);
	const writes = WRITES.test(stripCode(script.body));
	return {
		title: plainText(`Run swarm ${script.name}?`),
		...(script.description ? { description: plainText(script.description) } : {}),
		phases: script.phases.map(plainText),
		agents: agentsText(input),
		models: models.map((model) => plainText(modelLine(model, input))),
		caps: `${config.maxAgents} agents, ${config.maxConcurrent} at once, ${config.maxWallMinutes} min; each agent at most ${config.maxTurns} turns and ${config.workerMaxMinutes} min`,
		files: writes ? "some workers write, each in its own git worktree and with no shell; the report lists the worktrees for one merge step" : "read-only",
		web: script.web ? "on: workers may search and fetch web pages (meta web: true); a URL can carry data out" : "off: workers get no web tools",
		sandbox: `${input.sandbox.text} (${input.sandbox.detail})`,
		warnings: warnings.map(plainText),
		script: script.source.replace(/\r\n?/g, "\n").split("\n").map(plainText).join("\n"),
		...(input.resume ? { resume: plainText(resumeText(input.resume)) } : {}), ...(input.origin ? { origin: plainText(input.origin) } : {}),
	};
}

/** The card as plain text, for logs and tests. */
export function cardText(card: Card): string {
	return [
		card.title, ...(card.description ? [card.description] : []), "",
		...(card.origin ? [`Script: ${card.origin}`] : []),
		...(card.resume ? [`Resume: ${card.resume}`] : []),
		`Phases: ${card.phases.length ? card.phases.join(" → ") : "none named"}`,
		`Agents: ${card.agents}`,
		"Models:", ...card.models.map((line) => `  ${line}`),
		`Caps: ${card.caps}`,
		`Files: ${card.files}`,
		`Web: ${card.web}`,
		`Sandbox: ${card.sandbox}`,
		...card.warnings.map((warning) => `Warning: ${warning}`),
	].join("\n");
}

const CHOICES: ReadonlyArray<{ label: string; key: "run" | "view" | "cancel" }> = [
	{ label: "Run", key: "run" }, { label: "View script", key: "view" }, { label: "Cancel", key: "cancel" },
];

export class SwarmCard implements Component {
	private selected = CHOICES.length - 1;
	private viewing = false;
	private scroll = 0;
	private finished = false;
	private readonly lines: string[];
	private readonly card: Card;
	private readonly paint: Paint;
	private readonly done: (answer: CardAnswer) => void;
	private readonly rows: () => number;

	constructor(card: Card, paint: Paint, done: (answer: CardAnswer) => void, rows: () => number = () => 24) {
		this.card = card;
		this.paint = paint;
		this.done = done;
		this.rows = rows;
		this.lines = card.script.split("\n");
	}

	render(width: number): string[] {
		return this.viewing ? this.renderScript(width) : this.renderCard(width);
	}

	private renderCard(width: number): string[] {
		const { paint, card } = this;
		const inner = Math.max(10, width - 2);
		const wrap = (text: string) => wrapTextWithAnsi(text, inner);
		const label = (name: string, value: string) => wrap(`${paint.fg("muted", name)} ${paint.fg("text", value)}`);
		const body = [...wrap(paint.bold(card.title)), ...(card.description ? wrap(paint.fg("muted", card.description)) : []), "",
			...(card.origin ? label("Script", card.origin) : []), ...(card.resume ? label("Resume", card.resume) : []),
			...label("Phases", card.phases.length ? card.phases.join(" → ") : "none named"), ...label("Agents", card.agents),
			paint.fg("muted", "Models"), ...card.models.flatMap((line) => wrap(`  ${paint.fg("text", line)}`)), ...label("Caps", card.caps), ...label("Files", card.files), ...label("Web", card.web), ...label("Sandbox", card.sandbox),
			...card.warnings.flatMap((warning) => wrap(`${paint.fg("warning", paint.bold("Warning"))} ${paint.fg("text", warning)}`)), ""];
		CHOICES.forEach((choice, index) => body.push(index === this.selected ? paint.fg("accent", `→ ${choice.label}`) : `  ${paint.fg("text", choice.label)}`));
		body.push("", hints(paint, [["↑↓", "navigate"], ["enter", "select"], ["esc", "cancel"]]));
		return this.frame(body, width);
	}

	private renderScript(width: number): string[] {
		const { paint } = this;
		const height = this.height();
		const digits = String(this.lines.length).length;
		const shown = this.lines.slice(this.scroll, this.scroll + height).map((line, index) => `${paint.fg("dim", String(this.scroll + index + 1).padStart(digits))}  ${paint.fg("text", line.replace(/\t/g, "  "))}`);
		const position = `lines ${this.scroll + 1}-${Math.min(this.lines.length, this.scroll + height)} of ${this.lines.length}`;
		return this.frame([paint.bold(`Script of ${this.card.title.replace(/^Run swarm (.*)\?$/, "$1")}`), "", ...shown, "", `${paint.fg("muted", position)}   ${hints(paint, [["↑↓ pgup pgdn", "scroll"], ["esc", "back to the card"]])}`], width);
	}

	private frame(body: string[], width: number): string[] {
		return [rule(this.paint, width), ...body.map((line) => truncateToWidth(line ? ` ${line}` : "", width, "…")), rule(this.paint, width)];
	}

	private height(): number {
		return Math.max(5, this.rows() - 8);
	}

	handleInput(data: string): void {
		if (this.viewing) return this.scrollInput(data);
		if (matchesKey(data, "up")) this.selected = Math.max(0, this.selected - 1);
		else if (matchesKey(data, "down")) this.selected = Math.min(CHOICES.length - 1, this.selected + 1);
		else if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) this.finish("cancel");
		else if (matchesKey(data, "enter")) {
			const choice = CHOICES[this.selected]?.key ?? "cancel";
			if (choice === "view") { this.viewing = true; this.scroll = 0; }
			else this.finish(choice);
		}
	}

	private scrollInput(data: string): void {
		const last = Math.max(0, this.lines.length - this.height());
		if (matchesKey(data, "up")) this.scroll = Math.max(0, this.scroll - 1);
		else if (matchesKey(data, "down")) this.scroll = Math.min(last, this.scroll + 1);
		else if (matchesKey(data, "pageUp")) this.scroll = Math.max(0, this.scroll - this.height());
		else if (matchesKey(data, "pageDown")) this.scroll = Math.min(last, this.scroll + this.height());
		else if (matchesKey(data, "escape") || matchesKey(data, "enter") || data === "q") this.viewing = false;
		else if (matchesKey(data, "ctrl+c")) this.finish("cancel");
	}

	/** Also called when the tool call is aborted, so the card closes with a cancel. */
	finish(answer: CardAnswer): void {
		if (this.finished) return;
		this.finished = true;
		this.done(answer);
	}

	invalidate(): void {}
}
