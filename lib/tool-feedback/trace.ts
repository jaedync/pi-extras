/**
 * Local tool failure, slow-call, and retry tracer.
 * Hooks Pi's `tool_call` and `tool_result` events and writes an append-only
 * JSONL record (mode 0600, O_NOFOLLOW, no network) when a tool call errors,
 * exceeds the slow threshold, or repeats a recent identical call signature.
 */
import { createHash } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isChildSession } from "../child-session.ts";
import { redactSecrets } from "../secret-redact.ts";
import { extractRawIntent, MAX_INTENT } from "./intent.ts";

export const MAX_TRACES_PER_SESSION = 200;
export const DEFAULT_SLOW_MS = 15_000;
export const RETRY_WINDOW_MS = 120_000;
export const MAX_ERROR_CHARS = 400;
export const MAX_ARG_PREVIEW_CHARS = 300;
export const MAX_PENDING_CALLS = 256;
const MAX_RECENT_PER_SESSION = 64;
const MAX_TRACKED_SESSIONS = 128;
const MAX_CANONICAL_DEPTH = 6;
const STRIP_CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const PREVIEW_KEYS = ["url", "query", "op", "id", "path", "cwd", "command", "model", "to", "name", "kind", "tool", "domain"] as const;

export type TraceReason = "error" | "slow" | "retry";
export type TraceStatus = "recorded" | "skipped" | "limit" | "error";

export interface TraceRecord {
	v: 1;
	time: string;
	session: string;
	cwd: string;
	model?: string;
	child?: true;
	tool: string;
	call_id?: string;
	intent?: string;
	reasons: TraceReason[];
	is_error: boolean;
	duration_ms?: number;
	retry_count?: number;
	args_summary?: string;
	error_text?: string;
	redacted: number;
}

export interface TraceWriteResult {
	status: TraceStatus;
	record?: TraceRecord;
	error?: string;
}

export interface TraceToolCallEvent {
	toolCallId?: string;
	toolName: string;
	input?: unknown;
}

export interface TraceToolResultEvent {
	toolCallId?: string;
	toolName: string;
	input?: unknown;
	isError?: boolean;
	content?: unknown;
}

export interface TraceContext {
	cwd?: string;
	model?: { provider?: string; id?: string };
	sessionManager?: { getSessionId?(): string };
}

export interface TraceOptions {
	slowMs?: number;
	retryWindowMs?: number;
	maxPerSession?: number;
	now?: () => number;
	env?: Readonly<Record<string, string | undefined>>;
}

interface PendingCall {
	startedAt: number;
	toolName: string;
	input: unknown;
}

interface RecentCall {
	at: number;
	tool: string;
	signature: string;
}

type Env = Readonly<Record<string, string | undefined>>;

/** Default trace path: PI_EXTRAS_TOOL_TRACE_FILE, then $XDG_STATE_HOME/pi-extras/, then ~/.local/state/pi-extras/. */
export function tracePath(env: Env = process.env, home = homedir()): string {
	if (env.PI_EXTRAS_TOOL_TRACE_FILE) return env.PI_EXTRAS_TOOL_TRACE_FILE;
	return join(env.XDG_STATE_HOME || join(home, ".local", "state"), "pi-extras", "tool-traces.jsonl");
}

const oneLine = (text: string): string => text.replace(STRIP_CONTROL, "").replace(/\s+/g, " ").trim();

function formatScalar(value: unknown): string | undefined {
	if (typeof value === "string") return oneLine(value);
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	return undefined;
}

/** Deterministic canonical string for retry hashing, omitting `intent` and bounding depth. */
function canonicalValue(value: unknown, depth: number): string {
	if (value === null) return "null";
	if (value === undefined) return "undefined";
	if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return JSON.stringify(value);
	if (depth >= MAX_CANONICAL_DEPTH) return '"<depth>"';
	if (Array.isArray(value)) return `[${value.map((item) => canonicalValue(item, depth + 1)).join(",")}]`;
	if (typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([key, item]) => !(depth === 0 && key === "intent") && item !== undefined)
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([key, item]) => `${JSON.stringify(key)}:${canonicalValue(item, depth + 1)}`);
		return `{${entries.join(",")}}`;
	}
	return JSON.stringify(String(value));
}

