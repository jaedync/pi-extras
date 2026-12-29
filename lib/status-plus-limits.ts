/**
 * Provider usage limits for status-plus: response-header parsers with a
 * generic fallback, and throttled pollers for providers that document a usage
 * endpoint for the user's own key. A fresh poll snapshot outranks header
 * parses so richer data is not clobbered between polls. Adding a provider
 * means adding a table entry. Pollers and parsers are keyed by provider
 * family (lib/provider-family.ts): one reading serves every member of a family.
 *
 * Anthropic and Codex limits come only from the rate-limit headers of real
 * replies (HEADER_FAMILIES): their usage endpoints are undocumented, and
 * nothing here reads another app's login.
 */
import {
	prepareFireworksUsage,
	pollOpenCodeGoUsage,
	refused,
	type FetchLike,
	type ProviderUsage,
	type RegistryLike,
} from "./provider-limits.ts";
import {
	formatMoney,
	parseProxyQuota,
	proxyQuotaUrl,
	quotaKeyParts,
	quotaLabel,
	quotaWindowSeconds,
	toEpochMs,
	windowLabel,
	type LimitEntry,
} from "./status-plus-logic.ts";
import { readJson } from "./bounded-response.ts";
import { dateMs, resetTimeMs } from "./date-format.ts";
import { providerFamily } from "./provider-family.ts";
import { noteAnthropicApiKey, planBilled } from "./plan-billing.ts";
import { ANTIGRAVITY_PROVIDER, pollAntigravityEntries } from "./antigravity-quota.ts";

export { PollRefused, retryAfterMs } from "./provider-limits.ts";

export interface PollerContext {
	model?: { provider: string; baseUrl?: string };
	modelRegistry: RegistryLike & { getProvider(id: string): { baseUrl?: string } | undefined };
}

export type LimitPoller = (ctx: PollerContext) => Promise<LimitEntry[] | undefined>;

/** Poll cadence: `normalMs` at rest, `hotMs` while a window sits near a warning threshold. */
export interface PollInterval {
	normalMs: number;
	hotMs: number;
}

export const REFRESH_INTERVAL_MS = 30_000;
/** A poll snapshot younger than this outranks header-derived entries. */
export const POLL_FRESH_MS = 15 * 60_000;
/** A forced poll (tool refresh) still waits this long after the previous one. */
export const FORCED_POLL_FLOOR_MS = 5_000;
/** Failed polls back off exponentially up to this gap. */
export const MAX_BACKOFF_MS = 10 * 60_000;
const MAX_BACKOFF_DOUBLINGS = 6;
const POLL_TIMEOUT_MS = 10_000;

/** Gap before the next poll: hot windows poll faster, consecutive failures back off. */
export function pollGapMs(interval: PollInterval, failures: number, hot: boolean): number {
	const base = hot ? interval.hotMs : interval.normalMs;
	const doublings = Math.min(MAX_BACKOFF_DOUBLINGS, Math.max(0, failures));
	return Math.min(Math.max(base, MAX_BACKOFF_MS), base * 2 ** doublings);
}
const KEY_LABELS: Record<string, string> = { primary: "5h", secondary: "7d", rolling: "5h", weekly: "7d", monthly: "mo" };

