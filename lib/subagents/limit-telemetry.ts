/**
 * Lightweight inline extension for headless subagents (`lib/subagents/child.ts`).
 * Subagents run with `noExtensions: true` (no `status-plus`, no `usage-guard`),
 * so without this hook their reply headers, Codex WebSocket `codex.rate_limits`
 * events, structured plan-limit refusals, and polled-provider turns would never
 * update `sharedLimitStore()`, `maxWindowPct`, or `~/.pi/agent/status-plus-limits/`.
 */
import type { ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import { applyLimitHeaders, recordPlanLimitExhaustion } from "../limit-headers.ts";
import { sharedLimitStore, type LimitStore } from "../limit-store.ts";
import { acceptedAtMs } from "../limit-rejection.ts";
import { limitKey } from "../plan-billing.ts";
import { parseRateLimit, type CapturedLimit } from "../rate-limit-recovery/core.ts";
import { parsePlanHint, planLimited, windowName } from "../rate-limit-recovery/plan-limit.ts";
import { isVirtualModel } from "../routed-model.ts";
import { codexRateLimitEventHeaders, headerOnly, type PollerContext } from "../status-plus-limits.ts";

export const LIMIT_TELEMETRY_NAME = "subagent-limit-telemetry";
export const LIMIT_TELEMETRY_PATH = `<inline:${LIMIT_TELEMETRY_NAME}>`;
const DEFAULT_BURST_RETRY_SECONDS = 15 * 60;

export interface LimitTelemetryOptions {
	readonly shareDir: string;
	readonly store?: LimitStore;
	readonly now?: () => number;
	readonly onShareError?: (error: unknown) => void;
	readonly burstRetrySeconds?: number;
}

function isSharedOnly(provider: string, ctx: PollerContext): boolean {
	return headerOnly(limitKey(provider), ctx);
}

function nudgeRefresh(store: LimitStore, provider: string, onShareError?: (error: unknown) => void): void {
	void store.refresh(provider, false).catch((error) => {
		onShareError?.(error);
	});
}

/** Records a structured quota or plan limit captured by `createChildRateLimitGuard`. */
export function recordChildLimit(
	limit: CapturedLimit,
	model: string,
	ctx: PollerContext,
	options: LimitTelemetryOptions,
): void {
	const store = options.store ?? sharedLimitStore();
	const atMs = (options.now ?? Date.now)();
	const family = limitKey(limit.provider);
	const sharedOnly = isSharedOnly(limit.provider, ctx);
	if (limit.kind === "plan") {
		const recorded = recordPlanLimitExhaustion({
			member: limit.provider,
			...(limit.window !== undefined ? { window: limit.window } : {}),
			...(limit.resetAtMs !== undefined ? { resetAtMs: limit.resetAtMs } : {}),
			store,
			shareDir: options.shareDir,
			sharedOnly,
			now: atMs,
			onShareError: options.onShareError,
		});
		if (!recorded) {
			store.recordRejection(family, model, atMs);
			if (!sharedOnly) nudgeRefresh(store, limit.provider, options.onShareError);
		}
		return;
	}
	const burstSeconds = options.burstRetrySeconds ?? DEFAULT_BURST_RETRY_SECONDS;
	if (limit.retryAfterSeconds !== undefined && limit.retryAfterSeconds < burstSeconds) return;
	store.recordRejection(family, model, atMs);
	if (!sharedOnly) nudgeRefresh(store, limit.provider, options.onShareError);
}

export function limitTelemetry(options: LimitTelemetryOptions): InlineExtension {
	const store = options.store ?? sharedLimitStore();
	const now = options.now ?? Date.now;
	const burstSeconds = options.burstRetrySeconds ?? DEFAULT_BURST_RETRY_SECONDS;
	let virtualHeaders: { readonly headers: Record<string, string>; readonly atMs: number } | undefined;

	const ingest = (
		member: string | undefined,
		headers: Record<string, string>,
		ctx: ExtensionContext,
		complete = false,
		sampledAtMs?: number,
	): void => {
		if (!member) return;
		const wallNow = now();
		applyLimitHeaders({
			member,
			headers,
			store,
			shareDir: options.shareDir,
			sharedOnly: isSharedOnly(member, ctx),
			complete,
			now: wallNow,
			...(sampledAtMs !== undefined ? { sampledAtMs } : {}),
			onShareError: options.onShareError,
		});
	};

	const clearVirtual = (): void => { virtualHeaders = undefined; };

	return {
		name: LIMIT_TELEMETRY_NAME,
		factory(pi) {
			pi.on("session_start", clearVirtual);
			pi.on("session_shutdown", clearVirtual);
			pi.on("turn_end", clearVirtual);

			pi.on("after_provider_response", (event, ctx) => {
				if (isVirtualModel(ctx.model)) {
					virtualHeaders = { headers: event.headers, atMs: now() };
					return;
				}
				ingest(ctx.model?.provider, event.headers, ctx);
			});

			pi.on("provider_stream_event", (event, ctx) => {
				const headers = codexRateLimitEventHeaders(event.data);
				if (!headers) return;
				ingest(event.provider, headers, ctx, true);
			});

			pi.on("message_end", (event, ctx) => {
				const message = event.message;
				if (message.role !== "assistant") return;
				if (virtualHeaders) {
					const buffered = virtualHeaders;
					virtualHeaders = undefined;
					ingest(message.provider, buffered.headers, ctx, false, buffered.atMs);
				}
				const atMs = now();
				const family = limitKey(message.provider);
				const sharedOnly = isSharedOnly(message.provider, ctx);
				if (message.stopReason === "stop" || message.stopReason === "toolUse") {
					store.recordSuccess(family, message.model, acceptedAtMs(message, atMs));
					if (!sharedOnly) nudgeRefresh(store, message.provider, options.onShareError);
					return;
				}
				if (message.stopReason !== "error") return;
				const hint = planLimited(message.provider) ? parsePlanHint(message.errorMessage, atMs) : undefined;
				if (hint) {
					const recorded = recordPlanLimitExhaustion({
						member: message.provider,
						...(hint.windowMinutes !== undefined ? { window: windowName(hint.windowMinutes) } : {}),
						...(hint.resetAtMs !== undefined ? { resetAtMs: hint.resetAtMs } : {}),
						store,
						shareDir: options.shareDir,
						sharedOnly,
						now: atMs,
						onShareError: options.onShareError,
					});
					if (recorded) return;
				}
				const rate = parseRateLimit(message.errorMessage);
				if (!hint && (!rate || (rate.retryAfterSeconds !== undefined && rate.retryAfterSeconds < burstSeconds))) return;
				store.recordRejection(family, message.model, atMs);
				if (!sharedOnly) nudgeRefresh(store, message.provider, options.onShareError);
			});
		},
	};
}
