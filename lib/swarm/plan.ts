/**
 * A run's plan: what it will do and what it may spend, worked out when it
 * starts. The owner's decision of 2026-12-16 removed the approval card: a
 * swarm starts at once, and its caps and sandbox are what hold it. The plan
 * stays on the run as data (RunSummary.plan, the tool result's details), so
 * the transcript and /swarm can show what the card showed. Every string in
 * it is plain text: model text loses its terminal escapes (plainText).
 */
import { estimateUnits, type GoWindow, peakText, unitDecimals } from "./allowance.ts";
import { goCapUnits } from "./caps.ts";
import { localModelOf, type SwarmConfig } from "./config.ts";
import { localHoursText, localOpen, resolveWorkerModel, type WorkerModel } from "./models.ts";
import type { SandboxLevel } from "./sandbox-level.ts";
import { type ParsedScript, stripCode } from "./script.ts";
import { plainText } from "./text.ts";

/** What a resume reuses (M3): the earlier run, how it ended, its done results and the ones that run again. */
export interface ResumeNote {
	readonly from: string;
	readonly state: string;
	readonly reusable: number;
	readonly unfinished: number;
	/** The model gave an edited script: calls from the first changed one on run again. */
	readonly edited?: boolean;
}

export interface PlanInput {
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
	/** The args the script reads, shown cut (review M3 round 1, M1). */
	readonly args?: unknown;
	/** The Go window guard's line across runs and sessions (M4, go-guard.ts useText), shown when the run uses Go. */
	readonly goGuard?: string;
}

/** What the run will do, as plain text for each part: stable data for the transcript row and /swarm. */
export interface RunPlan {
	/** The script's meta name. */
	readonly name: string;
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
	/** The args as JSON, cut to MAX_ARGS_SHOWN characters; absent when the script gets none. */
	readonly args?: string;
	/** What a resume reuses, and where a saved or bundled script came from (M3). */
	readonly resume?: string;
	readonly origin?: string;
	/** The OpenCode Go 5-hour window across runs and sessions, and the percent past which no Go agent starts (M4); absent when the run uses no Go model. */
	readonly window?: string;
}

/** The most characters of the args that a plan shows. */
export const MAX_ARGS_SHOWN = 300;

function argsText(args: unknown): string | undefined {
	if (args === undefined) return undefined;
	let json: string | undefined;
	try { json = JSON.stringify(args); } catch (error) { return `not JSON (${error instanceof Error ? error.message : String(error)})`; }
	if (json === undefined) return undefined;
	return json.length > MAX_ARGS_SHOWN ? `${json.slice(0, MAX_ARGS_SHOWN)}… (${json.length} characters)` : json;
}

/** The agents the run is expected to start: the model's count, else what the script text shows. */
export function expectedAgents(input: Pick<PlanInput, "script" | "expected" | "config">): number {
	return Math.min(input.config.maxAgents, input.expected ?? input.script.estimate.agents);
}

function agentsText(input: PlanInput): string {
	const { estimate } = input.script;
	const shown = `the script shows ${estimate.agents} agent call${estimate.agents === 1 ? "" : "s"}${estimate.open ? " inside a fan-out" : ""}`;
	const from = input.expectedFrom;
	const about = input.expected === undefined ? `${estimate.agents}${estimate.open ? " or more" : ""}`
		: from ? `${from.atMost ? "at most" : "about"} ${input.expected} (${from.text})` : `about ${input.expected} (the model's estimate; ${shown})`;
	return `${about}, cap ${input.config.maxAgents}`;
}

/** The models a run may use, without the ones it can't (start.ts: a run of Go models only). */
export const runModels = (input: Pick<PlanInput, "script" | "config" | "mainModel">): WorkerModel[] => modelsOf(input).models;


/** The models the run may use: those the script names, and the default. */
function modelsOf(input: Pick<PlanInput, "script" | "config" | "mainModel">): { models: WorkerModel[]; problems: string[] } {
	const models: WorkerModel[] = [];
	const problems: string[] = [];
	for (const query of [...input.script.models, input.config.defaultModel]) {
		const resolved = resolveWorkerModel(query, input.config, input.mainModel);
		if (!resolved.ok) problems.push(resolved.error);
		else if (!models.some((model) => model.ref === resolved.model.ref)) models.push(resolved.model);
	}
	return { models, problems };
}

