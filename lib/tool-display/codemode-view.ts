/**
 * What a codemode row says about its script, apart from how it draws it:
 * each call as a list item (calls-view.ts) with what it worked on and, for a
 * failure, the line that says why; the script's own result without
 * codemode's envelope; and a script error's message and source position.
 */
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import type { Seg } from "../band/band.ts";
import type { ListItem } from "./calls-view.ts";
import { cutStrings } from "./codemode-text.ts";
import { keyArg } from "./foreign.ts";
import { sanitize } from "./format.ts";
import { shownPath } from "./kit.ts";
import { OMITTED_OUTPUT, type NestedCall } from "./nested.ts";

/** Strips terminal sequences and control characters before display (JSON.parse can decode \\u001b / \\u0007). */
const clean = (value: string): string => sanitize(stripTerminalSequences(value));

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
	const raw = parsed === undefined ? args : keyArg(parsed) ?? args;
	return raw === undefined ? undefined : clean(raw);
}

/** A tool's own name, without an MCP bridge's prefix: `browser_navigate` for `mcp__playwright__browser_navigate`. */
export function shortName(name: string): string {
	const flat = clean(name).replace(/\s+/g, " ").trim();
	return flat.startsWith("mcp__") ? flat.split("__").at(-1) || flat : flat;
}

/** The argument that names what each tool works on, most telling first. */
const TARGET_KEYS: Readonly<Record<string, readonly string[]>> = {
	bash: ["command"], shell: ["command"], read: ["path"], edit: ["path"], write: ["path"], ls: ["path"],
	grep: ["pattern"], find: ["pattern"], web_search: ["query"], kagi_search: ["query"], gov_search: ["query"], session_log: ["search", "sql"],
	fetch_content: ["url", "urls"], pull_link: ["url"], subagent: ["name", "id"], message: ["to"], intercom: ["to"],
	postbox_send: ["to"], postbox_ask: ["to"], shell_job_start: ["title", "command"], shell_job: ["id", "action"],
	artifact_publish: ["title", "path"], artifact_ask: ["title"], publish: ["title", "path"], postbox_read: ["what", "search"],
};
const SHELLS: ReadonlySet<string> = new Set(["bash", "shell"]);
const PATH_TOOLS = new Set(["read", "edit", "write", "ls"]);
/** What a call says after its target, for tools whose target is a who: an agent's task, a message's words. */
const SAID_KEYS: Readonly<Record<string, readonly string[]>> = {
	subagent: ["task", "prompt"], message: ["text"], intercom: ["message", "text"], postbox_send: ["text"], postbox_ask: ["text"],
};

const text = (value: unknown): string | undefined => {
	if (typeof value === "string") {
		const cleaned = clean(value).replace(/\s+/g, " ").trim();
		return cleaned || undefined;
	}
	if (Array.isArray(value) && typeof value[0] === "string") {
		const head = clean(value[0]).replace(/\s+/g, " ").trim();
		return head ? `${head}${value.length > 1 ? ` +${value.length - 1}` : ""}` : undefined;
	}
	return undefined;
};

/** Arguments as an object; ones cut to the live cache's size still give the strings they start with. */
export function argsOf(args: string | undefined): Record<string, unknown> | undefined {
	const whole = parse(args) as Record<string, unknown> | null | undefined;
	return whole ?? (args === undefined ? undefined : cutStrings(args));
}

/** A folder name longer than this is cut to its last part in a call's line. */
const FOLDER_MAX = 16;
const LEADING_CD = /^cd (?:"([^"]+)"|'([^']+)'|([^\s"';&|]+))(?=\s*(?:&&|;))/;

/** A command for one line: a long folder it first goes to keeps its last part, so the command itself shows. */
export function shortCommand(command: string): string {
	const match = LEADING_CD.exec(command);
	const folder = match?.[1] ?? match?.[2] ?? match?.[3];
	if (!match || folder === undefined) return command;
	const home = shownPath(folder);
	const last = home.replace(/\/+$/, "").split("/").at(-1) ?? "";
	return `cd ${home.length > FOLDER_MAX && home.includes("/") && last ? `…/${last}` : home}${command.slice(match[0].length)}`;
}

