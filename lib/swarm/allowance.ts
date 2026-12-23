/**
 * How much of each provider's 5-hour window a swarm run uses, for its report
 * and its plan (plan.ts). No window stops a run by itself.
 *
 * Go: each worker's record sums the `usage.opencode.allowance` that its
 * responses reported (subagents/allowance-meter.ts). A response without the
 * field counts its list cost times the measured allowance per list dollar
 * (0.6 for deepseek-v4.1-flash, 2026-12-16), times the peak-hour factor. The
 * window is 20% of the monthly allowance: the model's monthly list-dollar
 * cap (the public model list, else the built-in table) times that ratio,
 * unless `swarm.goWindowUnits` gives a measured size.
 *
 * Other providers: the 5-hour window percent that Status Plus keeps in the
 * shared limit store.
 *
 * Peak hours (M4): OpenCode's model list gives each model's price factor by
 * time (`cost.multipliers`); for DeepSeek it is 2 on weekdays from 01:00 to
 * 04:00 and from 06:00 to 10:00 UTC. A list without them falls back to the
 * same rules for DeepSeek models (PEAK_RULES).
 */
import { join } from "node:path";
import { readSection } from "../extras-config.ts";
import { type LimitStore, sharedLimitStore } from "../limit-store.ts";
import { limitKey } from "../plan-billing.ts";
import { entryApplies, entryKind } from "../usage-guard-core.ts";
import { activeMultiplier, createGoCatalogSource, type GoCatalog } from "../usage-dollars/opencode-go-catalog.ts";
import { OPENCODE_GO_WINDOW_SHARE, openCodeGoMonthlyCap } from "../usage-dollars/opencode-go.ts";
import { normalizeDollarsConfig } from "../usage-dollars/sources.ts";
import type { LimitEntry } from "../status-plus-logic.ts";
import type { SwarmConfig } from "./config.ts";
import { providerKind } from "./models.ts";

/** Go allowance units per list dollar, measured from allowance/list-cost ratios. */
export const ALLOWANCE_PER_LIST_DOLLAR: Readonly<Record<string, number>> = { "deepseek-v4.1-flash": 0.6 };
const DEFAULT_RATIO = 0.6;
/** Used when no list or table knows the model: about 60 units a month on this account (derived 2026-12-16). */
export const FALLBACK_MONTHLY_UNITS = 60;
const WINDOW_SHARE = OPENCODE_GO_WINDOW_SHARE.rolling ?? 0.2;
const FIVE_HOURS_S = 5 * 3600;

export interface GoWindow {
	/** Allowance units in one 5-hour window. */
	readonly units: number;
	readonly source: "config" | "model list" | "built-in table" | "default";
	/** The peak-hour price factor now (2 during OpenCode's peak hours). */
	readonly multiplier: number;
	/** The price-factor rules in the model list's grammar, when known (M4): the factor at another time, and the plan's warning. */
	readonly rules?: readonly unknown[];
	/** The rules of each Go model that the run may use, by id, for those that have them (review M4 round 1, L4): each worker's own factor. */
	readonly models?: Readonly<Record<string, readonly unknown[]>>;
}

/** OpenCode's peak hours for DeepSeek, as its model list gave them on 2026-12-16: weekdays 01:00 to 04:00 and 06:00 to 10:00 UTC, 2x. */
export const PEAK_RULES: readonly unknown[] = [{
	when: { utc_days: { in: ["mon", "tue", "wed", "thu", "fri"] }, any: [{ all: [{ utc_hours: { gte: "01:00" } }, { utc_hours: { lt: "04:00" } }] }, { all: [{ utc_hours: { gte: "06:00" } }, { utc_hours: { lt: "10:00" } }] }] },
	factor: 2,
}];
const PEAK_SCHEDULE = "weekdays 01:00 to 04:00 and 06:00 to 10:00 UTC";
const MINUTE = 60_000;

