/**
 * Dollar figures for the usage tool, so an agent can budget work and
 * subagents in money as well as percent. Pure: the collector gathers local
 * spend, Tokenfold's cross-machine spend, meters and balances, and this turns
 * them into per-limit figures and a per-provider summary.
 *
 * Subscription windows report percent only. Their dollar size is implied by
 * spend in the window divided by the percent used. Spend counts from the start
 * of the current cycle: the reset minus the window length, or a later granted
 * mid-window reset, because the provider no longer counts the usage before
 * it. The start is the latest of the cycle start, Tokenfold's window_start
 * for the same cycle, and a confirmed reset this machine saw (resets.ts).
 * Tokenfold's /api/ha uses the same window and arithmetic (app/ha.py); its
 * spend is not used when a reset seen here is later than its start (an older
 * Tokenfold sends no start and counts from the cycle start).
 */
import type { LimitEntry } from "../status-plus-logic.ts";
import { businessDaysLeft, calendarDaysLeft, isBusinessDay, localDateKey, localDayStartMs, nextUtcMonthStartMs } from "./calendar.ts";
import { OPENCODE_GO_WINDOW_SHARE, openCodeGoMonthlyCap, type OpenCodeGoPlan } from "./opencode-go.ts";
import { activeMultiplier, type GoCatalogResult } from "./opencode-go-catalog.ts";
import { localTime } from "../usage-time.ts";
import { sameReset, type WindowEvidence } from "./resets.ts";
import { ANTIGRAVITY_PROVIDER, STALE_READING_MS as ANTIGRAVITY_STALE_READING_MS } from "../antigravity-quota.ts";

/** Below this, the provider's rounding of the percent swamps the estimate (Tokenfold uses the same floor). */
export const MIN_PCT_FOR_IMPLIED = 5;
/** Tokenfold truncates resets to the minute and polls every two minutes; a different cycle is hours away. */
export const TOKENFOLD_RESET_TOLERANCE_MS = 10 * 60_000;

const FIVE_HOURS_S = 5 * 3600;
const SEVEN_DAYS_S = 7 * 86400;
/** An earlier cycle's size stays useful for the longest window, plus a day of slack. */
export const LAST_SIZE_MAX_AGE_MS = (SEVEN_DAYS_S + 86400) * 1000;

export interface SpendQuery {
	provider: string;
	sinceMs: number;
	untilMs: number;
	/** Count only model ids that carry this token ("fable"). */
	family?: string;
}

export interface TokenfoldWindow {
	pctUsed: number;
	spendUsd: number;
	impliedLimitUsd?: number;
	resetsAtMs: number;
	/** Where spendUsd starts; later than the cycle start after a granted reset. Older Tokenfold versions omit it. */
	windowStartMs?: number;
}

export interface TokenfoldSnapshot {
	fetchedAtMs: number;
	/** When Tokenfold last sampled the quota. */
	updatedAtMs?: number;
	costTodayUsd?: number;
	fiveHour?: TokenfoldWindow;
	weekly?: TokenfoldWindow;
}

export interface OpenRouterBudget {
	limitUsd: number;
	spendUsd: number;
	remainingUsd: number;
	resetInterval?: string;
	resetsAt?: string;
}

export interface OpenRouterKeyInfo {
	usageDailyUsd?: number;
	limitRemainingUsd?: number;
	effectiveBudget?: OpenRouterBudget;
}

/** The last implied size seen for one provider window, kept across cycles. */
export interface WindowSize {
	limitUsd: number;
	atMs: number;
	source: "tokenfold" | "local";
}

export interface DollarInputs {
	now: number;
	timeZone: string;
	/** Local transcript spend; absent when the ledger could not be read. */
	spend?: (query: SpendQuery) => number;
	/** Local transcript spend since local midnight, by provider. */
	today?: { byProvider: Record<string, number> };
	tokenfold?: TokenfoldSnapshot;
	/** Meter growth from the first reading of the local day (sinceMs) to the latest one (atMs), by provider. */
	meterToday?: Record<string, { spentUsd: number; sinceMs: number; atMs: number }>;
	openRouterKey?: OpenRouterKeyInfo;
	/** catalog: the public model list (opencode-go-catalog.ts); without it the built-in table sets the caps. */
	openCodeGo?: { plan: OpenCodeGoPlan; caps: Record<string, number>; models: string[]; catalog?: GoCatalogResult };
	/** By sizeKey(); covers the start of a cycle, before 5% is used. */
	lastSizes?: Record<string, WindowSize>;
	/** By sizeKey(): confirmed granted resets and decreases this machine saw in each window's readings. */
	resetEvidence?: Record<string, WindowEvidence>;
}

