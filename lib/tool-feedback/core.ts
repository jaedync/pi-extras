/**
 * Tool Feedback records: the schema of one report, the record that goes to
 * the file, and the append-only log. One JSON line per report, in
 * `~/.local/state/pi-extras/tool-feedback.jsonl`. No network. Text that looks
 * like a credential is replaced before the write. A session writes one record
 * per problem and at most MAX_PER_SESSION records.
 */
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Type } from "typebox";
import { redactSecrets } from "../secret-redact.ts";

export const KINDS = ["gap", "bug", "confusing", "slow", "refused-wrongly", "other"] as const;
export const SEVERITIES = ["low", "medium", "high"] as const;
export type Kind = (typeof KINDS)[number];
export type Severity = (typeof SEVERITIES)[number];

export const MAX_TOOL = 80;
export const MAX_TEXT = 1000;
export const MAX_PER_SESSION = 10;
export const LAST_ERROR_CHARS = 400;
/** The part of the file read again for a session's earlier records, after a reload or a resume. */
const SEED_BYTES = 4 * 1024 * 1024;

export const PARAMETERS = Type.Object({
	tool: Type.String({ minLength: 1, maxLength: MAX_TOOL, description: "The tool name as you called it, for example artifact_publish or bash. For a program run through bash, bash and the program: bash:systemctl." }),
	kind: Type.Union(KINDS.map((kind) => Type.Literal(kind)), { description: "gap: the tool cannot do a needed thing. bug: wrong result or crash. confusing: the description or error misled you. slow: too slow or timed out. refused-wrongly: a guard refused a correct call. other." }),
	what_happened: Type.String({ minLength: 1, maxLength: MAX_TEXT, description: "What you called and what the tool did. Facts only, one or two sentences." }),
	expected: Type.String({ minLength: 1, maxLength: MAX_TEXT, description: "What you expected the tool to do." }),
	workaround: Type.Optional(Type.String({ maxLength: MAX_TEXT, description: "What you did in place of the tool, if anything." })),
	severity: Type.Union(SEVERITIES.map((severity) => Type.Literal(severity)), { description: "low: small cost. medium: cost time or forced a workaround. high: blocked the task or risked a wrong result." }),
}, { additionalProperties: false });

export interface FeedbackInput {
	tool: string;
	kind: Kind;
	what_happened: string;
	expected: string;
	workaround?: string;
	severity: Severity;
}

/** Facts about the session that the tool adds; the model does not give them. */
export interface FeedbackMeta {
	session: string;
	cwd: string;
	model?: string;
	child?: boolean;
	time?: string;
	/** The newest error result of the named tool in this session, as evidence. */
	last_error?: string;
}

export interface FeedbackRecord {
	v: 1;
	time: string;
	session: string;
	cwd: string;
	model?: string;
	child?: true;
	tool: string;
	kind: Kind;
	severity: Severity;
	what_happened: string;
	expected: string;
	workaround?: string;
	last_error?: string;
	/** How many credential-like parts were replaced. */
	redacted: number;
}

export type RecordStatus = "recorded" | "duplicate" | "limit" | "error";

export interface RecordResult {
	status: RecordStatus;
	record?: FeedbackRecord;
	redacted: number;
	error?: string;
}

type Env = Readonly<Record<string, string | undefined>>;

/** The file: `PI_EXTRAS_TOOL_FEEDBACK_FILE`, else `$XDG_STATE_HOME/pi-extras/`, else `~/.local/state/pi-extras/`. */
export function feedbackPath(env: Env = process.env, home = homedir()): string {
	if (env.PI_EXTRAS_TOOL_FEEDBACK_FILE) return env.PI_EXTRAS_TOOL_FEEDBACK_FILE;
	return join(env.XDG_STATE_HOME || join(home, ".local", "state"), "pi-extras", "tool-feedback.jsonl");
}

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/** One record from a report. Throws when the report is outside the schema. */
export function buildRecord(input: FeedbackInput, meta: FeedbackMeta, env: Env = process.env): { record: FeedbackRecord; redacted: number } {
	if (!KINDS.includes(input.kind)) throw new Error(`kind must be one of ${KINDS.join(", ")}`);
	if (!SEVERITIES.includes(input.severity)) throw new Error(`severity must be one of ${SEVERITIES.join(", ")}`);
	let redacted = 0;
	// Redact the whole text first, then cut it, so that a cut cannot leave half of a credential.
	const clean = (text: string | undefined, max: number): string => {
		const { text: out, count } = redactSecrets(oneLine(text ?? ""), env);
		redacted += count;
		return out.slice(0, max);
	};
	const tool = clean(input.tool, MAX_TOOL);
	const what = clean(input.what_happened, MAX_TEXT);
	const expected = clean(input.expected, MAX_TEXT);
	for (const [name, value] of [["tool", tool], ["what_happened", what], ["expected", expected]] as const) {
		if (!value) throw new Error(`${name} must not be empty`);
	}
	const workaround = clean(input.workaround, MAX_TEXT);
	const lastError = clean(meta.last_error, LAST_ERROR_CHARS);
	const record: FeedbackRecord = {
		v: 1,
		time: meta.time ?? new Date().toISOString(),
		session: meta.session,
		cwd: meta.cwd,
		...(meta.model ? { model: meta.model } : {}),
		...(meta.child ? { child: true as const } : {}),
		tool,
		kind: input.kind,
		severity: input.severity,
		what_happened: what,
		expected,
		...(workaround ? { workaround } : {}),
		...(lastError ? { last_error: lastError } : {}),
		redacted,
	};
	return { record, redacted };
}

