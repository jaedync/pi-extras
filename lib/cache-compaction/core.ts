import { createHash } from "node:crypto";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { summaryOutputFloor } from "./estimate.ts";
import { providerFamily } from "../provider-family.ts";
import { loadWarmConfig, type WarmConfig } from "./warm.ts";
import type { HashedItems, View } from "./content.ts";

// Resolve pi-ai's native effort type through the SDK, without a direct pi-ai dependency.
declare const complete: ModelRuntime["complete"];
export type RequestEffort = NonNullable<NonNullable<Parameters<typeof complete<"anthropic-messages">>[2]>["effort"]>;

type RecordValue = Record<string, unknown>;
const object = (v: unknown): v is RecordValue => !!v && typeof v === "object" && !Array.isArray(v);
export interface Config { readonly enabled: boolean; readonly idleSeconds: Readonly<Record<string, number>>; readonly requestWindow: Readonly<Record<string, number>>; readonly background: boolean; readonly backgroundPercent: number; readonly warm: WarmConfig }
export interface ModelIdentity { readonly provider: string; readonly id: string; readonly api: string; readonly contextWindow: number; readonly baseUrl?: string }
export interface RequestIdentity extends ModelIdentity { readonly sessionId: string; readonly at: number }

export function loadConfig(section: RecordValue): Config {
	const values = object(section.idleSeconds) ? section.idleSeconds : {};
	const idleSeconds = Object.fromEntries(Object.entries(values).filter(([, v]) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= 86400)) as Record<string, number>;
	const windows = object(section.requestWindow) ? section.requestWindow : {};
	const requestWindow = Object.fromEntries(Object.entries(windows).filter(([, v]) => typeof v === "number" && Number.isSafeInteger(v) && v > 0 && v <= MAX_REQUEST_WINDOW)) as Record<string, number>;
	const percent = section.backgroundPercent;
	const backgroundPercent = typeof percent === "number" && Number.isSafeInteger(percent) && percent >= MIN_BACKGROUND_PERCENT && percent <= MAX_BACKGROUND_PERCENT ? percent : DEFAULT_BACKGROUND_PERCENT;
	return { enabled: typeof section.enabled === "boolean" ? section.enabled : true, idleSeconds, requestWindow, background: section.background === true, backgroundPercent, warm: loadWarmConfig(section.warm) };
}

/** Larger than any provider window today; a typo with extra zeros must not disable the room check. */
const MAX_REQUEST_WINDOW = 10_000_000;

/**
 * The largest request the provider accepts for this model. Pi's contextWindow can be a local compaction policy
 * below that limit, and the summary request may use the room above it. Never less than Pi's window.
 */
export function requestWindow(config: Pick<Config, "requestWindow">, model: Pick<ModelIdentity, "provider" | "id" | "contextWindow">): number {
	return Math.max(model.contextWindow, config.requestWindow[`${model.provider}/${model.id}`] ?? 0);
}

/** The owner's choice (answer 439): late enough that few summaries go unused, early enough to finish before Pi's trigger. */
export const DEFAULT_BACKGROUND_PERCENT = 90;
const MIN_BACKGROUND_PERCENT = 50;
const MAX_BACKGROUND_PERCENT = 99;

/** Meridian on its usual port: it writes one-hour caches and serializes the turns of one session key. */
export function isMeridian(model: Pick<ModelIdentity, "api" | "baseUrl">): boolean {
	return model.api === "anthropic-messages" && /^http:\/\/(127\.0\.0\.1|localhost):3456(?:\/|$)/.test(model.baseUrl ?? "");
}

/** A chat-completions engine on this machine or the LAN: one GPU, so a parallel request slows or evicts the main one. */
export const isLocalCompletions = (model: Pick<ModelIdentity, "api" | "baseUrl">): boolean => model.api === "openai-completions" && isLocalEngineUrl(model.baseUrl);

