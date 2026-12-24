/**
 * How a poll that saw only part of a provider joins the stored snapshot. A
 * proxy whose usage-endpoint source is down (Meridian in an OAuth cooldown)
 * still answers, with Claude Code's last rate-limit events alone: they can be
 * hours old, overstate a window (96% against a real 38%), and leave windows
 * out. Such a reading is approximate and must not replace a recent reading
 * from the usage endpoint, and a window it leaves out keeps its last reading.
 * Polls with no approximate reading (every other provider, the direct OAuth
 * route, a healthy proxy) replace the snapshot as before.
 */
import type { LimitSnapshot } from "./limit-store.ts";
import { dateMs } from "./date-format.ts";
import { SDK_READING_MAX_AGE_MS, type LimitEntry } from "./status-plus-logic.ts";

/** A usage-endpoint reading younger than this outranks Claude Code's readings. */
export const OAUTH_READING_KEEP_MS = 30 * 60_000;

type Stored = Pick<LimitSnapshot, "entries" | "atMs">;

const identity = (entry: LimitEntry): string => `${entry.kind ?? ""}|${entry.key ?? entry.label}`;
const resetPassed = (entry: LimitEntry, now: number): boolean => entry.resetMs !== undefined && entry.resetMs <= now;
const isWindow = (entry: LimitEntry): boolean => (entry.kind ?? "window") === "window" && entry.usedPct !== undefined;

/** A kept reading carries its own sample time, so its age does not restart with each poll that keeps it. */
function stamped(entry: LimitEntry, stored: Stored): LimitEntry & { sampledMs: number } {
	return { ...entry, sampledMs: entry.sampledMs ?? stored.atMs };
}

/**
 * A stored usage-endpoint reading that a Claude Code reading must not replace.
 * One with no sample time came from an older installed copy, which wrote
 * Claude Code's readings unmarked, so it is not trusted.
 */
function trusted(entry: LimitEntry, now: number): entry is LimitEntry & { sampledMs: number } {
	return !entry.approximate && entry.sampledMs !== undefined && !resetPassed(entry, now) && now - entry.sampledMs < OAUTH_READING_KEEP_MS;
}

/**
 * A stored entry the poll left out: kept as it is while recent; approximate
 * when it is Claude Code's, has no sample time, or is a usage-endpoint reading
 * older than OAUTH_READING_KEEP_MS (shown until its reset, never counted as
 * current); or dropped.
 */
function carry(entry: LimitEntry, stored: Stored, now: number): LimitEntry | undefined {
	if (resetPassed(entry, now)) return undefined;
	const kept = stamped(entry, stored);
	const age = now - kept.sampledMs;
	if (entry.stale) return entry.resetMs !== undefined ? kept : undefined;
	if (entry.approximate || entry.sampledMs === undefined) {
		const holds = (entry.exhausted === true && entry.resetMs !== undefined) || age <= SDK_READING_MAX_AGE_MS;
		return holds ? { ...kept, approximate: true } : undefined;
	}
	if (age < OAUTH_READING_KEEP_MS) return kept;
	return entry.resetMs !== undefined ? { ...kept, approximate: true, stale: true } : undefined;
}

/**
 * One fresh entry, or the stored reading it must not replace. The status is
 * the fresh one's: a fresh rejection blocks the window, a fresh "allowed" clears
 * the kept block, unless the kept reading is full.
 */
function mergeOne(entry: LimitEntry, kept: LimitEntry | undefined, now: number): LimitEntry {
	if (!entry.approximate || !kept || !trusted(kept, now)) return entry;
	const { exhausted, proxyRejected: _rejected, allowed: _allowed, ...reading } = kept;
	const full = exhausted === true && (kept.usedPct ?? 0) >= 100;
	return {
		...reading,
		exhausted: entry.proxyRejected === true || full,
		...(entry.proxyRejected ? { proxyRejected: true } : {}),
		...(entry.allowed ? { allowed: true } : {}),
	};
}