export interface ModelDollars {
	limitUsd: number;
	remainingUsd: number;
	/** OpenCode Go: the list's price factor now (DeepSeek costs 2x in peak hours), when above 1. */
	priceMultiplierNow?: number;
}

export interface WindowDollars {
	basis: "implied" | "plan cap";
	source: "tokenfold" | "local" | "plan table" | "opencode-go model list" | "agy-quota calibration";
	scope?: "all personal machines" | "this machine";
	/** The window governs only models of this family; its dollars say nothing about others. */
	modelFamily?: string;
	spentUsd?: number;
	limitUsd?: number;
	remainingUsd?: number;
	/** "earlier window": too little use in this cycle, so the size is a previous cycle's. */
	sizeFrom?: "earlier window";
	/** Spend starts at a granted reset found after a gap in the readings, so it misses some spend and the size can read low. */
	spendStartApprox?: true;
	perModel?: Record<string, ModelDollars>;
	dataAgeSeconds?: number;
	note?: string;
}

export interface BudgetDollars {
	basis: "meter";
	source: "provider";
	limitUsd: number;
	spentUsd: number;
	remainingUsd: number;
	resetsAt: string;
	resetsAtLocal: string;
	resetApprox?: boolean;
	calendarDaysLeft: number;
	businessDaysLeft: number;
	/** What remains, from the start of today, spread over the business days left. */
	perBusinessDayUsd?: number;
	/** The meter's growth since its first reading today, in the provider's own dollars. */
	meterSpentTodayUsd?: number;
	meterSpentTodaySinceLocal?: string;
	/** Today's share minus today's meter spend; negative when today is over its share. */
	leftTodayUsd?: number;
	/** Meter growth per dollar of list-price spend on this machine over the same time. */
	meterPerListDollar?: number;
	note?: string;
}

export interface BalanceDollars {
	basis: "balance";
	source: "provider";
	balanceUsd: number;
	spentTodayUtcUsd?: number;
	keyLimitRemainingUsd?: number;
	budget?: OpenRouterBudget;
}

export type EntryDollars = WindowDollars | BudgetDollars | BalanceDollars;

const money = (value: number): number => Math.round(value * 100) / 100;
const ratio = (value: number): number => Math.round(value * 1000) / 1000;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

export function impliedLimitUsd(spentUsd: number, pctUsed: number): number | undefined {
	if (!finite(spentUsd) || !finite(pctUsed) || spentUsd <= 0 || pctUsed < MIN_PCT_FOR_IMPLIED) return undefined;
	return money(spentUsd / (pctUsed / 100));
}

const remainingOf = (limitUsd: number, pctUsed: number): number => money(Math.max(0, limitUsd * (100 - pctUsed) / 100));

export const sizeKey = (provider: string, entry: LimitEntry): string => `${provider}|${entry.key ?? entry.label}`;

const TOO_EARLY = `Under ${MIN_PCT_FOR_IMPLIED}% used: too little to size the window.`;

/**
 * The window's size and what remains, from this cycle's evidence or, early in
 * a cycle, from the last size seen. Without either, only spend is known.
 */