function parseNumberHeader(value: string | undefined): number | undefined {
	if (value === undefined) return undefined;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

/** Below this a numeric reset is a countdown in seconds ("60"): as epoch seconds it would be before 2001. */
const DELTA_SECONDS_MAX = 1e9;

/**
 * Tolerate a countdown in seconds, epoch seconds, epoch ms, or ISO timestamps
 * in reset headers. A time no Date can hold is no reset.
 */
function parseResetHeader(value: string | undefined, now: number): number | undefined {
	if (!value) return undefined;
	const numeric = Number(value);
	if (Number.isFinite(numeric)) {
		if (numeric < 0) return undefined;
		// An epoch's unit is a guess; a countdown's is not.
		return numeric < DELTA_SECONDS_MAX ? dateMs(now + numeric * 1000) : resetTimeMs(toEpochMs(numeric), now);
	}
	const iso = Date.parse(value);
	return Number.isFinite(iso) ? iso : undefined;
}

/** Used share of a limit/remaining pair; a remaining count outside 0..limit is not a reading. */
function pairUsedPct(limit: number, remaining: number): number | undefined {
	if (!Number.isFinite(limit) || !(limit > 0) || remaining < 0 || remaining > limit) return undefined;
	return clampPct(((limit - remaining) / limit) * 100);
}

/** A header that reads -3 or 140 means the window is unused or spent, not more. */
function clampPct(pct: number): number {
	return Math.min(100, Math.max(0, pct));
}

/** Header window names as the quota keys polls use, so warnings, budgets and dollar sizes match on both. */
const HEADER_BASE_KEYS: Record<string, string> = { "5h": "five_hour", "7d": "seven_day", "1d": "one_day", "30d": "thirty_day" };

/** "5h" -> "five_hour", "7d_fable" -> "seven_day_fable"; a name of another shape has no quota key. */
function headerQuotaKey(name: string): string | undefined {
	const match = /^(\d+[hd])(?:[-_]([a-z0-9][a-z0-9_-]*))?$/.exec(name.toLowerCase());
	const base = match ? HEADER_BASE_KEYS[match[1]] : undefined;
	if (!match || !base) return undefined;
	return match[2] ? `${base}_${match[2].replaceAll("-", "_")}` : base;
}

/** The label, key, model family and length a unified header window shares with the poll's entry. */
function headerWindow(name: string): Pick<LimitEntry, "label" | "key" | "modelFamily" | "windowSeconds"> {
	const key = headerQuotaKey(name);
	const windowSeconds = quotaWindowSeconds(key ?? name);
	const family = key ? quotaKeyParts(key).family : undefined;
	return {
		label: key ? quotaLabel(key) : name,
		...(key ? { key } : {}),
		...(family ? { modelFamily: family } : {}),
		...(windowSeconds !== undefined ? { windowSeconds } : {}),
	};
}

/** A representative claim names its window as a utilization header does ("5h") or as its quota key ("five_hour"). */
function claimedWindow(claimed: string | undefined, name: string, key: string | undefined): boolean {
	if (claimed === undefined) return false;
	if (claimed === name || (key !== undefined && claimed === key)) return true;
	return key !== undefined && headerQuotaKey(claimed) === key;
}

/** Codex slots are named by position: the key follows the window length, as on the poll path, and the slot name stands in without one. */
const CODEX_WINDOW_KEYS: Record<number, string> = { [5 * 3600]: "five_hour", [7 * 86400]: "seven_day" };
/** A reply that leaves out a slot's length still names one window: the slot's usual length, which its label already assumes. */
const CODEX_SLOT_SECONDS: Record<string, number> = { primary: 5 * 3600, secondary: 7 * 86400 };

export function codexWindowKey(slot: string, windowSeconds: number | undefined): string {
	return (windowSeconds !== undefined ? CODEX_WINDOW_KEYS[windowSeconds] : undefined) ?? slot;
}

/** Highest-pressure entries first, capped to keep the line compact. */
export function topEntries(entries: LimitEntry[], max = 3): LimitEntry[] {
	return [...entries].sort((a, b) => (b.usedPct ?? -1) - (a.usedPct ?? -1)).slice(0, max);
}

/** ChatGPT/Codex backend: x-codex-{primary,secondary}-* used-percent windows. */
export function parseCodexLimits(headers: Record<string, string>, now = Date.now()): LimitEntry[] {
	const entries: LimitEntry[] = [];
	for (const [kind, fallbackLabel] of [["primary", "5h"], ["secondary", "7d"]] as const) {
		const reported = parseNumberHeader(headers[`x-codex-${kind}-used-percent`]);
		if (reported === undefined) continue;
		const usedPct = clampPct(reported);
		const windowMinutes = parseNumberHeader(headers[`x-codex-${kind}-window-minutes`]);
		const windowSeconds = windowMinutes !== undefined && windowMinutes > 0 ? windowMinutes * 60 : undefined;
		const resetSeconds =
			parseNumberHeader(headers[`x-codex-${kind}-resets-in-seconds`]) ??
			parseNumberHeader(headers[`x-codex-${kind}-reset-after-seconds`]);
		entries.push({
			label: windowMinutes ? windowLabel(windowMinutes) : fallbackLabel,
			key: codexWindowKey(kind, windowSeconds ?? CODEX_SLOT_SECONDS[kind]),
			...(windowSeconds !== undefined ? { windowSeconds } : {}),
			usedPct,
			resetMs: resetSeconds !== undefined ? dateMs(now + resetSeconds * 1000) : undefined,
		});
	}
	return entries;
}

/** Codex slot fields as they map to the reply headers that parseCodexLimits reads. */
const CODEX_EVENT_FIELDS = [
	["used_percent", "used-percent"],
	["window_minutes", "window-minutes"],
	["reset_after_seconds", "reset-after-seconds"],
] as const;

/**
 * The Codex WebSocket transport has no HTTP reply, so no rate-limit headers: the
 * backend sends the same windows as a `codex.rate_limits` stream event instead.
 * Returns them as the headers the SSE transport would carry, or undefined for any other event.
 */
export function codexRateLimitEventHeaders(data: unknown): Record<string, string> | undefined {
	if (!isRecord(data) || data.type !== "codex.rate_limits" || !isRecord(data.rate_limits)) return undefined;
	const headers: Record<string, string> = {};
	for (const slot of ["primary", "secondary"] as const) {
		const window = data.rate_limits[slot];
		if (!isRecord(window) || typeof window.used_percent !== "number" || !Number.isFinite(window.used_percent)) continue;
		for (const [field, suffix] of CODEX_EVENT_FIELDS) {
			const value = window[field];
			if (typeof value === "number" && Number.isFinite(value)) headers[`x-codex-${slot}-${suffix}`] = String(value);
		}
	}
	return Object.keys(headers).length > 0 ? headers : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/**
 * Anthropic: subscription plans send unified utilization headers; API-key
 * orgs send limit/remaining/reset triplets. The overage bucket is dollar
 * spend and renders from the poller with amounts, so it is skipped here.
 */
export function parseAnthropicLimits(headers: Record<string, string>, now = Date.now()): LimitEntry[] {
	const unified: LimitEntry[] = [];
	const unifiedReset = parseResetHeader(headers["anthropic-ratelimit-unified-reset"], now);
	// A plan-level rejection names the window it blocks only in the representative claim.
	const claimed = headers["anthropic-ratelimit-unified-status"] === "rejected"
		? headers["anthropic-ratelimit-unified-representative-claim"]
		: undefined;
	for (const [key, value] of Object.entries(headers)) {
		const match = key.match(/^anthropic-ratelimit-unified-(.+)-utilization$/);
		if (!match || match[1] === "overage") continue;
		const raw = Number(value);
		if (!Number.isFinite(raw)) continue;
		const window = headerWindow(match[1]);
		// "rejected" blocks the window; "allowed" and "allowed_warning" say it still takes requests. A
		// window's own status wins; the plan-level one with its claim stands in when there is none.
		const status = headers[`anthropic-ratelimit-unified-${match[1]}-status`]
			?? (claimedWindow(claimed, match[1], window.key) ? "rejected" : undefined);
		unified.push({
			...window,
			usedPct: clampPct(raw <= 1 ? raw * 100 : raw),
			resetMs: parseResetHeader(headers[`anthropic-ratelimit-unified-${match[1]}-reset`], now) ?? unifiedReset,
			...(status === "rejected" ? { exhausted: true } : status === "allowed" || status === "allowed_warning" ? { exhausted: false } : {}),
		});
	}
	// Every window: header readings are the only source of these limits, and a family-specific window
	// that is not among the fullest still governs its models. The footer picks what it shows.
	if (unified.length > 0) return topEntries(unified, Infinity);

	const pairs: LimitEntry[] = [];
	for (const [key, value] of Object.entries(headers)) {
		const match = key.match(/^anthropic-ratelimit-([a-z-]+)-limit$/);
		if (!match || match[1] === "overage") continue;
		const limit = Number(value);
		const remaining = parseNumberHeader(headers[`anthropic-ratelimit-${match[1]}-remaining`]);
		const usedPct = remaining === undefined ? undefined : pairUsedPct(limit, remaining);
		if (usedPct === undefined) continue;
		pairs.push({
			label: match[1],
			kind: "rate",
			usedPct,
			resetMs: parseResetHeader(headers[`anthropic-ratelimit-${match[1]}-reset`], now),
		});
	}
	return topEntries(pairs);
}

/** Generic fallback: plain x-ratelimit-limit/remaining/reset. */
export function parseGenericLimits(headers: Record<string, string>, now = Date.now()): LimitEntry[] {
	const limit = parseNumberHeader(headers["x-ratelimit-limit"]);
	const remaining = parseNumberHeader(headers["x-ratelimit-remaining"]);
	const usedPct = limit === undefined || remaining === undefined ? undefined : pairUsedPct(limit, remaining);
	if (usedPct === undefined) return [];
	return [{
		label: "req",
		kind: "rate",
		usedPct,
		resetMs: parseResetHeader(headers["x-ratelimit-reset"], now),
	}];
}

const LIMIT_HEADER_PARSERS: Record<string, (headers: Record<string, string>, now: number) => LimitEntry[]> = {
	"openai-codex": parseCodexLimits,
	anthropic: parseAnthropicLimits,
};

export function parseLimitHeaders(provider: string, headers: Record<string, string>, now = Date.now()): LimitEntry[] {
	const parsed = LIMIT_HEADER_PARSERS[providerFamily(provider)]?.(headers, now) ?? [];
	return parsed.length > 0 ? parsed : parseGenericLimits(headers, now);
}

/** Named subscription windows keep their labels even when a billing month is not 30 days. */
export function usageEntries(usage: ProviderUsage): LimitEntry[] {
	return usage.windows.map((window) => ({
		label: KEY_LABELS[window.key] ?? window.key,
		key: window.key,
		...(window.windowSeconds !== undefined ? { windowSeconds: window.windowSeconds } : {}),
		usedPct: window.pct,
		resetMs: window.resetsAtMs,
		exhausted: window.exhausted === true,
		...(window.allowed ? { allowed: true } : {}),
	}));
}

function providerBaseUrl(ctx: PollerContext): string | undefined {
	if (ctx.model?.provider === "anthropic") return ctx.model.baseUrl;
	return typeof ctx.modelRegistry?.getProvider === "function" ? ctx.modelRegistry.getProvider("anthropic")?.baseUrl : undefined;
}

/** The local proxy route is cheap and self-caching. */
export const anthropicPollInterval = (): PollInterval => ({ normalMs: 60_000, hotMs: 20_000 });

/** Whether the anthropic family's limits come from a proxy's quota route: only when its base URL is a proxy. */
export const anthropicProxyQuota = (ctx: PollerContext): boolean => proxyQuotaUrl(providerBaseUrl(ctx)) !== undefined;

/** An Anthropic API key bills per token, so it reads no plan windows. */
const ANTHROPIC_API_KEY = /^sk-ant-api/;

/**
 * Usage of the anthropic family from the anthropic provider's proxy quota
 * route. Without a proxy there is no poll: the limits come from the headers
 * of anthropic replies.
 */
export async function pollAnthropicUsage(ctx: PollerContext, fetchImpl: FetchLike = fetch): Promise<LimitEntry[] | undefined> {
	const quotaUrl = proxyQuotaUrl(providerBaseUrl(ctx));
	if (!quotaUrl) return undefined;
	noteAnthropicApiKey(false);
	const response = await fetchImpl(quotaUrl, { redirect: "error", signal: AbortSignal.timeout(POLL_TIMEOUT_MS) });
	if (!response.ok) throw refused(response);
	const entries = parseProxyQuota(await readJson(response));
	return entries.length > 0 ? entries : undefined;
}

/**
 * Note for lib/plan-billing.ts whether Pi's anthropic credential is an API
 * key: it bills per token, so the anthropic provider then reads no plan
 * windows. A proxy is the plan. Only the credential's kind is kept; it is
 * sent nowhere.
 */
export async function noteAnthropicCredential(ctx: PollerContext): Promise<void> {
	if (proxyQuotaUrl(providerBaseUrl(ctx))) {
		noteAnthropicApiKey(false);
		return;
	}
	const piToken = await ctx.modelRegistry.getApiKeyForProvider("anthropic").catch(() => undefined);
	noteAnthropicApiKey(piToken !== undefined && ANTHROPIC_API_KEY.test(piToken));
}

/** OpenRouter has no quota headers; poll the credits endpoint instead. */
export async function pollOpenRouterCredits(ctx: PollerContext): Promise<LimitEntry[] | undefined> {
	const apiKey = await ctx.modelRegistry.getApiKeyForProvider("openrouter");
	if (!apiKey) return undefined;
	const response = await fetch("https://openrouter.ai/api/v1/credits", {
		headers: { authorization: `Bearer ${apiKey}` },
		redirect: "error",
		signal: AbortSignal.timeout(POLL_TIMEOUT_MS),
	});
	if (!response.ok) throw refused(response);
	const body = (await readJson(response)) as { data?: { total_credits?: unknown; total_usage?: unknown } };
	const total = body.data?.total_credits;
	const used = body.data?.total_usage;
	if (typeof total !== "number" || typeof used !== "number") return undefined;
	return [{ label: "", kind: "credits", remainingText: `$${formatMoney(total - used)} credits`, balanceUsd: total - used }];
}

async function pollOpenCodeGoEntries(ctx: PollerContext): Promise<LimitEntry[] | undefined> {
	const usage = await pollOpenCodeGoUsage(ctx.modelRegistry);
	return usage ? usageEntries(usage) : undefined;
}

interface PreparedPoll {
	fingerprint: string;
	poll: () => Promise<LimitEntry[] | undefined>;
}

async function prepareFireworks(ctx: PollerContext): Promise<PreparedPoll | undefined> {
	// A custom endpoint can reuse the built-in id with a key that is not for Fireworks.
	const selected = ctx.model?.provider === "fireworks" ? ctx.model.baseUrl : undefined;
	const configured = ctx.modelRegistry.getProvider?.("fireworks")?.baseUrl;
	if ([selected, configured].some(url => url && !/^https:\/\/api\.fireworks\.ai(?:\/|$)/i.test(url))) return undefined;
	const access = await prepareFireworksUsage(ctx.modelRegistry);
	if (!access) return undefined;
	return {
		fingerprint: access.fingerprint,
		poll: async () => {
			const usage = await access.read();
			return usage ? usageEntries(usage) : undefined;
		},
	};
}

export interface LimitPollerEntry {
	interval: (ctx: PollerContext) => PollInterval;
	poll: LimitPoller;
	/** Compare credentials before using an old reading, even when a poll is not due. */
	prepare?: (ctx: PollerContext) => Promise<PreparedPoll | undefined>;
	/** An empty array confirms there is no plan. Check for enrollment less often. */
	noPlanMs?: number;
	/** Absent: the family always polls. False: this session's family reads reply headers instead. */
	applies?: (ctx: PollerContext) => boolean;
}

/** Throttled non-header limit sources, one per provider family. */
export const LIMIT_POLLERS: Record<string, LimitPollerEntry> = {
	anthropic: { interval: anthropicPollInterval, poll: pollAnthropicUsage, applies: anthropicProxyQuota },
	"opencode-go": { interval: () => ({ normalMs: 60_000, hotMs: REFRESH_INTERVAL_MS }), poll: pollOpenCodeGoEntries },
	fireworks: {
		interval: () => ({ normalMs: 60_000, hotMs: REFRESH_INTERVAL_MS }), noPlanMs: 60 * 60_000,
		prepare: prepareFireworks, poll: async ctx => (await prepareFireworks(ctx))?.poll(),
	},
	openrouter: { interval: () => ({ normalMs: 10 * 60_000, hotMs: 5 * 60_000 }), poll: pollOpenRouterCredits },
	// A local file that a 5-minute timer writes (lib/antigravity-quota.ts): reading it each minute costs nothing.
	[ANTIGRAVITY_PROVIDER]: { interval: () => ({ normalMs: 60_000, hotMs: 60_000 }), poll: () => pollAntigravityEntries() },
};

/**
 * Families whose plan limits come only from the rate-limit headers of real
 * replies. Their usage endpoints are undocumented, so they are never polled.
 * Each Pi process shares its last header reading with the others (status-plus),
 * so a member that sees no headers itself (claude-code runs the Claude Code
 * CLI; Sign in with ChatGPT sends none, openai/codex#54219) still shows the
 * plan's last reading, with its age.
 */
export const HEADER_FAMILIES: ReadonlySet<string> = new Set(["anthropic", "openai-codex"]);

/** True when this session reads the family's limits from reply headers alone, with no poll. */
export function headerOnly(family: string, ctx: PollerContext): boolean {
	if (!HEADER_FAMILIES.has(family)) return false;
	const poller = LIMIT_POLLERS[family];
	return !poller || poller.applies?.(ctx) === false;
}

/**
 * The family whose limit reading a session's use of `provider` asks for (a
 * poll, or the shared header reading), or none. A member that bills per token
 * (an openai or anthropic API key) asks for no plan reading
 * (lib/plan-billing.ts). Callers pass a member, not a family id
 * (lib/plan-billing.ts planMember).
 */
export function limitFamily(provider: string): string | undefined {
	const family = providerFamily(provider);
	if (!Object.hasOwn(LIMIT_POLLERS, family) && !HEADER_FAMILIES.has(family)) return undefined;
	return planBilled(provider) ? family : undefined;
}
