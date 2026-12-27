/**
 * Puts provider readings into the limit history (limit-history.ts). Two places
 * see every reading: the write of the shared limit file (limit-share.ts), which
 * takes each poll and shared header reading of any process one time, and the
 * header readings that no file shares (limit-headers.ts). The history never
 * costs a session its limits: a failure is one line in status-plus.log.
 */
import { dirname, join } from "node:path";
import { limitHistoryFile, recordLimitReadings, type LimitReading } from "./limit-history.ts";
import { NAMELESS_PLAN } from "./limit-merge.ts";
import { errorText, operationalError } from "./operational-log.ts";
import type { LimitEntry } from "./status-plus-logic.ts";

export interface Observation {
	readonly entries?: readonly LimitEntry[];
	/** The sample time of the entries that have none of their own. */
	readonly atMs?: number;
	readonly source?: "headers";
}

/** The name of a window's readings in the history. */
export const historyKey = (entry: LimitEntry): string => entry.key ?? entry.label;

/**
 * A percent that the provider measured now for a window: not a balance, a rate
 * or an old reading that is still shown. A refusal (`allowed: false`, from
 * recordPlanLimitExhaustion) names no percent. Its 100% is inferred, and the
 * next measured percent would look like an early reset.
 */
const measured = (entry: LimitEntry): boolean =>
	(entry.kind ?? "window") === "window" && !entry.approximate && !entry.stale && entry.allowed !== false && historyKey(entry) !== NAMELESS_PLAN;

function readingsOf(provider: string, { entries = [], atMs, source }: Observation): LimitReading[] {
	return entries.flatMap((entry) => {
		const sampledMs = entry.sampledMs ?? atMs;
		if (!measured(entry) || entry.usedPct === undefined || sampledMs === undefined) return [];
		return [{
			provider, key: historyKey(entry), t: sampledMs / 1000, usedPct: entry.usedPct,
			...(entry.resetMs === undefined ? {} : { resetAt: entry.resetMs / 1000 }), ...(source ? { source } : {}),
		}];
	});
}

/** Records what `next` measured. Windows that it kept from `previous` were recorded before. */
export function recordObservation(shareDir: string, provider: string, next: Observation, previous: Observation | undefined, now: number): void {
	try {
		const known = new Set(readingsOf(provider, previous ?? {}).map((reading) => `${reading.key}|${reading.t}`));
		const readings = readingsOf(provider, next).filter((reading) => !known.has(`${reading.key}|${reading.t}`));
		if (readings.length) recordLimitReadings(limitHistoryFile(shareDir), readings, now);
	} catch (error) {
		operationalError(join(dirname(shareDir), "status-plus.log"), "limit-history", `${provider} reading not recorded: ${errorText(error)}`);
	}
}
