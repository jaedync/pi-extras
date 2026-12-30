/**
 * Program Status Protocol (OSC 7501) child records.
 * Spec: https://www.superlogical.com/rex/docs/build/program-status
 *
 * Pi reports the root record itself (pi-tui program-status.ts): working, blocked for a
 * dialog, done or error. These records sit beside it and never address the root, so the
 * two writers cannot overwrite each other:
 * - `turn`: what the current turn does, while Pi works and no dialog is open.
 * - `ask`: a form that waits for the owner, from the ask tool until an answer.
 * - `subagents/<name>` and `jobs/<id>`: one record for each live piece of background work.
 * Each record also carries `app=pi`, because under tmux Pi's root record never arrives.
 */
import { redactSecrets } from "../secret-redact.ts";
import { sanitize, type Settings, type State } from "./core.ts";

export type RecordState = "working" | "blocked" | "done" | "error" | "idle";
export interface ProgramRecord {
	readonly state: RecordState;
	readonly kind?: "permission" | "question" | "auth";
	readonly title?: string;
	readonly msg?: string;
}
export type Records = ReadonlyMap<string, ProgramRecord>;

/** The top-level ids this module owns. A clear of each one removes every record it wrote. */
export const OWN_ROOTS = ["turn", "ask", "subagents", "jobs"] as const;
const SOURCE_ROOT: Readonly<Record<string, string>> = { subagents: "subagents", "shell-jobs": "jobs" };
export const ASK_TEXT = "A form waits for your answer";
/** Pi's own app name in its root record (pi-coding-agent config.js APP_NAME). */
const APP = "pi";

const SEGMENT = /^[A-Za-z0-9_.+-]{1,32}$/;
const MAX_ID_BYTES = 128, MAX_DEPTH = 8;
// The spec allows 192 decoded bytes for a title and 2048 for a message; sanitize() already keeps 80 characters.
const TITLE_BYTES = 192, MSG_BYTES = 2048;

export function isChildId(id: string): boolean {
	const parts = id.split("/");
	return id.length <= MAX_ID_BYTES && parts.length <= MAX_DEPTH && parts.every((part) => SEGMENT.test(part));
}

