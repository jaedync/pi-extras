/**
 * Pure logic for usage-guard: which limit windows govern the active model,
 * when a threshold crossing deserves one warning, and the report the
 * `usage` tool returns. No I/O; the extension wires this to Pi.
 */
import type { LimitSnapshot } from "./limit-store.ts";
import { formatDuration, formatMoney, formatMoneyLike, quotaKeyParts, quotaLabel, roundedUsagePct, type LimitEntry, type LimitKind } from "./status-plus-logic.ts";
import { localTime } from "./usage-time.ts";
import { HEADER_FAMILIES, LIMIT_POLLERS } from "./status-plus-limits.ts";
import { familyMembers, isZeroPricedPlan, providerFamily } from "./provider-family.ts";
import { limitKey, planBilled, storeKey } from "./plan-billing.ts";
import { usagePace, type UsagePace } from "./usage-pace.ts";
import { usageDecision, type UsageAction, type UsageWall } from "./usage-decision.ts";
import { dollarsSummary, entryDollars, type DollarInputs, type DollarsSummary, type EntryDollars } from "./usage-dollars/core.ts";
import { ANTIGRAVITY_PROVIDER } from "./antigravity-quota.ts";
import { GOOGLE_AI_ULTRA_PROVIDER, type GoogleAiUltraUsageSummary } from "./google-ai-ultra.ts";
import type { EarlyReset, WindowSummary } from "./usage-history.ts";
export { localTime } from "./usage-time.ts";

export interface GuardConfig {
	/** Band and provider-block warnings. Off by default; a session budget always warns. */
	enabled: boolean;
	/** Ascending percentages; the last one is the wrap-up warning. */
	bands: number[];
	/** Added to the reset time when suggesting how long to sleep before resuming. */
	resumeMarginSeconds: number;
	/** A window this close below its next threshold makes its provider poll faster. */
	proximityPct: number;
	/** A reset at most this far away is worth sleeping through instead of stopping. */
	maxWaitSeconds: number;
}

export const DEFAULT_GUARD_CONFIG: GuardConfig = {
	enabled: false,
	bands: [90, 95],
	// Enough to absorb reset drift between polls without idling long after the window reopens.
	resumeMarginSeconds: 3 * 60,
	proximityPct: 10,
	// Covers any five-hour window, and a weekly window in its last five hours; any window counts by time to reset.
	maxWaitSeconds: 5 * 3600,
};

/**
 * Who recorded a session budget: the agent through the usage tool, or the user
 * through `/usage budget`. An agent once called a budget it set itself "your
 * 35% budget", so every report and warning names the one who set it.
 */
export type BudgetSetter = "agent" | "user";

/** One warning point for one window in this session. */
export interface SessionBudget {
	window: string;
	pct: number;
	/** Absent in entries that older versions wrote. */
	setBy?: BudgetSetter;
}

/** "the agent", "the user", or for an older entry that did not record it, "an earlier session (setter unknown)". */
export function budgetSetter(budget: Pick<SessionBudget, "setBy"> | undefined): string {
	return budget?.setBy === "user" ? "the user" : budget?.setBy === "agent" ? "the agent" : "an earlier session (setter unknown)";
}

export interface ActiveModel {
	provider?: string;
	id?: string;
	/** Zero token cost in the model catalog, as for a local model. */
	unmetered?: boolean;
}

const PRICE_KEYS = ["input", "output", "cacheRead", "cacheWrite"] as const;

/** True when the catalog prices every token kind it lists at zero: a local or free model. */
export function isUnmetered(cost: Partial<Record<(typeof PRICE_KEYS)[number], number>> | undefined): boolean {
	const prices = PRICE_KEYS.map((key) => cost?.[key]).filter((price) => price !== undefined);
	return prices.length > 0 && prices.every((price) => price === 0);
}

type Priced = { provider: string; cost?: Parameters<typeof isUnmetered>[0] };

/** Providers with a model the catalog prices; one with no price listed counts as priced, as in isUnmetered. */
export function pricedProviders(models: Iterable<Priced>): Set<string> {
	const priced = new Set<string>();
	for (const model of models) if (!isUnmetered(model.cost)) priced.add(model.provider);
	return priced;
}

/**
 * Zero token cost, and no other provider of its family priced: a zero-cost
 * claude-code listing still bills the Anthropic plan, while a free model next
 * to priced ones of its own provider (OpenRouter `:free`) stays free.
 */
export const unmeteredModel = (model: Priced, priced: ReadonlySet<string>): boolean =>
	isUnmetered(model.cost) && !isZeroPricedPlan(model.provider) && !familyMembers(providerFamily(model.provider)).some((member) => member !== model.provider && priced.has(member));

export type WarningReason = "band" | "budget" | "exhausted";

export interface Warning {
	key: string;
	provider: string;
	entry: LimitEntry;
	threshold: number;
	reason: WarningReason;
	/** Wrap-up warning: highest band, a session budget, or a blocked window. */
	final: boolean;
	/** For a budget warning: who set the budget. */
	budgetSetBy?: BudgetSetter;
}

function finiteNumbers(value: unknown): number[] {
	return Array.isArray(value) ? value.filter((item): item is number => typeof item === "number" && Number.isFinite(item)) : [];
}

/** Accept a loosely typed config object; anything malformed falls back to the default. */
export function normalizeGuardConfig(raw: unknown): GuardConfig {
	const record = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
	const bands = [...new Set(finiteNumbers(record.bands).filter((band) => band > 0 && band <= 100))].sort((a, b) => a - b);
	const nonNegative = (value: unknown, fallback: number): number =>
		typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
	return {
		enabled: record.enabled === true,
		bands: bands.length ? bands : DEFAULT_GUARD_CONFIG.bands,
		resumeMarginSeconds: nonNegative(record.resumeMarginSeconds, DEFAULT_GUARD_CONFIG.resumeMarginSeconds),
		proximityPct: nonNegative(record.proximityPct, DEFAULT_GUARD_CONFIG.proximityPct),
		maxWaitSeconds: nonNegative(record.maxWaitSeconds, DEFAULT_GUARD_CONFIG.maxWaitSeconds),
	};
}

