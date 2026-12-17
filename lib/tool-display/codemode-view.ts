/**
 * What a codemode row says about its script, apart from how it draws it:
 * each call as a list item (calls-view.ts) with what it worked on and, for a
 * failure, the line that says why; the script's own result without
 * codemode's envelope; and a script error's message and source position.
 */
import type { Seg } from "../band/band.ts";
import type { ListItem } from "./calls-view.ts";
import { keyArg } from "./foreign.ts";
import { shownPath } from "./kit.ts";
import { OMITTED_OUTPUT, type NestedCall } from "./nested.ts";

/** Calls that did not end well: failed, stopped, or never ended. */
export const needsEye = (call: NestedCall): boolean => call.status === "error" || call.status === "cancelled" || call.status === "unfinished";

const parse = (args: string | undefined): unknown => {
	if (args === undefined || !args.trimStart().startsWith("{")) return undefined;
	// Arguments cut to the live cache's size no longer parse; they show as given.
	try {
		return JSON.parse(args) as unknown;
	} catch (error) {
		if (error instanceof SyntaxError) return undefined;
		throw error;
	}
};

/** A call's arguments as a person reads them, by the rule foreign rows use: `ls -la` for `{"command":"ls -la"}`; other shapes stay as given. */
export function argGist(args: string | undefined): string | undefined {
	const parsed = parse(args);
	return parsed === undefined ? args : keyArg(parsed) ?? args;
}

/** A tool's own name, without an MCP bridge's prefix: `browser_navigate` for `mcp__playwright__browser_navigate`. */
export function shortName(name: string): string {
	const flat = name.replace(/\s+/g, " ").trim();
	return flat.startsWith("mcp__") ? flat.split("__").at(-1) || flat : flat;
}

/** The argument that names what each tool works on, most telling first. */
const TARGET_KEYS: Readonly<Record<string, readonly string[]>> = {
	bash: ["command"], shell: ["command"], read: ["path"], edit: ["path"], write: ["path"], ls: ["path"],
	grep: ["pattern"], find: ["pattern"], web_search: ["query"], kagi_search: ["query"], gov_search: ["query"],
	fetch_content: ["url", "urls"], pull_link: ["url"], subagent: ["name", "id"], message: ["to"], intercom: ["to"],
	postbox_send: ["to"], postbox_ask: ["to"], shell_job_start: ["title", "command"], shell_job: ["id", "action"],
	artifact_publish: ["title", "path"], artifact_ask: ["title"],
};
const PATH_TOOLS = new Set(["read", "edit", "write", "ls"]);
/** What a call says after its target, for tools whose target is a who: an agent's task, a message's words. */
const SAID_KEYS: Readonly<Record<string, readonly string[]>> = {
	subagent: ["task", "prompt"], message: ["text"], intercom: ["message", "text"], postbox_send: ["text"], postbox_ask: ["text"],
};

const text = (value: unknown): string | undefined => {
	if (typeof value === "string" && value.trim()) return value.replace(/\s+/g, " ").trim();
	if (Array.isArray(value) && typeof value[0] === "string") return `${value[0]}${value.length > 1 ? ` +${value.length - 1}` : ""}`;
	return undefined;
};

/** What a call worked on, as its line shows it: a path (home as `~`), a command, a query, a URL, an agent's name. */
export function targetOf(name: string, args: string | undefined): { text?: string; cutStart: boolean } {
	const tool = shortName(name);
	const parsed = parse(args) as Record<string, unknown> | undefined;
	if (!parsed || typeof parsed !== "object") return { ...(args ? { text: args.replace(/\s+/g, " ").trim() } : {}), cutStart: false };
	const keys = TARGET_KEYS[tool] ?? [];
	const found = keys.map((key) => text(parsed[key])).find((value) => value !== undefined);
	if (tool === "grep" && found && typeof parsed.path === "string") return { text: `${found} in ${shownPath(parsed.path)}`, cutStart: false };
	const said = (SAID_KEYS[tool] ?? []).map((key) => text(parsed[key])).find((value) => value !== undefined);
	if (tool === "subagent") {
		const action = typeof parsed.action === "string" && parsed.action !== "start" ? `${parsed.action} ` : "";
		const waits = parsed.wait === true ? " · waits" : "";
		const words = `${action}${found ?? ""}${waits}`.trim();
		return { text: [words, said].filter(Boolean).join(" · ") || undefined, cutStart: false };
	}
	if (found !== undefined && said !== undefined) return { text: `${found} · ${said}`, cutStart: false };
	if (found !== undefined) return PATH_TOOLS.has(tool) ? { text: shownPath(found), cutStart: true } : { text: found, cutStart: false };
	// No argument says it in words: the arguments as given, as JSON.
	const words = keyArg(parsed) ?? args?.replace(/\s+/g, " ").trim();
	return { ...(words ? { text: words } : {}), cutStart: false };
}

/** Words in a line of output that say it is the error. */
const ERROR_WORDS = /error|fail|fatal|denied|not found|no such|cannot|can't|invalid|unknown|refused|traceback|exception|✗|✕/i;

