/**
 * Subscription-limit fetching and parsing for the footer, for providers that
 * expose usage for the user's own key (OpenCode Go and Fireworks). Anthropic
 * and Codex limits come only from reply headers (lib/status-plus-limits.ts).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { readJson } from "./bounded-response.ts";

export type UsageWindowKey = "primary" | "secondary" | "rolling" | "weekly" | "monthly";

export interface UsageWindow {
	key: UsageWindowKey;
	pct: number;
	windowSeconds?: number;
	resetsAtMs?: number;
	exhausted?: boolean;
	allowed?: boolean;
}

export interface ProviderUsage {
	provider: "opencode-go" | "fireworks";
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
	// The usage endpoint has no reason to redirect, and a request with the user's key follows none.
	const response = await fetchImpl(url, { headers, redirect: "error", signal: AbortSignal.timeout(USAGE_REQUEST_TIMEOUT_MS) });
	if (!response.ok) throw refused(response);
	return readJson(response);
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

/** Unlike a transient poll failure, this leaves no verified owner for an inherited reading. */
export class PollIdentityUnavailable extends Error {
	readonly name = "PollIdentityUnavailable";
}

const FIREWORKS_API = "https://api.fireworks.ai";
const NEXUS_ROLLING_SECONDS = 5 * SECONDS_PER_HOUR;
const MAX_USER_PAGES = 5;
const IDENTITY_TTL_MS = 60 * 60_000;

/** A key can change in a running session. Keep only its fingerprint and verified seat in memory. */
const seats = new WeakMap<RegistryLike, { fingerprint: string; path: string; until: number }>();

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function timestamp(value: unknown): number | undefined {
	if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return undefined;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? ms : undefined;
}

/** The monthly billing period can vary in length. A rolling window opens only on first use. */
export function parseFireworksUsage(body: unknown): ProviderUsage | undefined {
	if (!record(body)) return undefined;
	const windows: UsageWindow[] = [];
	const overage = body.overageStatus === "OVERAGE_STATUS_ACTIVE";
	for (const [key, value] of [["rolling", body.rollingWindow], ["monthly", body.monthly]] as const) {
		if (!record(value)) continue;
		const used = value.usedPercent;
		if (typeof used !== "number" || !Number.isFinite(used) || used < 0) continue;
		const start = timestamp(value.startTime);
		let end = timestamp(value.endTime);
		// Inconsistent dates say nothing about the measured percentage.
		if (start !== undefined && end !== undefined && end <= start) end = undefined;
		const duration = start !== undefined && end !== undefined ? (end - start) / 1000 : undefined;
		const windowSeconds = key === "rolling" ? NEXUS_ROLLING_SECONDS : duration;
		windows.push({
			key, pct: Math.min(100, used), exhausted: used >= 100 && !overage,
			...(overage && used >= 100 ? { allowed: true } : {}),
			...(windowSeconds !== undefined ? { windowSeconds } : {}),
			...(end !== undefined ? { resetsAtMs: end } : {}),
		});
	}
	return windows.length ? { provider: "fireworks", windows } : undefined;
}

/** Fireworks resource names come from the network, not from a trusted URL. */
const validId = (id: string | null): id is string => id !== null && /^[a-zA-Z0-9_@+-][a-zA-Z0-9_.@+-]*$/.test(id);
type FireworksGet = (path: string) => Promise<Response>;

/** Match the verified developer locally: keep the email out of URLs and never assume the first user owns the key. */
async function developerId(get: FireworksGet, account: string, email: string): Promise<string | undefined> {
	const prefix = `accounts/${account}/users/`;
	const query = new URLSearchParams({ pageSize: "200", readMask: "name,email" });
	for (let page = 0; page < MAX_USER_PAGES; page++) {
		const response = await get(`/v1/accounts/${encodeURIComponent(account)}/users?${query}`);
		if (!response.ok) throw refused(response);
		const body = await readJson(response);
		if (!record(body) || !Array.isArray(body.users)) return undefined;
		for (const user of body.users) {
			if (!record(user) || typeof user.email !== "string" || user.email.toLowerCase() !== email.toLowerCase()) continue;
			if (typeof user.name !== "string" || !user.name.startsWith(prefix)) continue;
			const id = user.name.slice(prefix.length);
			if (validId(id)) return id;
		}
		if (typeof body.nextPageToken !== "string" || !body.nextPageToken) return undefined;
		query.set("pageToken", body.nextPageToken);
	}
	return undefined;
}

async function fireworksSeat(get: FireworksGet): Promise<string | undefined> {
	const response = await get("/verifyApiKey");
	if (!response.ok) throw refused(response);
	const account = response.headers.get("x-fireworks-account-id");
	if (!validId(account)) return undefined;
	const email = response.headers.get("x-fireworks-developer-email");
	const id = response.headers.get("x-fireworks-user-id") || (email ? await developerId(get, account, email) : null);
	return id && validId(id) ? `/v1/accounts/${encodeURIComponent(account)}/users/${encodeURIComponent(id)}/nexusPlanUsage` : undefined;
}

/** Resolve once before applying the poll gap. A changed key invalidates both the old seat and its windows. */
export async function prepareFireworksUsage(registry: RegistryLike, fetchImpl: FetchLike = fetch) {
	const key = await registry.getApiKeyForProvider("fireworks");
	if (!key) return undefined;
	const fingerprint = createHash("sha256").update(key).digest("hex");
	return {
		fingerprint,
		read: () => {
			const signal = AbortSignal.timeout(3 * USAGE_REQUEST_TIMEOUT_MS);
			return pollFireworksUsage(registry, fingerprint, path => fetchImpl(FIREWORKS_API + path, {
				headers: { authorization: `Bearer ${key}` }, signal, redirect: "error",
			}));
		},
	};
}

async function pollFireworksUsage(registry: RegistryLike, fingerprint: string, get: FireworksGet): Promise<ProviderUsage | undefined> {
	const cached = seats.get(registry);
	if (cached?.fingerprint === fingerprint && cached.until > Date.now()) {
		const response = await get(cached.path);
		if (response.ok) return parseFireworksUsage(await readJson(response));
		if ([401, 403, 404].includes(response.status)) seats.delete(registry);
		// A seat can move. Only a freshly verified path can confirm that this key has no plan.
		if (response.status !== 404) throw refused(response);
	}
	const path = await fireworksSeat(get);
	if (!path) throw new PollIdentityUnavailable();
	const response = await get(path);
	if (response.status === 404) return { provider: "fireworks", windows: [] };
	if (!response.ok) throw refused(response);
	seats.set(registry, { fingerprint, path, until: Date.now() + IDENTITY_TTL_MS });
	return parseFireworksUsage(await readJson(response));
}