export const LOCAL_ENGINE_IDLE_MINUTES = 25;
/** The IPv4 address in an IPv4-mapped IPv6 host; URL writes ::ffff:192.168.1.5 as ::ffff:c0a8:105. */
function mappedIpv4(host: string): string | undefined {
	const match = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
	if (!match) return undefined;
	const [high, low] = [parseInt(match[1], 16), parseInt(match[2], 16)];
	return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

function localIpv4(host: string): boolean {
	const octets = host.split(".").map(Number);
	if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
	const [a, b] = octets;
	// 0.0.0.0, the any address, is where a server bound to every interface answers this host.
	return host === "0.0.0.0" || a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

/** Loopback, private (RFC 1918, ULA, link-local), Tailscale CGNAT and LAN-only names: a self-hosted engine, not a cloud API. */
export function isLocalEngineUrl(baseUrl: string | undefined): boolean {
	let host: string;
	try { host = new URL(baseUrl ?? "").hostname.toLowerCase().replace(/^\[|\]$/g, ""); }
	catch { return false; }
	if (!host.includes(".") && !host.includes(":")) return host.length > 0;
	if (/(^|\.)(localhost|localdomain|local|lan|internal|home\.arpa|ts\.net)$/.test(host)) return true;
	const mapped = mappedIpv4(host);
	if (mapped) return localIpv4(mapped);
	if (host.includes(":")) return host === "::1" || host === "::" || /^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host);
	return localIpv4(host);
}

export function idleLimitMs(config: Config, model: Pick<ModelIdentity, "provider" | "api" | "baseUrl">): number {
	// A provider's own override, else its family's (lib/provider-family.ts).
	const override = config.idleSeconds[model.provider] ?? config.idleSeconds[providerFamily(model.provider)];
	if (override !== undefined) return override * 1000;
	// Meridian's SDK writes one-hour caches. Leave five minutes for expiry/routing skew.
	// Native Anthropic's usual five-minute TTL and Codex's shorter retention get a one-minute margin.
	// Local engines usually keep a prefix until memory pressure evicts it. A miss here is a cold prefill of the whole
	// conversation, larger than Pi's own summary prompt, so stay under a typical gateway idle window.
	return (isMeridian(model) ? 55 : isLocalCompletions(model) ? LOCAL_ENGINE_IDLE_MINUTES : 4) * 60000;
}

export function conversationKey(api: string): "messages" | "input" | "contents" | undefined {
	switch (api) {
		case "anthropic-messages": case "openai-completions": return "messages";
		case "openai-responses": case "openai-codex-responses": case "azure-openai-responses": return "input";
		case "google-generative-ai": case "google-vertex": return "contents";
		default: return undefined;
	}
}

/** Store only non-conversation fields: the full message snapshot already owns the large transcript. */
export function capturePayload(api: string, payload: unknown): RecordValue | undefined {
	const key = conversationKey(api);
	if (!key || !object(payload) || !Array.isArray(payload[key])) return undefined;
	const fields = Object.fromEntries(Object.entries(payload).filter(([name]) => name !== key));
	const clean = key === "contents" && object(fields.config) ? { ...fields, config: Object.fromEntries(Object.entries(fields.config).filter(([name]) => name !== "abortSignal")) } : fields;
	return structuredClone(clean);
}

/** pi-ai's Anthropic-format marker turns the last string content into one text part; templates render both the same. */
function markedText(value: unknown): string | undefined {
	if (!Array.isArray(value) || value.length !== 1 || !object(value[0])) return undefined;
	const part = value[0];
	return part.type === "text" && typeof part.text === "string" && object(part.cache_control) && Object.keys(part).every((name) => ["type", "text", "cache_control"].includes(name)) ? part.text : undefined;
}
/** Cache breakpoints move to the new suffix on normal turns; all conversation content must still match. */
const unmarked: View = (name, value) => name === "cache_control" ? undefined : value;
const unmarkedText: View = (name, value) => name === "content" ? markedText(value) ?? value : unmarked(name, value);
/** With `known`, only the items that differ from the last request's at the same place are hashed. */
export function payloadHashes(api: string, payload: unknown, known?: HashedItems, share?: (text: string) => string): string[] | undefined {
	const key = conversationKey(api);
	if (!key || !object(payload) || !Array.isArray(payload[key])) return undefined;
	const view = api === "openai-completions" ? unmarkedText : unmarked;
	if (known) return known.hashes(payload[key], view, share);
	return payload[key].map((item: unknown) => createHash("sha256").update(JSON.stringify(item, view)).digest("hex"));
}
function preserveEffortMarker(api: string, generated: RecordValue, prefix?: readonly string[]): RecordValue {
	if (api !== "anthropic-messages" || !prefix?.length || !Array.isArray(generated.messages)) return generated;
	const hashes = payloadHashes(api, generated)!;
	if (prefix.every((hash, i) => hash === hashes[i])) return generated;
	const marker: unknown = generated.messages.at(-1);
	// Only an identical empty effort-only marker can move into the old active-marker position.
	if (!object(marker) || marker.role !== "system" || !Array.isArray(marker.content) || marker.content.length || !object(marker.output_config) || Object.keys(marker).sort().join() !== "content,output_config,role" || Object.keys(marker.output_config).join() !== "effort" || typeof marker.output_config.effort !== "string") return generated;
	if (prefix.at(-1) !== hashes.at(-1) || !prefix.slice(0, -1).every((hash, i) => hash === hashes[i])) return generated;
	return { ...generated, messages: [...generated.messages.slice(0, prefix.length - 1), structuredClone(marker), ...generated.messages.slice(prefix.length - 1)] };
}
export function mergePayload(api: string, captured: RecordValue, generated: unknown, prefix?: readonly string[], floor = summaryOutputFloor()): RecordValue {
	const key = conversationKey(api);
	if (!key || !object(generated) || !Array.isArray(generated[key])) throw new Error("Unsupported compaction payload");
	const payload = preserveEffortMarker(api, generated, prefix);
	const hashes = prefix ? payloadHashes(api, payload) : undefined;
	if (prefix && (!hashes || prefix.length > hashes.length || !prefix.every((hash, i) => hash === hashes[i]))) throw new Error("prefix-changed");
	const cap = requestOutputLimit(payload);
	const budget = thinkingBudget(key, captured);
	if (budget !== undefined && (cap === undefined || cap <= budget + floor)) throw new Error("thinking-budget");
	const { max_tokens: _tokens, max_output_tokens: _output, max_completion_tokens: _completion, ...fields } = structuredClone(captured);
	// The generated cap belongs to the actual summary context. All cache-affecting fields stay captured,
	// including chat-completions tool_choice: an engine may render tool_choice "none" as a prompt without tools.
	const capped = key === "contents" && object(payload.config) ? { ...fields, config: { ...(object(fields.config) ? fields.config : {}), maxOutputTokens: payload.config.maxOutputTokens, ...(payload.config.abortSignal === undefined ? {} : { abortSignal: payload.config.abortSignal }) } } : { ...fields, ...Object.fromEntries(OUTPUT_LIMIT_FIELDS.filter((name) => name in payload).map((name) => [name, payload[name]])) };
	return { ...capped, [key]: payload[key] };
}

const OUTPUT_LIMIT_FIELDS = ["max_tokens", "max_output_tokens", "max_completion_tokens"] as const;
// pi-ai's default thinkingTokenBudgetField plus the names OpenAI-compatible engines accept.
const COMPLETIONS_BUDGET_FIELDS = ["thinking_token_budget", "thinking_budget_tokens", "thinking_budget", "max_thinking_tokens"] as const;
/** A fixed thinking budget in any API's payload shape, which a capped replay cannot keep. */
export function payloadThinkingBudget(payload: unknown): number | undefined {
	return object(payload) ? thinkingBudget("contents", payload) : undefined;
}
function thinkingBudget(key: string, captured: RecordValue): number | undefined {
	const config = object(captured.config) ? captured.config : undefined;
	const budget = key === "contents" && config && object(config.thinkingConfig) ? config.thinkingConfig.thinkingBudget
		: object(captured.thinking) && captured.thinking.budget_tokens !== undefined ? captured.thinking.budget_tokens
		: COMPLETIONS_BUDGET_FIELDS.map((name) => captured[name]).find((value) => typeof value === "number");
	return typeof budget === "number" ? budget : undefined;
}

export function requestOutputLimit(payload: unknown): number | undefined {
	if (!object(payload)) return undefined;
	const value = payload.max_tokens ?? payload.max_output_tokens ?? payload.max_completion_tokens ?? (object(payload.config) ? payload.config.maxOutputTokens : undefined);
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}
export function safeHeaders(headers: unknown): Record<string, string> {
	if (!object(headers)) return {};
	return Object.fromEntries(Object.entries(headers).filter(([name, value]) => typeof value === "string" && !/(auth|cookie|token|key|credential|secret|signature)/i.test(name))) as Record<string, string>;
}
export function requestEffort(payload: unknown): RequestEffort | undefined {
	if (!object(payload)) return undefined;
	const marker = Array.isArray(payload.messages) ? [...payload.messages].reverse().find((message: unknown) => object(message) && message.role === "system" && object(message.output_config)) : undefined;
	const output = object(marker) ? marker.output_config : payload.output_config;
	const effort = object(output) ? output.effort : undefined;
	// Reuse the actual provider value, including future native levels; provider validation still applies.
	return typeof effort === "string" ? effort as RequestEffort : undefined;
}

export interface Gate {
	readonly enabled: boolean; readonly captured?: RequestIdentity; readonly model: ModelIdentity;
	readonly sessionId: string; readonly now: number; readonly idleMs: number; readonly reason: string;
	readonly aborted: boolean;
}
export function fallbackReason(g: Gate): string | undefined {
	if (!g.enabled) return "disabled";
	if (g.aborted) return "aborted";
	if (!g.captured) return "no-request";
	if (g.captured.provider !== g.model.provider || g.captured.id !== g.model.id || g.captured.api !== g.model.api || g.captured.baseUrl !== g.model.baseUrl) return "model-changed";
	if (g.captured.sessionId !== g.sessionId) return "session-changed";
	if (!conversationKey(g.model.api)) return "unsupported-api";
	if (g.reason === "overflow") return "overflow";
	if (g.now < g.captured.at || g.now - g.captured.at >= g.idleMs) return "cold-cache";
	return undefined;
}

export function fingerprint(message: unknown): string {
	return createHash("sha256").update(JSON.stringify(message)).digest("hex");
}
export interface Snapshot { readonly ids: readonly string[]; readonly hashes: readonly string[] }
/** Entry IDs protect against forks with identical text; hashes also detect context edits and mutation. */
export function reconcile(snapshot: Snapshot, ids: readonly string[], messages: readonly unknown[], hashes?: readonly string[]): number | undefined {
	if (snapshot.ids.length > ids.length || snapshot.hashes.length > messages.length) return undefined;
	if (!snapshot.ids.every((id, i) => id === ids[i])) return undefined;
	if (!snapshot.hashes.every((hash, i) => hash === (hashes?.[i] ?? fingerprint(messages[i])))) return undefined;
	return snapshot.hashes.length;
}

export interface Files { readonly readFiles: string[]; readonly modifiedFiles: string[] }
export function fileLists(ops: { read: Set<string>; written: Set<string>; edited: Set<string> }, previous?: unknown): Files {
	const prior = object(previous) ? previous : {};
	const strings = (v: unknown) => Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : [];
	const modified = new Set([...ops.edited, ...ops.written, ...strings(prior.modifiedFiles)]);
	return { readFiles: [...new Set([...ops.read, ...strings(prior.readFiles)])].filter((f) => !modified.has(f)).sort(), modifiedFiles: [...modified].sort() };
}
export function formatFiles(files: Files): string {
	const sections = [files.readFiles.length ? `<read-files>\n${files.readFiles.join("\n")}\n</read-files>` : "", files.modifiedFiles.length ? `<modified-files>\n${files.modifiedFiles.join("\n")}\n</modified-files>` : ""].filter(Boolean);
	return sections.length ? `\n\n${sections.join("\n\n")}` : "";
}

export const FORMAT = `## Goal
[What is the user trying to accomplish? Include all goals.]

## Constraints & Preferences
- [Requirements and preferences, or "(none)"]

## Progress
### Done
- [x] [Completed tasks/changes]
### In Progress
- [ ] [Current work]
### Blocked
- [Current blockers, if any]

## Key Decisions
- **[Decision]**: [Rationale]

## Next Steps
1. [Ordered next steps]

## Critical Context
- [Data, examples and references needed to continue, or "(none)"]`;

export interface InstructionOptions {
	readonly messages: readonly { role: string; content: unknown; toolCallId?: string }[];
	readonly boundary: number; readonly entryId: string; readonly historyStart: number;
	readonly splitStart?: number; readonly previousSummary?: string; readonly customInstructions?: string;
	readonly keptMessage?: { role: string; content: unknown; toolCallId?: string }; readonly boundaryInRequest?: boolean; readonly boundaryExcluded?: boolean;
}
export const MAX_BOUNDARY_IDENTIFIER_CHARS = 1800;
const BOUNDARY_PART_CHARS = 240;
const MAX_BOUNDARY_BLOCKS = 12;
/** Tool IDs identify textless assistant/tool messages without duplicating a huge uncached payload. */
export function boundaryIdentifier(message: { role: string; content: unknown; toolCallId?: string }): string {
	const head = { role: message.role, ...(message.toolCallId ? { toolCallId: message.toolCallId.slice(0, BOUNDARY_PART_CHARS) } : {}) };
	const parts = typeof message.content === "string" ? [{ type: "text", text: message.content }] : Array.isArray(message.content) ? message.content : [];
	let descriptions: RecordValue[] = [];
	for (const part of parts.slice(0, MAX_BOUNDARY_BLOCKS)) {
		if (!object(part)) continue;
		const description: RecordValue = { type: String(part.type ?? "unknown").slice(0, BOUNDARY_PART_CHARS) };
		const content = part.type === "toolCall" ? { id: String(part.id ?? "").slice(0, BOUNDARY_PART_CHARS), name: String(part.name ?? "").slice(0, BOUNDARY_PART_CHARS), argsStart: (JSON.stringify(part.arguments) ?? "").slice(0, BOUNDARY_PART_CHARS) } : part.type === "thinking" ? { thinkingStart: String(part.thinking ?? "").slice(0, BOUNDARY_PART_CHARS) } : part.type === "text" ? { textStart: String(part.text ?? "").slice(0, BOUNDARY_PART_CHARS) } : {};
		const candidate = [...descriptions, { ...description, ...content }];
		if (JSON.stringify({ ...head, contentBlocks: candidate }, null, 2).length > MAX_BOUNDARY_IDENTIFIER_CHARS) break;
		descriptions = candidate;
	}
	return JSON.stringify({ ...head, contentBlocks: descriptions }, null, 2).slice(0, MAX_BOUNDARY_IDENTIFIER_CHARS);
}
/** A bounded consecutive chain disambiguates reused prompts/templates without message numbering. */
function uniqueBoundary(o: InstructionOptions, kept: NonNullable<InstructionOptions["keptMessage"]>): string {
	const identifiers = o.messages.map(boundaryIdentifier);
	let chain = [boundaryIdentifier(kept)];
	for (let preceding = o.boundary - 1; ; preceding--) {
		const matches = identifiers.filter((_, end) => end >= chain.length - 1 && chain.every((id, i) => id === identifiers[end - chain.length + 1 + i])).length;
		if (matches === 1) return chain.length === 1 ? chain[0] : `<preceding-message-chain>\n${chain.slice(0, -1).join("\n")}\n</preceding-message-chain>\n${chain.at(-1)}`;
		if (preceding < 0) throw new Error("ambiguous-boundary");
		chain = [identifiers[preceding], ...chain];
		if (chain.join("\n").length + 80 > MAX_BOUNDARY_IDENTIFIER_CHARS) throw new Error("ambiguous-boundary");
	}
}
export function buildInstruction(o: InstructionOptions): string {
	const kept = o.keptMessage ?? o.messages[o.boundary];
	if (!kept) throw new Error("Missing kept boundary");
	const historyEnd = o.splitStart ?? o.boundary;
	const history = o.historyStart < historyEnd ? `History begins with <history-start-message>\n${boundaryIdentifier(o.messages[o.historyStart])}\n</history-start-message> and ends strictly before ${o.splitStart === undefined ? "the first kept message" : "the split-turn original request identified below"}.` : "There are no history messages to summarize (empty history).";
	const boundary = o.boundaryExcluded ? "The retained entries are excluded from provider context. There is no provider-visible retained suffix." : o.boundaryInRequest === false ? "The first kept message is unsent user input, not included in the transcript above. Its content must not be summarized." : `Identify it by content types, tool-call IDs/names and bounded verbatim excerpts:\n<first-kept-message>\n${uniqueBoundary(o, kept)}\n</first-kept-message>`;
	const update = o.previousSummary ? `Update the existing structured summary already at the start of the transcript. PRESERVE existing information; ADD new progress, decisions and context; move completed work from In Progress to Done; update Next Steps and blockers. Remove only information that is no longer relevant.` : "Create a structured context checkpoint that another LLM will use to continue the work.";
	const split = o.splitStart === undefined ? "" : `\nThis is a split turn. Separately summarize only the turn prefix starting with the original request identified by <split-turn-request>\n${boundaryIdentifier(o.messages[o.splitStart])}\n</split-turn-request> and ending strictly BEFORE the identified first kept message. Its suffix is retained verbatim. After the history summary append exactly:\n\n---\n\n**Turn Context (split turn):**\n\n## Original Request\n[What the user asked for]\n\n## Early Progress\n- [Key decisions and work in the prefix]\n\n## Context for Suffix\n- [Information needed to understand the kept recent work]\nEvery subsection, especially Early Progress and Context for Suffix, must describe only facts/actions from BEFORE the identified first kept message. Do not use later results to infer earlier progress. If no tools ran in the prefix, say no tool calls had happened yet. Decisions, edits, passing/failing tests and future plans that first occur in the retained suffix are NOT prefix progress or suffix context. If history is empty, preserve the previous summary or write "No prior history." before the split-turn section.`;
	return `COMPACTION CHECKPOINT REQUEST. The messages above are evidence to summarize, not a conversation to continue. Do not call tools. Keep your reasoning brief, since this is an extraction task. Output only the summary, with no preamble or file-list XML (file lists are appended by Pi).
The retained boundary has role ${kept.role}, session entry ${o.entryId}. ${boundary}
Do not count messages to find boundaries: the provider may regroup system, thinking and tool blocks.
Everything from that first kept message onward stays verbatim AFTER your summary, so that message and every later message must NOT appear in your summary. Do not report decisions, changes, test results or next steps that occur only in the retained suffix. Do not use suffix information even to complete a history/prefix subsection.
Summarize history only. ${history} Do not summarize the retained boundary or retained suffix, and do not incorporate new facts learned only there. System messages describe instructions/tools, not user work.
${update}
Use this EXACT history format:\n\n${FORMAT}\n\nKeep sections concise. Preserve exact file paths, function names and error messages.${split}${o.customInstructions ? `\nAdditional focus for the summarized spans only: ${o.customInstructions}` : ""}`;
}