function sizing(limitUsd: number | undefined, pct: number, last: WindowSize | undefined, now: number): Partial<WindowDollars> {
	if (limitUsd !== undefined) return { limitUsd, remainingUsd: remainingOf(limitUsd, pct) };
	if (last && now - last.atMs <= LAST_SIZE_MAX_AGE_MS) {
		return {
			limitUsd: last.limitUsd,
			remainingUsd: remainingOf(last.limitUsd, pct),
			sizeFrom: "earlier window",
			note: `Under ${MIN_PCT_FOR_IMPLIED}% used, so the size is the last one seen, ${Math.round((now - last.atMs) / 60_000)} min ago.`,
		};
	}
	return { note: TOO_EARLY };
}
function tokenfoldWindow(provider: string, entry: LimitEntry, inputs: DollarInputs): TokenfoldWindow | undefined {
	// Tokenfold's windows are the personal Claude account's, across all models.
	if (provider !== "anthropic" || entry.modelFamily || !inputs.tokenfold) return undefined;
	if (entry.windowSeconds === FIVE_HOURS_S) return inputs.tokenfold.fiveHour;
	if (entry.windowSeconds === SEVEN_DAYS_S) return inputs.tokenfold.weekly;
	return undefined;
}

function fromTokenfold(window: TokenfoldWindow, pct: number, inputs: DollarInputs, last: WindowSize | undefined): WindowDollars {
	const tokenfold = inputs.tokenfold!;
	const limitUsd = window.impliedLimitUsd ?? impliedLimitUsd(window.spendUsd, window.pctUsed);
	const ageFrom = tokenfold.updatedAtMs ?? tokenfold.fetchedAtMs;
	const { note, ...size } = sizing(limitUsd, pct, last, inputs.now);
	return {
		basis: "implied",
		source: "tokenfold",
		scope: "all personal machines",
		spentUsd: money(window.spendUsd),
		...size,
		dataAgeSeconds: Math.max(0, Math.round((inputs.now - ageFrom) / 1000)),
		...(note ? { note } : {}),
	};
}

/** Tokenfold's window for this entry's length and cycle, family windows included. */
function tokenfoldCycle(provider: string, entry: LimitEntry, inputs: DollarInputs): TokenfoldWindow | undefined {
	if (provider !== "anthropic" || !inputs.tokenfold || !finite(entry.resetMs)) return undefined;
	const window = entry.windowSeconds === FIVE_HOURS_S ? inputs.tokenfold.fiveHour
		: entry.windowSeconds === SEVEN_DAYS_S ? inputs.tokenfold.weekly : undefined;
	return window && Math.abs(window.resetsAtMs - entry.resetMs) <= TOKENFOLD_RESET_TOLERANCE_MS ? window : undefined;
}

/** What this machine saw in this entry's cycle. */
function evidence(provider: string, entry: LimitEntry, inputs: DollarInputs): WindowEvidence | undefined {
	const seen = inputs.resetEvidence?.[sizeKey(provider, entry)];
	return seen && finite(entry.resetMs) && sameReset(seen.resetMs, entry.resetMs) ? seen : undefined;
}

const cycleStart = (entry: LimitEntry): number => (entry.resetMs as number) - (entry.windowSeconds as number) * 1000;

/**
 * Tokenfold's start for this window. A family window has its own bucket in
 * Tokenfold, and the /api/ha weekly start belongs to seven_day. Like
 * Tokenfold's corroborated_resets, it applies to the family only when the
 * family's own readings fell across that time.
 */
function tokenfoldStart(provider: string, entry: LimitEntry, inputs: DollarInputs, seen: WindowEvidence | undefined): number | undefined {
	const start = tokenfoldCycle(provider, entry, inputs)?.windowStartMs;
	if (start === undefined || !entry.modelFamily) return start;
	const fell = (seen?.drops ?? []).some((drop) =>
		drop.fromMs - TOKENFOLD_RESET_TOLERANCE_MS <= start && start <= drop.atMs + TOKENFOLD_RESET_TOLERANCE_MS);
	return fell ? start : undefined;
}

/**
 * A confirmed reset seen here that Tokenfold's start (or, without one, the
 * cycle start) does not cover. An approximate reset happened at an unknown
 * time after lastHighMs, so a start inside the reading gap is the exact time
 * of the same reset (2026-10-12: Pi was off at the 02:22 grant). Only a start
 * before the gap leaves the reset uncovered.
 */
function laterGrant(seen: WindowEvidence | undefined, startMs: number) {
	const grant = seen?.grant;
	if (!grant) return undefined;
	const earliest = grant.approximate ? grant.lastHighMs : grant.startMs;
	return earliest - startMs > TOKENFOLD_RESET_TOLERANCE_MS ? grant : undefined;
}