export function entryKind(entry: LimitEntry): LimitKind {
	if (entry.kind) return entry.kind;
	if (entry.usedPct !== undefined) return "window";
	return entry.remainingText?.includes("/") ? "budget" : "credits";
}

/** Model-scoped windows (seven_day_fable) govern only ids that carry the family token. */
export function entryApplies(entry: LimitEntry, model: ActiveModel): boolean {
	if (!entry.modelFamily) return true;
	const tokens = (model.id ?? "").toLowerCase().split(/[^a-z0-9]+/);
	return tokens.includes(entry.modelFamily.toLowerCase());
}

/** Reset time recorded in a warning key, when the window reported one. */
function keyResetMs(key: string): number | undefined {
	const reset = key.slice(key.lastIndexOf("|") + 1);
	return /^\d+$/.test(reset) ? Number(reset) : undefined;
}

/** A notice's window and threshold, from its details or, for older notices, its key (provider|window|threshold|reset). */
function noticeParts(record: Record<string, unknown>, key: string): { provider: string; window: string; threshold: number } {
	const [legacyProvider, window = "", threshold] = key.split("|");
	return {
		provider: typeof record.provider === "string" ? record.provider : legacyProvider,
		window,
		threshold: typeof record.threshold === "number" ? record.threshold : Number(threshold),
	};
}

/**
 * A band or budget notice says its window reached a threshold. It no longer
 * holds when the budget it names was cleared or changed (`budget` null or
 * another one; undefined means the caller does not know), or when the live
 * window is below the threshold (a granted reset) or past its reset.
 */
function thresholdLapsed(
	record: Record<string, unknown>,
	parts: { window: string; threshold: number },
	current: LimitEntry | undefined,
	now: number | undefined,
	budget: SessionBudget | null | undefined,
): boolean {
	if (record.reason === "budget" && budget !== undefined) {
		const named = { label: quotaLabel(parts.window), key: parts.window };
		if (!budget || budget.pct !== parts.threshold || !budgetMatches(named, budget)) return true;
	}
	if (!current) return false;
	if (now !== undefined && current.resetMs !== undefined && current.resetMs <= now) return true;
	const pct = guardPct(current);
	return pct !== undefined && Number.isFinite(parts.threshold) && pct < parts.threshold;
}

/**
 * Recheck automatic notices at request time, including notices queued by older
 * extension versions. A notice lapses once its window resets: it stays in raw
 * history but would otherwise keep telling the model to wait out a limit that
 * no longer exists. `snapshot` is the active provider's.
 */
export function warningApplies(details: unknown, model: ActiveModel, now?: number, snapshot?: LimitSnapshot, budget?: SessionBudget | null): boolean {
	if (!details || typeof details !== "object") return true;
	const record = details as Record<string, unknown>;
	// An Antigravity window binds agy jobs whatever the active model is, so only its reset ends the notice.
	if (record.reason === ANTIGRAVITY_REASON && typeof record.key === "string") {
		const reset = keyResetMs(record.key);
		return now === undefined || reset === undefined || now < reset;
	}
	if (typeof record.key !== "string" || !["band", "budget", "exhausted"].includes(String(record.reason))) return true;
	const resetMs = keyResetMs(record.key);
	if (now !== undefined && resetMs !== undefined && now >= resetMs) return false;
	const parts = noticeParts(record, record.key);
	const modelFamily = typeof record.modelFamily === "string" ? record.modelFamily : quotaKeyParts(parts.window).family;
	// Notices name the family whose reading fired them; an older one may name a member.
	if (!model.provider || storeKey(parts.provider) !== limitKey(model.provider)) return false;
	const current = snapshot?.entries.find((entry) => (entry.key ?? entry.label) === parts.window);
	// Nexus snapshots are complete. A missing window no longer supports a warning from the prior seat or cycle.
	if (parts.provider === "fireworks" && (!current || (resetMs !== undefined && current.resetMs !== resetMs))) return false;
	// Keep raw history, but do not carry a disproved block or a void threshold into another model request.
	if (record.reason === "exhausted" && current?.exhausted === false) return false;
	if (record.reason !== "exhausted" && thresholdLapsed(record, parts, current, now, budget)) return false;
	return entryApplies({ label: "", modelFamily }, model);
}

export function budgetMatches(entry: LimitEntry, budget: SessionBudget | undefined): boolean {
	if (!budget) return false;
	const wanted = budget.window.toLowerCase();
	return entry.label.toLowerCase() === wanted || entry.key?.toLowerCase() === wanted;
}

/** A session budget replaces the configured bands for the window it names, and applies even with warnings off. */
export function thresholdsFor(entry: LimitEntry, config: GuardConfig, budget: SessionBudget | undefined): number[] {
	if (budgetMatches(entry, budget)) return [budget!.pct];
	return config.enabled ? config.bands : [];
}

/** Highest threshold at or below the percentage. */
export function bandFor(pct: number, thresholds: number[]): number | undefined {
	return thresholds.filter((threshold) => pct >= threshold).sort((a, b) => b - a)[0];
}

/**
 * Resets drift by sub-second amounts between polls (a proxy recomputes them
 * on every fetch), so one cycle is a tolerance around a reset, not an exact
 * timestamp. Consecutive cycles of any known window are hours apart.
 */
export const CYCLE_TOLERANCE_MS = 10 * 60_000;

/** `b` marks a budget threshold: a budget and a band at one percent are two different wrap-ups. */
function cyclePrefix(provider: string, entry: LimitEntry, threshold: number, reason: WarningReason): string {
	return [provider, entry.key ?? entry.label, reason === "exhausted" ? "x" : reason === "budget" ? `b${threshold}` : threshold].join("|");
}

/** One warning per provider, window, threshold, reason and reset cycle. */
export function warningKey(provider: string, entry: LimitEntry, threshold: number, reason: WarningReason): string {
	return `${cyclePrefix(provider, entry, threshold, reason)}|${entry.resetMs ?? "none"}`;
}