/** The rules for `id`: the model list's, else the built-in DeepSeek ones. */
const rulesFor = (id: string, listed: unknown[] | undefined): readonly unknown[] | undefined => listed ?? (id.startsWith("deepseek-") ? PEAK_RULES : undefined);

/** The price factor at `now`: from the rules when known, else the factor at the run's start. */
export function multiplierAt(window: GoWindow, now: number): number {
	return window.rules ? activeMultiplier([...window.rules], now) ?? window.multiplier : window.multiplier;
}

/** A Go worker's price factor at `now`: its own model's rules when the window knows the run's models, else the window's factor. */
export function workerMultiplier(window: GoWindow, ref: string, now: number): number {
	if (!window.models) return multiplierAt(window, now);
	const id = modelId(ref);
	const rules = window.models[id] ?? rulesFor(id, undefined);
	return rules ? activeMultiplier([...rules], now) ?? 1 : 1;
}

const clock = (ms: number): string => `${new Date(ms).toISOString().slice(11, 16)} UTC`;

/** The first minute from `from` to `to` whose factor `test` accepts, or undefined. */
function firstMinute(window: GoWindow, from: number, to: number, test: (factor: number) => boolean): number | undefined {
	for (let at = Math.ceil(from / MINUTE) * MINUTE; at <= to; at += MINUTE) if (test(multiplierAt(window, at))) return at;
	return undefined;
}

/** Peak hours that start later than this are no warning of the plan. */
const PEAK_SOON_MINUTES = 60;

/** The plan's peak-hour warning (M4): in peak hours now and until when, or their start within the hour, if the run lasts until then; undefined otherwise. */
export function peakText(window: GoWindow, now: number, wallMinutes = PEAK_SOON_MINUTES): string | undefined {
	const factor = multiplierAt(window, now);
	if (!window.rules) return factor > 1 ? `OpenCode peak hours now: Go counts each token ${factor} times.` : undefined;
	const schedule = JSON.stringify(window.rules) === JSON.stringify(PEAK_RULES) ? ` (${PEAK_SCHEDULE})` : " (from OpenCode's model list)";
	if (factor > 1) {
		const end = firstMinute(window, now + 1, now + 24 * 60 * MINUTE, (at) => at <= 1);
		return `OpenCode peak hours now${schedule}: Go counts each token ${factor} times${end === undefined ? "" : ` until ${clock(end)}`}.`;
	}
	const start = firstMinute(window, now + 1, now + Math.min(wallMinutes, PEAK_SOON_MINUTES) * MINUTE, (at) => at > 1);
	if (start === undefined) return undefined;
	return `OpenCode peak hours start at ${clock(start)}, in ${Math.round((start - now) / MINUTE)} min${schedule}: Go then counts each token ${multiplierAt(window, start)} times.`;
}

const modelId = (ref: string): string => ref.slice(ref.indexOf("/") + 1);
export const ratioFor = (ref: string): number => ALLOWANCE_PER_LIST_DOLLAR[modelId(ref)] ?? DEFAULT_RATIO;

/** The window size for `model` from what is known now. */
export function goWindow(config: Pick<SwarmConfig, "goWindowUnits">, model: string, known: { catalog?: GoCatalog; plan: string; caps: Record<string, number>; now: number; models?: readonly string[] }): GoWindow {
	const id = modelId(model);
	const listed = known.catalog?.models[id];
	const rules = rulesFor(id, listed?.multipliers);
	const multiplier = activeMultiplier(rules ? [...rules] : undefined, known.now) ?? 1;
	const peak = { multiplier, ...(rules ? { rules } : {}), ...(known.models ? { models: modelRules(known.models, known.catalog) } : {}) };
	if (config.goWindowUnits !== undefined) return { units: config.goWindowUnits, source: "config", ...peak };
	const fromList = known.caps[id] ?? listed?.monthly[known.plan];
	const table = fromList === undefined ? openCodeGoMonthlyCap(id, known.plan === "go-plus" ? "go-plus" : "go", known.caps) : undefined;
	const monthly = fromList ?? table;
	if (monthly === undefined) return { units: FALLBACK_MONTHLY_UNITS * WINDOW_SHARE, source: "default", ...peak };
	return { units: monthly * ratioFor(model) * WINDOW_SHARE, source: fromList !== undefined ? "model list" : "built-in table", ...peak };
}