/**
 * Where local spend starts: the latest of the cycle start, Tokenfold's start
 * and a confirmed reset seen here. Tokenfold's exact start wins over a
 * reset seen here within the tolerance. grantedAtMs is set only for a start
 * well after the cycle start: Tokenfold also moves its start by a poll or two
 * at a normal rollover, which is not a granted reset.
 */
function localStart(provider: string, entry: LimitEntry, inputs: DollarInputs): { sinceMs: number; grantedAtMs?: number; approx?: { fromMs: number; toMs: number } } {
	const base = cycleStart(entry);
	const seen = evidence(provider, entry, inputs);
	const tokenfold = Math.max(base, tokenfoldStart(provider, entry, inputs, seen) ?? base);
	const grant = laterGrant(seen, tokenfold);
	const sinceMs = grant ? grant.startMs : tokenfold;
	return {
		sinceMs,
		...(sinceMs - base > TOKENFOLD_RESET_TOLERANCE_MS ? { grantedAtMs: sinceMs } : {}),
		...(grant?.approximate ? { approx: { fromMs: grant.lastHighMs, toMs: grant.startMs } } : {}),
	};
}

type LocalReason = "tokenfold other cycle" | "tokenfold before grant" | undefined;

function fromLocal(provider: string, entry: LimitEntry, inputs: DollarInputs, reason: LocalReason, last: WindowSize | undefined): WindowDollars | undefined {
	const { windowSeconds, resetMs, usedPct } = entry;
	if (!inputs.spend || !finite(windowSeconds) || !finite(resetMs) || !finite(usedPct)) return undefined;
	const { sinceMs, grantedAtMs, approx } = localStart(provider, entry, inputs);
	// The percent is from the reading's time, so the spend that sizes it stops there too.
	const readAt = finite(entry.sampledMs) ? Math.min(inputs.now, entry.sampledMs) : inputs.now;
	const query: SpendQuery = {
		provider, sinceMs, untilMs: readAt,
		...(entry.modelFamily ? { family: entry.modelFamily } : {}),
	};
	const spentUsd = money(inputs.spend(query));
	const { note, ...size } = sizing(impliedLimitUsd(spentUsd, usedPct), usedPct, last, inputs.now);
	const grantedAt = grantedAtMs !== undefined ? localTime(grantedAtMs, inputs.timeZone) : "";
	const notes = [
		reason === "tokenfold other cycle" ? "Tokenfold reports another window cycle, so this uses local spend." : "",
		reason === "tokenfold before grant" ? `Tokenfold counts spend from before the granted reset at ${localTime(sinceMs, inputs.timeZone)}, so this uses local spend since then.` : "",
		reason !== "tokenfold before grant" && grantedAt ? `Counts spend since the granted reset at ${grantedAt}.` : "",
		approx ? `The granted reset came between ${localTime(approx.fromMs, inputs.timeZone)} and ${localTime(approx.toMs, inputs.timeZone)}, when no readings were taken. Spend in that time is not counted, so the size can read low.` : "",
		note ?? "",
		size.limitUsd !== undefined ? "Counts spend on this machine only; use on other machines makes the limit read low." : "",
	].filter(Boolean);
	return {
		basis: "implied",
		source: "local",
		scope: "this machine",
		...(entry.modelFamily ? { modelFamily: entry.modelFamily } : {}),
		spentUsd,
		...size,
		...(approx ? { spendStartApprox: true as const } : {}),
		note: notes.join(" "),
	};
}

/** A settings override, then the live list (when there is one), then the built-in table. */
function goMonthlyCap(model: string, config: NonNullable<DollarInputs["openCodeGo"]>): number | undefined {
	const catalog = config.catalog?.catalog;
	if (!catalog) return openCodeGoMonthlyCap(model, config.plan, config.caps);
	const override = config.caps[model];
	if (finite(override) && override > 0) return override;
	// A model that the live list does not have gets no cap: the table's figure for it can be months old.
	return catalog.models[model]?.monthly[config.plan];
}

