/** Pure helpers for status-plus: money, time, quota shapes, catalog cost. */

import { aheadOfClock } from "./clock-skew.ts";
import { dateFormat, dateMs, resetTimeMs } from "./date-format.ts";
import { isZeroPricedPlan, providerFamily } from "./provider-family.ts";

/**
 * "window": a percentage against a rolling quota with a hard reset.
 * "budget": a spend balance against a limit (monthly, approximate reset).
 * "credits": a prepaid balance with no reset.
 * "rate": a per-minute throughput limit from response headers; it refills
 * within a minute and never means the agent should stop.
 */
export type LimitKind = "window" | "budget" | "credits" | "rate";

export interface LimitEntry {
	label: string;
	/** Source window key ("five_hour", "seven_day_fable", "primary") when the provider names it. */
	key?: string;
	kind?: LimitKind;
	/** Model family token when the window only governs matching model ids ("fable"). */
	modelFamily?: string;
	/** Provider says the window is blocking regardless of the percentage. */
	exhausted?: boolean;
	/** Raw proxy status, retained so cached rejection polls can be reconciled with newer evidence. */
	proxyRejected?: boolean;
	/** Provider says requests still go through (Codex reports 100% while allowed). */
	allowed?: boolean;
	usedPct?: number;
	/** Full quota duration. Do not infer Codex durations from its primary/secondary slots. */
	windowSeconds?: number;
	remainingText?: string;
	/** Budget meters: spend so far and the cap, in USD, for the usage tool's dollar figures. */
	usedUsd?: number;
	limitUsd?: number;
	/**
	 * A proxy's monthly extra-usage cap in USD. Requests stop at the cap, so Usage Guard
	 * warns on it like a window (usedUsd over limitUsd). Other balances are never capped.
	 */
	capped?: boolean;
	/**
	 * Antigravity: the window's size in API list-price USD, implied by agy-quota's
	 * calibration tasks (cost / fraction used), and how many tasks it comes from.
	 */
	calibratedLimitUsd?: number;
	calibrationSamples?: number;
	/** Prepaid credits left, in USD. */
	balanceUsd?: number;
	resetApprox?: boolean;
	resetMs?: number;
	/**
	 * The reading is Claude Code's last rate-limit event, which a proxy passes on
	 * when its usage-endpoint source is missing. It can lag or overstate the window.
	 */
	approximate?: boolean;
	/** When the provider measured this reading, if the source says; a kept reading keeps its own time. */
	sampledMs?: number;
	/**
	 * A usage-endpoint reading kept longer than limit-merge's OAUTH_READING_KEEP_MS
	 * while the endpoint did not answer. It is also `approximate`.
	 */
	stale?: boolean;
	/** A rejection that came with no percent: its `usedPct` of 100 is inferred, so it is also `approximate`. */
	noPercent?: boolean;
	/** An approximate reading's raw status and warning threshold, as the proxy passed them on, for the disagreement log. */
	proxyStatus?: string;
	surpassedThreshold?: number;
}

export interface UsageCounts {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	/** The share of cacheWrite written with one-hour retention (Anthropic only). */
	cacheWrite1h?: number;
}