/** The peak rules of each Go model in `refs` that has them, by id. */
function modelRules(refs: readonly string[], catalog: GoCatalog | undefined): Record<string, readonly unknown[]> {
	const out: Record<string, readonly unknown[]> = {};
	for (const ref of refs.filter((candidate) => providerKind(candidate) === "go")) {
		const id = modelId(ref);
		const rules = rulesFor(id, catalog?.models[id]?.multipliers);
		if (rules) out[id] = rules;
	}
	return out;
}

/** The window for `model` as this machine knows it: the plan from usageDollars, the model list from its daily file. */
export async function readGoWindow(agentDir: string, config: SwarmConfig, model: string, now: number, fetchImpl: typeof fetch = fetch): Promise<GoWindow> {
	const { openCodeGo } = normalizeDollarsConfig(readSection("usageDollars"));
	const source = createGoCatalogSource({ file: join(agentDir, "usage-dollars", "opencode-go-models.json"), fetch: fetchImpl });
	const loaded = await source.load(now);
	return goWindow(config, model, { ...(loaded.catalog ? { catalog: loaded.catalog } : {}), plan: openCodeGo.plan, caps: openCodeGo.caps, now, models: config.models });
}

/** Decimals that show units beside their cap: two, or four when the cap is under 0.1 units (a script's small cap, M4). */
export const unitDecimals = (cap: number | undefined): number => (cap !== undefined && cap < 0.1 ? 4 : 2);

/** Whether an entry is a whole-provider 5-hour window. */
function fiveHour(entry: LimitEntry): boolean {
	if (entry.modelFamily) return false;
	return entry.windowSeconds === FIVE_HOURS_S || entry.key === "five_hour" || entry.key === "rolling" || entry.label === "5h";
}

/** The provider's 5-hour window percent from the shared limit store, or undefined without a fresh reading. */
export function windowPct(provider: string, now: number, read = (id: string) => sharedLimitStore().get(id)): number | undefined {
	const snapshot = read(provider);
	const entry = snapshot?.entries.find((candidate) => fiveHour(candidate) && (candidate.usedPct !== undefined || candidate.exhausted));
	if (!entry) return undefined;
	const reset = (entry as { resetMs?: number }).resetMs;
	if (reset !== undefined && reset <= now) return undefined;
	return entry.exhausted ? 100 : entry.usedPct;
}

/**
 * When a used-up plan has room for `model` again, from the readings that the
 * footer keeps: the last reset of the windows that are full now. For a refusal
 * that names no reset; when no full window is known, it asks for a new
 * reading, for the next refusal.
 */
export function limitReset(model: string, now: number, store: Pick<LimitStore, "get" | "refresh"> = sharedLimitStore(), warn: (message: string) => void = console.warn): number | undefined {
	const provider = limitKey(model.slice(0, model.indexOf("/")));
	const id = model.slice(model.indexOf("/") + 1);
	const resets = (store.get(provider)?.entries ?? []).filter((entry) => entryKind(entry) === "window" && entryApplies(entry, { provider, id }) && (entry.exhausted === true || (entry.exhausted === undefined && (entry.usedPct ?? 0) >= 100)))
		.flatMap(({ resetMs }) => (resetMs !== undefined && resetMs > now ? [resetMs] : []));
	if (resets.length > 0) return Math.max(...resets);
	store.refresh(provider, false).catch((error: unknown) => warn(`swarm: could not read the usage windows of ${provider} (${error instanceof Error ? error.message : String(error)}).`));
	return undefined;
}