function goModelDollars(model: string, monthly: number, share: number, usedPct: number, config: NonNullable<DollarInputs["openCodeGo"]>, now: number): ModelDollars {
	const limitUsd = money(monthly * share);
	const factor = activeMultiplier(config.catalog?.catalog?.models[model]?.multipliers, now);
	return { limitUsd, remainingUsd: remainingOf(limitUsd, usedPct), ...(factor !== undefined && factor > 1 ? { priceMultiplierNow: factor } : {}) };
}

function goSourceNote(config: NonNullable<DollarInputs["openCodeGo"]>, timeZone: string): string {
	const result = config.catalog;
	if (!result?.catalog) return "";
	const read = localTime(result.catalog.readAtMs, timeZone);
	return result.stale ? `Caps from the OpenCode Go model list read ${read}; the last fetch failed (${result.error ?? "error"}).` : `Caps from the OpenCode Go model list read ${read}.`;
}

function openCodeGoDollars(entry: LimitEntry, inputs: DollarInputs): WindowDollars | undefined {
	const share = OPENCODE_GO_WINDOW_SHARE[entry.key ?? ""];
	const config = inputs.openCodeGo;
	if (share === undefined || !config || !finite(entry.usedPct)) return undefined;
	const perModel: Record<string, ModelDollars> = {};
	const unknown: string[] = [];
	// The plan's one allowance covers every listed model, so each gets a figure, not only the ones in use.
	const listed = Object.keys(config.catalog?.catalog?.models ?? {});
	for (const model of [...new Set([...config.models, ...listed])]) {
		const monthly = goMonthlyCap(model, config);
		if (monthly === undefined) {
			unknown.push(model);
			continue;
		}
		perModel[model] = goModelDollars(model, monthly, share, entry.usedPct, config, inputs.now);
	}
	if (Object.keys(perModel).length === 0 && unknown.length === 0) return undefined;
	const notes = [unknown.length ? `No published cap for: ${unknown.join(", ")}.` : "", goSourceNote(config, inputs.timeZone)].filter(Boolean);
	return {
		basis: "plan cap",
		source: config.catalog?.catalog ? "opencode-go model list" : "plan table",
		perModel,
		...(notes.length ? { note: notes.join(" ") } : {}),
	};
}

/**
 * Antigravity windows are sized by agy-quota's calibration tasks, not by Pi
 * transcripts (Pi does not run agy). Each group's windows bind only that
 * group's models, so the figures go under perModel by group: the summary then
 * keeps one tightest figure per group, not one for the whole provider.
 */
function antigravityDollars(entry: LimitEntry, now: number): WindowDollars | undefined {
	if (!finite(entry.usedPct)) return undefined;
	// A kept reading (the file stopped parsing) keeps no dollars: the poll that marks it stale never ran.
	if (!finite(entry.sampledMs) || now - entry.sampledMs > ANTIGRAVITY_STALE_READING_MS) return undefined;
	const limitUsd = entry.calibratedLimitUsd;
	if (!finite(limitUsd) || limitUsd <= 0) {
		// Sizeless, so the summary lists it in unsizedWindows instead of leaving it out.
		return {
			basis: "implied",
			source: "agy-quota calibration",
			note: `No agy-quota calibration for this window yet, and it is ${entry.usedPct}% used. Other windows of its group can show more headroom than this one has.`,
		};
	}
	const group = entry.label.slice(entry.label.indexOf("-") + 1) || entry.label;
	const size = { limitUsd: money(limitUsd), remainingUsd: remainingOf(limitUsd, entry.usedPct) };
	const samples = entry.calibrationSamples ?? 1;
	return {
		basis: "implied",
		source: "agy-quota calibration",
		spentUsd: money(limitUsd * entry.usedPct / 100),
		...size,
		perModel: { [group]: size },
		note: `Size from ${samples} agy-quota calibration task${samples === 1 ? "" : "s"} at API list price (cost / fraction used). It moves with the model mix. perModel keys are model groups.`,
	};
}