/** Hash full canonical arguments (without `intent`) so distinct calls to the same tool never collide. */
export function callSignature(tool: string, input: unknown): string {
	return createHash("sha256").update(`${tool}\n${canonicalValue(input, 0)}`).digest("hex").slice(0, 24);
}

/** Redact secrets BEFORE truncating, extract intent, summarize key arguments, and return canonical retry signature. */
export function summarizeArgs(
	tool: string,
	input: unknown,
	env: Env = process.env,
): { summary?: string; intent?: string; signature: string; redacted: number } {
	let redacted = 0;
	const clean = (raw: string, max: number): string => {
		const res = redactSecrets(oneLine(raw), env);
		redacted += res.count;
		return res.text.slice(0, max);
	};

	// Redact the full untruncated intent first so secrets spanning MAX_INTENT cannot bypass redaction.
	const rawIntent = extractRawIntent(input);
	const intent = rawIntent ? clean(rawIntent, MAX_INTENT) : undefined;
	const signature = callSignature(tool, input);

	if (!input || typeof input !== "object" || Array.isArray(input)) {
		return { ...(intent ? { intent } : {}), signature, redacted };
	}

	const obj = input as Record<string, unknown>;
	const previewParts: string[] = [];
	for (const key of PREVIEW_KEYS) {
		const scalar = formatScalar(obj[key]);
		if (scalar) previewParts.push(`${key}=${clean(scalar, 120)}`);
	}
	const keys = Object.keys(obj).filter((key) => key !== "intent").sort();
	const rawSummary = previewParts.length > 0 ? previewParts.join(" ") : (keys.length > 0 ? `keys=${keys.join(",")}` : "");
	const summary = rawSummary ? rawSummary.slice(0, MAX_ARG_PREVIEW_CHARS) : undefined;
	return { ...(summary ? { summary } : {}), ...(intent ? { intent } : {}), signature, redacted };
}

function extractResultText(content: unknown): string {
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (part && typeof part === "object" && (part as { type?: unknown }).type === "text") {
			const text = (part as { text?: unknown }).text;
			if (typeof text === "string") parts.push(text);
		}
	}
	return oneLine(parts.join(" "));
}

function reasonOf(error: unknown): string {
	if (error instanceof Error && "code" in error && typeof error.code === "string") return error.code;
	return error instanceof Error ? error.message : String(error);
}

function safeCwd(cwd: string | undefined): string {
	if (typeof cwd === "string" && cwd.length > 0) return cwd;
	try {
		return process.cwd();
	} catch (error) {
		return `<unknown-cwd:${reasonOf(error)}>`;
	}
}

function safeSessionId(ctx: TraceContext): string {
	try {
		const id = ctx.sessionManager?.getSessionId?.();
		return typeof id === "string" && id.length > 0 ? id : "unknown";
	} catch (error) {
		return `unknown:${reasonOf(error)}`;
	}
}

function safeNow(now: () => number): number {
	try {
		const value = now();
		return Number.isFinite(value) ? value : Date.now();
	} catch (error) {
		void error;
		return Date.now();
	}
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
	if (map.has(key)) map.delete(key);
	if (map.size >= maxEntries) {
		const oldest = map.keys().next();
		if (!oldest.done) map.delete(oldest.value);
	}
	map.set(key, value);
}

/** Append one line to a regular owner-only file without following symlinks, tightening mode before write. */
function appendPrivateRegularFile(file: string, line: string): void {
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0);
	const fd = openSync(file, flags, 0o600);
	try {
		if (!fstatSync(fd).isFile()) throw new Error("target is not a regular file");
		fchmodSync(fd, 0o600);
		writeSync(fd, line, undefined, "utf8");
	} finally {
		closeSync(fd);
	}
}

export interface TraceLog {
	readonly file: string;
	onToolCall(event: TraceToolCallEvent, ctx: TraceContext): void;
	onToolResult(event: TraceToolResultEvent, ctx: TraceContext): TraceWriteResult;
}

