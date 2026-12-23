/**
 * Why a swarm agent failed, when its provider turned it away for a while: its
 * plan is used up, or it limits requests, or it is overloaded or down. An
 * agent's own errors, such as a bad login, are no refusal.
 */
import { isContextOverflowText } from "../context-overflow.ts";
import { resetTimeIn } from "../rate-limit-recovery/core.ts";
import { SETUP_FAILURE } from "../rate-limit-recovery/child.ts";
import { classifyFailure, turnsAway } from "../subagents/fallback.ts";
import type { AgentRecord, FailureKind } from "../subagents/types.ts";
import { oneLine } from "./text.ts";

/** Characters of the provider's words that the report and the view show. */
const WHY_CHARS = 200;
/** What a child's guard (rate-limit-recovery) advises a person at the end of its report: a swarm waits itself. */
const ADVICE = /\s*(?:Subagents never automatically wait|The subagent's own session never waits|Send the request again later)\b.*$/s;

/** A connection or a server that failed, in the words that Pi itself retries a few times (pi-ai's utils/retry, which pi-extras cannot import at run time). */
const TRANSPORT = new RegExp([
	"(?:^|status(?: code)?:? ?|http(?:/[\\d.]+)? |error:? )(?:500|520|524)(?![a-z0-9])", "server.?busy", "at capacity", "server.?error", "internal.?error", "provider.?returned.?(?:an.?)?error", "unable to forward upstream",
	"upstream.?(?:request.?failed|connect|_stream_read_error)", "stream (?:was interrupted|failed|disconnected before)", "network.?error", "connection.?(?:error|refused|lost|closed)", "connection reset", "other side closed",
	"fetch failed", "request to \\S+ failed, reason:", "getaddrinfo", "(?<![a-z0-9_])(?:ECONNRESET|ECONNABORTED|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN)(?![a-z0-9_])", "reset before headers",
	"socket (?:hang up|connection was closed)", "request timed out", "stream timed out", "^terminated$", "websocket.?(?:closed|error)", "stream ended (?:without|before)", "http/?2 (?:stream failed|request did not get a response)",
	"cut short after the reply had begun", "pending stream has been canceled",
].join("|"), "i");
/** Throttles whose words read as a full context, and a request that is larger than its limit allows at any time. */
const THROTTLED = /too many tokens(?: per \w+)?, please wait/i, TOO_LARGE = /\brequest too large\b/i;

function failureOf(error: string): { readonly kind: FailureKind } | undefined {
	if (THROTTLED.test(error)) return { kind: "rate-limit" };
	if (TOO_LARGE.test(error)) return undefined;
	return classifyFailure(error) ?? (TRANSPORT.test(error) && !isContextOverflowText(error) && error !== SETUP_FAILURE ? { kind: "overloaded" } : undefined);
}

export interface Refusal {
	/** The provider's own words. */
	readonly why: string;
	readonly kind: FailureKind;
	/** When it says that it has room again. */
	readonly resetAt?: number;
}

/** What the provider of `record`'s own model said; with `subagents.fallbackModels`, the run then failed on a fallback model too, whose words are another provider's. */
export function refusalOf(record: Pick<AgentRecord, "error" | "fallbacks" | "runs">, now: number): Refusal | undefined {
	const error = record.error ?? "";
	const first = record.fallbacks?.find((step) => step.run === record.runs);
	const failure = first ?? failureOf(error);
	if (!failure || !turnsAway(failure.kind)) return undefined;
	if (first) return { why: first.reason, kind: first.kind };
	const resetAt = resetTimeIn(error, now);
	return { why: oneLine(error.replace(ADVICE, "")).slice(0, WHY_CHARS), kind: failure.kind, ...(resetAt === undefined ? {} : { resetAt }) };
}