/** One id segment from any name: characters outside the grammar become `-`. */
export function idSegment(name: string): string {
	const segment = name.replace(/[^A-Za-z0-9_.+-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32).replace(/-+$/, "");
	return segment || "x";
}

function truncateUtf8(text: string, maxBytes: number): string {
	let bytes = 0, end = 0;
	for (const char of text) {
		bytes += Buffer.byteLength(char, "utf8");
		if (bytes > maxBytes) break;
		end += char.length;
	}
	return text.slice(0, end);
}

/** One plain line for a terminal: no control or bidi characters, no later lines, no credential-like parts. */
function cleanText(text: string | undefined, maxBytes: number): string {
	return truncateUtf8(sanitize(redactSecrets(sanitize(text ?? "")).text), maxBytes);
}
const base64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

function requireChildId(id: string): void {
	// A malformed id would make the terminal ignore the report; an empty one would address Pi's root record.
	if (!isChildId(id)) throw new Error(`not an OSC 7501 child id: ${JSON.stringify(id)}`);
}

export function reportSequence(id: string, record: ProgramRecord): string {
	requireChildId(id);
	const pairs = [`state=${record.state}`, `id=${id}`];
	if (record.state === "blocked" && record.kind) pairs.push(`kind=${record.kind}`);
	const title = cleanText(record.title, TITLE_BYTES), msg = cleanText(record.msg, MSG_BYTES);
	if (title) pairs.push(`title=${base64(title)}`);
	if (msg) pairs.push(`msg=${base64(msg)}`);
	// A record takes app from its parent, but under tmux Pi's own root record never reaches Rex.
	pairs.push(`app=${APP}`);
	return `\x1b]7501;${pairs.join(":")}\x1b\\`;
}

/** Removes the record and every record beneath it. */
export function clearSequence(id: string): string {
	requireChildId(id);
	return `\x1b]7501;state=clear:id=${id}\x1b\\`;
}

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** The records that describe `state`. `detail` is the working detail of view(). */
export function childRecords(state: State, detail: string): Map<string, ProgramRecord> {
	const records = new Map<string, ProgramRecord>();
	// During a dialog Pi's root record says blocked; a working turn beside it would contradict it.
	if ((state.running || state.compacting) && !state.dialog) records.set("turn", { state: "working", msg: sentence(detail) });
	if (state.ask) records.set("ask", { state: "blocked", kind: "question", msg: state.ask });
	for (const [source, root] of Object.entries(SOURCE_ROOT)) {
		for (const item of state.items[source] ?? []) {
			const segment = idSegment(item.key);
			let id = `${root}/${segment}`;
			// Two names can map to one segment; a suffix keeps both records, inside the 32-character limit.
			for (let n = 2; records.has(id); n++) id = `${root}/${segment.slice(0, 32 - String(n).length - 1)}-${n}`;
			records.set(id, { state: "working", title: item.label, msg: sentence(item.state) });
		}
	}
	return records;
}

const same = (a: ProgramRecord, b: ProgramRecord) => a.state === b.state && a.kind === b.kind && a.title === b.title && a.msg === b.msg;

/** The sequences that turn the records `before` into `after`: clears first, then changed reports. */
export function diffRecords(before: Records, after: Records): string[] {
	const clears = [...before.keys()].filter((id) => !after.has(id)).map(clearSequence);
	const reports = [...after].filter(([id, record]) => { const old = before.get(id); return !old || !same(old, record); }).map(([id, record]) => reportSequence(id, record));
	return [...clears, ...reports];
}

type ProgramSettings = Pick<Settings, "enabled" | "programStatus">;
export const programStatusAllowed = (settings: ProgramSettings, env: NodeJS.ProcessEnv): boolean => settings.enabled && settings.programStatus !== false && env.PI_PROGRAM_STATUS !== "0";
/** Rex names itself in TERM_PROGRAM, and its terminfo entry (xterm-rex) also reaches SSH hosts set up for it. */
const rexByName = (env: NodeJS.ProcessEnv) => env.TERM_PROGRAM === "rex" || /^xterm-rex(?:$|-)/.test(env.TERM ?? "");

/** Whether the records can be wanted at all, decided at session start before the terminal answers anything. */
export function programStatusWanted(settings: ProgramSettings, env: NodeJS.ProcessEnv): boolean {
	return programStatusAllowed(settings, env) && (settings.programStatus === true || rexByName(env));
}

/** Whether to write the records now: Rex by name, or any terminal that answered Pi's OSC 7501 query. */
export function programStatusActive(settings: ProgramSettings, env: NodeJS.ProcessEnv, terminal: object | undefined): boolean {
	if (!programStatusAllowed(settings, env)) return false;
	if (settings.programStatus === true || rexByName(env)) return true;
	// pi-tui sets this field once the terminal answers the query it sends at start.
	return (terminal as { programStatusSupported?: unknown } | undefined)?.programStatusSupported === true;
}

/** Tools that publish a form or a question and wait for the owner's answer. */
const OWNER_ASK_TOOLS: ReadonlySet<string> = new Set(["artifact_ask", "postbox_ask_human"]);
/** Postbox's `publish` asks the owner when the call has questions; its result says so. */
const PUBLISH_TOOL = "publish";
/** Messages that bring the owner's answer to a form. */
const OWNER_ANSWER_TYPES: ReadonlySet<string> = new Set(["artifact-feedback"]);
/** pi-postbox's messages: the owner's and those of other agents. */
const POSTBOX_TYPE = "postbox-reply";
/** pi-postbox's labels (formatReplySummary): a form answer, or the owner's own reply on a thread. A line of a peer starts with a mark of its own. */
const FROM_OWNER = /^(?:Postbox form answered by |Reply from Owner \(via: human\) )/m;
export const isOwnerAsk = (name: string, result: unknown): boolean =>
	OWNER_ASK_TOOLS.has(name) || (name === PUBLISH_TOOL && (result as { details?: { asks?: unknown } } | null | undefined)?.details?.asks === true);
/**
 * Input that brings the owner's answer: text the owner typed, or a form answer that
 * pi-postbox delivers as a user message. Other extension and RPC input is not the owner.
 */
export function isOwnerInput(event: { source?: unknown; text?: unknown }): boolean {
	if (event.source === "interactive") return true;
	// An older pi-postbox sends a user message.
	return event.source === "extension" && typeof event.text === "string" && FROM_OWNER.test(event.text.split("\n", 1).join(""));
}
export function isOwnerAnswer(message: unknown): boolean {
	const m = message as { role?: unknown; customType?: unknown; content?: unknown } | null;
	if (!m || m.role !== "custom" || typeof m.customType !== "string") return false;
	return OWNER_ANSWER_TYPES.has(m.customType) || (m.customType === POSTBOX_TYPE && typeof m.content === "string" && FROM_OWNER.test(m.content));
}