/** The line of a command's output that says why it failed: the last one that names an error, else the last one. */
function telling(lines: readonly string[]): Seg | undefined {
	const line = [...lines].reverse().find((candidate) => ERROR_WORDS.test(candidate)) ?? lines.at(-1);
	return line ? { text: line, color: "error" } : undefined;
}

/**
 * How a failed call ended, for its line: `exit 2` or `timed out` before the
 * bar, and under it the line that says why. A shell call's error text ends
 * with Pi's exit line, so the reason is the output line before it, not the
 * first line, which is usually the start of the output.
 */
export function failureOf(call: NestedCall): { tag?: Seg; note?: Seg } {
	if (call.status !== "error") return {};
	const raw = call.error ?? call.output ?? "";
	// The live cache's note says nothing about the failure; the popup's script result has it.
	if (raw === OMITTED_OUTPUT) return {};
	const lines = raw.split("\n").map((line) => line.trim()).filter((line) => line.length > 0 && !line.startsWith("… nested output truncated"));
	const last = lines.at(-1) ?? "";
	const exit = /^Command exited with code (\d+)$/.exec(last);
	if (exit) return { tag: { text: `exit ${exit[1]}`, color: "error" }, ...optional("note", telling(lines.slice(0, -1))) };
	const timeout = /^Command timed out after ([\d.]+) seconds?$/.exec(last);
	if (timeout) return { tag: { text: "timed out", color: "warning" }, ...optional("note", telling(lines.slice(0, -1))) };
	if (/^(?:Command|Operation) aborted$/.test(last)) return { tag: { text: "aborted", color: "muted" }, ...optional("note", telling(lines.slice(0, -1))) };
	return optional("note", lines[0] ? { text: lines[0], color: "error" } : undefined);
}

const optional = <K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } => (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };

/** One nested call as a line of the list; `base` is when the script started, on the calls' clock. */
export function itemOf(call: NestedCall, base: number | undefined): ListItem {
	const target = targetOf(call.name, call.args);
	const startMs = call.startedAt !== undefined && base !== undefined ? Math.max(0, call.startedAt - base) : undefined;
	const endMs = startMs !== undefined && call.status !== "running" && call.durationMs !== undefined ? startMs + call.durationMs : undefined;
	const failure = failureOf(call);
	// Every call that did not end well says so in words too, so the line reads without color.
	const word = failure.tag ?? STATE_TAG[call.status];
	return {
		key: call.id, state: call.status, name: shortName(call.name), cutStart: target.cutStart,
		...(target.text ? { target: target.text } : {}),
		...(startMs !== undefined ? { startMs } : {}),
		...(endMs !== undefined ? { endMs } : {}),
		...(call.durationMs !== undefined ? { durationMs: call.durationMs } : {}),
		...failure,
		...(word ? { tag: word } : {}),
	};
}

const STATE_TAG: Partial<Record<NestedCall["status"], Seg>> = {
	error: { text: "failed", color: "error" },
	cancelled: { text: "stopped", color: "muted" },
	unfinished: { text: "unfinished", color: "warning" },
};

export interface ScriptError {
	/** The error's first line: `TypeError: Cannot read properties of undefined`. */
	readonly message: string;
	/** Its other lines, without the stack. */
	readonly detail: readonly string[];
	/** Where in the script, 1-based, when the stack names codemode.js. */
	readonly line?: number;
	readonly column?: number;
}

export interface ScriptResult {
	/** What the script returned, as codemode wrote it. */
	readonly output: string;
	readonly error?: ScriptError;
	/** Codemode's closing words after an error: which calls were made before it. */
	readonly after?: string;
}

const ENVELOPE = /^Script (completed|failed)\nWall time [^\n]*\nOutput:\n?/;
const CALLS_AFTER = /\n\n(?=Tool calls made before the failure|No tool calls were made)/;

/** Codemode's result text, split into what the script returned and its error; undefined for any other shape. */
export function scriptResult(raw: string): ScriptResult | undefined {
	const head = ENVELOPE.exec(raw);
	if (!head) return undefined;
	const rest = raw.slice(head[0].length);
	if (head[1] === "completed") return { output: rest };
	const thrown = /^Script error:\n([\s\S]*)$/.exec(rest);
	const body = thrown?.[1] ?? rest;
	const [error = "", ...after] = body.split(CALLS_AFTER);
	const lines = error.split("\n");
	const position = lines.map((line) => /codemode\.js:(\d+):(\d+)/.exec(line)).find((match) => match !== null);
	const kept = lines.filter((line) => !/^\s+at\s/.test(line) && line.trim() !== "");
	return {
		output: "",
		error: {
			message: kept[0]?.trim() ?? "Script failed",
			detail: kept.slice(1),
			...(position ? { line: Number(position[1]), column: Number(position[2]) } : {}),
		},
		...(after.length > 0 ? { after: after.join("\n\n").trim() } : {}),
	};
}
