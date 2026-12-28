/**
 * The one decision the usage report makes for the agent. Usage decides WHEN
 * work runs (wait for a reset at a real wall), never WHAT runs: the model, the
 * scope, the depth and the number of review rounds follow the task and the
 * model guide. A window above or below its pace changes nothing, in either
 * direction. Owner, 2026-11-29: "47% usage 33% into the week is not worth
 * making a fuss over"; answer 1257: "you waste dollars on trying to save
 * dollars". Agents that read pace figures moved work to weaker models and cut
 * reviews at 20-47% of a week, and capped or stopped workers at 14-75%.
 */
import { formatDuration, roundedUsagePct } from "./status-plus-logic.ts";
import type { UsageReportLimit } from "./usage-guard-core.ts";

/**
 * A window at or above this percent is near its limit. 10% of the personal
 * Claude week is about $220 of implied list price (2026-11-05: 4% used with
 * $2,134 left), about one heavy day of all machines ($226 that day) and many
 * subagent runs of $10-$25: the current task still fits, a new day of work may
 * not. A 5-hour window can go from here to full in minutes (2026-11-24: an agy
 * 5h window emptied in 4 minutes with 3 agents), so a later point leaves no
 * time to commit. It is also the first default warning band.
 */
export const NEAR_LIMIT_PCT = 90;

export type UsageAction = "none" | "near-limit" | "exhausted";
type WallAction = Exclude<UsageAction, "none">;

export interface UsageWall {
	provider: string;
	window: string;
	/** The window governs the active model. Other walls matter only for a subagent on that provider. */
	applies: boolean;
	action: WallAction;
	usedPct?: number;
	resetsAt?: string;
	resetsAtLocal?: string;
	resetsInSeconds?: number;
	/** The reset is near enough to sleep through (resetTiming). */
	waitable?: boolean;
}

export interface UsageDecision {
	action: UsageAction;
	/** One plain sentence: what the agent does about usage now. */
	says: string;
	/** Every window in the report at or near its limit, the active model's first. */
	walls?: UsageWall[];
}

export const NONE_SAYS = "No usage window of this model is near its limit. Choose the model, scope, depth and review rounds from the task alone, " +
	"and leave usage out of messages and reports.";

function wallAction(limit: UsageReportLimit): WallAction | undefined {
	if (limit.kind !== "window" || limit.status === "reset") return undefined;
	if (limit.status === "exhausted") return "exhausted";
	if (limit.usedPct === undefined) return undefined;
	// Codex reports 100% while it still accepts requests.
	if (limit.status === "full-but-allowed") return "near-limit";
	if (limit.usedPct >= 100) return "exhausted";
	return limit.usedPct >= NEAR_LIMIT_PCT ? "near-limit" : undefined;
}

function wallOf(limit: UsageReportLimit): UsageWall | undefined {
	const action = wallAction(limit);
	if (!action) return undefined;
	const reset = limit.reset;
	return {
		provider: limit.provider,
		window: limit.window,
		applies: limit.applies,
		action,
		...(limit.usedPct !== undefined ? { usedPct: limit.usedPct } : {}),
		...(reset ? { resetsAt: reset.resetsAt, resetsAtLocal: reset.resetsAtLocal, resetsInSeconds: reset.resetsInSeconds, waitable: reset.waitable } : {}),
	};
}

const rank = (wall: UsageWall): number => (wall.action === "exhausted" ? 1000 : 0) + (wall.usedPct ?? 100);

function resetClause(wall: UsageWall): string {
	return wall.resetsAtLocal && wall.resetsInSeconds !== undefined
		? `${wall.resetsAtLocal} (in ${formatDuration(wall.resetsInSeconds * 1000, false)})`
		: "an unknown time";
}

function sleepRecipe(seconds: number): string {
	return `call shell_job_start with command \`sleep ${seconds}\` titled "Wait for usage reset", end your turn, and continue the task when it completes`;
}

function sentence(wall: UsageWall, status: UsageReportLimit["status"] | undefined, resumeMarginSeconds: number): string {
	const name = `${wall.provider} ${wall.window}`;
	const resume = (wall.resetsInSeconds ?? 0) + resumeMarginSeconds;
	if (wall.action === "near-limit") {
		const then = wall.waitable
			? `if it refuses requests before then, finish the current step and ${sleepRecipe(resume)}`
			: "if it refuses requests before then, finish the current step and tell the user once";
		return `${name} is at ${roundedUsagePct(wall.usedPct ?? 100)}% and resets ${resetClause(wall)}. Keep the model and the scope as planned and commit at each clean step; ` +
			`${then}. Name this window once in your next report.`;
	}
	const state = status === "exhausted" ? "refuses requests" : "is at 100%";
	if (wall.waitable) return `${name} ${state} until ${resetClause(wall)}. Finish the current step, then ${sleepRecipe(resume)}.`;
	return `${name} ${state} until ${resetClause(wall)}, too far away to wait for. Finish the current step, commit or record state, and tell the user once. ` +
		"Do not move the work to another model unless the user says so.";
}

/** The decision for the active model's windows, and the walls of every window in the report. */
export function usageDecision(limits: readonly UsageReportLimit[], resumeMarginSeconds: number): UsageDecision {
	const found = limits.map((limit) => ({ limit, wall: wallOf(limit) })).filter((item): item is { limit: UsageReportLimit; wall: UsageWall } => item.wall !== undefined);
	const walls = [...found].sort((a, b) => Number(b.wall.applies) - Number(a.wall.applies) || rank(b.wall) - rank(a.wall)).map((item) => item.wall);
	const own = found.filter((item) => item.wall.applies).sort((a, b) => rank(b.wall) - rank(a.wall))[0];
	if (!own) return { action: "none", says: NONE_SAYS, ...(walls.length ? { walls } : {}) };
	return { action: own.wall.action, says: sentence(own.wall, own.limit.status, resumeMarginSeconds), walls };
}
