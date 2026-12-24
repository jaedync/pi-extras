import type { LimitEntry } from "./status-plus-logic.ts";

const RESET_DRIFT_MS = 10 * 60_000;
const NEAR_FULL_PCT = 95;
/** A rejected near-full window that then reads this many points lower in the same cycle had a granted reset. */
const GRANTED_DROP_PCT = 50;

/**
 * When a reply counts as evidence that the provider accepts requests: at its start. One that began before a refusal and
 * ended after it was accepted first, so its end must not clear the refusal.
 */
export const acceptedAtMs = (message: { readonly timestamp?: number }, now: number): number => Math.min(message.timestamp ?? now, now);

interface Rejection {
	evidenceAtMs: number;
	resetMs?: number;
	/** The window's percent when the rejection was seen, when it gave one. */
	pct?: number;
	cleared: boolean;
}

function knownPct(entry: LimitEntry): number | undefined {
	return entry.noPercent !== true && entry.usedPct !== undefined && Number.isFinite(entry.usedPct) ? entry.usedPct : undefined;
}

/**
 * A rejection names no window, so it is recorded on each one. Keep the
 * highest percent of the cycle: a granted reset then stays a granted reset.
 */
function cyclePct(prior: Rejection, entry: LimitEntry): number | undefined {
	const pct = knownPct(entry);
	const sameCycle = prior.resetMs !== undefined && entry.resetMs !== undefined && Math.abs(entry.resetMs - prior.resetMs) <= RESET_DRIFT_MS;
	if (!sameCycle || prior.pct === undefined) return pct;
	return pct === undefined ? prior.pct : Math.max(prior.pct, pct);
}

/**
 * A granted reset keeps the reset time and empties the window, while a proxy
 * can still repeat its last rejection: a near-full rejection that reads far
 * lower in the same cycle is no longer evidence of a block.
 */
function grantedReset(prior: Rejection, entry: LimitEntry): boolean {
	const pct = knownPct(entry);
	if (prior.pct === undefined || pct === undefined || prior.pct < NEAR_FULL_PCT) return false;
	if (prior.resetMs === undefined || entry.resetMs === undefined || Math.abs(entry.resetMs - prior.resetMs) > RESET_DRIFT_MS) return false;
	return pct <= prior.pct - GRANTED_DROP_PCT;
}

/** Reconcile only proxy status. Other providers can accept requests against paid overage. */
export function createRejectionTracker() {
	const rejections = new Map<string, Rejection>();
	const keyFor = (provider: string, entry: LimitEntry) => `${provider}|${entry.key ?? entry.label}`;
	function observe(provider: string, modelId: string, entries: LimitEntry[], atMs: number, accepted: boolean): void {
		const tokens = modelId.toLowerCase().split(/[^a-z0-9]+/);
		for (const entry of entries) {
			if (entry.modelFamily && !tokens.includes(entry.modelFamily.toLowerCase())) continue;
			const key = keyFor(provider, entry);
			const prior = rejections.get(key);
			if (!prior || atMs < prior.evidenceAtMs || (accepted && atMs === prior.evidenceAtMs)) continue;
			// An actual quota error is newer than a prior success, even if the quota poll is cached.
			rejections.set(key, accepted
				? { ...prior, evidenceAtMs: atMs, cleared: true }
				: { evidenceAtMs: atMs, resetMs: entry.resetMs, pct: cyclePct(prior, entry), cleared: false });
		}
	}
	return {
		reconcile(provider: string, entries: LimitEntry[], now: number): LimitEntry[] {
			return entries.map((entry) => {
				const key = keyFor(provider, entry);
				if (!entry.proxyRejected) {
					rejections.delete(key);
					return { ...entry };
				}
				const prior = rejections.get(key) ?? { evidenceAtMs: now, resetMs: entry.resetMs, pct: knownPct(entry), cleared: false };
				const rollover = prior.resetMs !== undefined && entry.resetMs !== undefined &&
					prior.resetMs <= now && entry.resetMs - prior.resetMs > RESET_DRIFT_MS;
				const cleared = prior.cleared || rollover || grantedReset(prior, entry);
				rejections.set(key, { ...prior, cleared, evidenceAtMs: rollover ? Math.max(now, prior.evidenceAtMs) : prior.evidenceAtMs });
				// A proxy can refresh utilization and reset time but retain its last rejection.
				// New-cycle, granted-reset or successful-response evidence ends that rejection, not a low percentage alone.
				// Keep near-full buckets blocked because the new window can also genuinely be exhausted.
				// An inferred 100% (a rejection that gave no percent) says nothing about how full the window is.
				const headroom = entry.noPercent === true || (entry.usedPct !== undefined && Number.isFinite(entry.usedPct) && entry.usedPct < NEAR_FULL_PCT);
				return { ...entry, exhausted: !(cleared && headroom) };
			});
		},
		succeed: (provider: string, modelId: string, entries: LimitEntry[], atMs: number) => observe(provider, modelId, entries, atMs, true),
		reject: (provider: string, modelId: string, entries: LimitEntry[], atMs: number) => observe(provider, modelId, entries, atMs, false),
	};
}