/** Create a session-aware append-only trace log for failing, slow, and retried tool calls. */
export function createTraceLog(file: string, options: TraceOptions = {}): TraceLog {
	const slowMs = options.slowMs ?? DEFAULT_SLOW_MS;
	const retryWindowMs = options.retryWindowMs ?? RETRY_WINDOW_MS;
	const maxPerSession = options.maxPerSession ?? MAX_TRACES_PER_SESSION;
	const now = options.now ?? (() => Date.now());
	const env = options.env ?? process.env;

	const pending = new Map<string, PendingCall>();
	const recentBySession = new Map<string, readonly RecentCall[]>();
	const writtenBySession = new Map<string, number>();

	const pruneRecent = (session: string, currentMs: number): RecentCall[] => {
		const list = recentBySession.get(session) ?? [];
		return list.filter((entry) => currentMs - entry.at <= retryWindowMs).slice(-(MAX_RECENT_PER_SESSION - 1));
	};

	return {
		file,
		onToolCall(event, _ctx) {
			if (!event.toolCallId) return;
			setBounded(pending, event.toolCallId, { startedAt: safeNow(now), toolName: event.toolName, input: event.input }, MAX_PENDING_CALLS);
		},
		onToolResult(event, ctx) {
			const currentMs = safeNow(now);
			const call = event.toolCallId ? pending.get(event.toolCallId) : undefined;
			if (event.toolCallId) pending.delete(event.toolCallId);

			const isError = event.isError === true;
			// Skip normal tool_feedback calls so reporting does not create trace noise.
			if (event.toolName === "tool_feedback" && !isError) return { status: "skipped" };

			const session = safeSessionId(ctx);
			const input = event.input ?? call?.input;
			const signature = callSignature(event.toolName, input);
			const durationMs = call ? Math.max(0, Math.round(currentMs - call.startedAt)) : undefined;

			const priorRecent = pruneRecent(session, currentMs);
			const matchingPrior = priorRecent.filter((entry) => entry.tool === event.toolName && entry.signature === signature).length;
			setBounded(recentBySession, session, [...priorRecent, { at: currentMs, tool: event.toolName, signature }], MAX_TRACKED_SESSIONS);

			const reasons: TraceReason[] = [];
			if (isError) reasons.push("error");
			if (durationMs !== undefined && durationMs >= slowMs) reasons.push("slow");
			if (matchingPrior >= 1) reasons.push("retry");
			if (reasons.length === 0) return { status: "skipped" };

			const written = writtenBySession.get(session) ?? 0;
			if (written >= maxPerSession) return { status: "limit" };

			// Only redact and format arguments once we know this call will be recorded.
			const { summary, intent, redacted: argRedacted } = summarizeArgs(event.toolName, input, env);

			let redacted = argRedacted;
			let errorText: string | undefined;
			if (isError) {
				const rawText = extractResultText(event.content);
				if (rawText) {
					const cleaned = redactSecrets(rawText, env);
					redacted += cleaned.count;
					errorText = cleaned.text.slice(0, MAX_ERROR_CHARS);
				}
			}

			const model = ctx.model?.provider && ctx.model.id ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
			const record: TraceRecord = {
				v: 1,
				time: new Date(currentMs).toISOString(),
				session,
				cwd: safeCwd(ctx.cwd),
				...(model ? { model } : {}),
				...(isChildSession(ctx.sessionManager) ? { child: true as const } : {}),
				tool: event.toolName,
				...(event.toolCallId ? { call_id: event.toolCallId } : {}),
				...(intent ? { intent } : {}),
				reasons,
				is_error: isError,
				...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
				...(matchingPrior >= 1 ? { retry_count: matchingPrior + 1 } : {}),
				...(summary ? { args_summary: summary } : {}),
				...(errorText ? { error_text: errorText } : {}),
				redacted,
			};

			try {
				appendPrivateRegularFile(file, `${JSON.stringify(record)}\n`);
			} catch (error) {
				return { status: "error", record, error: `cannot write ${file} (${reasonOf(error)})` };
			}
			setBounded(writtenBySession, session, written + 1, MAX_TRACKED_SESSIONS);
			return { status: "recorded", record };
		},
	};
}
