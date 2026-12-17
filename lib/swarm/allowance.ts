/**
 * How much of each provider's 5-hour window a swarm run uses, for its caps
 * (caps.ts) and its plan (plan.ts).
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
 */
import { join } from "node:path";
import { readSection } from "../extras-config.ts";
import { sharedLimitStore } from "../limit-store.ts";
import { activeMultiplier, createGoCatalogSource, type GoCatalog } from "../usage-dollars/opencode-go-catalog.ts";
import { OPENCODE_GO_WINDOW_SHARE, openCodeGoMonthlyCap } from "../usage-dollars/opencode-go.ts";
import { normalizeDollarsConfig } from "../usage-dollars/sources.ts";
import type { LimitEntry } from "../status-plus-logic.ts";
import type { SwarmConfig } from "./config.ts";

/** Go allowance units per list dollar, measured from allowance/list-cost ratios. */
export const ALLOWANCE_PER_LIST_DOLLAR: Readonly<Record<string, number>> = { "deepseek-v4.1-flash": 0.6 };
const DEFAULT_RATIO = 0.6;
/** Used when no list or table knows the model: about 60 units a month on this account (derived 2026-12-16). */
export const FALLBACK_MONTHLY_UNITS = 60;
const WINDOW_SHARE = OPENCODE_GO_WINDOW_SHARE.rolling ?? 0.2;
/** Units a small worker (about 12 short turns) uses, for the plan's estimate: a median 60-turn run used about 0.043. */
export const UNITS_PER_TURN = 0.0008;
const FIVE_HOURS_S = 5 * 3600;

export interface GoWindow {
	/** Allowance units in one 5-hour window. */
	readonly units: number;
	readonly source: "config" | "model list" | "built-in table" | "default";
	/** The peak-hour price factor now (2 during OpenCode's peak hours). */
	readonly multiplier: number;
}

const modelId = (ref: string): string => ref.slice(ref.indexOf("/") + 1);
export const ratioFor = (ref: string): number => ALLOWANCE_PER_LIST_DOLLAR[modelId(ref)] ?? DEFAULT_RATIO;

/** The window size for `model` from what is known now. */
export function goWindow(config: Pick<SwarmConfig, "goWindowUnits">, model: string, known: { catalog?: GoCatalog; plan: string; caps: Record<string, number>; now: number }): GoWindow {
	const id = modelId(model);
	const listed = known.catalog?.models[id];
	const multiplier = activeMultiplier(listed?.multipliers, known.now) ?? 1;
	if (config.goWindowUnits !== undefined) return { units: config.goWindowUnits, source: "config", multiplier };
	const fromList = known.caps[id] ?? listed?.monthly[known.plan];
	const table = fromList === undefined ? openCodeGoMonthlyCap(id, known.plan === "go-plus" ? "go-plus" : "go", known.caps) : undefined;
	const monthly = fromList ?? table;
	if (monthly === undefined) return { units: FALLBACK_MONTHLY_UNITS * WINDOW_SHARE, source: "default", multiplier };
	return { units: monthly * ratioFor(model) * WINDOW_SHARE, source: fromList !== undefined ? "model list" : "built-in table", multiplier };
}

/** The window for `model` as this machine knows it: the plan from usageDollars, the model list from its daily file. */
export async function readGoWindow(agentDir: string, config: SwarmConfig, model: string, now: number, fetchImpl: typeof fetch = fetch): Promise<GoWindow> {
	const { openCodeGo } = normalizeDollarsConfig(readSection("usageDollars"));
	const source = createGoCatalogSource({ file: join(agentDir, "usage-dollars", "opencode-go-models.json"), fetch: fetchImpl });
	const loaded = await source.load(now);
	return goWindow(config, model, { ...(loaded.catalog ? { catalog: loaded.catalog } : {}), plan: openCodeGo.plan, caps: openCodeGo.caps, now });
}

export interface UnitsUse { readonly model: string; readonly allowance?: number; readonly usage: { readonly cost: number } }

/** A Go worker's units: what its responses reported, else its list cost times the ratio and the peak factor. */
export function workerUnits(record: UnitsUse, multiplier = 1): { units: number; measured: boolean } {
	if (record.allowance !== undefined && record.allowance > 0) return { units: record.allowance, measured: true };
	return { units: record.usage.cost * ratioFor(record.model) * multiplier, measured: false };
}

/** The plan's estimate for `agents` workers of up to `maxTurns` replies each. */
export const estimateUnits = (agents: number, maxTurns: number, multiplier = 1): number => agents * maxTurns * UNITS_PER_TURN * multiplier;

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
