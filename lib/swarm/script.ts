/**
 * Reads a swarm script before its run starts: its meta block, phases,
 * models and an agent estimate, and refuses what can't run (imports,
 * require, syntax errors, a meta block that is not a plain literal). The
 * sandbox (sandbox.ts) is the guard; this is the early, readable refusal.
 *
 * A script is the body of an async function, as Claude Code's dynamic
 * workflows have it: top-level await and return work, and
 * `export const meta = { name, description, phases }` may come first.
 */
import vm from "node:vm";
import { parseLiteral } from "./literal.ts";
import { MAX_PHASE_CHARS, MAX_PHASES, oneLine } from "./text.ts";

export interface ParsedScript {
	readonly name: string;
	readonly description?: string;
	/** meta.phases, then each phase("...") title the script names, in order. */
	readonly phases: readonly string[];
	/** The model strings the script names in `model:` options; others may come at run time. */
	readonly models: readonly string[];
	/** agent() calls the text shows, votes counted by their size; open when a loop or fan-out adds more at run time. */
	readonly estimate: { readonly agents: number; readonly open: boolean };
	/** Workers have the web tools, unless meta.web is false. */
	readonly web: boolean;
	/** meta.web says true in so many words. The calls' keys (keys.ts) hold this one, as they did when a script that said nothing had no web: its older journals still answer it. */
	readonly webAsked: boolean;
	/** meta.read: what the workers read in place of this session's repository, as the script wrote it (reads.ts). */
	readonly read?: readonly string[];
	/** meta.caps: limits for this run (M4), never above the owner's. */
	readonly caps?: ScriptCaps;
	/** The script with its meta block blanked, line numbers kept. */
	readonly body: string;
	readonly source: string;
}

/** Limits a script may set for its own run (M4): config.ts lowerCaps takes the lower of each. */
export interface ScriptCaps {
	readonly maxAgents?: number;
	readonly maxConcurrent?: number;
	readonly maxWallMinutes?: number;
	/** Go allowance units the run may use. */
	readonly goUnits?: number;
}

const INT_CAPS = ["maxAgents", "maxConcurrent", "maxWallMinutes"] as const;
const CAPS_HELP = "meta.caps may hold maxAgents, maxConcurrent and maxWallMinutes (whole numbers of 1 or more) and goUnits (a number above 0); each sets a limit for this run, and none raises the owner's.";

/** meta.caps as data, or why it can't be used. */
function checkCaps(value: unknown): { ok: true; caps: ScriptCaps } | { ok: false; error: string } {
	if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false, error: CAPS_HELP };
	const caps: Record<string, number> = {};
	for (const [key, cap] of Object.entries(value)) {
		const whole = (INT_CAPS as readonly string[]).includes(key);
		if (!whole && key !== "goUnits") return { ok: false, error: `${CAPS_HELP} It has ${oneLine(key).slice(0, 40)}.` };
		if (typeof cap !== "number" || !Number.isFinite(cap) || cap <= 0 || (whole && (!Number.isInteger(cap) || cap < 1))) return { ok: false, error: `${CAPS_HELP} Its ${key} is not one.` };
		caps[key] = cap;
	}
	return { ok: true, caps };
}

export type ParseResult = { ok: true; script: ParsedScript } | { ok: false; error: string };

export const MAX_SCRIPT_CHARS = 100_000;
const MAX_READ = 50;
const META = /^export\s+const\s+meta\s*=\s*/;
const FILENAME = "swarm-script.js";

/** `source` with comments and the insides of strings blanked to spaces, so the text keeps its offsets and lines. */
export function stripCode(source: string): string {
	let out = "";
	for (let index = 0; index < source.length;) {
		const two = source.slice(index, index + 2);
		const char = source[index] ?? "";
		const end = two === "//" ? lineEnd(source, index) : two === "/*" ? blockEnd(source, index) : "'\"`".includes(char) ? stringEnd(source, index) : -1;
		if (end < 0) { out += char; index++; continue; }
		out += blank(source.slice(index, end));
		index = end;
	}
	return out;
}