export function mergePolled(stored: Stored | undefined, fresh: LimitEntry[], now: number): LimitEntry[] {
	if (!fresh.some((entry) => entry.approximate)) return fresh;
	const previous = new Map((stored?.entries ?? []).map((entry) => [identity(entry), entry]));
	const merged = fresh.map((entry) => mergeOne(entry, previous.get(identity(entry)), now));
	// A usage-endpoint answer is complete: a window it leaves out is gone.
	if (!stored || fresh.some((entry) => isWindow(entry) && !entry.approximate)) return merged;
	const seen = new Set(fresh.map(identity));
	const carried = stored.entries.flatMap((entry) => {
		const kept = seen.has(identity(entry)) ? undefined : carry(entry, stored, now);
		return kept ? [kept] : [];
	});
	return [...merged, ...carried];
}

/**
 * Windows another process shared without a sample time come from an older
 * installed copy, which shared proxy readings without their approximate mark.
 * They show as approximate until a poll by this version replaces them.
 */
export function markUnsampled(entries: readonly LimitEntry[]): LimitEntry[] {
	return entries.map((entry) => isWindow(entry) && entry.sampledMs === undefined && !entry.approximate ? { ...entry, approximate: true } : entry);
}

/** The entry for a plan refusal that names a reset but no window (limit-headers.ts). */
export const NAMELESS_PLAN = "plan";

/**
 * Reply-header readings of one family joined by window. A reply can carry
 * fewer windows than the one before it, so a window that a newer reading
 * leaves out keeps its last reading. For each window the newest sample wins;
 * an entry whose reset has passed goes. Each entry keeps its own sample time.
 * A window can arrive under two names (a Codex slot, then its length), so the
 * label joins them: one window, one entry. A refusal that named no window ends
 * with the first newer reading of the plan's own windows, which says what is full.
 */
export function mergeReadings(readings: ReadonlyArray<Stored | undefined>, now: number): LimitEntry[] {
	const merged = new Map<string, LimitEntry & { sampledMs: number }>();
	/** The merged key of each window, so a window a reading names two ways joins into one entry. */
	const windows = new Map<string, string>();
	for (const reading of readings) {
		if (!reading) continue;
		for (const entry of reading.entries) {
			if (resetPassed(entry, now)) continue;
			const sampled = stamped(entry, reading);
			const window = `${entry.kind ?? ""}|${entry.label}`;
			const joined = windows.get(window) ?? identity(entry);
			const kept = merged.get(joined);
			if (kept && sampled.sampledMs < kept.sampledMs) continue;
			merged.delete(joined);
			const id = identity(entry);
			merged.set(id, sampled);
			windows.set(window, id);
		}
	}
	const all = [...merged.values()];
	const newest = Math.max(...all.filter((entry) => isWindow(entry) && !entry.modelFamily && entry.key !== NAMELESS_PLAN).map((entry) => entry.sampledMs));
	return all.filter((entry) => entry.key !== NAMELESS_PLAN || entry.sampledMs >= newest);
}

/**
 * Drops the windows of `entries` that a complete reading does not name. Entries that are not windows
 * (balances, budgets) stay: a window reading says nothing about them.
 */
export function onlyWindowsOf(reading: ReadonlyArray<LimitEntry>, entries: LimitEntry[]): LimitEntry[] {
	const named = new Set(reading.map(identity));
	return entries.filter((entry) => (entry.kind !== undefined && entry.kind !== "window") || named.has(identity(entry)));
}

/**
 * A reply-header reading as it ages with no newer reply: other clients of the
 * plan may have used it since. A window older than OAUTH_READING_KEEP_MS shows
 * as approximate until its reset, then goes; a recent one stays as it is.
 * Returns the same array when nothing changed.
 */
export function agedReading(entries: LimitEntry[], atMs: number, now: number): LimitEntry[] {
	let changed = false;
	const aged = entries.flatMap((entry) => {
		if (!isWindow(entry)) return [entry];
		const sampledMs = entry.sampledMs ?? atMs;
		if (now - sampledMs < OAUTH_READING_KEEP_MS || (entry.stale && !resetPassed(entry, now))) return [entry];
		changed = true;
		return entry.resetMs === undefined || resetPassed(entry, now) ? [] : [{ ...entry, sampledMs, approximate: true, stale: true }];
	});
	return changed ? aged : entries;
}

