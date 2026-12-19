/**
 * A session-scoped guard. Child settings can never enable quota sleep; short transient
 * rate limits are waited out with the same bounded backoff as the main session.
 */
import type { ExtensionContext, InlineExtension, MessageEndEvent, MessageEndEventResult } from "@earendil-works/pi-coding-agent";
import { CONFIG_FILE, readSection } from "../extras-config.ts";
import { loadConfig } from "./config.ts";
import { captureLimit, capturePlanLimit, failureMessage, parseRateLimit, resetTimeIn, type CapturedLimit } from "./core.ts";
import { isPlanLimitText, parsePlanHint, planLimited, takePlanHint, windowName } from "./plan-limit.ts";
import { RECOVERY_TYPE } from "./entry-type.ts";
import { isQuotaError, TransientBackoff, type ConnectionEvidence, type TransientDeps } from "./transient.ts";
import type { LocalPolicy } from "./local.ts";
import { createQuotaTransportGuard, type QuotaTransportOptions } from "./transport.ts";

export const CHILD_GUARD_NAME = "rate-limit-child-warning";
export const CHILD_GUARD_PATH = `<inline:${CHILD_GUARD_NAME}>`;
export const SETUP_FAILURE = "Child quota retry protection could not be initialized. Check models.json and custom provider configuration, then reload Pi before retrying.";

function warn(options: QuotaTransportOptions, code: string): void {
	try {
		if (options.onWarning) options.onWarning(code);
		else console.warn(`Rate-limit child guard: ${code}.`);
	} catch { console.warn("Rate-limit child guard: warning-handler-failed."); }
}

/** A ChatGPT plan limit, with the reset only when the provider sent one: a child never waits, so it never polls. */
function planLimit(message: Extract<MessageEndEvent["message"], { role: "assistant" }>, hint: ReturnType<typeof takePlanHint>, now: number): CapturedLimit | undefined {
	if (!planLimited(message.provider)) return undefined;
	const found = hint ?? parsePlanHint(message.errorMessage, now);
	if (!found && !isPlanLimitText(message.errorMessage)) return undefined;
	return capturePlanLimit(message, now, {
		...(found?.resetAtMs !== undefined ? { resetAtMs: found.resetAtMs } : {}),
		...(found?.windowMinutes !== undefined ? { window: windowName(found.windowMinutes) } : {}),
	});
}

/** The parent harness may wait for a plan reset (lib/subagents/plan-wait.ts); the child's own session never does. */
const PLAN_REASON = "The subagent's own session never waits. Choose another provider or retry after the reset.";
const QUOTA_REASON = "Subagents never automatically wait or resume. Choose another provider or retry after the reset.";

/** `header`: the seconds of the reply's Retry-After, for a body that names no reset. */
function quotaResult(event: MessageEndEvent, ctx: ExtensionContext, hint: ReturnType<typeof takePlanHint>, header: number | undefined): { result: MessageEndEventResult; limit: CapturedLimit } | undefined {
	if (event.message.role !== "assistant" || event.message.stopReason !== "error") return undefined;
	const now = Date.now();
	const parsed = parseRateLimit(event.message.errorMessage);
	const limit = parsed ? captureLimit(event.message, { ...(header === undefined ? {} : { retryAfterSeconds: header }), ...parsed }, now) : planLimit(event.message, hint, now);
	if (!limit) return undefined;
	// Keep the error intact for the parent while preventing native turn retries.
	ctx.abort();
	const reason = limit.kind === "plan" ? PLAN_REASON : QUOTA_REASON;
	return { result: { message: { ...event.message, errorMessage: failureMessage(limit, now, reason) } }, limit };
}

/** A usage limit in the provider's own words that name no reset: they stay, with the time of the reply's Retry-After. */
function withReset(message: MessageEndEvent["message"], header: number | undefined): MessageEndEventResult | undefined {
	if (header === undefined || message.role !== "assistant" || message.stopReason !== "error") return undefined;
	const text = message.errorMessage ?? "", now = Date.now();
	if (!isQuotaError(text) || resetTimeIn(text, now) !== undefined) return undefined;
	return { message: { ...message, errorMessage: `${text} (expected reset at ${new Date(now + header * 1_000).toISOString()})` } };
}

function namesFallback(section: unknown): boolean {
	const list = section && typeof section === "object" ? (section as { fallbackModels?: unknown }).fallbackModels : undefined;
	return Array.isArray(list) && list.some((ref) => typeof ref === "string" && ref.trim().length > 0);
}