const blank = (text: string): string => text.replace(/[^\n]/g, " ");
const lineEnd = (source: string, from: number): number => { const end = source.indexOf("\n", from); return end < 0 ? source.length : end; };
const blockEnd = (source: string, from: number): number => { const end = source.indexOf("*/", from + 2); return end < 0 ? source.length : end + 2; };

function stringEnd(source: string, from: number): number {
	const quote = source[from];
	for (let index = from + 1; index < source.length; index++) {
		if (source[index] === "\\") index++;
		else if (source[index] === quote) return index + 1;
		else if (source[index] === "\n" && quote !== "`") return index;
	}
	return source.length;
}

/** The offset after the brace that closes the one at `open`, in stripped code; -1 when it never closes. */
function closeOf(stripped: string, open: number): number {
	let depth = 0;
	for (let index = open; index < stripped.length; index++) {
		if (stripped[index] === "{") depth++;
		else if (stripped[index] === "}" && --depth === 0) return index + 1;
	}
	return -1;
}

interface Meta { name?: string; description?: string; phases?: string[]; web?: boolean; read?: readonly string[]; caps?: ScriptCaps }
type MetaResult = { ok: true; meta: Meta; body: string } | { ok: false; error: string };

/** The meta block, read as a plain literal, and the script without it. */
function readMeta(source: string, stripped: string): MetaResult {
	const lead = stripped.length - stripped.trimStart().length;
	const match = META.exec(stripped.slice(lead));
	if (!match) return { ok: true, meta: {}, body: source };
	const open = lead + match[0].length;
	const close = stripped[open] === "{" ? closeOf(stripped, open) : -1;
	if (close < 0) return { ok: false, error: "meta must be a plain object literal: export const meta = { name, description, phases }." };
	const end = stripped[close] === ";" ? close + 1 : close;
	const body = source.slice(0, lead) + blank(source.slice(lead, end)) + source.slice(end);
	// Read as data, never run: this is model text, read on Pi's main thread before the run starts.
	const literal = parseLiteral(source.slice(open, close));
	if (!literal.ok) return { ok: false, error: `meta must be a plain object literal with literal values (strings, numbers, true, false, null, lists, objects): ${literal.error}.` };
	return checkMeta(literal.value, body);
}

function checkMeta(value: unknown, body: string): MetaResult {
	if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false, error: "meta must be a plain object literal." };
	const { name, description, phases, web, read, caps } = value as Record<string, unknown>;
	if (name !== undefined && typeof name !== "string") return { ok: false, error: "meta.name must be a string." };
	if (description !== undefined && typeof description !== "string") return { ok: false, error: "meta.description must be a string." };
	if (phases !== undefined && !(Array.isArray(phases) && phases.every((phase) => typeof phase === "string"))) return { ok: false, error: "meta.phases must be a list of strings." };
	if (web !== undefined && typeof web !== "boolean") return { ok: false, error: "meta.web must be true or false: false takes the web tools from the workers." };
	if (read !== undefined && !(Array.isArray(read) && read.length <= MAX_READ && read.every((path) => typeof path === "string" && path.trim() !== ""))) return { ok: false, error: `meta.read must be a list of at most ${MAX_READ} folders or files that the workers read, for example [".", "~/data"]; "." is this session's repository.` };
	const lowered = caps === undefined ? undefined : checkCaps(caps);
	if (lowered && !lowered.ok) return lowered;
	const capped = lowered && Object.keys(lowered.caps).length > 0 ? { caps: lowered.caps } : {};
	return { ok: true, meta: { ...(name ? { name } : {}), ...(description ? { description } : {}), ...(phases ? { phases: phases as string[] } : {}), ...(web === undefined ? {} : { web }), ...(read === undefined ? {} : { read: read as string[] }), ...capped }, body };
}

