/**
 * Shared ingestion and disk persistence for reply-header limit readings,
 * Codex WebSocket `codex.rate_limits` events, and structured plan-limit
 * exhaustions (`usage_limit_reached`). Both `status-plus` (main session)
 * and headless subagents (`lib/subagents/limit-telemetry.ts`) call here so
 * subagent traffic updates the in-process limit store (`maxWindowPct`, footer,
 * `usage-guard`) and `~/.pi/agent/status-plus-limits/<family>.json` without
 * losing concurrent windows across processes.
 */
import { agedReading, markUnsampled, mergeReadings, NAMELESS_PLAN, onlyWindowsOf } from "./limit-merge.ts";
import { recordObservation } from "./limit-observe.ts";
import { readShared, updateShared, type SharedPoll } from "./limit-share.ts";
import type { LimitSnapshot, LimitStore } from "./limit-store.ts";
import { limitKey } from "./plan-billing.ts";
import { POLL_FRESH_MS, parseLimitHeaders } from "./status-plus-limits.ts";
import { quotaLabel, quotaWindowSeconds, windowLabel, withPolledBalances, type LimitEntry } from "./status-plus-logic.ts";

const RESET_DRIFT_MS = 10 * 60_000;
const WINDOW_KEYS: Record<string, string> = { "5h": "five_hour", "7d": "seven_day", "1d": "one_day", "30d": "thirty_day" };

export interface HeaderIngestOptions {
	readonly member: string | undefined;
	readonly headers: Record<string, string>;
	readonly store: LimitStore;
	readonly shareDir: string;
	readonly sharedOnly: boolean;
	readonly complete?: boolean;
	/** Wall-clock time for disk clock-skew checks and reset expiry. */
	readonly now?: number;
	/** When the headers were actually captured (e.g. stream start for virtual models); defaults to `now`. */
	readonly sampledAtMs?: number;
	readonly onShareError?: (error: unknown) => void;
}

export interface PlanExhaustionOptions {
	readonly member: string | undefined;
	readonly window?: string;
	readonly resetAtMs?: number;
	readonly store: LimitStore;
	readonly shareDir: string;
	readonly sharedOnly: boolean;
	readonly now?: number;
	readonly onShareError?: (error: unknown) => void;
}

export interface SharedHeaderSnapshot extends LimitSnapshot {
	readonly complete?: boolean;
}

/** The reading another Pi process shared for a header-only family, if any. */
export function sharedHeaderReading(shareDir: string, provider: string, now = Date.now()): SharedHeaderSnapshot | undefined {
	const shared = readShared(shareDir, provider, now);
	return shared?.atMs !== undefined && shared.entries?.length
		? { entries: markUnsampled(shared.entries), atMs: shared.atMs, source: "headers", ...(shared.complete ? { complete: true } : {}) }
		: undefined;
}

function entriesEqual(a: readonly LimitEntry[], b: readonly LimitEntry[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const left = a[i];
		const right = b[i];
		if (!left || !right) return false;
		if (left.label !== right.label || left.key !== right.key || left.kind !== right.kind
			|| left.usedPct !== right.usedPct || left.resetMs !== right.resetMs
			|| left.sampledMs !== right.sampledMs || left.exhausted !== right.exhausted
			|| left.allowed !== right.allowed || left.approximate !== right.approximate
			|| left.stale !== right.stale || left.noPercent !== right.noPercent
			|| left.proxyRejected !== right.proxyRejected || left.windowSeconds !== right.windowSeconds
			|| left.modelFamily !== right.modelFamily || left.remainingText !== right.remainingText
			|| left.balanceUsd !== right.balanceUsd || left.usedUsd !== right.usedUsd
			|| left.limitUsd !== right.limitUsd || left.capped !== right.capped) {
			return false;
		}
	}
	return true;
}

function stripStaleMetadata(entry: LimitEntry): LimitEntry {
	const {
		approximate: _approximate,
		stale: _stale,
		noPercent: _noPercent,
		proxyRejected: _proxyRejected,
		proxyStatus: _proxyStatus,
		surpassedThreshold: _surpassedThreshold,
		...clean
	} = entry;
	return clean;
}

const isWindowEntry = (entry: LimitEntry): boolean => (entry.kind ?? "window") === "window";

/**
 * Merges `snapshot` into the shared header file under a short file lock so
 * concurrent subagents and Pi processes never lose each other's windows or
 * regress a newer file timestamp. `now` is wall-clock time for skew checks,
 * distinct from `snapshot.atMs` when a reading was captured earlier.
 */