function modelLine(model: WorkerModel, input: PlanInput): string {
	const name = model.label === model.ref ? model.ref : `${model.label} (${model.ref})`;
	const { config } = input;
	if (model.kind === "go") {
		const share = input.goWindow.units * config.allowanceShare;
		const cap = goCapUnits(config, input.goWindow.units);
		const units = estimateUnits(expectedAgents(input), config.maxTurns, input.goWindow.multiplier);
		const of = `${Math.round(config.allowanceShare * 100)}% of ${cap < share ? "the" : "a"} ${input.goWindow.units.toFixed(1)}-unit 5-hour window, from the ${input.goWindow.source}`;
		const why = cap < share ? `the script's meta.caps; ${of}, is ${share.toFixed(2)}` : of;
		return `${name}: Go allowance up to about ${units.toFixed(2)} units; cap ${cap.toFixed(unitDecimals(cap))} units (${why})`;
	}
	const local = model.kind === "local" ? localModelOf(config, model.ref) : undefined;
	if (local?.bad !== undefined) return `${name}: refused: its swarm.localModels entry ${local.bad}`;
	if (local) {
		const open = localOpen(input.now, local) ? "open now" : "closed now: local agents are refused";
		return `${name}: free, at most ${local.maxConcurrent} at a time on this machine across all runs and sessions, ${localHoursText(local)} (${open})`;
	}
	const pct = input.windowPct(model.provider);
	if (pct === undefined) return `${name}: ${model.provider} 5-hour window: no reading now, so the run may spend up to $${config.fallbackCostUsd.toFixed(2)} list on it (swarm.fallbackCostUsd)`;
	return `${name}: ${model.provider} 5-hour window ${Math.round(pct)}% now; no agent starts after it rises ${config.windowRisePct} points or reaches ${config.windowMaxPct}%`;
}

function resumeText(note: ResumeNote): string {
	const edited = note.edited ? "; the script was edited, so calls from the first changed one on run again" : "";
	return `of ${note.from} (${note.state}): up to ${note.reusable} saved agent results are reused where their calls are the same; ${note.unfinished} that stopped or failed run again${edited}`;
}

/** Model text in the plan has no terminal escapes or control characters (review round 2, M-d). */
export { plainText };

/** Which caps the script's meta.caps lowered (M4); goUnits only when it is below the window share. */
function loweredText(config: SwarmConfig, windowUnits: number): string {
	const names = (config.lowered ?? []).filter((name) => name !== "goUnits" || goCapUnits(config, windowUnits) < windowUnits * config.allowanceShare);
	return names.length > 0 ? `; lowered by the script's meta.caps (${names.join(", ")})` : "";
}

const WRITES = /\breadOnly\s*:\s*false\b/;

export function buildPlan(input: PlanInput): RunPlan {
	const { script, config } = input;
	const { models, problems } = modelsOf(input);
	const warnings = [...config.warnings.map((warning) => `pi-extras.json swarm: ${warning}`), ...problems.map((problem) => `${problem} That call fails.`)];
	// Only a run that config let through without a network guard gets here with one open (start.ts).
	if (!input.sandbox.network) warnings.push(`reduced sandbox (swarm.allowReducedSandbox): ${input.sandbox.gaps.join("; ")}`);
	const go = models.some((model) => model.kind === "go");
	const peak = go ? peakText(input.goWindow, input.now, config.maxWallMinutes) : undefined;
	if (peak) warnings.push(peak);
	const writes = WRITES.test(stripCode(script.body));
	const args = argsText(input.args);
	return {
		name: plainText(script.name),
		...(script.description ? { description: plainText(script.description) } : {}),
		phases: script.phases.map(plainText),
		agents: agentsText(input),
		models: models.map((model) => plainText(modelLine(model, input))),
		caps: `${config.maxAgents} agents, ${config.maxConcurrent} at once, ${config.maxWallMinutes} min; each agent at most ${config.maxTurns} turns and ${config.workerMaxMinutes} min${loweredText(config, input.goWindow.units)}`,
		files: writes ? "some workers write, each in its own git worktree and with no shell; the report lists the worktrees for one merge step" : "read-only",
		web: script.web ? "on: workers may search and fetch web pages (meta web: true); a URL can carry data out" : "off: workers get no web tools",
		sandbox: `${input.sandbox.text} (${input.sandbox.detail})`,
		warnings: warnings.map(plainText),
		...(args !== undefined ? { args: plainText(args) } : {}),
		...(input.resume ? { resume: plainText(resumeText(input.resume)) } : {}), ...(input.origin ? { origin: plainText(input.origin) } : {}),
		...(go && input.goGuard ? { window: plainText(input.goGuard) } : {}),
	};
}

/** The plan as plain text: the tool result, /swarm, logs and tests. */
export function planText(plan: RunPlan): string {
	return [
		`Swarm ${plan.name}${plan.description ? `: ${plan.description}` : ""}`,
		...(plan.origin ? [`Script: ${plan.origin}`] : []),
		...(plan.resume ? [`Resume: ${plan.resume}`] : []),
		...(plan.args !== undefined ? [`Args: ${plan.args}`] : []),
		`Phases: ${plan.phases.length ? plan.phases.join(" → ") : "none named"}`,
		`Agents: ${plan.agents}`,
		"Models:", ...plan.models.map((line) => `  ${line}`),
		...(plan.window ? [`Go window: ${plan.window}`] : []),
		`Caps: ${plan.caps}`,
		`Files: ${plan.files}`,
		`Web: ${plan.web}`,
		`Sandbox: ${plan.sandbox}`,
		...plan.warnings.map((warning) => `Warning: ${warning}`),
	].join("\n");
}