export interface CostRates {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export interface CostTier extends CostRates {
	inputTokensAbove: number;
}

export interface ModelCost extends CostRates {
	tiers?: CostTier[];
}

/** For a system zone no formatter accepts: TZ="" gives Etc/Unknown, and an unknown TZ name gives none. */
const FALLBACK_TIME_ZONE = "UTC";
const SYSTEM_TIME_ZONE: string | undefined = Intl.DateTimeFormat().resolvedOptions().timeZone;

function knownTimeZone(timeZone: string): boolean {
	try {
		new Intl.DateTimeFormat(undefined, { timeZone });
		return true;
	} catch {
		return false;
	}
}

/**
 * The zone to show times in, and why the wanted one was not used. Every
 * formatter throws on an unknown zone, and the footer formats on each frame.
 */
export function resolveTimeZone(requested: string | undefined, system: string | undefined = SYSTEM_TIME_ZONE): { timeZone: string; problem?: string } {
	if (requested && knownTimeZone(requested)) return { timeZone: requested };
	const fallback = system && knownTimeZone(system) ? system : FALLBACK_TIME_ZONE;
	if (requested) return { timeZone: fallback, problem: `STATUSLINE_TZ is not a known time zone; times use ${fallback}` };
	if (fallback !== system) return { timeZone: fallback, problem: `the system time zone is not a known time zone; times use ${fallback}` };
	return { timeZone: fallback };
}

const statusZone = resolveTimeZone(process.env.STATUSLINE_TZ);
/** Keep clock and reset labels in the user's zone unless explicitly overridden. */
export const STATUS_TIME_ZONE = statusZone.timeZone;
/** Why STATUSLINE_TZ or the system zone was not used, for status-plus to log. */
export const STATUS_TIME_ZONE_PROBLEM = statusZone.problem;

/** A rounded 100% would cause a false stop in the usage report. Keep the last tenth visible. */
export function roundedUsagePct(pct: number, scale: 1 | 10 = 1): number {
	if (pct >= 99.5 && pct < 100) return Math.min(99.9, Math.round(pct * 10) / 10);
	return Math.round(pct * scale) / scale;
}

/** At least two decimals; small amounts keep two significant digits ($0.0012). */
/** Decimal places that give `value` two significant figures below a dime, cents otherwise. */
export function moneyDecimals(value: number): number {
	if (value >= 100) return 0;
	if (value >= 0.1 || value <= 0) return 2;
	return Math.min(8, Math.ceil(-Math.log10(value)) + 1);
}

/**
 * Trailing zeros are kept (0.0030, not 0.003) so a figure's width only changes
 * when its magnitude does, which keeps the grid still while a counter moves.
 */
export function formatMoney(value: number): string {
	return value.toFixed(moneyDecimals(value));
}

/** Format `value` with the digit count of `reference`, for a moving figure that must not change width. */
export function formatMoneyLike(value: number, reference: number): string {
	return value.toFixed(moneyDecimals(reference));
}

/** The footer shows the same minute on every frame; formatting it is the costly part. */
let lastClock: { minute: number; timeZone: string; text: string } | undefined;

export function hhmm(epochMs: number, timeZone = STATUS_TIME_ZONE): string {
	if (dateMs(epochMs) === undefined) return "--:--";
	const minute = Math.floor(epochMs / 60_000);
	if (lastClock?.minute === minute && lastClock.timeZone === timeZone) return lastClock.text;
	const text = dateFormat("hhmm", timeZone, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(epochMs));
	lastClock = { minute, timeZone, text };
	return text;
}

/**
 * Compact duration: seconds detail below one minute (when enabled), m/s below
 * an hour, h/m below a day, then d/h.
 */
export function formatDuration(ms: number, withSeconds: boolean): string {
	const seconds = Math.max(0, ms) / 1000;
	if (withSeconds && seconds < 10) return `${seconds.toFixed(1)}s`;

	const totalSeconds = Math.round(seconds);
	if (withSeconds && totalSeconds < 60) return `${totalSeconds}s`;

	const totalMinutes = Math.floor(totalSeconds / 60);
	if (totalMinutes < 60) {
		return withSeconds ? `${totalMinutes}m${String(totalSeconds % 60).padStart(2, "0")}s` : `${totalMinutes}m`;
	}

	const totalHours = Math.floor(totalMinutes / 60);
	if (totalHours < 24) {
		const m = totalMinutes % 60;
		return m ? `${totalHours}h${m}m` : `${totalHours}h`;
	}

	const days = Math.floor(totalHours / 24);
	const h = totalHours % 24;
	return h ? `${days}d${h}h` : `${days}d`;
}

const KIND_RANK: Record<LimitKind, number> = { window: 0, rate: 1, budget: 2, credits: 3 };
const UNIT_SECONDS: Record<string, number> = { m: 60, h: 3600, d: 86_400, w: 604_800 };
const MONTH_SECONDS = 30 * 86_400;

/** An entry with no kind and no percent is a balance, not a window. */
const kindRank = (entry: LimitEntry): number => KIND_RANK[entry.kind ?? (entry.usedPct === undefined ? "budget" : "window")];

/** A window's length, from the provider when it says, else from its label ("5h", "7d_fable", "mo"). */
function windowSpan(entry: LimitEntry): number {
	if (entry.windowSeconds) return entry.windowSeconds;
	if (entry.label === "mo") return MONTH_SECONDS;
	const match = /^(\d+)([mhdw])/.exec(entry.label);
	return match ? Number(match[1]) * UNIT_SECONDS[match[2]] : Number.POSITIVE_INFINITY;
}

/**
 * Limits in one fixed order, so a row never reshuffles: windows shortest
 * first, each window before its model-family twin (7d, then 7d-fable), then
 * rate limits, budgets and credits. Sources disagree on order: Meridian lists
 * the window it saw last first, and header parses sort by pressure.
 */
export function orderLimits(entries: readonly LimitEntry[]): LimitEntry[] {
	return [...entries].sort((a, b) =>
		kindRank(a) - kindRank(b)
		|| (windowSpan(a) === windowSpan(b) ? 0 : windowSpan(a) < windowSpan(b) ? -1 : 1)
		|| Number(Boolean(a.modelFamily)) - Number(Boolean(b.modelFamily))
		|| a.label.localeCompare(b.label));
}

/** A window that governs only one model family: `seven_day_fable`, or by label alone `7d_fable` or `7d-fable`. */
function familyWindow(entry: LimitEntry): boolean {
	return entry.modelFamily !== undefined || /^\d+[mhdw][-_]\S/.test(entry.label);
}

/**
 * The limits a row shows, in order. A model-family window at 0% as shown
 * (7d-fable while the family goes unused) is left out unless it blocks; a
 * plain window at 0% still says how much room there is.
 */
export function shownLimits(entries: readonly LimitEntry[]): LimitEntry[] {
	return orderLimits(entries).filter((entry) =>
		!familyWindow(entry) || entry.exhausted === true || entry.usedPct === undefined || Math.round(entry.usedPct) > 0);
}

/** A budget or credit balance, which only a poll reports; a kindless entry with no percent is one too. */
const isBalance = (entry: LimitEntry): boolean => kindRank(entry) >= KIND_RANK.budget;

/**
 * Header windows with the balances an earlier poll found. Response headers carry
 * windows but never money, so a budget shown once must not vanish when headers
 * update the windows between polls. A budget whose month has ended is dropped.
 */
export function withPolledBalances(windows: readonly LimitEntry[], polled: readonly LimitEntry[] | undefined, now: number): LimitEntry[] {
	const balances = (polled ?? []).filter((entry) => isBalance(entry) && !(entry.resetMs !== undefined && entry.resetMs <= now));
	return [...windows.filter((entry) => !isBalance(entry)), ...balances];
}

/** The cost fields of a registry model this module reads. */
export interface PricedModel {
	provider: string;
	cost?: Partial<ModelCost>;
}

function priced(cost: Partial<ModelCost> | undefined): boolean {
	if (!cost) return false;
	const rates = (r: Partial<CostRates>) => [r.input, r.output, r.cacheRead, r.cacheWrite].some((rate) => (rate ?? 0) > 0);
	return rates(cost) || (cost.tiers ?? []).some(rates);
}

/**
 * Providers whose every listed model costs nothing, such as local and
 * self-hosted servers. One priced model makes a provider metered, and with
 * it every provider of its family (lib/provider-family.ts).
 */
export function freeProviders(models: Iterable<PricedModel>): Set<string> {
	const listed = new Set<string>();
	const metered = new Set<string>();
	for (const model of models) {
		listed.add(model.provider);
		if (priced(model.cost) || isZeroPricedPlan(model.provider)) metered.add(providerFamily(model.provider));
	}
	return new Set([...listed].filter((provider) => !metered.has(providerFamily(provider))));
}

/** Tolerate seconds or milliseconds epochs. */
export function toEpochMs(timestamp: number): number {
	return timestamp < 1e12 ? timestamp * 1000 : timestamp;
}

/** 300 -> "5h", 10080 -> "7d", 45 -> "45m". */
export function windowLabel(minutes: number): string {
	if (minutes < 60) return `${minutes}m`;
	if (minutes < 48 * 60) return `${Math.round(minutes / 60)}h`;
	return `${Math.round(minutes / (24 * 60))}d`;
}

/** Returns the conventional quota endpoint for an Anthropic-compatible proxy. */
export function proxyQuotaUrl(baseUrl: string | undefined): string | undefined {
	if (!baseUrl) return undefined;
	try {
		const url = new URL(baseUrl);
		if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
		if (url.hostname.toLowerCase() === "api.anthropic.com") return undefined;
		return new URL("/v1/usage/quota", url.origin).toString();
	} catch {
		return undefined;
	}
}

const QUOTA_BASE_LABELS: Record<string, string> = { five_hour: "5h", seven_day: "7d", one_day: "1d", thirty_day: "30d" };

/**
 * Split a quota key into its base window and optional model family:
 * "seven_day_fable" -> { base: "seven_day", family: "fable" }. Unknown
 * bases are kept whole so nothing is misread as model-specific.
 */
export function quotaKeyParts(type: string): { base: string; family?: string } {
	for (const base of Object.keys(QUOTA_BASE_LABELS)) {
		if (type === base) return { base };
		if (type.startsWith(`${base}_`)) return { base, family: type.slice(base.length + 1) };
	}
	return { base: type };
}

const QUOTA_WINDOW_SECONDS: Record<string, number> = {
	five_hour: 5 * 3600, seven_day: 7 * 86400, one_day: 86400, thirty_day: 30 * 86400,
	"5h": 5 * 3600, "7d": 7 * 86400,
};

/** Anthropic window names have fixed durations, including model-family buckets. */
export function quotaWindowSeconds(type: string): number | undefined {
	const seconds = QUOTA_WINDOW_SECONDS[quotaKeyParts(type).base];
	return typeof seconds === "number" ? seconds : undefined;
}

export function quotaLabel(type: string): string {
	const { base, family } = quotaKeyParts(type);
	const baseLabel = QUOTA_BASE_LABELS[base] ?? base.replaceAll("_", "-");
	return family ? `${baseLabel}-${family.replaceAll("_", "-")}` : baseLabel;
}

interface ProxyQuotaBucket {
	type?: unknown;
	status?: unknown;
	utilization?: unknown;
	resetsAt?: unknown;
	observedAt?: unknown;
	surpassedThreshold?: unknown;
}

/** A Claude Code reading older than this says little about the window now. */
export const SDK_READING_MAX_AGE_MS = 15 * 60_000;

const finiteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/**
 * Which buckets came from Claude Code's rate-limit events rather than the
 * usage endpoint. A response with no `sources` is from a proxy that does not
 * say, and keeps its old meaning. With `sources` but no OAuth source, every
 * bucket is Claude Code's. With one, a bucket the OAuth fetch did not stamp is.
 */
function sdkOnly(record: { sources?: unknown }): (bucket: ProxyQuotaBucket) => boolean {
	if (!record.sources || typeof record.sources !== "object") return () => false;
	const oauth = (record.sources as { oauth?: { fetchedAt?: unknown } | null }).oauth;
	if (!oauth || typeof oauth !== "object") return () => true;
	const fetchedAt = oauth.fetchedAt;
	return (bucket) => finiteNumber(fetchedAt) && finiteNumber(bucket.observedAt) && bucket.observedAt !== fetchedAt;
}

function bucketEntry(bucket: ProxyQuotaBucket, approximate: boolean, now: number): LimitEntry | undefined {
	const rejected = bucket.status === "rejected";
	// A rejection blocks requests with or without a percent (Claude Code's event can leave it out), so it reads as full.
	const noPercent = rejected && !finiteNumber(bucket.utilization);
	const utilization = finiteNumber(bucket.utilization) ? bucket.utilization : noPercent ? 1 : undefined;
	if (typeof bucket.type !== "string" || utilization === undefined) return undefined;
	const resetMs = finiteNumber(bucket.resetsAt) ? resetTimeMs(bucket.resetsAt, now) : undefined;
	// A time ahead of this clock would keep a reading young for too long.
	const sampledMs = finiteNumber(bucket.observedAt) ? (aheadOfClock(bucket.observedAt, now) ? now : bucket.observedAt) : undefined;
	if (approximate && sampledMs !== undefined && now - sampledMs > SDK_READING_MAX_AGE_MS) {
		// An old reading's percent is stale, but a rejection still gates requests until its reset.
		if (!rejected || resetMs === undefined || resetMs <= now) return undefined;
	}
	const { family } = quotaKeyParts(bucket.type);
	// Only a known word reaches the log; the proxy's text is not trusted.
	const proxyStatus = approximate && typeof bucket.status === "string" && /^[a-z_]{1,32}$/.test(bucket.status) ? bucket.status : undefined;
	return {
		label: quotaLabel(bucket.type),
		key: bucket.type,
		...(family ? { modelFamily: family } : {}),
		usedPct: utilization <= 1 ? utilization * 100 : utilization,
		...(quotaWindowSeconds(bucket.type) !== undefined ? { windowSeconds: quotaWindowSeconds(bucket.type) } : {}),
		resetMs,
		exhausted: rejected,
		...(rejected ? { proxyRejected: true } : {}),
		...(bucket.status === "allowed" ? { allowed: true } : {}),
		// An inferred 100% still blocks, but must not size dollars, fire bands or look like a granted reset when it goes.
		...(approximate || noPercent ? { approximate: true } : {}),
		...(noPercent ? { noPercent: true } : {}),
		...(sampledMs !== undefined ? { sampledMs } : {}),
		...(proxyStatus ? { proxyStatus } : {}),
		...(approximate && finiteNumber(bucket.surpassedThreshold) ? { surpassedThreshold: bucket.surpassedThreshold } : {}),
	};
}

interface ProxyExtraUsage {
	isEnabled?: unknown;
	monthlyLimit?: unknown;
	usedCredits?: unknown;
	currency?: unknown;
}

/** Normalize fractional proxy quotas into the percentage-based footer format. */
export function parseProxyQuota(body: unknown, now = Date.now()): LimitEntry[] {
	if (!body || typeof body !== "object") return [];
	const record = body as { buckets?: unknown; extraUsage?: unknown; sources?: unknown };
	const fromSdk = sdkOnly(record);
	const entries: LimitEntry[] = [];

	for (const raw of Array.isArray(record.buckets) ? record.buckets : []) {
		if (!raw || typeof raw !== "object") continue;
		const entry = bucketEntry(raw as ProxyQuotaBucket, fromSdk(raw as ProxyQuotaBucket), now);
		if (entry) entries.push(entry);
	}

	const extra = record.extraUsage as ProxyExtraUsage | null | undefined;
	if (
		extra?.isEnabled === true &&
		typeof extra.monthlyLimit === "number" &&
		Number.isFinite(extra.monthlyLimit) &&
		extra.monthlyLimit > 0 &&
		typeof extra.usedCredits === "number" &&
		Number.isFinite(extra.usedCredits)
	) {
		const prefix = extra.currency === "USD" || extra.currency === undefined ? "$" : `${String(extra.currency)} `;
		entries.push({
			label: "",
			key: "extra_usage",
			kind: "budget",
			remainingText: `${prefix}${formatMoney(extra.monthlyLimit - extra.usedCredits)}/${prefix}${formatMoney(extra.monthlyLimit)}`,
			// Dollar fields only for USD, so a sum never mixes currencies; the cap warns only in USD.
			...(prefix === "$" ? { usedUsd: extra.usedCredits, limitUsd: extra.monthlyLimit, capped: true } : {}),
		});
	}

	return entries;
}

/** Recompute catalog pricing for transcripts persisted before rates were configured. */
export function estimateUsageCost(usage: UsageCounts, modelCost: ModelCost): number {
	const totalInput = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
	const tier = [...(modelCost.tiers ?? [])]
		.filter((candidate) => totalInput > candidate.inputTokensAbove)
		.sort((left, right) => right.inputTokensAbove - left.inputTokensAbove)[0];
	const rates = tier ?? modelCost;
	// Pi's calculateCost: an hour-long write costs twice the input rate, not the five-minute write rate.
	const longWrite = usage.cacheWrite1h ?? 0;
	const shortWrite = (usage.cacheWrite ?? 0) - longWrite;
	return (
		((usage.input ?? 0) * rates.input +
			(usage.output ?? 0) * rates.output +
			(usage.cacheRead ?? 0) * rates.cacheRead +
			shortWrite * rates.cacheWrite +
			longWrite * rates.input * 2) /
		1_000_000
	);
}