/** True when a fired key names the same window, threshold and a reset within tolerance. */
export function alreadyFired(
	fired: ReadonlySet<string>,
	provider: string,
	entry: LimitEntry,
	threshold: number,
	reason: WarningReason,
): boolean {
	return firedInCycle(fired, cyclePrefix(provider, entry, threshold, reason), entry.resetMs);
}

/** True when a fired key has this prefix and a reset within tolerance of `resetMs`. */
function firedInCycle(fired: ReadonlySet<string>, cycle: string, resetMs: number | undefined): boolean {
	const prefix = `${cycle}|`;
	for (const key of fired) {
		if (!key.startsWith(prefix)) continue;
		const tail = key.slice(prefix.length);
		if (tail === "none" || resetMs === undefined) {
			if (tail === "none" && resetMs === undefined) return true;
			continue;
		}
		const firedReset = Number(tail);
		if (Number.isFinite(firedReset) && Math.abs(firedReset - resetMs) <= CYCLE_TOLERANCE_MS) return true;
	}
	return false;
}

/**
 * Percent a limit warns on: a window's own reading, or a proxy's monthly extra-usage
 * cap as spend over the cap. Other balances have no percent and never warn.
 */
function guardPct(entry: LimitEntry): number | undefined {
	if (entry.usedPct !== undefined) return entry.usedPct;
	const { usedUsd, limitUsd } = entry;
	if (entry.capped !== true || usedUsd === undefined || limitUsd === undefined || !Number.isFinite(usedUsd) || !(limitUsd > 0)) return undefined;
	return (usedUsd / limitUsd) * 100;
}

function activeWindows(
	snapshots: Iterable<[string, LimitSnapshot]>,
	model: ActiveModel,
	now: number,
): Array<{ provider: string; entry: LimitEntry }> {
	const result: Array<{ provider: string; entry: LimitEntry }> = [];
	if (!model.provider) return result;
	for (const [provider, snapshot] of snapshots) {
		if (provider !== limitKey(model.provider)) continue;
		for (const entry of snapshot.entries) {
			const pct = guardPct(entry);
			if (pct === undefined) continue;
			if (entry.capped !== true && (entryKind(entry) !== "window" || entry.usedPct === undefined)) continue;
			if (!entryApplies(entry, model)) continue;
			// A reset already in the past means the snapshot is stale, not that the window is full.
			if (entry.resetMs !== undefined && entry.resetMs <= now) continue;
			result.push({ provider, entry: entry.capped === true ? { ...entry, usedPct: pct } : entry });
		}
	}
	return result;
}

function classify(
	entry: LimitEntry,
	config: GuardConfig,
	budget: SessionBudget | undefined,
): { threshold: number; reason: WarningReason; final: boolean } | undefined {
	const thresholds = thresholdsFor(entry, config, budget);
	if (thresholds.length === 0) return undefined;
	if (entry.exhausted) return { threshold: 100, reason: "exhausted", final: true };
	// Claude Code's last reading can overstate a window: alone it is no reason to warn. A reading that is
	// only old still counts: use does not fall before the reset, so a crossed threshold stays crossed.
	if (entry.approximate && !entry.stale) return undefined;
	const threshold = bandFor(entry.usedPct as number, thresholds);
	if (threshold === undefined) return undefined;
	const budgeted = budgetMatches(entry, budget);
	return { threshold, reason: budgeted ? "budget" : "band", final: budgeted || threshold === Math.max(...thresholds) };
}

/**
 * Hard cap: once a window's wrap-up has been sent this cycle, nothing more is
 * said about it. A later provider block adds nothing the request error won't.
 * The cap names the same reason as `classify`: a band notice at a percent does
 * not count as the budget wrap-up there, or the reverse.
 */
function finalFired(
	fired: ReadonlySet<string>,
	provider: string,
	entry: LimitEntry,
	config: GuardConfig,
	budget: SessionBudget | undefined,
): boolean {
	const top = Math.max(...thresholdsFor(entry, config, budget));
	const reason: WarningReason = budgetMatches(entry, budget) ? "budget" : "band";
	return alreadyFired(fired, provider, entry, top, reason) || alreadyFired(fired, provider, entry, 100, "exhausted");
}

/**
 * A provider-block warning needs a reading or a quota rejection at most this
 * old, and an older final warning first asks for a forced poll. A granted
 * reset keeps the window's reset time, so nothing but a newer reading shows
 * it: a proxy can serve a reading from before the grant for minutes after it.
 */
export const FRESH_EVIDENCE_MS = 60_000;

/**
 * A fired warning arms again when its window reads this many points below the
 * reading that fired it, in the same cycle. Usage only falls that far within a
 * cycle at a granted reset; a block at a low percent (a rejection) never re-arms.
 */
export const REARM_DROP_PCT = 50;

/** True when a fired key names this window and a reset within tolerance of the entry's. */
function keyNamesCycle(key: string, provider: string, entry: LimitEntry): boolean {
	const windowPrefix = `${provider}|${entry.key ?? entry.label}|`;
	if (!key.startsWith(windowPrefix)) return false;
	const tail = key.slice(key.lastIndexOf("|") + 1);
	if (tail === "none") return true;
	if (entry.resetMs === undefined) return false;
	const firedReset = Number(tail);
	return Number.isFinite(firedReset) && Math.abs(firedReset - entry.resetMs) <= CYCLE_TOLERANCE_MS;
}

function keyIsExhausted(key: string): boolean {
	return key.split("|").at(-2) === "x";
}

/**
 * Upgrades fired keys whose reset time was unknown (`|none`) once the window
 * reports a future `resetMs`, keeping the key scoped to the active cycle.
 */
export function bindResetKeys(
	snapshots: Iterable<[string, LimitSnapshot]>,
	model: ActiveModel,
	fired: ReadonlySet<string>,
	now: number,
): Array<{ readonly oldKey: string; readonly newKey: string }> {
	const updates: Array<{ readonly oldKey: string; readonly newKey: string }> = [];
	for (const { provider, entry } of activeWindows(snapshots, model, now)) {
		if (entry.resetMs === undefined) continue;
		const windowPrefix = `${provider}|${entry.key ?? entry.label}|`;
		for (const key of fired) {
			if (!key.startsWith(windowPrefix) || !key.endsWith("|none")) continue;
			updates.push({ oldKey: key, newKey: `${key.slice(0, -4)}${entry.resetMs}` });
		}
	}
	return updates;
}