/** What a call worked on, as its line shows it: a path (home as `~`), a command, a query, a URL, an agent's name. */
export function targetOf(name: string, args: string | undefined): { text?: string; cutStart: boolean } {
	const tool = shortName(name);
	const parsed = argsOf(args);
	if (!parsed) {
		const fallback = args ? clean(args).replace(/\s+/g, " ").trim() : "";
		return { ...(fallback ? { text: fallback } : {}), cutStart: false };
	}
	const keys = TARGET_KEYS[tool] ?? [];
	const found = keys.map((key) => text(parsed[key])).find((value) => value !== undefined);
	if (found !== undefined && SHELLS.has(tool)) return { text: shortCommand(found), cutStart: false };
	if (tool === "grep" && found && typeof parsed.path === "string") return { text: `${found} in ${shownPath(clean(parsed.path))}`, cutStart: false };
	const said = (SAID_KEYS[tool] ?? []).map((key) => text(parsed[key])).find((value) => value !== undefined);
	if (tool === "subagent") {
		const action = typeof parsed.action === "string" && parsed.action !== "start" ? `${clean(parsed.action).replace(/\s+/g, " ").trim()} ` : "";
		const waits = parsed.wait === true ? " · awaited" : "";
		const words = `${action}${found ?? ""}${waits}`.trim();
		return { text: [words, said].filter(Boolean).join(" · ") || undefined, cutStart: false };
	}
	if (found !== undefined && said !== undefined) return { text: `${found} · ${said}`, cutStart: false };
	if (found !== undefined) return PATH_TOOLS.has(tool) ? { text: shownPath(found), cutStart: true } : { text: found, cutStart: false };
	// No argument says it in words: the arguments as given, as JSON.
	const raw = keyArg(parsed) ?? args;
	const words = raw ? clean(raw).replace(/\s+/g, " ").trim() : "";
	return { ...(words ? { text: words } : {}), cutStart: false };
}

/** Words in a line of output that say it is the error. */
const ERROR_WORDS = /error|fail|fatal|denied|not found|no such|cannot|can't|invalid|unknown|refused|traceback|exception|✗|✕/i;

/** The line of a command's output that says why it failed: the last one that names an error, else the last with a word in it (a count alone is no reason). */
function telling(lines: readonly string[]): Seg | undefined {
	const line = [...lines].reverse().find((candidate) => ERROR_WORDS.test(candidate)) ?? lines.findLast((candidate) => /\p{L}/u.test(candidate));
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
	const raw = call.error || call.output || "";
	// The live cache's note says nothing about the failure; the popup's script result has it.
	if (raw === OMITTED_OUTPUT) return {};
	const lines = clean(raw).split("\n").map((line) => line.trim()).filter((line) => line.length > 0 && !line.startsWith("… nested output truncated"));
	const last = lines.at(-1) ?? "";
	const exit = /^Command exited with code (\d+)$/.exec(last);
	if (exit) return { tag: { text: `failed · exit ${exit[1]}`, color: "error" }, ...optional("note", telling(lines.slice(0, -1))) };
	const timeout = /^Command timed out after ([\d.]+) seconds?$/.exec(last);
	if (timeout) return { tag: { text: "failed · timed out", color: "warning" }, ...optional("note", telling(lines.slice(0, -1))) };
	if (/^(?:Command|Operation) aborted$/.test(last)) return { tag: { text: "stopped", color: "muted" }, ...optional("note", telling(lines.slice(0, -1))) };
	// Pi saves the start of a long output, without the exit line: its first line is then no reason, unless it is all there is.
	const reason = SHELLS.has(shortName(call.name)) && lines.length > 2 ? lines.findLast((line) => ERROR_WORDS.test(line)) : lines[0];
	return optional("note", reason ? { text: reason, color: "error" } : undefined);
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
	/** What the script returned, as codemode wrote it; for a failed one, what it had returned before. */
	readonly output: string;
	/** How long codemode says the script took. */
	readonly wallMs?: number;
	readonly error?: ScriptError;
	/** Codemode's closing words after an error: which calls were made before it. */
	readonly after?: string;
}