function windowDollars(provider: string, entry: LimitEntry, inputs: DollarInputs): WindowDollars | undefined {
	// Claude Code's last reading can read high; a size implied from it would be wrong.
	if (!finite(entry.usedPct) || entry.approximate) return undefined;
	if (provider === "opencode-go") return openCodeGoDollars(entry, inputs);
	if (provider === ANTIGRAVITY_PROVIDER) return antigravityDollars(entry, inputs.now);
	const window = tokenfoldWindow(provider, entry, inputs);
	const matches = !!window && finite(entry.resetMs) && Math.abs(window.resetsAtMs - entry.resetMs) <= TOKENFOLD_RESET_TOLERANCE_MS;
	const last = inputs.lastSizes?.[sizeKey(provider, entry)];
	if (window && matches) {
		// Tokenfold's spend counts from its window_start (an older Tokenfold: from the cycle start). A later
		// confirmed reset seen here means that spend includes usage the reset voided.
		const start = Math.max(cycleStart(entry), window.windowStartMs ?? -Infinity);
		if (!laterGrant(evidence(provider, entry, inputs), start)) return fromTokenfold(window, entry.usedPct, inputs, last);
		return fromLocal(provider, entry, inputs, "tokenfold before grant", last);
	}
	return fromLocal(provider, entry, inputs, window ? "tokenfold other cycle" : undefined, last);
}

/** Below this list-price spend, the meter's cent rounding and poll timing swamp the ratio. */
export const MIN_LIST_USD_FOR_RATIO = 5;
/** A ratio inside this band is list price within noise and gets no note. */
const RATIO_BAND = { low: 0.9, high: 1.1 };
/** Spend before the first meter reading under this amount is not worth a note. */
const MIN_UNMETERED_USD = 1;

const cents = (value: number): string => `$${value.toFixed(2)}`;

/**
 * The meter can charge a stable fraction of list price (2026-11-10: 0.76 on a
 * Claude Enterprise meter, over three intervals). Subagent maxCost and costs
 * are list price, so an agent that sizes a cap from meter dollars must divide
 * by this. Spend on other machines raises the meter, so the ratio is an upper bound.
 */
function meterVsList(provider: string, today: { spentUsd: number; sinceMs: number; atMs: number }, inputs: DollarInputs): { meterPerListDollar?: number; note?: string } {
	if (!inputs.spend) return {};
	const listUsd = inputs.spend({ provider, sinceMs: today.sinceMs, untilMs: today.atMs });
	const perList = listUsd >= MIN_LIST_USD_FOR_RATIO ? ratio(today.spentUsd / listUsd) : undefined;
	const unmeteredUsd = inputs.spend({ provider, sinceMs: localDayStartMs(inputs.now, inputs.timeZone), untilMs: today.sinceMs });
	const first = localTime(today.sinceMs, inputs.timeZone);
	const notes = [
		perList !== undefined && (perList < RATIO_BAND.low || perList > RATIO_BAND.high)
			? `Since the first meter reading today (${first}), the meter grew ${cents(today.spentUsd)} and this machine recorded ${cents(listUsd)} at list price: the meter charges about ${Math.round(perList * 100)}% of list price. Use the meter figures for this budget. Subagent maxCost and costs are list price: a cap of X meter dollars is maxCost X / ${perList}. Use on other machines makes this ratio read high.`
			: "",
		unmeteredUsd >= MIN_UNMETERED_USD
			? `Before the first meter reading today (${first}), this machine spent ${cents(unmeteredUsd)} at list price${perList !== undefined ? ` (about ${cents(unmeteredUsd * perList)} on the meter)` : ""}. meterSpentTodayUsd and leftTodayUsd do not include it.`
			: "",
	].filter(Boolean);
	return {
		...(perList !== undefined ? { meterPerListDollar: perList } : {}),
		...(notes.length ? { note: notes.join(" ") } : {}),
	};
}