/**
 * Fired keys whose window, in the same reset cycle, now reads at least
 * REARM_DROP_PCT below the percent that fired them: a granted reset. Also
 * clears exhausted keys once an exact non-exhausted reading arrives.
 */
export function rearmableKeys(
	snapshots: Iterable<[string, LimitSnapshot]>,
	model: ActiveModel,
	fired: ReadonlyMap<string, number | undefined>,
	now: number,
): string[] {
	const keys: string[] = [];
	for (const { provider, entry } of activeWindows(snapshots, model, now)) {
		if (entry.approximate || entry.exhausted || entry.usedPct === undefined) continue;
		for (const [key, firedPct] of fired) {
			if (!keyNamesCycle(key, provider, entry)) continue;
			if (keyIsExhausted(key) && (entry.exhausted === false || entry.usedPct < 100)) {
				keys.push(key);
				continue;
			}
			if (firedPct === undefined) continue;
			if (entry.usedPct <= firedPct - REARM_DROP_PCT) keys.push(key);
		}
	}
	return keys;
}

/** Threshold crossings not yet announced this cycle, for the active provider only. */
export function pendingWarnings(
	snapshots: Iterable<[string, LimitSnapshot]>,
	model: ActiveModel,
	config: GuardConfig,
	budget: SessionBudget | undefined,
	fired: ReadonlySet<string>,
	now: number,
): Warning[] {
	const warnings: Warning[] = [];
	for (const { provider, entry } of activeWindows(snapshots, model, now)) {
		const hit = classify(entry, config, budget);
		if (!hit) continue;
		if (alreadyFired(fired, provider, entry, hit.threshold, hit.reason)) continue;
		if (finalFired(fired, provider, entry, config, budget)) continue;
		const setBy = hit.reason === "budget" ? budget?.setBy : undefined;
		warnings.push({ key: warningKey(provider, entry, hit.threshold, hit.reason), provider, entry, ...hit, ...(setBy ? { budgetSetBy: setBy } : {}) });
	}
	return warnings;
}

/** Providers with a governing window sitting just under its next threshold. */
export function hotProviders(
	snapshots: Iterable<[string, LimitSnapshot]>,
	model: ActiveModel,
	config: GuardConfig,
	budget: SessionBudget | undefined,
	now: number,
): Set<string> {
	const hot = new Set<string>();
	for (const { provider, entry } of activeWindows(snapshots, model, now)) {
		if (entry.approximate) continue;
		const pct = entry.usedPct as number;
		const next = thresholdsFor(entry, config, budget).filter((threshold) => threshold > pct).sort((a, b) => a - b)[0];
		if (next !== undefined && next - pct <= config.proximityPct) hot.add(provider);
	}
	return hot;
}

export interface ResetTiming {
	resetsAt: string;
	resetsAtLocal: string;
	resetsInSeconds: number;
	resumeAfterSeconds: number;
	/** Near and exact enough that sleeping resumeAfterSeconds beats stopping. */
	waitable: boolean;
	resetApprox?: boolean;
}

export function resetTiming(entry: LimitEntry, config: GuardConfig, now: number, timeZone?: string): ResetTiming | undefined {
	if (entry.resetMs === undefined || !Number.isFinite(new Date(entry.resetMs).getTime())) return undefined;
	const resetsInSeconds = Math.max(0, Math.ceil((entry.resetMs - now) / 1000));
	return {
		resetsAt: new Date(entry.resetMs).toISOString(),
		resetsAtLocal: localTime(entry.resetMs, timeZone),
		resetsInSeconds,
		resumeAfterSeconds: resetsInSeconds + config.resumeMarginSeconds,
		waitable: !entry.resetApprox && resetsInSeconds <= config.maxWaitSeconds,
		...(entry.resetApprox ? { resetApprox: true } : {}),
	};
}

/**
 * What the final warning asks for. A session budget is a warning point, not a
 * stop: agents that read "budget" as a limit stopped work the user wanted
 * done. A near reset is slept through so the run keeps going; stopping is
 * reserved for a reset days away. Either way, work that nearly fits is
 * finished rather than cut short.
 */
function guidance(warning: Warning, timing: ResetTiming | undefined, config: GuardConfig): string {
	if (warning.entry.capped) {
		return "The monthly extra-usage cap cannot be waited out. Finish anything that fits in the remaining headroom; " +
			"otherwise stop at a clean checkpoint (commit or record state) and summarize where things stand.";
	}
	if (warning.reason === "budget") {
		const own = warning.budgetSetBy === "user" ? "" : "The user did not set it, so do not call it the user's. ";
		return `${own}The session budget is a warning point, not a limit: say in your next status note that the window reached it, ` +
			"then keep working on the task with the same model and scope. Stop here only if the user told you to stop at this point.";
	}
	if (timing?.waitable) {
		const margin = formatDuration(config.resumeMarginSeconds * 1000, false);
		return "This limit does not have to end the task. Finish anything that fits in the remaining headroom. " +
			`If more remains, pause at a clean checkpoint and sleep through the reset: call shell_job_start with command \`sleep ${timing.resumeAfterSeconds}\` ` +
			`and title "Wait for usage reset", then end your turn. This is a deliberate wait, not polling; its completion wakes you ${margin} after the reset, ` +
			`so continue the task from there. Without background jobs, run \`sleep ${timing.resumeAfterSeconds}\` in the foreground with a longer timeout.`;
	}
	return "The reset is too far away to wait for. If what remains of the current task is small, finish it; " +
		"otherwise stop at a clean checkpoint (commit or record state) and summarize where things stand.";
}

function scopeNote(warning: Warning): string {
	return warning.entry.modelFamily
		? ` This window governs only ${warning.entry.modelFamily} models on ${warning.provider}; other models are not affected by it.`
		: "";
}

function windowName(provider: string, entry: LimitEntry): string {
	return `${provider} ${entry.label || entry.key || "window"}`;
}