const ENVELOPE = /^Script (completed|failed)\nWall time ([^\n]*)\nOutput:\n?/;
const SECONDS = /^([\d.]+) seconds?$/;
/** Codemode writes the error after whatever text the script had returned. */
const THROWN = /(?:^|\n)Script error:\n/g;
const CALLS_AFTER = /\n\n(?=Tool calls made before the failure|No tool calls were made)/;
const OUTPUT_PART_HEADER = /^[ \t]*==> text \d+\/\d+ <==[ \t]*$/gm;
const CONSOLE_TAG = /^[ \t]*<\/?console_output>[ \t]*$/gm;

/** Strips codemode's multi-part (`==> text 1/3 <==`) and `<console_output>` delimiter lines while preserving real output text. */
export function stripOutputDelimiters(text: string): string {
	const withoutParts = text.replace(OUTPUT_PART_HEADER, "").replace(CONSOLE_TAG, "");
	return withoutParts.replace(/^\s*\n+/, "").replace(/\n{3,}/g, "\n\n");
}

/** Codemode's result text, split into what the script returned and its error; undefined for any other shape. */
export function scriptResult(raw: string): ScriptResult | undefined {
	const head = ENVELOPE.exec(raw);
	if (!head) return undefined;
	const rest = raw.slice(head[0].length);
	const seconds = Number(SECONDS.exec(head[2] ?? "")?.[1] ?? Number.NaN);
	const wall = Number.isFinite(seconds) ? { wallMs: Math.round(seconds * 1_000) } : {};
	if (head[1] === "completed") return { output: stripOutputDelimiters(rest), ...wall };
	const thrown = [...rest.matchAll(THROWN)].at(-1);
	const before = thrown ? stripOutputDelimiters(rest.slice(0, thrown.index)).trim() : "";
	const body = thrown ? rest.slice(thrown.index + thrown[0].length) : rest;
	const [error = "", ...after] = body.split(CALLS_AFTER);
	const lines = error.split("\n");
	const position = lines.map((line) => /codemode\.js:(\d+):(\d+)/.exec(line)).find((match) => match !== null);
	const kept = lines.filter((line) => !/^\s+at\s/.test(line) && line.trim() !== "");
	return {
		output: before,
		...wall,
		error: {
			message: kept[0]?.trim() ?? "Script failed",
			detail: kept.slice(1),
			...(position ? { line: Number(position[1]), column: Number(position[2]) } : {}),
		},
		...(after.length > 0 ? { after: after.join("\n\n").trim() } : {}),
	};
}

interface SummaryKind {
	readonly id: string;
	readonly past: string;
	readonly live: string;
	readonly one: string;
	readonly many: string;
	readonly failOne: string;
	readonly failMany: string;
	readonly say?: (count: number, live: boolean) => string;
}

const summaryKind = (
	id: string,
	past: string,
	live: string,
	one: string,
	failOne = one,
	many = `${one}s`,
	failMany = `${failOne}s`,
): SummaryKind => ({ id, past, live, one, many, failOne, failMany });

const READ_KIND = summaryKind("read", "read", "reading", "file", "read");
const SEARCH_KIND = summaryKind("search", "searched", "searching", "pattern", "search", "patterns", "searches");
const WEB_SEARCH_KIND: SummaryKind = {
	id: "web_search",
	past: "searched",
	live: "searching",
	one: "web search",
	many: "web searches",
	failOne: "web search",
	failMany: "web searches",
	say: (count, live) => count === 1 ? (live ? "searching the web" : "searched the web") : `${live ? "running" : "ran"} ${count} web searches`,
};
const FETCH_KIND = summaryKind("fetch", "fetched", "fetching", "page", "fetch", "pages", "fetches");
const MSG_KIND = summaryKind("message", "sent", "sending", "message", "message");
const PUBLISH_KIND = summaryKind("publish", "published", "publishing", "page", "publish", "pages", "publishes");
const INBOX_KIND = summaryKind("inbox", "checked", "checking", "inbox", "inbox check", "inboxes", "inbox checks");