/** The same problem: the same tool, kind and words, whatever the case, spacing and end punctuation. */
export function feedbackKey(record: Pick<FeedbackRecord, "tool" | "kind" | "what_happened">): string {
	const words = (text: string) => oneLine(text).toLowerCase().replace(/[\s.!?;:,]+$/, "");
	return createHash("sha256").update(`${words(record.tool)}\n${record.kind}\n${words(record.what_happened)}`).digest("hex").slice(0, 32);
}

/** The end of the file, from a line start. Empty when the file is missing; other read errors go to the caller. */
function readTail(file: string, bytes: number): string {
	if (!existsSync(file)) return "";
	const fd = openSync(file, "r");
	try {
		const size = fstatSync(fd).size;
		const start = Math.max(0, size - bytes);
		const buffer = Buffer.alloc(size - start);
		readSync(fd, buffer, 0, buffer.length, start);
		const text = buffer.toString("utf8");
		return start === 0 ? text : text.slice(text.indexOf("\n") + 1);
	} finally {
		closeSync(fd);
	}
}

/** A line of the file, or undefined when it is not a JSON object: such a line belongs to no session. */
function parseRow(line: string): Partial<FeedbackRecord> | undefined {
	try {
		const row: unknown = JSON.parse(line);
		return row && typeof row === "object" ? (row as Partial<FeedbackRecord>) : undefined;
	} catch (error) {
		if (error instanceof SyntaxError) return undefined;
		throw error;
	}
}

/** The error code of a failed file call (ENOTDIR, EACCES), or its text. */
function reasonOf(error: unknown): string {
	if (error instanceof Error && "code" in error && typeof error.code === "string") return error.code;
	return error instanceof Error ? error.message : String(error);
}

export interface FeedbackLog {
	readonly file: string;
	record(input: FeedbackInput, meta: FeedbackMeta, env?: Env): RecordResult;
}

/** The append-only log at `file`. It remembers each session's problems, and reads them back from the file for a session it has not seen. */
export function createFeedbackLog(file: string): FeedbackLog {
	const seen = new Map<string, Set<string>>();

	const keysOf = (session: string): Set<string> => {
		let keys = seen.get(session);
		if (keys) return keys;
		keys = new Set();
		for (const line of readTail(file, SEED_BYTES).split("\n")) {
			if (!line.includes(session)) continue;
			const row = parseRow(line);
			if (row?.session === session && typeof row.tool === "string" && typeof row.what_happened === "string" && typeof row.kind === "string") {
				keys.add(feedbackKey(row as FeedbackRecord));
			}
		}
		seen.set(session, keys);
		return keys;
	};

	return {
		file,
		record(input, meta, env = process.env) {
			let built: { record: FeedbackRecord; redacted: number };
			try {
				built = buildRecord(input, meta, env);
			} catch (error) {
				return { status: "error", redacted: 0, error: error instanceof Error ? error.message : String(error) };
			}
			const { record, redacted } = built;
			const key = feedbackKey(record);
			let keys: Set<string>;
			try {
				keys = keysOf(meta.session);
			} catch (error) {
				return { status: "error", record, redacted, error: `cannot read ${file} (${reasonOf(error)})` };
			}
			if (keys.has(key)) return { status: "duplicate", record, redacted };
			if (keys.size >= MAX_PER_SESSION) return { status: "limit", record, redacted };
			try {
				mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
				// One write with O_APPEND: the line goes after every earlier line, and nothing earlier changes.
				appendFileSync(file, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600, flag: "a" });
				chmodSync(file, 0o600);
			} catch (error) {
				return { status: "error", record, redacted, error: `cannot write ${file} (${reasonOf(error)})` };
			}
			keys.add(key);
			return { status: "recorded", record, redacted };
		},
	};
}