export function shareHeaderReading(
	shareDir: string,
	provider: string,
	snapshot: LimitSnapshot,
	complete = false,
	now = Math.max(Date.now(), snapshot.atMs),
	onError?: (error: unknown) => void,
): void {
	try {
		updateShared(shareDir, provider, (previous, at) => {
			const prevSnap = previous?.atMs !== undefined && previous.entries?.length
				? { entries: markUnsampled(previous.entries), atMs: previous.atMs, source: "headers" as const }
				: undefined;
			const newestAtMs = Math.max(previous?.atMs ?? -Infinity, snapshot.atMs);
			const evalNow = Math.max(at, newestAtMs);
			const merged = mergeReadings([prevSnap, snapshot], evalNow);
			const isNewest = snapshot.atMs >= (previous?.atMs ?? -Infinity);
			let entries: LimitEntry[];
			if (complete && isNewest) {
				entries = onlyWindowsOf(snapshot.entries, merged);
			} else if (!isNewest && previous?.complete && prevSnap) {
				// Never resurrect windows dropped by a newer complete snapshot on disk.
				entries = onlyWindowsOf(prevSnap.entries, merged);
			} else {
				entries = merged;
			}
			const nextComplete = isNewest ? (complete ? true : undefined) : previous?.complete;
			const next: SharedPoll = {
				...previous,
				triedAtMs: previous?.triedAtMs ?? newestAtMs,
				failures: previous?.failures ?? 0,
				atMs: newestAtMs,
				entries,
				source: "headers",
				...(nextComplete ? { complete: true } : { complete: undefined }),
			};
			return next;
		}, now);
	} catch (error) {
		onError?.(error);
	}
}

/**
 * Adopts a newer shared header reading from disk into `store`, aging stale
 * windows cleanly. Returns false without firing store subscribers when nothing
 * changed. Local file read only, never a network request.
 */
export function adoptSharedHeaderReading(shareDir: string, provider: string, store: LimitStore, now = Date.now()): boolean {
	const fromFile = sharedHeaderReading(shareDir, provider, now);
	const existing = store.get(provider);
	const fileNewer = fromFile !== undefined && fromFile.atMs > (existing?.atMs ?? -Infinity);
	const fileSameOrNewer = fromFile !== undefined && fromFile.atMs >= (existing?.atMs ?? -Infinity);
	let current: LimitSnapshot | undefined;
	if (fileSameOrNewer) {
		const merged = mergeReadings([existing, fromFile], now);
		const narrowed = fileNewer && fromFile.complete ? onlyWindowsOf(fromFile.entries, merged) : merged;
		current = { entries: narrowed, atMs: fromFile.atMs, source: "headers" };
	} else {
		current = existing;
	}
	if (!current) return false;
	const entries = agedReading(current.entries, current.atMs, now);
	if (existing && current.atMs === existing.atMs && entriesEqual(entries, existing.entries)) return false;
	store.set(provider, { ...current, entries });
	return true;
}

/**
 * Parses reply headers (or Codex WebSocket `codex.rate_limits` synthetic
 * headers), updates `store`, and persists header-only families to `shareDir`.
 */
export function applyLimitHeaders(options: HeaderIngestOptions): LimitSnapshot | undefined {
	const { member, headers, store, shareDir, sharedOnly, complete = false, onShareError } = options;
	if (!member) return undefined;
	const wallNow = options.now ?? Date.now();
	const sampledAtMs = options.sampledAtMs ?? wallNow;
	const parsed = parseLimitHeaders(member, headers, sampledAtMs);
	const provider = limitKey(member);
	if (parsed.length === 0) return undefined;
	const existing = store.get(provider);
	// Headers must not clobber a fresh, richer poll snapshot between polls; a header-only family has no poll.
	if (!sharedOnly && existing) {
		if (existing.source === "poll" && sampledAtMs - existing.atMs < POLL_FRESH_MS) return undefined;
		if (sampledAtMs < existing.atMs) return undefined;
	}
	const fromFile = sharedOnly ? sharedHeaderReading(shareDir, provider, wallNow) : undefined;
	const priorAt = Math.max(fromFile?.atMs ?? -Infinity, existing?.atMs ?? -Infinity);
	const newestAtMs = Math.max(priorAt, sampledAtMs);
	const isNewest = sampledAtMs >= priorAt;
	const evalNow = Math.max(wallNow, newestAtMs);
	// Narrow stale in-memory windows if disk holds a newer complete snapshot.
	const narrowedExisting = existing && fromFile?.complete && fromFile.atMs > existing.atMs
		? { ...existing, entries: onlyWindowsOf(fromFile.entries, existing.entries) }
		: existing;
	const merged = sharedOnly
		? mergeReadings([fromFile, narrowedExisting, { entries: parsed, atMs: sampledAtMs }], evalNow)
		: withPolledBalances(parsed, existing?.entries, evalNow);
	let entries: LimitEntry[];
	if (complete && isNewest) {
		entries = onlyWindowsOf(parsed, merged);
	} else if (!isNewest && fromFile?.complete && fromFile.atMs >= (existing?.atMs ?? -Infinity)) {
		entries = onlyWindowsOf(fromFile.entries, merged);
	} else {
		entries = merged;
	}
	const snapshot: LimitSnapshot = { entries, atMs: newestAtMs, source: "headers" };
	store.set(provider, snapshot);
	if (sharedOnly) {
		shareHeaderReading(shareDir, provider, { entries: parsed, atMs: sampledAtMs, source: "headers" }, complete, wallNow, onShareError);
	} else {
		recordObservation(shareDir, provider, { entries: parsed, atMs: sampledAtMs, source: "headers" }, undefined, wallNow);
	}
	return snapshot;
}