const SUMMARY_KINDS: Readonly<Record<string, SummaryKind>> = {
	read: READ_KIND,
	edit: summaryKind("edit", "edited", "editing", "file", "edit"),
	write: summaryKind("write", "wrote", "writing", "file", "write"),
	bash: summaryKind("bash", "ran", "running", "command", "command"),
	shell: summaryKind("bash", "ran", "running", "command", "command"),
	grep: SEARCH_KIND,
	find: SEARCH_KIND,
	ls: summaryKind("ls", "listed", "listing", "folder", "list"),
	shell_job_start: summaryKind("job_start", "started", "starting", "background job", "job"),
	shell_job: summaryKind("job_check", "checked", "checking", "background job", "job check"),
	subagent: summaryKind("subagent", "started", "starting", "subagent", "subagent"),
	message: summaryKind("agent_msg", "messaged", "messaging", "agent", "message"),
	intercom: MSG_KIND,
	postbox_send: MSG_KIND,
	postbox_ask: MSG_KIND,
	agent_send: MSG_KIND,
	web_search: WEB_SEARCH_KIND,
	kagi_search: WEB_SEARCH_KIND,
	gov_search: WEB_SEARCH_KIND,
	fetch_content: FETCH_KIND,
	pull_link: FETCH_KIND,
	artifact_publish: PUBLISH_KIND,
	publish: PUBLISH_KIND,
	artifact_new: PUBLISH_KIND,
	artifact_ask: summaryKind("artifact_ask", "asked", "asking", "form", "form"),
	artifact_check: summaryKind("artifact_check", "checked", "checking", "page", "check"),
	artifact_find: {
		id: "artifact_find",
		past: "searched",
		live: "searching",
		one: "artifact search",
		many: "artifact searches",
		failOne: "artifact search",
		failMany: "artifact searches",
		say: (count, live) => count === 1 ? (live ? "searching artifacts" : "searched artifacts") : `${live ? "running" : "ran"} ${count} artifact searches`,
	},
	artifact_feedback: INBOX_KIND,
	artifact_answers: INBOX_KIND,
	artifact_comments: INBOX_KIND,
};

const UNKNOWN_NAME_MAX = 20;

interface SummaryBucket {
	readonly key: string;
	readonly kind: SummaryKind | undefined;
	readonly name: string;
	ok: number;
	failed: number;
	/** One of its calls runs, or ended just now. */
	going: boolean;
}

interface SummaryPart {
	readonly text: string;
	readonly calls: number;
}

function classifyCall(name: string): { key: string; kind: SummaryKind | undefined; clean: string } {
	const clean = shortName(name).replace(/^[^a-zA-Z0-9_.-]+/, "") || "tool";
	const tail = clean.split(".").at(-1) ?? clean;
	const kind = SUMMARY_KINDS[clean] ?? SUMMARY_KINDS[tail];
	return { key: kind ? kind.id : `other:${clean}`, kind, clean };
}

function bucketParts(bucket: SummaryBucket, lumpedCount: number, hasKnown: boolean): SummaryPart[] {
	const parts: SummaryPart[] = [];
	const live = bucket.going;
	if (bucket.ok > 0) {
		if (bucket.kind) {
			const text = bucket.kind.say
				? bucket.kind.say(bucket.ok, live)
				: `${live ? bucket.kind.live : bucket.kind.past} ${bucket.ok} ${bucket.ok === 1 ? bucket.kind.one : bucket.kind.many}`;
			parts.push({ text, calls: bucket.ok });
		} else if (lumpedCount > 1 || bucket.name.length > UNKNOWN_NAME_MAX) {
			const noun = hasKnown ? (bucket.ok === 1 ? "other tool" : "other tools") : (bucket.ok === 1 ? "tool" : "tools");
			parts.push({ text: `${live ? "using" : "used"} ${bucket.ok} ${noun}`, calls: bucket.ok });
		} else {
			const text = bucket.ok === 1
				? `${live ? "calling" : "called"} ${bucket.name}`
				: `${live ? "calling" : "called"} ${bucket.name} ${bucket.ok} times`;
			parts.push({ text, calls: bucket.ok });
		}
	}
	if (bucket.failed > 0) {
		if (bucket.kind) {
			const noun = bucket.failed === 1 ? bucket.kind.failOne : bucket.kind.failMany;
			parts.push({ text: `${bucket.failed} ${noun} failed`, calls: bucket.failed });
		} else if (lumpedCount > 1 || bucket.name.length > UNKNOWN_NAME_MAX) {
			parts.push({ text: `${bucket.failed} ${bucket.failed === 1 ? "call" : "calls"} failed`, calls: bucket.failed });
		} else {
			parts.push({ text: `${bucket.failed} ${bucket.name} failed`, calls: bucket.failed });
		}
	}
	return parts;
}

