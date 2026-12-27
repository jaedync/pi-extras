/**
 * What a usage report shows of the limit history (limit-history.ts): early
 * resets when there are any, and a summary of each window when it is asked for.
 */
import { readLimitHistory } from "./limit-history.ts";
import { summarizeLimitHistory } from "./limit-history-resets.ts";
import type { UsageReportLimit } from "./usage-guard-core.ts";
import { localTime } from "./usage-time.ts";

const DAY_S = 86_400;
/** An early reset explains a percent that fell, for as long as the longest common window. */
const RECENT_DAYS = 7;
const HISTORY_DAYS = 30;

/** A window that reset before it was due. */
export interface EarlyReset {
	provider: string;
	window: string;
	/** The first reading after the reset. */
	at: string;
	atLocal: string;
	fromPct: number;
	toPct: number;
}

export interface WindowSummary {
	provider: string;
	window: string;
	since: string;
	peakPct: number;
	/** Points of the window used in the last 24 hours. */
	last24hPct: number;
}

export interface UsageHistory {
	earlyResets?: EarlyReset[];
	history?: WindowSummary[];
}

const iso = (epochS: number): string => new Date(epochS * 1000).toISOString();

/** Reads the history of the report's own windows. `all` adds the summaries and looks HISTORY_DAYS back. */
export function usageHistory(file: string, limits: readonly UsageReportLimit[], now: number, all = false): UsageHistory {
	const windows = new Map(limits.filter((limit) => limit.kind === "window").map((limit) => [`${limit.provider}|${limit.key ?? limit.window}`, limit.window]));
	if (windows.size === 0) return all ? { history: [] } : {};
	const readings = readLimitHistory(file, { since: now / 1000 - (all ? HISTORY_DAYS : RECENT_DAYS) * DAY_S, now });
	const summaries = summarizeLimitHistory(readings, now).flatMap((summary) => {
		const window = windows.get(`${summary.provider}|${summary.key}`);
		return window === undefined ? [] : [{ ...summary, window }];
	});
	const earlyResets = summaries.flatMap(({ provider, window, earlyResets: resets }) => resets.map((reset): EarlyReset =>
		({ provider, window, at: iso(reset.at), atLocal: localTime(reset.at * 1000), fromPct: reset.usedBefore, toPct: reset.usedAfter })));
	return {
		...(earlyResets.length ? { earlyResets } : {}),
		...(all ? { history: summaries.map(({ provider, window, since, peakPct, lastDayPct }) => ({ provider, window, since: iso(since), peakPct, last24hPct: lastDayPct })) } : {}),
	};
}
