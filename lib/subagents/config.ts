/**
 * The `subagents` section of pi-extras.json, and the model guide: a Markdown
 * file of the user's "what's true today" notes about which model suits which
 * job. Both are read when a session starts or reloads, never mid-session: the
 * guide goes into a tool description, and changing that busts the prompt cache.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readSection } from "../extras-config.ts";
import { MAX_RUN_MINUTES } from "./budget.ts";
import { MAX_DEPTH } from "./types.ts";

export interface SubagentsConfig {
	/** A model reference or short name; unset means the parent's model. */
	defaultModel?: string;
	maxConcurrent: number;
	/** 1 means children cannot start children. Deeper nesting is experimental. */
	maxDepth: number;
	/** How long a child blocks on `message({ expectReply })` before giving up. */
	replyTimeoutMs: number;
	/** Completions that land this close together wake the parent once. */
	batchMs: number;
	/** The longest a report waits for the rest of its group. */
	groupWaitMs: number;
	/** Tools a child never gets, on top of the built-in exclusions. */
	childToolsExclude: string[];
	/** Reload resumes interrupted runs; other starts notify unless set to always. */
	resumePolicy: "reload" | "always" | "notify";
	/** How long one run of a child may work before it is stopped; a spawn can set its own. */
	maxRunMinutes: number;
	/** Dollars one run may spend before it is stopped; null for no limit. */
	maxRunCost: number | null;
	/** Models a run goes on with when its model can't serve it, in order; unset means the default model, [] turns fallback off. */
	fallbackModels?: string[];
	/** A running child whose session went stale moves to a new session at its next turn boundary (swap.ts). */
	swapAtTurn: boolean;
	/** Children can't read other agents' sessions and reports or main's session (hidden.ts); their bash runs in a sandbox that hides them. */
	hideSessions: boolean;
	/** More files and folders that swarm workers and read-only shells never read, beside the known logins (secrets.ts). */
	hidePaths: readonly string[];
	/** Whether children get Pi's `codemode` tool, and its `codemode.mode`: for every model, then by exact `provider/id`. */
	codemode: { default: ChildCodemode; models: Readonly<Record<string, ChildCodemode>> };
}

/** `off`: no codemode (the default). `on` and `only` are Pi's `codemode.mode` values for the child's session. */
export type ChildCodemode = "off" | "on" | "only";
const CODEMODE_MODES: ReadonlySet<unknown> = new Set(["off", "on", "only"]);
const isCodemode = (value: unknown): value is ChildCodemode => CODEMODE_MODES.has(value);
/** Pi's limit when `PI_CODEMODE_MAX_WORKERS` is unset: codemode workers alive at once in one process, over all its sessions. */
export const PI_CODEMODE_DEFAULT_WORKERS = 2;

export const DEFAULTS: SubagentsConfig = {
	maxConcurrent: 4,
	maxDepth: 1,
	replyTimeoutMs: 10 * 60_000,
	batchMs: 2_000,
	groupWaitMs: 60_000,
	childToolsExclude: [],
	resumePolicy: "reload",
	maxRunMinutes: 60,
	maxRunCost: null,
	swapAtTurn: true,
	hideSessions: true,
	hidePaths: [],
	codemode: { default: "off", models: {} },
};

export const GUIDE_FILE = "subagent-models.md";
export const GUIDE_MAX_CHARS = 4_000;

const positiveInt = (value: unknown, fallback: number, max: number): number =>
	typeof value === "number" && Number.isInteger(value) && value >= 1 ? Math.min(value, max) : fallback;

const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

/** Invalid values fall back to defaults rather than failing the session. */
export function parseConfig(section: Record<string, unknown>): SubagentsConfig {
	const exclude = Array.isArray(section.childToolsExclude)
		? section.childToolsExclude.filter((name): name is string => typeof name === "string" && name.length > 0)
		: DEFAULTS.childToolsExclude;
	const config: SubagentsConfig = {
		maxConcurrent: positiveInt(section.maxConcurrent, DEFAULTS.maxConcurrent, 16),
		maxDepth: positiveInt(section.maxDepth, DEFAULTS.maxDepth, MAX_DEPTH),
		replyTimeoutMs: positiveInt(section.replyTimeoutMs, DEFAULTS.replyTimeoutMs, 60 * 60_000),
		batchMs: positiveInt(section.batchMs, DEFAULTS.batchMs, 30_000),
		groupWaitMs: positiveInt(section.groupWaitMs, DEFAULTS.groupWaitMs, 30 * 60_000),
		childToolsExclude: exclude,
		resumePolicy: section.resumePolicy === "always" || section.resumePolicy === "notify" ? section.resumePolicy : DEFAULTS.resumePolicy,
		maxRunMinutes: positive(section.maxRunMinutes) ? Math.min(section.maxRunMinutes, MAX_RUN_MINUTES) : DEFAULTS.maxRunMinutes,
		maxRunCost: positive(section.maxRunCost) ? section.maxRunCost : DEFAULTS.maxRunCost,
		swapAtTurn: typeof section.swapAtTurn === "boolean" ? section.swapAtTurn : DEFAULTS.swapAtTurn,
		hideSessions: typeof section.hideSessions === "boolean" ? section.hideSessions : DEFAULTS.hideSessions,
		hidePaths: Array.isArray(section.hidePaths) ? section.hidePaths.filter((path): path is string => typeof path === "string" && path.trim().length > 0).map((path) => path.trim()) : DEFAULTS.hidePaths,
		codemode: parseCodemode(section.codemode),
	};
	const fallbacks = Array.isArray(section.fallbackModels)
		? { fallbackModels: section.fallbackModels.filter((ref): ref is string => typeof ref === "string" && ref.trim().length > 0).map((ref) => ref.trim()) }
		: {};
	const model = section.defaultModel;
	return { ...config, ...fallbacks, ...(typeof model === "string" && model.trim().length > 0 ? { defaultModel: model.trim() } : {}) };
}