/** A script that makes one call after another has short gaps between them; only a longer one says the calls are done. */
const BETWEEN_CALLS_MS = 500;
const isGoing = (call: NestedCall, now: number): boolean =>
	call.status === "running" || now - ((call.startedAt ?? 0) + (call.durationMs ?? 0)) < BETWEEN_CALLS_MS;

/**
 * Codemode header words: counts tool calls (never shell &&/; sub-commands),
 * states failures explicitly ("edited 2 files, 1 edit failed"), and fits
 * `room` by collapsing trailing kinds into ", N more calls". While the script
 * is live, a kind with a call that runs at `now` is in the present tense and
 * the others in the past ("Read 3 files, running 1 command"); once none runs
 * and the script goes on, it says so where that fits.
 */
export function codemodeSummary(calls: readonly NestedCall[], live: boolean, room?: number, now = Number.POSITIVE_INFINITY): string {
	if (calls.length === 0) return "codemode";
	if (live && !calls.some((call) => isGoing(call, now))) {
		const full = `${codemodeSummary(calls, false)}, script still running`;
		return room === undefined || visibleWidth(full) <= room ? full : codemodeSummary(calls, false, room);
	}
	const buckets = new Map<string, SummaryBucket>();
	for (const call of calls) {
		const { key, kind, clean } = classifyCall(call.name);
		let bucket = buckets.get(key);
		if (!bucket) {
			bucket = { key, kind, name: clean, ok: 0, failed: 0, going: false };
			buckets.set(key, bucket);
		}
		if (call.status === "error" || call.status === "cancelled" || call.status === "unfinished") bucket.failed++;
		else bucket.ok++;
		bucket.going ||= live && isGoing(call, now);
	}
	const list = [...buckets.values()];
	const unknown = list.filter((bucket) => !bucket.kind);
	const hasKnown = list.some((bucket) => bucket.kind !== undefined);
	const merged: SummaryBucket[] = [];
	let lumpedDone = false;
	const shouldLump = unknown.length > 1 || unknown.some((bucket) => bucket.name.length > UNKNOWN_NAME_MAX);
	for (const bucket of list) {
		if (bucket.kind || !shouldLump) {
			merged.push(bucket);
		} else if (!lumpedDone) {
			lumpedDone = true;
			merged.push({
				key: "other:*",
				kind: undefined,
				name: "tool",
				ok: unknown.reduce((sum, entry) => sum + entry.ok, 0),
				failed: unknown.reduce((sum, entry) => sum + entry.failed, 0),
				going: unknown.some((entry) => entry.going),
			});
		}
	}
	const parts = merged.flatMap((bucket) => bucketParts(bucket, shouldLump ? 2 : 1, hasKnown));
	if (parts.length === 0) return "codemode";
	const capitalize = (text: string) => (text ? text.charAt(0).toUpperCase() + text.slice(1) : text);
	const full = capitalize(parts.map((part) => part.text).join(", "));
	if (room === undefined || visibleWidth(full) <= room) return full;
	for (let keep = parts.length - 1; keep >= 1; keep--) {
		const droppedCalls = parts.slice(keep).reduce((sum, part) => sum + part.calls, 0);
		const candidate = capitalize(`${parts.slice(0, keep).map((part) => part.text).join(", ")}, ${droppedCalls} more ${droppedCalls === 1 ? "call" : "calls"}`);
		if (visibleWidth(candidate) <= room) return candidate;
	}
	return full;
}