/** Points between an approximate reading and the last usage-endpoint reading that are worth a log line. */
export const DISAGREE_MIN_POINTS = 20;
/** The most a window's use can grow per window length: a 5h window can fill in about an hour. */
const MAX_GROWTH_PER_WINDOW = 5;

export interface Disagreement {
	readonly fresh: LimitEntry;
	readonly kept: LimitEntry & { sampledMs: number };
}

/** Points a window's use can rise in normal use between two readings. */
function growthAllowance(kept: LimitEntry & { sampledMs: number }, fresh: LimitEntry, now: number): number {
	if (!kept.windowSeconds) return 0;
	const elapsed = Math.max(0, (fresh.sampledMs ?? now) - kept.sampledMs);
	return (elapsed / (kept.windowSeconds * 1000)) * 100 * MAX_GROWTH_PER_WINDOW;
}

/**
 * Approximate readings far from the last usage-endpoint reading of the same
 * window, of any age while its reset has not passed. A window's use does not
 * fall before its reset, and it rises only so fast, so a larger gap names a
 * wrong reading. The log keeps both readings for the diagnosis.
 */
export function disagreements(stored: Stored | undefined, fresh: readonly LimitEntry[], now: number, minPoints = DISAGREE_MIN_POINTS): Disagreement[] {
	const previous = new Map((stored?.entries ?? []).map((entry) => [identity(entry), entry]));
	return fresh.flatMap((entry) => {
		const kept = previous.get(identity(entry));
		// An inferred 100% (a rejection with no percent) is no reading to compare.
		if (!entry.approximate || entry.noPercent || !isWindow(entry) || !kept || kept.approximate || !isWindow(kept)) return [];
		if (kept.sampledMs === undefined || resetPassed(kept, now)) return [];
		const sampled = { ...kept, sampledMs: kept.sampledMs };
		// Tenths of a point: 0.57 * 100 is 56.99999999999999.
		const gap = Math.round((entry.usedPct! - kept.usedPct!) * 10) / 10;
		if (Math.abs(gap) < minPoints || (gap > 0 && gap < minPoints + growthAllowance(sampled, entry, now))) return [];
		return [{ fresh: entry, kept: sampled }];
	});
}

const pct = (value: number | undefined): string => `${Math.round((value ?? 0) * 10) / 10}%`;
// A stored entry has only a shape check, so its reset may be no date at all.
const resetText = (entry: LimitEntry): string => {
	const ms = typeof entry.resetMs === "number" ? dateMs(entry.resetMs) : undefined;
	return ms === undefined ? "none" : new Date(ms).toISOString();
};

/** The window's name for the log: the proxy's text is not trusted, so only a plain key gets through. */
export const windowName = (entry: LimitEntry): string => /^[a-z0-9_]{1,64}$/.test(entry.key ?? "") ? entry.key! : "unknown window";
const ageText = (sampledMs: number | undefined, now: number): string => sampledMs === undefined ? "at an unknown time" : `${Math.max(0, Math.round((now - sampledMs) / 1000))} s ago`;

/** One log line: the approximate reading with the proxy's raw status, then the usage-endpoint reading. */
export function disagreementText(provider: string, found: Disagreement, now: number): string {
	const { fresh, kept } = found;
	const status = `status ${fresh.proxyStatus ?? "unknown"}${fresh.surpassedThreshold !== undefined ? `, surpassed ${fresh.surpassedThreshold}` : ""}`;
	return `approximate ${provider} ${windowName(fresh)} reading differs from the usage endpoint: `
		+ `${pct(fresh.usedPct)} (${status}, reset ${resetText(fresh)}, sampled ${ageText(fresh.sampledMs, now)}) `
		+ `vs ${pct(kept.usedPct)} (reset ${resetText(kept)}, sampled ${ageText(kept.sampledMs, now)})`;
}