/**
 * Short, self-contained text for the agent; final warnings carry the resume recipe.
 * No pace clause: a projection changes nothing at a threshold, and agents read
 * "above pace" as a reason to cut work or move it to a weaker model.
 */
export function warningMessage(warning: Warning, config: GuardConfig, now: number, timeZone?: string): string {
	const { entry, threshold, reason, final } = warning;
	const pct = roundedUsagePct(entry.usedPct ?? 0);
	const name = windowName(warning.provider, entry);
	const timing = resetTiming(entry, config, now, timeZone);
	const reset = timing
		? ` Resets ${timing.resetsAtLocal} (in ${formatDuration(timing.resetsInSeconds * 1000, false)}).`
		: "";
	const cause = warning.entry.capped
		? `Extra usage: $${formatMoneyLike(warning.entry.usedUsd ?? 0, warning.entry.limitUsd ?? 0)} of the $${formatMoney(warning.entry.limitUsd ?? 0)} monthly cap is spent (${pct}%). Requests stop at the cap.`
		: reason === "exhausted"
		? `${name} is blocked by the provider (${pct}% used).`
		: reason === "budget"
			? `${name} reached the session budget that ${budgetSetter({ setBy: warning.budgetSetBy })} set: ${pct}% used, budget ${threshold}%.`
			: `${name} is at ${pct}% (threshold ${threshold}%).`;
	const allowanceNote = entry.allowed === true && pct >= 100 && reason !== "exhausted"
		? warning.provider === "fireworks" ? ` ${NEXUS_OVERAGE}` : " The provider still accepts requests; the percentage is capped at 100."
		: "";
	const age = entry.stale && entry.sampledMs !== undefined ? ` The reading is ${Math.max(0, Math.round((now - entry.sampledMs) / 60_000))} minutes old; use may be higher now.` : "";
	if (!final) {
		return `Usage notice: ${cause}${age}${reset}${allowanceNote} Advance notice only: keep working normally. Use the usage tool for details.`;
	}
	return `Usage warning: ${cause}${age}${reset}${allowanceNote} ${guidance(warning, timing, config)}${scopeNote(warning)}`;
}

/**
 * Antigravity windows bind agy jobs, which agents start outside Pi, and never
 * a Pi model. A window at or over this percent warns once per reset cycle, in
 * a session that ran agy (usage-guard.ts): two short agy starts emptied a
 * five-hour window and nobody saw it.
 */
export const ANTIGRAVITY_WARN_PCT = 95;
/** The `reason` of an Antigravity notice's details. */
export const ANTIGRAVITY_REASON = "antigravity";

export interface AntigravityWarning {
	key: string;
	entry: LimitEntry;
	message: string;
	details: { key: string; provider: string; reason: typeof ANTIGRAVITY_REASON; window: string; pct: number; sampledMs?: number };
}

const AGY_SCOPE = "This window does not limit your own model.";

/** Windows of the Antigravity reading at or over ANTIGRAVITY_WARN_PCT not yet warned on this cycle. Stale readings and passed resets never warn. */
export function antigravityWarnings(
	snapshots: Iterable<[string, LimitSnapshot]>,
	config: GuardConfig,
	fired: ReadonlySet<string>,
	now: number,
	timeZone?: string,
): AntigravityWarning[] {
	if (!config.enabled) return [];
	const snapshot = [...snapshots].find(([provider]) => provider === ANTIGRAVITY_PROVIDER)?.[1];
	const warnings: AntigravityWarning[] = [];
	for (const entry of snapshot?.entries ?? []) {
		if (entry.approximate || entry.usedPct === undefined || entry.resetMs === undefined || entry.resetMs <= now) continue;
		if (!entry.exhausted && entry.usedPct < ANTIGRAVITY_WARN_PCT) continue;
		const cycle = [ANTIGRAVITY_PROVIDER, entry.key ?? entry.label, `a${ANTIGRAVITY_WARN_PCT}`].join("|");
		if (firedInCycle(fired, cycle, entry.resetMs)) continue;
		const key = `${cycle}|${entry.resetMs}`;
		const pct = Math.round(entry.usedPct);
		const timing = resetTiming(entry, config, now, timeZone);
		const reset = timing ? `Resets ${timing.resetsAtLocal} (in ${formatDuration(timing.resetsInSeconds * 1000, false)}).` : "Its reset time is unknown.";
		const state = entry.exhausted ? `is exhausted (${pct}% used). ${reset} An agy job on its models fails until then: use another model group or wait.`
			: `is at ${pct}%. ${reset} An agy job on its models can stop at the limit: keep agy work on them small, or use another model group.`;
		warnings.push({
			key, entry,
			message: `Usage notice: Antigravity ${entry.label} (agy jobs on its models) ${state} ${AGY_SCOPE}`,
			details: {
				key, provider: ANTIGRAVITY_PROVIDER, reason: ANTIGRAVITY_REASON, window: entry.key ?? entry.label, pct,
				...(entry.sampledMs !== undefined ? { sampledMs: entry.sampledMs } : {}),
			},
		});
	}
	return warnings;
}

export interface AntigravityWindow {
	window: string;
	usedPct?: number;
	status: "ok" | "exhausted" | "reset";
	resetsAt?: string;
	readingAgeSeconds?: number;
	/** The reading is older than agy-quota's stale limit: the timer may have stopped. */
	approximate?: true;
}

export interface AntigravityBlock {
	note: string;
	windows: AntigravityWindow[];
	exhausted?: string[];
}

export const ANTIGRAVITY_BLOCK_NOTE = "Antigravity windows from agy-quota. They do not govern the active model or any Pi model: they limit only agy jobs, " +
	"per model group (gemini, claude-gpt, argon). Before an agy job, check its group: an exhausted window refuses that group's models until resetsAt. " +
	"Call usage with all: true for their pace and dollar sizes.";

