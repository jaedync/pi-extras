/**
 * What a folded line says: the calls by kind, counted, in the order each kind
 * first ran ("Read 2 files, ran 3 commands"), then the group's figures. A
 * live line starts with what happens now, in the spinner's color, so done
 * work never reads as the present, and lists only the calls that ended:
 * "Thinking…  read 2 files, ran 3 commands".
 */
import { formatTime } from "../band/band.ts";
import { formatTokens } from "../status-plus-render.ts";
import { cleanLabel } from "../tool-phrase.ts";

export interface ToolFact {
	readonly name: string;
	readonly failed: boolean;
	/** How many it counts as: the steps of a chained command; 0 for a script whose own calls are counted. Default 1. */
	readonly count?: number;
	/** The file it works on, by name, once its path is known. */
	readonly file?: string;
	/** It is still written or runs, so a live line does not list it yet. */
	readonly going?: boolean;
	/** What it ran, short (`ls node_modules`, `read b.ts`), to name it when it is the one call that failed. */
	readonly label?: string;
}

/** What the model does now in a live group, as the phase spinner names it: waits for the model, thinks, writes a call, runs one, or waits on another agent. */
export type FoldPhase = "wait" | "think" | "tool" | "run" | "peer";

export interface FoldFacts {
	readonly tools: readonly ToolFact[];
	/** The model is still working inside this group. */
	readonly live: boolean;
	/** Output tokens of the replies that made the calls (received). */
	readonly tokens: number;
	/** Input tokens those replies sent, cache reads and writes included. */
	readonly sent?: number;
	readonly elapsedMs?: number;
	/** While live, what the model does now; the line's spinner and first word show it. */
	readonly phase?: FoldPhase;
	/** How long its replies thought (so far, while live), as each reply's Thought label measures it. */
	readonly thoughtMs?: number;
	/** Its newest reply has a thinking block, though maybe no text of it: a provider can send that late, or never. */
	readonly begun?: boolean;
	/** Count of image blocks in the group's hidden tool results. */
	readonly imageCount?: number;
}

const NOW: Readonly<Record<FoldPhase, string>> = { wait: "Waiting…", think: "Thinking…", tool: "Writing…", run: "Running…", peer: "Waiting…" };
/** One width for every word and two columns of space, so the words behind hold still as the state changes. */
const NOW_WIDTH = Math.max(...Object.values(NOW).map((word) => word.length)) + 2;
/** The calls that ended. */
const done = (facts: FoldFacts): readonly ToolFact[] => facts.tools.filter((tool) => !tool.going);
/** What a live line starts with; undefined once it settled. */
export function nowWord(facts: FoldFacts): string | undefined {
	if (!facts.live) return undefined;
	const word = NOW[facts.phase ?? "wait"];
	// With no calls to list, what follows is one phrase with it: `Thinking… for 2.5s`.
	return done(facts).length > 0 ? word.padEnd(NOW_WIDTH) : `${word} `;
}

interface Kind {
	readonly past: string;
	readonly one: string;
	readonly many: string;
	/** Says the file's name when every call of the kind worked on one file. */
	readonly names?: boolean;
}

const kind = (past: string, one: string, many = `${one}s`): Kind => ({ past, one, many });
/** A change to a file is worth its name; a read is not. */
const naming = (base: Kind): Kind => ({ ...base, names: true });