/** Why the script's code can't run in the sandbox, read from stripped code; undefined when nothing stands out. */
function forbidden(stripped: string): string | undefined {
	if (/\bimport\s*\(/.test(stripped)) return "import() is not allowed: a swarm script has no modules. Put work that needs a library in an agent's task.";
	if (/(^|[;\n]\s*)import\s+[\w{*]/.test(stripped)) return "import statements are not allowed: a swarm script has no modules.";
	if (/\brequire\s*\(/.test(stripped)) return "require() is not allowed: a swarm script has no modules, files or shell. Agents read and run things; the script coordinates them.";
	return undefined;
}

/** A syntax error with its line in the script as written, or undefined. */
function syntaxError(body: string): string | undefined {
	try {
		new vm.Script(`(async () => {\n${body}\n})`, { filename: FILENAME });
		return undefined;
	} catch (error) {
		if (!(error instanceof SyntaxError) && !(error instanceof Error && error.name === "SyntaxError")) throw error;
		const line = new RegExp(`${FILENAME}:(\\d+)`).exec(error.stack ?? "")?.[1];
		return `Syntax error${line ? ` on line ${Number(line) - 1}` : ""}: ${error.message}`;
	}
}

/** String literals passed as `pattern`'s first capture, where the stripped code shows the call is code. */
function literals(source: string, stripped: string, pattern: RegExp): string[] {
	const found: string[] = [];
	for (const match of source.matchAll(pattern)) {
		const at = match.index ?? 0;
		if (stripped.slice(at, at + 4) !== source.slice(at, at + 4)) continue;
		const value = match[2] ?? "";
		if (!found.includes(value)) found.push(value);
	}
	return found;
}

function estimate(stripped: string): ParsedScript["estimate"] {
	const agents = [...stripped.matchAll(/\bagent\s*\(/g)].length;
	const votes = [...stripped.matchAll(/\bvote\s*\(\s*([^,)]*)/g)];
	const sized = votes.reduce((sum, match) => sum + (/^\d+$/.test((match[1] ?? "").trim()) ? Number(match[1]) : 1), 0);
	const open = /\b(pipeline|parallel|for|while|do)\s*[({]|\.(map|forEach|flatMap)\s*\(/.test(stripped) || votes.some((match) => !/^\d+$/.test((match[1] ?? "").trim()));
	return { agents: agents + sized, open };
}

export function slugName(text: string): string {
	return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "swarm";
}

export function parseScript(source: string, name?: string): ParseResult {
	if (!source.trim()) return { ok: false, error: "The script is empty." };
	if (source.length > MAX_SCRIPT_CHARS) return { ok: false, error: `The script is longer than ${MAX_SCRIPT_CHARS} characters.` };
	const stripped = stripCode(source);
	const meta = readMeta(source, stripped);
	if (!meta.ok) return meta;
	const code = stripCode(meta.body);
	const problem = forbidden(code) ?? syntaxError(meta.body);
	if (problem) return { ok: false, error: problem };
	// One line of plain text, as the run keeps the titles phase() names (run.ts).
	const phases: string[] = [];
	// Cut as the run cuts the titles that phase() adds (report.ts addPhase): the plan and the view list at most MAX_PHASES (review M4 round 2, L3).
	for (const title of [...(meta.meta.phases ?? []), ...literals(meta.body, code, /\bphase\s*\(\s*(["'])((?:\\.|(?!\1)[^\\\n])*)\1\s*\)/g)].map((text) => oneLine(text).slice(0, MAX_PHASE_CHARS))) {
		if (phases.length >= MAX_PHASES) break;
		if (!phases.includes(title)) phases.push(title);
	}
	return { ok: true, script: {
		name: slugName(meta.meta.name ?? name ?? "swarm"),
		...(meta.meta.description ? { description: meta.meta.description } : {}),
		phases, models: literals(meta.body, code, /\bmodel\s*:\s*(["'])([^"'\\\n]+)\1/g),
		estimate: estimate(code), web: meta.meta.web !== false, webAsked: meta.meta.web === true, ...(meta.meta.read ? { read: meta.meta.read } : {}), ...(meta.meta.caps ? { caps: meta.meta.caps } : {}), body: meta.body, source,
	} };
}