function antigravityBlock(snapshot: LimitSnapshot, now: number): AntigravityBlock {
	const windows = snapshot.entries.filter((entry) => entryKind(entry) === "window").map((entry): AntigravityWindow => {
		const passed = entry.resetMs !== undefined && entry.resetMs <= now;
		const sampled = entry.sampledMs ?? snapshot.atMs;
		return {
			window: entry.label,
			...(entry.usedPct !== undefined ? { usedPct: Math.round(entry.usedPct * 10) / 10 } : {}),
			status: passed ? "reset" : entry.exhausted ? "exhausted" : "ok",
			...(entry.resetMs !== undefined && Number.isFinite(new Date(entry.resetMs).getTime()) ? { resetsAt: new Date(entry.resetMs).toISOString() } : {}),
			readingAgeSeconds: Math.max(0, Math.round((now - sampled) / 1000)),
			...(entry.approximate ? { approximate: true as const } : {}),
		};
	});
	const exhausted = windows.filter((window) => window.status === "exhausted").map((window) => window.window);
	return { note: ANTIGRAVITY_BLOCK_NOTE, windows, ...(exhausted.length ? { exhausted } : {}) };
}

/** A reading this much older than its snapshot was kept from an earlier poll. */
const KEPT_READING_MS = 60_000;
const APPROXIMATE_SOURCE = "from Claude Code's last response";
const STALE_SOURCE = "an earlier reading, more than 30 minutes old";
const NO_PERCENT_SOURCE = "a rejection with no percent, so 100% is inferred";
const APPROXIMATE_NOTE = "Limits marked approximate come from Claude Code's last response, or are readings more than 30 minutes old " +
	"(a usage endpoint that did not answer, or no newer reply with rate-limit headers), or are rejections that gave no percent, shown as 100%. " +
	"They can lag or read high and have no dollar figures. Claude Code's readings fire no threshold warnings; old readings still do, with their age.";

const RESET_PASSED_NOTE = "Limits with status \"reset\" already reset since their last reading, so their percent is from the previous cycle. " +
	"The next poll or response gives the new reading.";

export interface UsageReportLimit {
	provider: string;
	window: string;
	key?: string;
	kind: LimitKind;
	applies: boolean;
	usedPct?: number;
	remaining?: string;
	/** "reset": the reading is from before a reset that has passed, so its percent is the previous cycle's. */
	status: "ok" | "exhausted" | "full-but-allowed" | "reset";
	thresholds?: number[];
	nextThreshold?: number;
	headroomPct?: number;
	budgetPct?: number;
	/** Set when the reading is not the usage endpoint's. */
	approximate?: string;
	/** Set when the reading is older than its snapshot: a poll that could not read the window kept it. */
	readingAgeSeconds?: number;
	reset?: ResetTiming;
	pace?: UsagePace;
	dollars?: EntryDollars;
}

/** What the usage tool gathered for dollar figures, and why any source is missing. */
export interface CollectedDollars {
	inputs: DollarInputs;
	notes: string[];
}

export interface UsageReport {
	/** What usage asks of the agent now (usage-decision.ts); first, so a model reads it before any figure. */
	action: UsageAction;
	says: string;
	walls?: UsageWall[];
	asOf: string;
	model: ActiveModel;
	warnings: "on" | "off";
	budget: (Omit<SessionBudget, "setBy"> & { setBy: BudgetSetter | "unknown" }) | null;
	snapshotAgeSeconds: Record<string, number>;
	limits: UsageReportLimit[];
	/** Scoped models with zero token cost: subagent choices that use no limit. */
	unmeteredModels?: string[];
	/** Paid providers in scope with no limit reading, and why; listed only with includeAll. */
	limitsUnavailable?: Record<string, string>;
	notes: string[];
	/** Antigravity windows in short form, with or without includeAll: they bind agy jobs, never a Pi model. */
	antigravity?: AntigravityBlock;
	/** Local 30-day token and Gemini API list-price totals for the Google AI Ultra pilot (Google exposes no meter yet). */
	googleAiUltra?: GoogleAiUltraUsageSummary & { note: string };
	dollars?: DollarsSummary;
	/** Windows that reset before they were due, in the last days (usage-history.ts). */
	earlyResets?: EarlyReset[];
	/** Listed only when the call asks for it. */
	history?: WindowSummary[];
}

function reportLimit(
	provider: string,
	entry: LimitEntry,
	model: ActiveModel,
	config: GuardConfig,
	budget: SessionBudget | undefined,
	now: number,
	timeZone?: string,
	dollarInputs?: DollarInputs,
): UsageReportLimit {
	const limit = reportLimitFigures(provider, entry, model, config, budget, now, timeZone);
	const dollars = dollarInputs ? safely(() => entryDollars(provider, entry, dollarInputs)) : undefined;
	return dollars ? { ...limit, dollars } : limit;
}

/** Dollar figures are extra: a fault there must not cost the agent its percent report. */
function safely<T>(compute: () => T): T | undefined {
	try {
		return compute();
	} catch {
		return undefined;
	}
}

function reportLimitFigures(
	provider: string,
	entry: LimitEntry,
	model: ActiveModel,
	config: GuardConfig,
	budget: SessionBudget | undefined,
	now: number,
	timeZone?: string,
): UsageReportLimit {
	const kind = entryKind(entry);
	const applies = model.provider !== undefined && provider === limitKey(model.provider) && entryApplies(entry, model);
	const pct = entry.usedPct;
	const passed = entry.resetMs !== undefined && entry.resetMs <= now;
	const status = passed ? "reset" : entry.exhausted ? "exhausted" : entry.allowed === true && pct !== undefined && pct >= 100 ? "full-but-allowed" : "ok";
	const base: UsageReportLimit = {
		provider,
		window: entry.label || entry.key || kind,
		...(entry.key ? { key: entry.key } : {}),
		kind,
		applies,
		...(pct !== undefined ? { usedPct: roundedUsagePct(pct, 10) } : {}),
		...(entry.remainingText ? { remaining: entry.remainingText } : {}),
		status,
		...(entry.approximate ? { approximate: entry.noPercent ? NO_PERCENT_SOURCE : entry.stale ? STALE_SOURCE : APPROXIMATE_SOURCE } : {}),
	};
	const timing = resetTiming(entry, config, now, timeZone);
	// Nothing is left to wait for after the reset.
	const reset = timing && passed ? { ...timing, waitable: false } : timing;
	const pace = usagePace(entry, now, timeZone);
	if (kind !== "window" || pct === undefined) return { ...base, ...(reset ? { reset } : {}) };
	const thresholds = thresholdsFor(entry, config, budget);
	const next = thresholds.filter((threshold) => threshold > pct).sort((a, b) => a - b)[0];
	return {
		...base,
		thresholds,
		...(next !== undefined ? { nextThreshold: next, headroomPct: Math.round((next - pct) * 10) / 10 } : {}),
		...(budgetMatches(entry, budget) ? { budgetPct: budget!.pct } : {}),
		...(reset ? { reset } : {}),
		...(pace ? { pace } : {}),
	};
}