const FILE_READ = kind("read", "file");
const SEARCH = kind("searched for", "pattern");
const PUBLISH = kind("published", "page");
const INBOX = kind("read the inbox", "time");
const KINDS: Readonly<Record<string, Kind>> = {
	read: FILE_READ,
	edit: naming(kind("edited", "file")),
	write: naming(kind("wrote", "file")),
	bash: kind("ran", "command"),
	grep: SEARCH,
	find: SEARCH,
	ls: kind("listed", "folder"),
	shell_job_start: kind("started", "background job"),
	shell_job: kind("checked", "background job"),
	subagent: kind("started", "subagent"),
	message: kind("messaged", "subagent"),
	agent_send: kind("sent", "message"),
	web_search: kind("searched the web", "time"),
	fetch_content: kind("fetched", "page"),
	codemode: kind("ran", "script"),
	// Antigravity's own tools (the thin client names them so); they share the count of what they do.
	agy_bash: kind("ran", "command"),
	agy_read: FILE_READ,
	agy_edit: naming(kind("edited", "file")),
	agy_write: naming(kind("wrote", "file")),
	agy_search: kind("searched the web", "time"),
	agy_file_search: SEARCH,
	agy_subagent: kind("started", "subagent"),
	// The artifact extension (its rows: tool-display/artifact.ts). Old names count with the new ones.
	artifact_publish: PUBLISH,
	artifact_new: PUBLISH,
	artifact_ask: kind("asked", "form"),
	artifact_check: kind("checked", "page"),
	artifact_find: kind("searched artifacts", "time"),
	artifact_feedback: INBOX,
	artifact_answers: INBOX,
	artifact_comments: INBOX,
};

/** The table key for a tool, also when an MCP bridge prefixes its name (`mcp__oc__web_search`). */
function keyOf(name: string): string | undefined {
	return Object.keys(KINDS).find((key) => name === key || name.endsWith(`__${key}`) || name.endsWith(`.${key}`));
}

interface Tally {
	readonly label: string;
	readonly kind: Kind | undefined;
	count: number;
	readonly files: Set<string>;
	/** A call of this kind whose file is not known. */
	unnamed: boolean;
}

function tallies(tools: readonly ToolFact[]): Tally[] {
	const byLabel = new Map<string, Tally>();
	for (const tool of tools) {
		const name = cleanLabel(tool.name) || "tool";
		const key = keyOf(name);
		const kind = key ? KINDS[key] : undefined;
		// Kinds that share wording (grep and find) share a count.
		const label = kind ? `${kind.past}|${kind.one}` : name;
		const tally = byLabel.get(label) ?? { label, kind, count: 0, files: new Set<string>(), unnamed: false };
		tally.count += tool.count ?? 1;
		if (tool.file) tally.files.add(tool.file);
		else tally.unnamed = true;
		byLabel.set(label, tally);
	}
	return lumpOthers([...byLabel.values()].filter((tally) => tally.count > 0));
}

/** The longest name of another tool spelled out (`called usage`); MCP names run far longer. */
const NAME_MAX = 20;
const TOOLS = kind("used", "tool");
const OTHER_TOOLS = kind("used", "other tool");

/**
 * Tools without wording of their own are named only when there is one such
 * tool with a short name. Several, or a long name, become one count where the
 * first of them was: `used 44 tools`, or `used 2 other tools` beside known kinds.
 */
function lumpOthers(tallies: Tally[]): Tally[] {
	const others = tallies.filter((tally) => !tally.kind);
	if (others.length === 0 || (others.length === 1 && others[0]!.label.length <= NAME_MAX)) return tallies;
	const lumped: Tally = {
		label: "|tools",
		kind: others.length === tallies.length ? TOOLS : OTHER_TOOLS,
		count: others.reduce((sum, tally) => sum + tally.count, 0),
		files: new Set(),
		unnamed: true,
	};
	const at = tallies.indexOf(others[0]!);
	return [...tallies.slice(0, at), lumped, ...tallies.slice(at).filter((tally) => tally.kind)];
}

function says(tally: Tally): string {
	if (!tally.kind) return tally.count === 1 ? `called ${tally.label}` : `called ${tally.label} ${tally.count} times`;
	const verb = tally.kind.past;
	const [file] = tally.files;
	if (tally.kind.names && file !== undefined && tally.files.size === 1 && !tally.unnamed) return `${verb} ${file}`;
	return `${verb} ${tally.count} ${tally.count === 1 ? tally.kind.one : tally.kind.many}`;
}

export interface FoldPhrase {
	/** The calls by kind: `Read 2 files, ran 1 command`; `Thought`, or `Thought for 2.5s`, when there were none. */
	readonly said: string;
	/** `ls node_modules failed` for one failed call, `2 failed` for more, drawn in the error color. */
	readonly failed?: string;
}