export interface ChildGuardOptions extends QuotaTransportOptions {
	/** The parent's pi-extras.json, for the transient wait budget. */
	readonly configFile?: string;
	/** What started the child waits for its provider itself, as a swarm run does: no wait here goes past the budget, also not for a local server. */
	readonly hostWaits?: boolean;
	/** Test seams for the transient backoff. */
	readonly transient?: Pick<TransientDeps, "wait" | "random" | "probe" | "now">;
	/** Called when the child captures a structured quota or plan limit before rewriting errorMessage. */
	readonly onLimit?: (limit: CapturedLimit, model: string, ctx: ExtensionContext) => void;
}

export function createChildRateLimitGuard(options: ChildGuardOptions = {}) {
	const transport = createQuotaTransportGuard(options);
	let budgetMs = 0;
	let local: LocalPolicy = { enabled: false, providers: [] };
	const loadBudget = () => {
		const file = options.configFile ?? CONFIG_FILE;
		const config = loadConfig(file, {});
		budgetMs = config.transientMaxWaitSeconds * 1000;
		// With a fallback model named, the budget ends the wait so the run can move to it (the
		// fallback reads only the final report). With none, waiting until maxMinutes beats failing.
		local = { enabled: config.localRetry && options.hostWaits !== true && !namesFallback(readSection("subagents", file)), providers: config.localProviders };
	};
	loadBudget();
	let record: ((entry: ConnectionEvidence) => void) | undefined;
	const transient = new TransientBackoff({ ...options.transient, budgetMs: () => budgetMs, local: () => local, onFailure: () => warn(options, "transient-wait-failed"), record: (entry) => record?.(entry) });
	let failure: string | undefined;
	/** The ChatGPT plan limit of the last reply, for the parent harness (team.ts); a later reply clears it. */
	let plan: CapturedLimit | undefined;
	let closed = false;
	// Only request boundaries may move a guard to another API (see controller).
	const protect = (ctx: ExtensionContext, model = ctx.model, retarget = false) => {
		if (closed) return;
		if (failure) { ctx.abort(); return; }
		try { transport.ensure({ modelRegistry: ctx.modelRegistry, model, retarget }); }
		catch {
			failure = SETUP_FAILURE;
			ctx.abort();
			warn(options, "installation-failed");
			ctx.ui.notify(failure, "error");
		}
	};
	const release = () => { try { transport.dispose(); } catch { warn(options, "dispose-failed"); } };
	const dispose = () => { closed = true; transient.cancel(); release(); };
	const messageEnd = (event: MessageEndEvent, ctx: ExtensionContext): MessageEndEventResult | undefined => {
		if (closed || event.message.role !== "assistant") return undefined;
		// A plan hint describes only this reply: take it on every path, so no later error can claim it.
		const hint = takePlanHint(ctx.signal);
		// First for every reply: it also discards a Retry-After hint the quota path does not use.
		const replaced = transient.messageEnd(event.message, ctx);
		plan = undefined;
		if (replaced) return { message: replaced };
		const quota = quotaResult(event, ctx, hint, transient.hint);
		if (quota) {
			if (quota.limit.kind === "plan") plan = quota.limit;
			try { options.onLimit?.(quota.limit, event.message.model, ctx); }
			catch { warn(options, "limit-observer-failed"); }
		}
		return quota?.result ?? withReset(event.message, transient.hint);
	};
	const extension: InlineExtension = {
		name: CHILD_GUARD_NAME,
		factory(pi) {
			record = (entry) => pi.appendEntry(RECOVERY_TYPE, entry);
			pi.on("session_start", (_event, ctx) => { closed = false; failure = undefined; plan = undefined; transient.reset(); loadBudget(); release(); protect(ctx); });
			pi.on("before_agent_start", (_event, ctx) => { transient.reset(); plan = undefined; protect(ctx, ctx.model, true); });
			// Queued work can already have continued the run.
			pi.on("context", (_event, ctx) => { transient.consumeReady(); protect(ctx, ctx.model, true); });
			pi.on("model_select", (event, ctx) => protect(ctx, event.model));
			pi.on("session_shutdown", dispose);
			pi.on("message_end", messageEnd);
			pi.on("turn_end", (event, ctx) => closed ? undefined : transient.turnEnd(event, ctx));
			pi.on("agent_before_settle", (event) => transient.consumeReady() && !closed && event.context.canContinue ? { continue: true } : undefined);
		},
	};
	return { extension, dispose, failure: () => failure, planLimit: () => plan };
}

export const childRateLimitGuard: InlineExtension = {
	name: CHILD_GUARD_NAME,
	factory: (pi) => createChildRateLimitGuard().extension.factory(pi),
};