function budgetDollars(provider: string, entry: LimitEntry, inputs: DollarInputs): BudgetDollars | undefined {
	const { usedUsd, limitUsd } = entry;
	if (!finite(usedUsd) || !finite(limitUsd) || limitUsd <= 0) return undefined;
	const { now, timeZone } = inputs;
	// A reset outside the Date range would make every date call below throw.
	const validReset = finite(entry.resetMs) && Number.isFinite(new Date(entry.resetMs).getTime());
	const resetMs = validReset ? entry.resetMs as number : nextUtcMonthStartMs(now);
	const remainingUsd = money(Math.max(0, limitUsd - usedUsd));
	const businessDays = businessDaysLeft(now, resetMs, timeZone);
	const today = inputs.meterToday?.[provider];
	const workday = isBusinessDay(now, timeZone);
	// Today's spend goes back into the pot so the share is fixed for the whole day.
	const pot = remainingUsd + (today && workday ? today.spentUsd : 0);
	const perBusinessDayUsd = businessDays > 0 ? money(pot / businessDays) : undefined;
	return {
		basis: "meter",
		source: "provider",
		limitUsd: money(limitUsd),
		spentUsd: money(usedUsd),
		remainingUsd,
		resetsAt: new Date(resetMs).toISOString(),
		resetsAtLocal: localTime(resetMs, timeZone),
		...(entry.resetApprox || !validReset ? { resetApprox: true } : {}),
		calendarDaysLeft: calendarDaysLeft(now, resetMs, timeZone),
		businessDaysLeft: businessDays,
		...(perBusinessDayUsd !== undefined ? { perBusinessDayUsd } : {}),
		...(today ? { meterSpentTodayUsd: money(today.spentUsd), meterSpentTodaySinceLocal: localTime(today.sinceMs, timeZone) } : {}),
		...(today && workday && perBusinessDayUsd !== undefined ? { leftTodayUsd: money(perBusinessDayUsd - today.spentUsd) } : {}),
		...(today ? meterVsList(provider, today, inputs) : {}),
	};
}

function balanceDollars(provider: string, entry: LimitEntry, inputs: DollarInputs): BalanceDollars | undefined {
	if (!finite(entry.balanceUsd)) return undefined;
	const key = provider === "openrouter" ? inputs.openRouterKey : undefined;
	return {
		basis: "balance",
		source: "provider",
		balanceUsd: money(entry.balanceUsd),
		...(finite(key?.usageDailyUsd) ? { spentTodayUtcUsd: money(key.usageDailyUsd) } : {}),
		...(finite(key?.limitRemainingUsd) ? { keyLimitRemainingUsd: money(key.limitRemainingUsd) } : {}),
		...(key?.effectiveBudget ? { budget: key.effectiveBudget } : {}),
	};
}

export function entryDollars(provider: string, entry: LimitEntry, inputs: DollarInputs): EntryDollars | undefined {
	const kind = entry.kind ?? (entry.usedPct !== undefined ? "window" : undefined);
	if (kind === "window") return windowDollars(provider, entry, inputs);
	if (kind === "budget") return budgetDollars(provider, entry, inputs);
	if (kind === "credits") return balanceDollars(provider, entry, inputs);
	return undefined;
}

export interface ProviderDollars {
	/** This machine's spend today at API list price, from the session files. */
	listSpentTodayUsd?: number;
	/** The tightest applicable window's remaining dollars. */
	remainingUsd?: number;
	bindingWindow?: string;
	/** Windows too early in their cycle to size: remainingUsd does not cover them. */
	unsizedWindows?: string[];
	/** OpenCode Go: the tightest window per model. Antigravity: per model group, 0 for a group with an exhausted window. */
	remainingUsdByModel?: Record<string, number>;
	/** Antigravity: every window, sized or not, by label. */
	windows?: Record<string, { usedPct?: number; status?: string }>;
	/** Antigravity: the windows that refuse their group's models now. */
	exhausted?: string[];
}

export interface DollarsSummary {
	date: string;
	timeZone: string;
	listSpentTodayThisMachineUsd: number;
	listSpentTodayAllPersonalMachinesUsd?: number;
	providers: Record<string, ProviderDollars>;
	notes: string[];
}

export interface SummaryLimit {
	provider: string;
	window: string;
	applies: boolean;
	usedPct?: number;
	status?: string;
	dollars?: EntryDollars;
}

const BASE_NOTES = [
	"Spend is the API list price of the tokens used, from the model catalog, not a bill; meters and balances are the provider's own amounts, and a meter can charge less than list price (meterPerListDollar). For a meter budget, use the meter figures (meterSpentTodayUsd, leftTodayUsd), not the list* figures.",
	"Subagent maxCost and the cost of a finished subagent are list price.",
	"Subscription windows report percent only: their dollar size is implied by spend in the window divided by the percent used, and moves with the model mix.",
];

