/**
 * Why a swarm agent failed, when its provider turned it away for a while: its
 * plan is used up, or it limits requests, or it is overloaded or down. An
 * agent's own errors, such as a bad login, are no refusal.
 */
import { resetTimeIn } from "../rate-limit-recovery/core.ts";
import { classifyFailure } from "../subagents/fallback.ts";
import type { AgentRecord, FailureKind } from "../subagents/types.ts";
import { oneLine } from "./text.ts";

const TURNS_AWAY: ReadonlySet<FailureKind> = new Set(["quota", "rate-limit", "overloaded"]);
/** Characters of the provider's words that the report and the view show. */
const WHY_CHARS = 200;

export interface Refusal {
	/** The provider's own words. */
	readonly why: string;
	/** When it says that it has room again. */
	readonly resetAt?: number;
}

/** What the provider of `record`'s own model said; with `subagents.fallbackModels`, the run then failed on a fallback model too, whose words are another provider's. */
export function refusalOf(record: Pick<AgentRecord, "error" | "fallbacks" | "runs">, now: number): Refusal | undefined {
	const error = record.error ?? "";
	const first = record.fallbacks?.find((step) => step.run === record.runs);
	const failure = first ?? classifyFailure(error);
	if (!failure || !TURNS_AWAY.has(failure.kind)) return undefined;
	if (first) return { why: first.reason };
	const resetAt = resetTimeIn(error, now);
	return { why: oneLine(error).slice(0, WHY_CHARS), ...(resetAt === undefined ? {} : { resetAt }) };
}
