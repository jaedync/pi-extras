/**
 * Antigravity quota windows, read from the file that the agy-quota poller
 * (a systemd user timer that runs `agy -p /quota`) writes. Pi has no
 * Antigravity provider, so these windows never govern a Pi model: the usage
 * report lists them in short form, and in full with `all: true`, for subagents
 * and tasks run through agy. The footer gives them a line of their own.
 *
 * latest.json holds only good reads; a failed read writes error.json beside
 * it. A reading older than STALE_READING_MS shows as approximate, so an agent
 * does not budget on a timer that stopped.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { windowLabel, type LimitEntry } from "./status-plus-logic.ts";

export const ANTIGRAVITY_PROVIDER = "antigravity";
/** The timer runs every 5 minutes; three missed reads, and its random delay, make the reading stale. */
export const STALE_READING_MS = 20 * 60_000;
const SCHEMA_VERSION = 1;
const FUTURE_SLACK_MS = 5 * 60_000;
/** read_at must name its zone: agy-quota writes UTC with "Z". */
const ZONED_TIME = /(Z|[+-]\d{2}:\d{2})$/;

/** Short window suffixes, like Anthropic's `7d-fable`. Unknown groups use their own id. */
const GROUP_TOKENS: Readonly<Record<string, string>> = {
	"gemini-models": "gemini",
	"claude-and-gpt-models": "claude-gpt",
	"gemini-4-argon": "argon",
};
const GROUP_ID = /^[a-z0-9-]{1,64}$/;
const BUCKET_ID = /^[A-Za-z0-9_.-]{1,64}$/;

export function antigravityStateDir(env: NodeJS.ProcessEnv = process.env): string {
	if (env.AGY_QUOTA_STATE_DIR) return env.AGY_QUOTA_STATE_DIR;
	return join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "agy-quota");
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

function timeMs(value: unknown): number | undefined {
	if (typeof value !== "string" || !ZONED_TIME.test(value)) return undefined;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? ms : undefined;
}

export function groupToken(groupId: string): string {
	return GROUP_TOKENS[groupId] ?? groupId;
}

function windowEntry(raw: unknown, sampledMs: number, stale: boolean): LimitEntry | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const window = raw as Record<string, unknown>;
	const groupId = window.group_id;
	const bucketId = window.bucket_id;
	const seconds = window.window_seconds;
	const remaining = window.remaining_fraction;
	const resetMs = timeMs(window.reset_at);
	if (typeof groupId !== "string" || !GROUP_ID.test(groupId)) return undefined;
	if (typeof bucketId !== "string" || !BUCKET_ID.test(bucketId)) return undefined;
	if (!finite(seconds) || seconds <= 0 || !finite(remaining) || remaining < 0 || remaining > 1) return undefined;
	if (resetMs === undefined) return undefined;
	const implied = window.implied_window_usd;
	const samples = window.implied_samples;
	return {
		label: `${windowLabel(seconds / 60)}-${groupToken(groupId)}`,
		key: bucketId,
		kind: "window",
		windowSeconds: seconds,
		// Rounded here so float noise (0.9997068 remaining) does not read as 0.029299999%.
		usedPct: Math.round((1 - remaining) * 100_000) / 1000,
		resetMs,
		sampledMs,
		...(remaining <= 0 ? { exhausted: true } : {}),
		...(finite(implied) && implied > 0 ? { calibratedLimitUsd: implied, calibrationSamples: finite(samples) ? samples : 1 } : {}),
		...(stale ? { stale: true, approximate: true } : {}),
	};
}

/** The entries of one latest.json document, or undefined when it is not a reading we can trust. */
export function antigravityEntries(document: unknown, nowMs: number): LimitEntry[] | undefined {
	if (!document || typeof document !== "object") return undefined;
	const doc = document as Record<string, unknown>;
	if (doc.schema !== SCHEMA_VERSION || !Array.isArray(doc.windows)) return undefined;
	const sampledMs = timeMs(doc.read_at);
	if (sampledMs === undefined) return undefined;
	// A reading from the future (a wrong clock, or a time with no zone) would never go stale.
	if (sampledMs > nowMs + FUTURE_SLACK_MS) return undefined;
	const stale = nowMs - sampledMs > STALE_READING_MS;
	const entries = doc.windows.map((window) => windowEntry(window, sampledMs, stale));
	// One bad bucket means the schema moved under us: show nothing rather than a partial plan.
	if (entries.length === 0 || entries.some((entry) => entry === undefined)) return undefined;
	return entries as LimitEntry[];
}

export function antigravityConfigured(dir = antigravityStateDir()): boolean {
	return existsSync(join(dir, "latest.json"));
}

/** The poller entry point: a local file read, no credentials and no network. */
export async function pollAntigravityEntries(dir = antigravityStateDir(), nowMs = Date.now()): Promise<LimitEntry[] | undefined> {
	let text: string;
	try {
		text = readFileSync(join(dir, "latest.json"), "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
		throw error;
	}
	return antigravityEntries(JSON.parse(text), nowMs);
}
