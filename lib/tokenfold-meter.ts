/**
 * The Claude monthly budget from a Tokenfold server (GET /api/enterprise-meter),
 * for the footer of a machine with no Meridian proxy. Since 0.48.0 a proxy's
 * quota route is the only other source of this budget: reply headers carry no
 * dollars, and the claude-code provider sends no headers at all. A proxy stays
 * the first source; status-plus asks Tokenfold only when the anthropic family
 * has no proxy poll. Every input is untrusted and validated.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { readSection } from "./extras-config.ts";
import { readKeyFile, tokenfoldUrl, type FetchLike } from "./usage-dollars/sources.ts";
import { formatMoney, type LimitEntry } from "./status-plus-logic.ts";

/** pi-extras.json: statusPlus.tokenfoldMeter = { url, keyFile }. The key is Tokenfold's ingest key. */
const SECTION = "statusPlus";
const FIELD = "tokenfoldMeter";
const TIMEOUT_MS = 3000;
/** Tokenfold's meter reporter runs every 5 minutes; a faster read finds nothing new. */
export const TOKENFOLD_METER_INTERVAL_MS = 5 * 60_000;
/** After a failure, wait this long before the next try. */
export const TOKENFOLD_METER_RETRY_MS = 10 * 60_000;

export interface TokenfoldMeterConfig {
	url: string;
	keyFile: string;
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

export function readTokenfoldMeterConfig(file?: string): TokenfoldMeterConfig | undefined {
	const raw = readSection(SECTION, file)[FIELD];
	if (!isObject(raw)) return undefined;
	const url = tokenfoldUrl(raw.url);
	const keyFile = typeof raw.keyFile === "string" && raw.keyFile.trim() ? raw.keyFile.trim() : undefined;
	return url && keyFile ? { url, keyFile } : undefined;
}

/**
 * A footer budget entry like a proxy's extraUsage entry (status-plus-logic
 * parseProxyQuota), or nothing. A Tokenfold estimate (no fresh billing meter)
 * is marked approximate and never caps.
 */
export function parseTokenfoldMeter(body: unknown, now = Date.now()): LimitEntry | undefined {
	if (!isObject(body)) return undefined;
	const limit = body.budget_usd, used = body.spent_usd;
	if (!finite(limit) || limit <= 0 || !finite(used) || used < 0) return undefined;
	const billed = body.source === "meter" || body.source === "meter_anchored";
	const resetMs = finite(body.month_end_epoch) ? body.month_end_epoch * 1000 : undefined;
	const sampledMs = finite(body.updated_epoch) && body.updated_epoch * 1000 <= now ? body.updated_epoch * 1000 : undefined;
	return {
		label: "",
		key: "extra_usage",
		kind: "budget",
		remainingText: `$${formatMoney(limit - used)}/$${formatMoney(limit)}`,
		usedUsd: used,
		limitUsd: limit,
		...(billed ? { capped: true } : { approximate: true }),
		...(resetMs !== undefined ? { resetMs, resetApprox: false } : {}),
		...(sampledMs !== undefined ? { sampledMs } : {}),
	};
}

/** One read of the meter. Throws on a refusal or a network failure; undefined for an answer with no budget. */
export async function fetchTokenfoldMeter(config: TokenfoldMeterConfig, fetchImpl: FetchLike = fetch, now = Date.now()): Promise<LimitEntry | undefined> {
	const key = readKeyFile(config.keyFile.startsWith("~/") ? join(homedir(), config.keyFile.slice(2)) : config.keyFile);
	if (!key) throw new Error("Tokenfold meter key file is missing or holds no key");
	const response = await fetchImpl(`${config.url}/api/enterprise-meter`, {
		headers: { "x-api-key": key },
		// fetch drops Authorization on a cross-origin redirect but keeps a custom header.
		redirect: "error",
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	if (!response.ok) {
		await response.body?.cancel();
		throw new Error(`Tokenfold meter HTTP ${response.status}`);
	}
	return parseTokenfoldMeter(await response.json(), now);
}