/** A mode for every model (`"only"`), or `{ default, models: { "provider/id": mode } }`; invalid entries are dropped. */
function parseCodemode(value: unknown): SubagentsConfig["codemode"] {
	if (isCodemode(value)) return { default: value, models: {} };
	if (!value || typeof value !== "object" || Array.isArray(value)) return DEFAULTS.codemode;
	const { default: fallback, models } = value as { default?: unknown; models?: unknown };
	const entries = models && typeof models === "object" && !Array.isArray(models)
		? Object.entries(models).filter((entry): entry is [string, ChildCodemode] => isCodemode(entry[1])) : [];
	return { default: isCodemode(fallback) ? fallback : DEFAULTS.codemode.default, models: Object.fromEntries(entries) };
}

/** The codemode mode of a child on `model` (an exact `provider/id`). */
export function codemodeFor(config: Pick<SubagentsConfig, "codemode">, model: string): ChildCodemode {
	return config.codemode.models[model] ?? config.codemode.default;
}

/**
 * Children run in main's process, and Pi lets at most `PI_CODEMODE_MAX_WORKERS` scripts (default 2) run at
 * once over all its sessions; a script that waits 60 s for a worker fails. With codemode on for children,
 * main and `maxConcurrent` children need one worker each. Returns the limit to set, or undefined when the
 * current one is enough. Pi reads the variable at each script, so setting it in this process is enough: a
 * session that a tool, a timer or another session started has no shell profile to set it.
 */
export function codemodeWorkersNeeded(config: Pick<SubagentsConfig, "codemode" | "maxConcurrent">, env: NodeJS.ProcessEnv = process.env): number | undefined {
	const modes = [config.codemode.default, ...Object.values(config.codemode.models)];
	if (modes.every((mode) => mode === "off")) return undefined;
	const raw = Number(env.PI_CODEMODE_MAX_WORKERS);
	const workers = Number.isInteger(raw) && raw >= 1 ? raw : PI_CODEMODE_DEFAULT_WORKERS;
	const needed = config.maxConcurrent + 1;
	return workers >= needed ? undefined : needed;
}

/** `PI_SUBAGENTS_MAX_DEPTH` overrides the file for one run; nesting is experimental. */
export function loadConfig(file?: string, env: NodeJS.ProcessEnv = process.env): SubagentsConfig {
	const section = file ? readSection("subagents", file) : readSection("subagents");
	const depth = Number(env.PI_SUBAGENTS_MAX_DEPTH);
	return parseConfig(Number.isInteger(depth) && depth >= 1 ? { ...section, maxDepth: depth } : section);
}

/**
 * A guide's `## Summary` section, when it has a non-empty one. The rest of the file (evidence,
 * history) stays out of the tool description, which every request carries; the model reads the
 * file when the summary does not settle a choice.
 */
export function guideSummary(text: string, path: string): string | null {
	const match = /^## Summary[ \t]*$/m.exec(text);
	if (!match) return null;
	const after = text.slice(match.index + match[0].length);
	const end = after.search(/^## /m);
	const body = (end === -1 ? after : after.slice(0, end)).trim();
	// The pointer comes first: a description that is too long loses its end (subagents/describe.ts).
	return body.length === 0 ? null : `(Summary of ${path}; read the file before a choice that the summary does not settle.)\n${body}`;
}

function readCapped(path: string): string | null {
	let text: string;
	try {
		text = readFileSync(path, "utf8").trim();
	} catch {
		return null;
	}
	if (text.length === 0) return null;
	text = guideSummary(text, path) ?? text;
	return text.length > GUIDE_MAX_CHARS ? `${text.slice(0, GUIDE_MAX_CHARS)}\n(guide truncated at ${GUIDE_MAX_CHARS} characters)` : text;
}

/**
 * The user's guide, then the project's, each optional. The project's goes into
 * main's tool description, so it loads only when main trusts the project
 * (`projectTrusted` false skips it; undefined is a Pi without project trust).
 */
export function readGuide(agentDir: string, cwd: string, projectTrusted: boolean | undefined): { text: string; sources: string[] } {
	const parts: string[] = [];
	const sources: string[] = [];
	const project = projectTrusted === false ? [] : [join(cwd, ".pi", GUIDE_FILE)];
	for (const path of [join(agentDir, GUIDE_FILE), ...project]) {
		const text = readCapped(path);
		if (text === null) continue;
		parts.push(text);
		sources.push(path);
	}
	return { text: parts.join("\n\n"), sources };
}