export const NO_ENDPOINT_REASON = "It has no usage endpoint to poll. Limits show only if its responses carry rate-limit headers.";
export const NO_READING_REASON = "No reading yet: the poll is pending, failed, or waits for its gap. Call again later with refresh: true.";
/** A family whose plan limits come only from reply headers (status-plus-limits.ts HEADER_FAMILIES). */
export const HEADER_READING_REASON = "Its plan limits come only from the rate-limit headers of its replies, in this or another Pi session on this machine (or from a proxy's quota route), and no reply has carried them yet. refresh: true does not poll them.";
/** Sign in with ChatGPT reports no usage itself; openai-codex replies carry the same plan's windows (status-plus-limits.ts). */
export const OPENAI_METER_REASON = "Sign in with ChatGPT reports no usage. Its ChatGPT plan windows show only after an openai-codex reply carried them, in this or another Pi session on this machine, and only for an OAuth openai login, not an API key.";

/** Google AI Ultra pilot: monthly third-party allowance, separate from Antigravity, with no usage meter exposed yet. */
export const GOOGLE_AI_ULTRA_REASON = "Google AI Ultra uses a shared monthly allowance across eligible third-party apps (separate from Google Antigravity's 5h/weekly limits). Google does not expose remaining quota or rate-limit headers yet; track local 30-day token and Gemini API list-price usage in the googleAiUltra field.";

/** Why a provider that can be polled may still have no reading, when that is not just a pending poll. A Pi login decision, so by provider id. */
const PROVIDER_REASONS: Readonly<Record<string, string>> = {
	openai: OPENAI_METER_REASON,
	[GOOGLE_AI_ULTRA_PROVIDER]: GOOGLE_AI_ULTRA_REASON,
};

/** Whether the provider's family has a usage poller (status-plus-limits.ts). */
const polled = (provider: string): boolean => Object.hasOwn(LIMIT_POLLERS, providerFamily(provider));
/** Whether the provider's family reads its plan limits from reply headers (status-plus-limits.ts). */
export const headerFamily = (provider: string): boolean => HEADER_FAMILIES.has(providerFamily(provider));

/** A per-token API key in a plan's family (lib/plan-billing.ts). */
export const API_KEY_REASON = "It bills per token with an API key, so its plan's windows do not apply. Limits show only if its responses carry rate-limit headers.";

export const missingReason = (provider: string): string =>
	PROVIDER_REASONS[provider] ?? (!planBilled(provider) ? API_KEY_REASON : headerFamily(provider) ? HEADER_READING_REASON : polled(provider) ? NO_READING_REASON : NO_ENDPOINT_REASON);

/**
 * Paid providers in scope that have no limit snapshot, by the key of their
 * readings (lib/plan-billing.ts limitKey: the family id for a plan login),
 * with the most specific reason of the members in scope. A provider whose
 * scoped models are all unmetered is left out: it has no limit.
 */
export function unavailableLimits(
	models: ReadonlyArray<{ provider: string; unmetered?: boolean }>,
	snapshots: Iterable<[string, LimitSnapshot]>,
): Record<string, string> {
	const known = new Set([...snapshots].map(([provider]) => storeKey(provider)));
	const metered = new Set(models.filter((model) => !model.unmetered).map((model) => model.provider));
	const result: Record<string, string> = {};
	for (const key of [...new Set([...metered].map((provider) => limitKey(provider)))].sort()) {
		if (known.has(key)) continue;
		const members = [...metered].filter((provider) => limitKey(provider) === key);
		const member = members.find((provider) => Object.hasOwn(PROVIDER_REASONS, provider));
		result[key] = missingReason(member ?? (members.includes(key) ? key : members[0] ?? key));
	}
	return result;
}

const NEXUS_OVERAGE = "Fireworks can charge paid overage for eligible requests above the Nexus limit.";

/** What the report cannot show in its figures: missing data, approximate or outdated readings, a budget that matches nothing. */
function reportNotes(
	limits: readonly UsageReportLimit[],
	model: ActiveModel,
	budget: SessionBudget | undefined,
	sawActiveProvider: boolean,
	unmeteredModels: readonly string[],
	unavailable: Readonly<Record<string, string>>,
): string[] {
	const notes: string[] = [];
	const provider = model.provider ?? "the active provider";
	const ownWindows = limits.some((limit) => limit.kind === "window" && limit.applies);
	// Without this, a local model reads other providers' full windows as its own and rations work it gets for free.
	if (model.unmetered && !ownWindows) {
		notes.push(`${provider}/${model.id ?? "model"} has zero token cost and reports no usage limits. Usage does not limit this session's own work: keep working without regard to usage.`);
	} else if (!sawActiveProvider) {
		notes.push(model.provider && Object.hasOwn(PROVIDER_REASONS, model.provider)
			? `No usage data yet for ${provider}. ${PROVIDER_REASONS[model.provider]}`
			: model.provider && planBilled(model.provider) && headerFamily(model.provider)
			? `No usage data yet for ${provider}. ${HEADER_READING_REASON}`
			: model.provider && !polled(model.provider)
			? `No usage data yet for ${provider}. It has no usage endpoint to poll, so limits come only from response headers after its next request.`
			: `No usage data yet for ${provider}; call again with refresh: true after a request has been made.`);
	} else if (!ownWindows) {
		notes.push(`${provider} reports no subscription windows for this model; only per-minute rate limits, balances or budgets apply, and no usage warnings will fire.`);
	}
	if (limits.some(limit => limit.provider === "fireworks" && limit.status === "full-but-allowed")) notes.push(NEXUS_OVERAGE);
	if (limits.some((limit) => !limit.applies)) {
		notes.push("Limits with applies: false do not govern the active model. They matter only for subagents that you start on that provider.");
	}
	if (unmeteredModels.length) {
		notes.push("unmeteredModels have zero token cost and no usage limits: a subagent on one of them uses no limit or budget.");
	}
	if (Object.keys(unavailable).length) {
		notes.push("limitsUnavailable lists paid providers in scope with no limit reading. Their headroom is unknown, not zero.");
	}
	if (limits.some((limit) => limit.approximate)) notes.push(APPROXIMATE_NOTE);
	if (limits.some((limit) => limit.status === "reset")) notes.push(RESET_PASSED_NOTE);
	if (budget && !limits.some((limit) => limit.budgetPct !== undefined)) {
		notes.push(`Session budget targets window "${budget.window}", which no applicable limit matches; it will not fire.`);
	}
	if (budget) {
		const named = `the session budget (${budget.window} at ${budget.pct}%)`;
		notes.push(budget.setBy === "user"
			? `The user set ${named}. It is a warning point, not a stop, unless the user said to stop there.`
			: budget.setBy === "agent"
			? `The agent set ${named}, not the user. Never call it the user's budget, and do not let it change the model or the scope.`
			: `An older version recorded ${named} without who set it. Do not call it the user's unless the user said so, and do not let it change the model or the scope.`);
	}
	return notes;
}