function parseWindowSeconds(window: string): number | undefined {
	const lower = window.toLowerCase();
	const fromKey = quotaWindowSeconds(WINDOW_KEYS[lower] ?? lower);
	if (fromKey !== undefined) return fromKey;
	const match = /^(\d+)([mhd])$/.exec(lower);
	if (!match) return undefined;
	const n = Number(match[1]);
	const unit = match[2];
	return unit === "d" ? n * 86_400 : unit === "h" ? n * 3_600 : n * 60;
}

function windowEntryForLabel(
	window: string,
	resetAtMs: number | undefined,
	atMs: number,
	existingEntries: readonly LimitEntry[],
): LimitEntry {
	const lower = window.toLowerCase();
	const canonicalKey = WINDOW_KEYS[lower] ?? lower;
	const windowSeconds = parseWindowSeconds(window);
	const wholePlanWindows = existingEntries.filter((entry) => isWindowEntry(entry) && !entry.modelFamily);
	// Prefer exact key/label match first, then duration match (e.g. Codex 24h vs plan-limit 1d), never model-family buckets.
	const matched = wholePlanWindows.find((entry) => entry.key === canonicalKey || entry.label.toLowerCase() === lower)
		?? (windowSeconds !== undefined ? wholePlanWindows.find((entry) => entry.windowSeconds === windowSeconds) : undefined);
	if (matched) {
		return {
			...stripStaleMetadata(matched),
			usedPct: 100,
			exhausted: true,
			allowed: false,
			...(resetAtMs !== undefined ? { resetMs: resetAtMs } : {}),
			sampledMs: atMs,
		};
	}
	const label = WINDOW_KEYS[lower] ? quotaLabel(canonicalKey)
		: windowSeconds !== undefined ? windowLabel(Math.round(windowSeconds / 60))
		: window;
	return {
		label,
		key: canonicalKey,
		...(windowSeconds !== undefined ? { windowSeconds } : {}),
		usedPct: 100,
		exhausted: true,
		allowed: false,
		...(resetAtMs !== undefined ? { resetMs: resetAtMs } : {}),
		sampledMs: atMs,
	};
}

/**
 * Records an authoritative structured plan-limit refusal (`usage_limit_reached`
 * with `window` and/or `resetAtMs`) as a 100% exhausted window in `store` and
 * `shareDir`, while preserving any other non-exhausted windows of the family.
 */
export function recordPlanLimitExhaustion(options: PlanExhaustionOptions): LimitSnapshot | undefined {
	const { member, window, resetAtMs, store, shareDir, sharedOnly, onShareError } = options;
	if (!member) return undefined;
	const atMs = options.now ?? Date.now();
	const provider = limitKey(member);
	const existing = store.get(provider);
	const fromFile = sharedOnly ? sharedHeaderReading(shareDir, provider, atMs) : undefined;
	const narrowedExisting = existing && fromFile?.complete && fromFile.atMs > existing.atMs
		? { ...existing, entries: onlyWindowsOf(fromFile.entries, existing.entries) }
		: existing;
	const baseEntries = mergeReadings([fromFile, narrowedExisting], atMs);

	let blocked: LimitEntry | undefined;
	if (window) {
		blocked = windowEntryForLabel(window, resetAtMs, atMs, baseEntries);
	} else if (resetAtMs !== undefined) {
		const matched = baseEntries.find((entry) => isWindowEntry(entry) && !entry.modelFamily
			&& entry.resetMs !== undefined && Math.abs(entry.resetMs - resetAtMs) <= RESET_DRIFT_MS);
		blocked = matched
			? { ...stripStaleMetadata(matched), usedPct: 100, exhausted: true, allowed: false, resetMs: resetAtMs, sampledMs: atMs }
			: { label: "plan", key: NAMELESS_PLAN, usedPct: 100, exhausted: true, allowed: false, resetMs: resetAtMs, sampledMs: atMs };
	}
	if (!blocked) return undefined;

	const newestAtMs = Math.max(fromFile?.atMs ?? -Infinity, existing?.atMs ?? -Infinity, atMs);
	const entries = mergeReadings([{ atMs: newestAtMs, entries: baseEntries }, { atMs, entries: [blocked] }], newestAtMs);
	const source = !sharedOnly && existing?.source === "poll" ? "poll" : "headers";
	const snapshot: LimitSnapshot = { entries, atMs: newestAtMs, source };
	store.set(provider, snapshot);
	if (sharedOnly) {
		shareHeaderReading(shareDir, provider, { entries: [blocked], atMs, source: "headers" }, false, Math.max(atMs, newestAtMs), onShareError);
	} else {
		recordObservation(shareDir, provider, { entries: [blocked], atMs, source: "headers" }, undefined, atMs);
	}
	return snapshot;
}