/** `brief`: the total count of calls (`Used 12 tools`), for a line too narrow for every kind. */
export function foldPhrase(facts: FoldFacts, brief = false): FoldPhrase {
	const counted = tallies(facts.tools);
	const total = counted.reduce((sum, tally) => sum + tally.count, 0);
	const parts = brief && total > 0 ? [says({ label: "|tools", kind: TOOLS, count: total, files: new Set(), unnamed: true })] : counted.map(says);
	const text = parts.length > 0 ? parts.join(", ") : thoughtFor(facts);
	const failures = facts.tools.filter((tool) => tool.failed);
	const named = !brief && failures.length === 1 ? failures[0]!.label : undefined;
	return {
		said: text.charAt(0).toUpperCase() + text.slice(1),
		...(failures.length > 0 ? { failed: named ? `${named} failed` : `${failures.length} failed` } : {}),
	};
}

/** A settled line of thinking alone: `∴ Thought for 0.6s`, with no figures. */
export const thoughtOnly = (facts: FoldFacts): boolean => !facts.live && facts.tools.length === 0;
/** Live with no calls yet, the words say how long it has thought so far, and the figures leave the time out. */
const thinksLive = (facts: FoldFacts) => facts.live && facts.tools.length === 0 && facts.thoughtMs !== undefined;
/** It says how long, as Claude Code's does: the time thought, the same as the replies' own labels say. */
const timeSaid = (facts: FoldFacts) => (thinksLive(facts) || thoughtOnly(facts) ? facts.thoughtMs : undefined);
const thoughtFor = (facts: FoldFacts) => {
	const ms = timeSaid(facts);
	return ms !== undefined ? `thought for ${elapsed(ms)}` : "thought";
};

/** A live line's words, going on from the word for now: `ran 1 command`, `for 2.5s` while it thinks, or nothing yet. */
export function livePhrase(facts: FoldFacts, brief = false): FoldPhrase {
	const tools = done(facts);
	if (tools.length > 0) {
		const phrase = foldPhrase({ ...facts, tools }, brief);
		return { ...phrase, said: phrase.said.charAt(0).toLowerCase() + phrase.said.slice(1) };
	}
	if (facts.tools.length > 0) return { said: "" };
	const time = facts.thoughtMs === undefined ? "" : `for ${elapsed(facts.thoughtMs)}`;
	return { said: time && facts.phase !== "think" ? `thought ${time}` : time };
}

/** Crisp badge text for image results hidden inside a closed fold group. */
export function imageBadge(count: number | undefined): string | undefined {
	if (!count || count <= 0) return undefined;
	return `${count} ${count === 1 ? "image" : "images"}`;
}

/** The phrase as one line of plain text. */
export function phraseText(phrase: FoldPhrase): string {
	return [phrase.said, phrase.failed].filter(Boolean).join(", ");
}

/** `↑288k ↓1.6k`: the tokens the replies sent and the tokens that came back. */
function tokenFigure(sent: number, received: number): string[] {
	const up = Math.round(sent);
	const down = Math.round(received);
	const parts = [...(up > 0 ? [`↑${formatTokens(up)}`] : []), ...(down > 0 ? [`↓${formatTokens(down)}`] : [])];
	return parts.length > 0 ? [parts.join(" ")] : [];
}

/** Tenths below a second too, so a live time doesn't flicker through milliseconds; never 0.0s for a time that passed. */
export const elapsed = (ms: number): string => (ms < 1_000 ? `${(Math.max(1, Math.floor(ms / 100)) / 10).toFixed(1)}s` : formatTime(ms));

/**
 * Figures after the words. The words count the calls already, and a Thought
 * line says its time and nothing more; an unknown time is left out. Cost
 * shows only on the end line of a prompt.
 */
export function foldStats(facts: FoldFacts): string[] {
	if (thoughtOnly(facts)) return [];
	return [
		...tokenFigure(facts.sent ?? 0, facts.tokens),
		...(!thinksLive(facts) && facts.elapsedMs !== undefined && facts.elapsedMs > 0 ? [elapsed(facts.elapsedMs)] : []),
	];
}