export function usageReport(
	snapshots: Iterable<[string, LimitSnapshot]>,
	model: ActiveModel,
	config: GuardConfig,
	budget: SessionBudget | undefined,
	now: number,
	includeAll = false,
	timeZone?: string,
	dollars?: CollectedDollars,
	/** Scoped models with zero token cost, as `provider/id`; listed only with includeAll. */
	unmeteredModels: readonly string[] = [],
	/** From unavailableLimits(); listed only with includeAll. */
	unavailable: Readonly<Record<string, string>> = {},
	/** Local 30-day tracked usage for the Google AI Ultra plan (lib/google-ai-ultra.ts). */
	googleAiUltraSummary?: GoogleAiUltraUsageSummary,
): UsageReport {
	const limits: UsageReportLimit[] = [];
	const snapshotAgeSeconds: Record<string, number> = {};
	let sawActiveProvider = false;
	const snapshotList = [...snapshots];
	for (const [provider, snapshot] of snapshotList) {
		const active = model.provider !== undefined && provider === limitKey(model.provider);
		if (active) sawActiveProvider = true;
		if (!active && !includeAll) continue;
		snapshotAgeSeconds[provider] = Math.max(0, Math.round((now - snapshot.atMs) / 1000));
		for (const entry of snapshot.entries) {
			const limit = reportLimit(provider, entry, model, config, budget, now, timeZone, dollars?.inputs);
			const kept = entry.sampledMs !== undefined && snapshot.atMs - entry.sampledMs > KEPT_READING_MS;
			if (limit.applies || includeAll) limits.push(kept ? { ...limit, readingAgeSeconds: Math.max(0, Math.round((now - entry.sampledMs!) / 1000)) } : limit);
		}
	}
	const listed = includeAll ? [...unmeteredModels] : [];
	const missing = includeAll ? { ...unavailable } : {};
	const agySnapshot = [...snapshotList].find(([provider]) => provider === ANTIGRAVITY_PROVIDER)?.[1];
	const antigravity = agySnapshot ? antigravityBlock(agySnapshot, now) : undefined;
	const showUltra = googleAiUltraSummary && (model.provider === GOOGLE_AI_ULTRA_PROVIDER || (includeAll && googleAiUltraSummary.requests > 0));
	const googleAiUltra = showUltra ? { ...googleAiUltraSummary, note: GOOGLE_AI_ULTRA_REASON } : undefined;
	const notes = [
		...reportNotes(limits, model, budget, sawActiveProvider, listed, missing),
		...antigravity?.windows.filter((window) => window.status === "exhausted").map((window) =>
			`antigravity ${window.window} is exhausted until ${window.resetsAt ?? "an unknown reset"}: agy jobs on its models fail until then. It does not limit the active model.`) ?? [],
	];
	// The decision, then notes, go before the figures: a model reads the JSON in order.
	const decision = usageDecision(limits, config.resumeMarginSeconds);
	const report: UsageReport = {
		action: decision.action,
		says: decision.says,
		...(decision.walls ? { walls: decision.walls } : {}),
		asOf: new Date(now).toISOString(),
		model,
		notes,
		...(antigravity ? { antigravity } : {}),
		...(googleAiUltra ? { googleAiUltra } : {}),
		...(listed.length ? { unmeteredModels: listed } : {}),
		...(Object.keys(missing).length ? { limitsUnavailable: missing } : {}),
		warnings: config.enabled ? "on" : "off",
		budget: budget ? { ...budget, setBy: budget.setBy ?? "unknown" } : null,
		snapshotAgeSeconds,
		limits,
	};
	const summary = dollars ? safely(() => dollarsSummary(limits, dollars.inputs)) : undefined;
	if (!dollars || !summary) return report;
	return { ...report, dollars: { ...summary, notes: [...summary.notes, ...dollars.notes] } };
}

/** Pace without its verdict word: the figures only. */
export type PaceFigures = Omit<UsagePace, "state">;

/** The agent's copy of the report (modelView). */
export type ModelUsageReport = Omit<UsageReport, "limits"> & { limits: Array<Omit<UsageReportLimit, "pace"> & { pace?: PaceFigures }> };

/**
 * The report as the agent reads it. Pace stays in the tool's details for the
 * user's own planning (the usage row shows it) but leaves the agent's copy
 * unless it asks with `pace: true`, and then without the "above pace" verdict:
 * a projection must not pick the model or the scope, in either direction.
 */
export function modelView(report: UsageReport, withPace = false): ModelUsageReport {
	return {
		...report,
		limits: report.limits.map(({ pace, ...limit }) => {
			if (!withPace || !pace) return limit;
			const { state: _verdict, ...figures } = pace;
			return { ...limit, pace: figures };
		}),
	};
}