/** Antigravity sizes are per model group (antigravityDollars), so the summary has no provider-wide remainingUsd. */
export const ANTIGRAVITY_SUMMARY_NOTE = "antigravity: remainingUsdByModel keys are agy model groups (gemini, claude-gpt, argon), not model ids, and there is no provider-wide remainingUsd. Size an agy task from its group's figure; a group with a window in exhausted has 0. windows gives every window's usedPct and status; a window in unsizedWindows (no calibration yet) can have less headroom than its group's figure.";

/** Every Antigravity window's percent and status, the exhausted ones, and 0 left for their groups: an empty window refuses its group whatever its size. */
function antigravityStatus(provider: ProviderDollars, limits: readonly SummaryLimit[]): ProviderDollars {
	const windows = Object.fromEntries(limits.map((limit) => [limit.window, {
		...(limit.usedPct !== undefined ? { usedPct: limit.usedPct } : {}),
		...(limit.status !== undefined ? { status: limit.status } : {}),
	}]));
	const exhausted = limits.filter((limit) => limit.status === "exhausted").map((limit) => limit.window);
	const byModel = { ...provider.remainingUsdByModel };
	for (const window of exhausted) byModel[window.slice(window.indexOf("-") + 1) || window] = 0;
	return {
		...provider,
		...(Object.keys(byModel).length ? { remainingUsdByModel: byModel } : {}),
		windows,
		...(exhausted.length ? { exhausted } : {}),
	};
}

function tightest(provider: ProviderDollars, window: string, dollars: WindowDollars): ProviderDollars {
	if (dollars.perModel) {
		const byModel = { ...provider.remainingUsdByModel };
		for (const [model, figures] of Object.entries(dollars.perModel)) {
			byModel[model] = Math.min(byModel[model] ?? Infinity, figures.remainingUsd);
		}
		return { ...provider, remainingUsdByModel: byModel };
	}
	if (!finite(dollars.remainingUsd)) return { ...provider, unsizedWindows: [...provider.unsizedWindows ?? [], window] };
	if (finite(provider.remainingUsd) && provider.remainingUsd <= dollars.remainingUsd) return provider;
	return { ...provider, remainingUsd: dollars.remainingUsd, bindingWindow: window };
}

/**
 * Model-scoped windows (7d-fable) bind only their family, so they stay out of
 * a provider's summary unless they govern the active model. OpenCode Go
 * windows bind every model, active or not.
 */
export function dollarsSummary(limits: readonly SummaryLimit[], inputs: DollarInputs): DollarsSummary {
	const providers: Record<string, ProviderDollars> = {};
	for (const [provider, usd] of Object.entries(inputs.today?.byProvider ?? {})) {
		if (usd > 0) providers[provider] = { listSpentTodayUsd: money(usd) };
	}
	for (const limit of limits) {
		const dollars = limit.dollars;
		if (!dollars || dollars.basis === "meter" || dollars.basis === "balance") continue;
		// A family window sized from that family's spend must not budget other models.
		if (dollars.modelFamily && !limit.applies) continue;
		if (!limit.applies && !dollars.perModel && limits.some((other) => other.provider === limit.provider && other.applies)) continue;
		providers[limit.provider] = tightest(providers[limit.provider] ?? {}, limit.window, dollars);
	}
	const agy = limits.filter((limit) => limit.provider === ANTIGRAVITY_PROVIDER);
	if (agy.length) providers[ANTIGRAVITY_PROVIDER] = antigravityStatus(providers[ANTIGRAVITY_PROVIDER] ?? {}, agy);
	const thisMachine = Object.values(inputs.today?.byProvider ?? {}).reduce((total, usd) => total + usd, 0);
	return {
		date: localDateKey(inputs.now, inputs.timeZone),
		timeZone: inputs.timeZone,
		listSpentTodayThisMachineUsd: money(thisMachine),
		...(finite(inputs.tokenfold?.costTodayUsd) ? { listSpentTodayAllPersonalMachinesUsd: money(inputs.tokenfold.costTodayUsd) } : {}),
		providers,
		notes: providers[ANTIGRAVITY_PROVIDER] ? [...BASE_NOTES, ANTIGRAVITY_SUMMARY_NOTE] : [...BASE_NOTES],
	};
}
