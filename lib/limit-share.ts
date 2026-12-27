/**
 * Limit polls shared by every Pi process of one agent directory. Pi sessions on
 * one machine share one account, and a provider can rate-limit its usage
 * endpoint per account: processes that each polled on their own clock got 429s, and a
 * new session showed no budget. One file per provider records the newest
 * successful poll and the last try by any process, so the processes poll once
 * between them and a new session shows the last result at once. For a family
 * whose limits come only from reply headers, the file holds the newest header
 * reading of any process instead (`source: "headers"`).
 *
 * Writes go through a temporary file and a rename, so a reader sees the old
 * file or the new one. A lost race costs one extra poll, never a wrong value.
 * For a header reading, a lost race loses only that one reading: the other
 * process's reading stays, and the next reply writes a new one.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLOCK_SKEW_MS, aheadOfClock } from "./clock-skew.ts";
import { SHORT_LOCK, tryLock, withFileLock } from "./file-lock.ts";
import { recordObservation } from "./limit-observe.ts";
import type { LimitEntry } from "./status-plus-logic.ts";

export interface SharedPoll {
	/** When the newest successful poll ended; absent until one succeeds. */
	atMs?: number;
	entries?: LimitEntry[];
	/** The last try by any process, successful or not. */
	triedAtMs: number;
	/** Failed tries since the last success: one backoff for every process. */
	failures: number;
	/** The provider asked to wait until then (Retry-After). */
	retryAtMs?: number;
	/** "headers": the entries came from a reply's rate-limit headers, not a poll. */
	source?: "headers";
	/** True when the newest header reading named every window of the plan (e.g. Codex WebSocket). */
	complete?: boolean;
}

/** Retry-After is held to an hour (MAX_RETRY_AFTER_MS in provider-limits.ts); a later wait came from a clock that ran ahead. */
const MAX_RETRY_AHEAD_MS = 60 * 60_000 + CLOCK_SKEW_MS;

const fileFor = (dir: string, provider: string): string => join(dir, `${provider.replace(/[^a-z0-9._-]/gi, "_")}.json`);
const isTime = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
/** A percent that is not a number would show as NaN%. */
const isEntry = (value: unknown): value is LimitEntry => !!value && typeof value === "object" && typeof (value as LimitEntry).label === "string"
	&& ((value as LimitEntry).usedPct === undefined || Number.isFinite((value as LimitEntry).usedPct));

/** A poll or try stamped well ahead of this clock is skew, and would hold every process's polls until then. */
function valid(value: unknown, now: number): value is SharedPoll {
	const poll = value as Partial<SharedPoll> | null;
	if (!poll || typeof poll !== "object" || !isTime(poll.triedAtMs) || !isTime(poll.failures)) return false;
	if (aheadOfClock(poll.triedAtMs, now)) return false;
	if (poll.atMs !== undefined && (!isTime(poll.atMs) || aheadOfClock(poll.atMs, now))) return false;
	if (poll.retryAtMs !== undefined && (!isTime(poll.retryAtMs) || poll.retryAtMs > now + MAX_RETRY_AHEAD_MS)) return false;
	if (poll.source !== undefined && poll.source !== "headers") return false;
	if (poll.complete !== undefined && typeof poll.complete !== "boolean") return false;
	return poll.entries === undefined || (Array.isArray(poll.entries) && poll.entries.every(isEntry));
}

/** The shared poll for a provider, or undefined when there is none, the file is not one, or a clock that ran ahead wrote it. */
export function readShared(dir: string, provider: string, now = Date.now()): SharedPoll | undefined {
	try {
		const value: unknown = JSON.parse(readFileSync(fileFor(dir, provider), "utf8"));
		return valid(value, now) ? value : undefined;
	} catch {
		return undefined;
	}
}

export function writeShared(dir: string, provider: string, poll: SharedPoll): void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = fileFor(dir, provider);
	const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		writeFileSync(temp, JSON.stringify(poll), { mode: 0o600 });
		renameSync(temp, file);
	} catch (error) {
		rmSync(temp, { force: true });
		throw error;
	}
}

/** When this process may poll: one gap after the last try by any process, and not before a wait the provider asked for. */
export function nextPollMs(localTriedMs: number, shared: SharedPoll | undefined, gapMs: number): number {
	return Math.max(Math.max(localTriedMs, shared?.triedAtMs ?? 0) + gapMs, shared?.retryAtMs ?? 0);
}

const SHARE_LOCK_WAIT_MS = 2_000;

/**
 * Atomically reads, mutates, and replaces the shared file for `provider` under
 * a short advisory lock so concurrent Pi processes and subagents never drop
 * each other's windows. After the lock, the readings that this write added go
 * into the limit history (limit-observe.ts).
 */
export function updateShared(
	dir: string,
	provider: string,
	mutate: (current: SharedPoll | undefined, now: number) => SharedPoll | undefined,
	now = Date.now(),
): SharedPoll | undefined {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = fileFor(dir, provider);
	const { current, next } = withFileLock(file, () => {
		const current = readShared(dir, provider, now);
		const next = mutate(current, now);
		if (next !== undefined) writeShared(dir, provider, next);
		return { current, next };
	}, SHARE_LOCK_WAIT_MS);
	if (next !== undefined) recordObservation(dir, provider, next, current, now);
	return next;
}

export interface PollClaim {
	readonly claimed: boolean;
	readonly shared: SharedPoll | undefined;
	readonly poll?: SharedPoll;
}

/**
 * Claims one shared poll slot under a non-blocking advisory lock. If another
 * process is already claiming or already polled within `gapMs`, returns
 * `{ claimed: false, shared }` without starting a duplicate HTTP request.
 */
export function claimSharedPoll(
	dir: string,
	provider: string,
	localTriedMs: number,
	gapMs: number,
	now = Date.now(),
): PollClaim {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = fileFor(dir, provider);
	const lock = tryLock(`${file}.lock`, SHORT_LOCK);
	if (!lock) return { claimed: false, shared: readShared(dir, provider, now) };
	try {
		const shared = readShared(dir, provider, now);
		if (now < nextPollMs(localTriedMs, shared, gapMs)) return { claimed: false, shared };
		const poll: SharedPoll = { ...shared, triedAtMs: now, failures: shared?.failures ?? 0 };
		writeShared(dir, provider, poll);
		return { claimed: true, shared, poll };
	} finally {
		lock.release();
	}
}
