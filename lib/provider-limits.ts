/**
 * Subscription-limit fetching and parsing for the footer, for providers that
 * document a usage endpoint for the user's own key (OpenCode Go). Anthropic
 * and Codex limits come only from reply headers (lib/status-plus-limits.ts).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export type UsageWindowKey = "primary" | "secondary" | "rolling" | "weekly" | "monthly";

export interface UsageWindow {
	key: UsageWindowKey;
	pct: number;
	windowSeconds?: number;
	resetsAtMs?: number;
	exhausted?: boolean;
}

export interface ProviderUsage {
	provider: "opencode-go";
	windows: UsageWindow[];
}

export interface RegistryLike {
	getApiKeyForProvider(provider: string): Promise<string | undefined>;
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export const OPENCODE_GO_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";
export const USAGE_REQUEST_TIMEOUT_MS = 3000;
/** Pi's auth.json in its agent directory, as Pi resolves it: PI_CODING_AGENT_DIR="~/x" means the home folder's x. */
export const CODEX_AUTH_FILE = join(getAgentDir(), "auth.json");

const OPENCODE_GO_WINDOWS: ReadonlyArray<readonly [UsageWindowKey, number]> = [
	["rolling", 5 * 3600],
	["weekly", 7 * 86400],
	["monthly", 30 * 86400],
];

const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3600;
const SECONDS_PER_DAY = 86400;
const FALLBACK_WINDOW_LABELS: Record<UsageWindowKey, string> = {
	primary: "Primary limit", secondary: "Secondary limit",
	rolling: "Rolling limit", weekly: "Weekly limit", monthly: "Monthly limit",
};

/** Codex's primary slot can be weekly on plans with no five-hour bucket. */
export function usageWindowLabel(window: UsageWindow): string {
	const seconds = window.windowSeconds;
	if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) {
		return FALLBACK_WINDOW_LABELS[window.key];
	}
	if (seconds === 7 * SECONDS_PER_DAY) return "Weekly limit";
	if (seconds === 30 * SECONDS_PER_DAY) return "Monthly limit";
	for (const [unit, size] of [
		["day", SECONDS_PER_DAY], ["hour", SECONDS_PER_HOUR],
		["minute", SECONDS_PER_MINUTE], ["second", 1],
	] as const) {
		if (seconds % size === 0) return `${seconds / size}-${unit} limit`;
	}
	return FALLBACK_WINDOW_LABELS[window.key];
}

type AuthRecord = { type?: unknown };

/** Only the login type is used: no token from this file is sent anywhere. */
function readAuth(authFile: string, provider: string): AuthRecord {
	try {
		const auth = JSON.parse(readFileSync(authFile, "utf8")) as Record<string, AuthRecord>;
		return auth[provider] ?? {};
	} catch {
		return {};
	}
}

/**
 * Whether the openai provider is a Sign in with ChatGPT login (OAuth), which
 * uses the ChatGPT plan, rather than an API key billed per token.
 */
export function chatgptLogin(authFile = CODEX_AUTH_FILE): boolean {
	return readAuth(authFile, "openai").type === "oauth";
}

export function parseOpenCodeGoUsage(body: unknown): ProviderUsage | undefined {
	if (!body || typeof body !== "object") return undefined;
	const record = body as { usage?: Record<string, { percent?: unknown; resetsAt?: unknown; status?: unknown }> };
	const windows: UsageWindow[] = [];
	for (const [key, windowSeconds] of OPENCODE_GO_WINDOWS) {
		const window = record.usage?.[key];
		if (!window || typeof window.percent !== "number") continue;
		const resetMs = typeof window.resetsAt === "string" ? Date.parse(window.resetsAt) : Number.NaN;
		windows.push({
			key,
			pct: window.percent,
			windowSeconds,
			...(Number.isFinite(resetMs) ? { resetsAtMs: resetMs } : {}),
			exhausted: window.status === "rate-limited" || window.percent >= 100,
		});
	}
	return windows.length ? { provider: "opencode-go", windows } : undefined;
}

/** The longest wait a provider's Retry-After can impose; a wrong header must not stop polling for days. */
const MAX_RETRY_AFTER_MS = 60 * 60_000;

/** A poll the provider answered with an error status, such as 429 when its usage endpoint is rate-limited. */
export class PollRefused extends Error {
	readonly status: number;
	readonly retryAfterMs: number | undefined;
	constructor(status: number, retryAfterMs?: number) {
		super(`HTTP ${status}`);
		this.name = "PollRefused";
		this.status = status;
		this.retryAfterMs = retryAfterMs;
	}
}

/** Retry-After in milliseconds, from delta seconds or an HTTP date; undefined when absent, zero or unreadable. */
export function retryAfterMs(value: string | null | undefined, now = Date.now()): number | undefined {
	if (!value) return undefined;
	const seconds = Number(value);
	const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now;
	return Number.isFinite(ms) && ms > 0 ? Math.min(ms, MAX_RETRY_AFTER_MS) : undefined;
}

/** A refusal with the provider's Retry-After, so every Pi process of the agent directory waits it out. */
export const refused = (response: Response): PollRefused => new PollRefused(response.status, retryAfterMs(response.headers.get("retry-after")));

async function fetchJson(fetchImpl: FetchLike, url: string, headers: Record<string, string>): Promise<unknown> {
	const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(USAGE_REQUEST_TIMEOUT_MS) });
	if (!response.ok) throw refused(response);
	return response.json();
}

/** OpenCode Go rolling, weekly, and monthly windows. */
export async function pollOpenCodeGoUsage(
	registry?: RegistryLike,
	fetchImpl: FetchLike = fetch,
): Promise<ProviderUsage | undefined> {
	const apiKey = await registry?.getApiKeyForProvider("opencode-go");
	if (!apiKey) return undefined;
	return parseOpenCodeGoUsage(await fetchJson(fetchImpl, OPENCODE_GO_USAGE_URL, { authorization: `Bearer ${apiKey}` }));
}
