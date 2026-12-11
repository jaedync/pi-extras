import { convertToLlm, type ExtensionAPI, type ExtensionContext, type SessionProjection } from "@earendil-works/pi-coding-agent";
import { fallbackReason, fingerprint, isMeridian, mergePayload, reconcile, type Config, type RequestEffort, type RequestIdentity, type Snapshot } from "./core.ts";
import { backgroundHeaders } from "./background.ts";
import { ARTIFACT_FEEDBACK, CACHE_WARM_ENTRY, WAKE_PENDING_EVENT, WARM_INSTRUCTION, WARM_MAX_TOKENS, WakeSet, artifactWakes, branchCacheUsage, cacheLifetimeMs, feedbackIds, formWakeKey, openFormWakes, payloadThinkingBudget, readWakePending, retryAt, usageCacheTtlMs, warmCostEstimate, warmDelayMs, warmStop } from "./warm.ts";
import { BACKGROUND_EVENT, BACKGROUND_REQUEST_EVENT, backgroundWork } from "../tab-status/events.ts";
import { operationalLine } from "../operational-log.ts";
import { routedModel } from "../routed-model.ts";

type Message = SessionProjection["messages"][number];
type Model = NonNullable<ExtensionContext["model"]>;
/** The parts of the captured real request that a warm replays. */
export interface WarmSource extends RequestIdentity, Snapshot {
	readonly messages: Message[];
	readonly payload?: Record<string, unknown>;
	readonly payloadPrefix?: readonly string[];
	readonly headers?: Record<string, string>;
	readonly effort?: RequestEffort;
}
export interface Timers { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void }
export const realTimers: Timers = {
	set: (fn, ms) => { const timer = setTimeout(fn, ms); timer.unref?.(); return timer; },
	clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};
export interface WarmerDeps {
	readonly pi: ExtensionAPI;
	readonly now: () => number;
	readonly timers: Timers;
	readonly logFile: string;
	readonly policy: () => Config;
	readonly latest: () => WarmSource | undefined;
	/** A compaction or a background summary is in flight: its request reads the same prefix. */
	readonly busy: () => boolean;
	readonly requestOptions: () => Record<string, unknown> | undefined;
}
export interface Warmer {
	/** A real request was captured: stop any warm and plan the next from it. */
	rearm(ctx: ExtensionContext): void;
	/** A real request starts, or the capture was dropped: a warm in flight is wasted. */
	cancel(): void;
}

type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number; cacheWrite1h?: number; totalTokens?: number; cost?: { total?: number } };

export function createWarmer(d: WarmerDeps): Warmer {
	const { pi } = d;
	const wakes = new WakeSet();
	const tools = new Set<string>();
	const toolArgs = new Map<string, unknown>();
	let sessionId: string | undefined;
	let ctx: ExtensionContext | undefined;
	let timer: unknown;
	let dueAt = 0;
	let inFlight: AbortController | undefined;
	/** The agent loop is running: between tool calls its own requests keep the entry warm. */
	let running = false;
	/** Dollars spent on warms since the last real request: the break-even guard's running total. */
	let spent = 0;
	let lastWarmCost: number | undefined;
	/** The captured request and TTL currently armed on the initial pre-warm timer. */
	let armedFor: WarmSource | undefined;
	let armedTtlMs: number | undefined;
	/** Newest retention-bearing usage from the current turn or its warms, before or alongside branch entries. */
	let turnUsage: unknown;
	let lastWarmUsage: unknown;

	const log = (fields: Record<string, unknown>) => {
		// An allowlist of numbers and fixed reasons; never provider text or request fields.
		try { operationalLine(d.logFile, JSON.stringify({ time: new Date(d.now()).toISOString(), sessionId: sessionId ?? null, ...fields, wakes: wakes.size, tools: tools.size })); }
		catch { /* Diagnostics are best effort. */ }
	};
	const clearTimer = () => { if (timer !== undefined) d.timers.clear(timer); timer = undefined; };
	const clearArmed = () => { armedFor = undefined; armedTtlMs = undefined; };
	const abort = () => { inFlight?.abort(); inFlight = undefined; };
	/** Stop reasons that only reflect a provisional shorter TTL firing before message_end confirms a longer one. */
	const RECOVERABLE_PROVISIONAL_STOPS = new Set(["no-wake", "deadline-missed"]);
	/** A retry keeps the planned due time, so the deadline does not move with it. */
	const schedule = (at: number, due = at) => {
		clearTimer();
		dueAt = due;
		// A timer callback has no caller to catch for it, and a warm is only an optimization.
		timer = d.timers.set(() => {
			timer = undefined;
			fire().catch(() => { clearTimer(); clearArmed(); log({ event: "stop", reason: "internal" }); });
		}, Math.max(0, at - d.now()));
	};
	const stop = (reason: string, extra: Record<string, unknown> = {}) => {
		clearTimer();
		if (!RECOVERABLE_PROVISIONAL_STOPS.has(reason)) clearArmed();
		log({ event: "stop", reason, ...extra });
	};
	const retry = (reason: string, ttlMs: number) => {
		const at = retryAt(d.now(), dueAt, ttlMs);
		if (at === undefined) return stop("deadline-missed");
		log({ event: "defer", reason });
		schedule(at, dueAt);
	};
	const resetSession = () => { clearTimer(); clearArmed(); abort(); wakes.clear(); tools.clear(); toolArgs.clear(); spent = 0; lastWarmCost = undefined; turnUsage = undefined; lastWarmUsage = undefined; ctx = undefined; sessionId = undefined; running = false; };
	const mine = (id: string) => id === sessionId;
	const lifetimeFor = (context: ExtensionContext, captured: WarmSource): number =>
		cacheLifetimeMs(captured.payload, captured, lastWarmUsage ?? turnUsage ?? branchCacheUsage(context.sessionManager.getBranch(), captured));

	function promptTokens(context: ExtensionContext): number {
		const branch = context.sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i];
			// A failed reply reports no prompt; the request before it still owns the cache entry.
			if (entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason !== "error" && entry.message.stopReason !== "aborted") {
				const usage = entry.message.usage;
				return usage.input + usage.cacheRead + usage.cacheWrite;
			}
		}
		return 0;
	}

	async function fire(): Promise<void> {
		const context = ctx;
		const captured = d.latest();
		const policy = d.policy();
		if (!context || !captured?.payload) return stop("no-request");
		if (!policy.enabled || !policy.warm.enabled) return stop("disabled");
		if (!wakes.size && !tools.size) return stop("no-wake");
		let ttlMs: number;
		try { ttlMs = lifetimeFor(context, captured); }
		catch { return stop("context-unavailable"); }
		// A summary request or a streaming reply may end soon; a full period later the entry may be gone.
		if (d.busy()) return retry("summary-running", ttlMs);
		if (running && !tools.size) return retry("agent-running", ttlMs);
		let model: Model | undefined;
		let tokens = 0;
		try {
			model = routedModel(context);
			if (!model) return stop("no-model");
			const changed = fallbackReason({ enabled: true, captured, model, sessionId: context.sessionManager.getSessionId(), now: d.now(), idleMs: Infinity, reason: "warm", aborted: false });
			if (changed) return stop(changed);
			if (!policy.warm.apis.includes(model.api)) return stop("api");
			// Meridian keeps no cache lineage for the background key, so each warm is a fresh replay.
			if (isMeridian(model) && !policy.warm.meridian) return stop("meridian");
			const projection = context.sessionManager.buildSessionProjection();
			if (reconcile(captured, context.sessionManager.getBranch().map((entry) => entry.id), projection.messages, projection.messages.map(fingerprint)) === undefined) return stop("branch-changed");
			tokens = promptTokens(context);
		} catch { return stop("context-unavailable"); }
		const now = d.now();
		const reason = warmStop({ promptTokens: tokens, cost: model.cost, spent, ttlMs, maxHours: policy.warm.maxHours, minTokens: policy.warm.minTokens, realAt: captured.at, dueAt, now, lastWarmCost });
		if (reason) return stop(reason, { promptTokens: tokens, spent });
		await send(context, captured, model, tokens, ttlMs, now);
	}

	async function send(context: ExtensionContext, captured: WarmSource, model: Model, tokens: number, ttlMs: number, sentAt: number): Promise<void> {
		clearArmed();
		const controller = new AbortController();
		abort();
		inFlight = controller;
		const prompt: Message = { role: "user", content: [{ type: "text", text: WARM_INSTRUCTION }], timestamp: sentAt };
		let stopReason: string;
		let usage: Usage | undefined;
		let failure: string | undefined;
		/** The payload was built, so the provider may have the request and bill it. */
		let dispatched = false;
		try {
			const stream = context.modelRegistry.stream(model, { messages: convertToLlm([...captured.messages, prompt]) }, {
				...d.requestOptions(), maxRetries: 0,
				// Meridian's own session key keeps its turn lock and lineage away from the main session, as for background summaries.
				headers: backgroundHeaders(model, captured.sessionId, captured.headers), effort: captured.effort,
				maxTokens: WARM_MAX_TOKENS, sessionId: captured.sessionId, signal: controller.signal,
				onPayload: (generated: unknown) => {
					try { const payload = mergePayload(model.api, captured.payload!, generated, captured.payloadPrefix, 0); dispatched = true; return payload; }
					catch (error) { failure = error instanceof Error && ["thinking-budget", "prefix-changed"].includes(error.message) ? error.message : "payload"; throw error; }
				},
			});
			const response = await stream.result();
			stopReason = response.stopReason;
			usage = response.usage;
			// Only a fixed class leaves this function; the provider's message stays here.
			if (stopReason === "error") failure ??= /\b429\b|rate.?limit|overloaded/i.test(response.errorMessage ?? "") ? "rate-limited" : "error";
		} catch { stopReason = "error"; failure ??= "request-failed"; }
		if (inFlight === controller) inFlight = undefined;
		const aborted = controller.signal.aborted || stopReason === "aborted";
		if (aborted && !dispatched) { log({ event: "stop", reason: "aborted" }); return; }
		// A real request replaced this warm, and its rearm owns the timer now.
		if (aborted && !(usage && usage.input + usage.cacheRead > 0)) { log({ event: "stop", reason: "aborted-sent", promptTokens: tokens, estimatedCost: warmCostEstimate(tokens, model.cost) }); return; }
		if (!aborted && (failure || !usage)) { stop(failure ?? "error"); return; }
		if (!usage) return;
		if (aborted) stopReason = "aborted";
		const cost = Number(usage.cost?.total) || 0;
		spent += cost;
		lastWarmCost = cost;
		const observedWarmTtl = usageCacheTtlMs(usage);
		const nextTtlMs = observedWarmTtl ?? ttlMs;
		if (!aborted && observedWarmTtl !== undefined && d.latest() === captured) lastWarmUsage = usage;
		const recorded = { input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, ...(typeof usage.cacheWrite1h === "number" && Number.isFinite(usage.cacheWrite1h) ? { cacheWrite1h: usage.cacheWrite1h } : {}), totalTokens: usage.totalTokens ?? 0, cost: usage.cost };
		try { pi.appendEntry(CACHE_WARM_ENTRY, { provider: model.provider, model: model.id, usage: recorded, promptTokens: tokens, ttlSeconds: nextTtlMs / 1000, stopReason }); }
		catch { /* The warm already happened; a lost record must not stop the next one. */ }
		log({ event: "warm", provider: model.provider, model: model.id, promptTokens: tokens, usage: { input: usage.input, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, output: usage.output }, cost, spent, stopReason });
		// The warm read the prefix at send time, which restarted the entry's lifetime then.
		const delay = warmDelayMs(nextTtlMs);
		if (!aborted && delay !== undefined && ctx === context) schedule(sentAt + delay);
	}

	pi.on("session_start", (_event, context) => {
		resetSession();
		try { ctx = context; sessionId = context.sessionManager.getSessionId(); } catch { ctx = undefined; }
		// A reload installs a new warmer: only the entries still know which form the session waits for.
		if (context) {
			try { for (const key of openFormWakes(context.sessionManager.getBranch(), d.policy().warm.formTools)) wakes.set(key, true); }
			catch { /* No branch to read: the session starts with no form wake. */ }
		}
		// Shell jobs and subagents publish their counts on request; a reload may keep running work.
		try { pi.events?.emit?.(BACKGROUND_REQUEST_EVENT, { sessionId }); } catch { /* optional */ }
	});
	pi.on("session_shutdown", () => resetSession());
	pi.on("agent_start", () => { running = true; abort(); });
	// This warmer owns warming for its APIs. Pi's refresh runs the payload hook, which would reset this wait.
	pi.on("cache_warming_decision", (_event, context) => {
		try {
			const policy = d.policy();
			const api = routedModel(context)?.api;
			return policy.enabled && policy.warm.enabled && api !== undefined && policy.warm.apis.includes(api) ? { action: "stop" as const } : undefined;
		} catch { return undefined; }
	});
	// A new prompt from the user answers or replaces any open form; a delivered message does not.
	pi.on("before_agent_start", (event) => { if (event.messageType === "user") wakes.clearForms(); });
	pi.events?.on?.(BACKGROUND_EVENT, (data) => {
		const work = backgroundWork(data);
		if (work && mine(work.sessionId)) wakes.set(`background:${work.source}`, work.count > 0);
	});
	pi.events?.on?.(WAKE_PENDING_EVENT, (data) => {
		const wake = readWakePending(data);
		if (wake && mine(wake.sessionId)) wakes.set(wake.key, wake.pending);
	});
	pi.on("tool_execution_start", (event) => {
		if (!event.parentToolCallId) tools.add(event.toolCallId);
		toolArgs.set(event.toolCallId, event.args);
	});
	pi.on("tool_execution_end", (event) => {
		tools.delete(event.toolCallId);
		const args = toolArgs.get(event.toolCallId);
		toolArgs.delete(event.toolCallId);
		if (artifactWakes(d.policy().warm.formTools, event.toolName, args, event.isError)) wakes.set(formWakeKey(event.toolCallId, event.result?.details), true);
	});
	pi.on("agent_end", () => { running = false; tools.clear(); toolArgs.clear(); });
	pi.on("message_end", (event) => {
		const message = event.message as { role?: string; customType?: string; details?: unknown; provider?: unknown; model?: unknown; stopReason?: unknown; usage?: unknown };
		if (message.role === "custom" && message.customType === ARTIFACT_FEEDBACK) { wakes.answer(feedbackIds(message.details)); return; }
		if (message.role !== "assistant" || message.stopReason === "error" || message.stopReason === "aborted") return;
		const captured = d.latest();
		if (!captured?.payload || message.provider !== captured.provider || message.model !== captured.id) return;
		const observedTtl = usageCacheTtlMs(message.usage);
		if (observedTtl === undefined) return;
		turnUsage = message.usage;
		// Turn 1 arms before assistant usage exists; reschedule an active timer or recover from a premature shorter-TTL stop.
		if (inFlight !== undefined || armedFor !== captured || observedTtl === armedTtlMs) return;
		const delay = warmDelayMs(observedTtl);
		if (delay === undefined) { clearTimer(); clearArmed(); return; }
		const due = captured.at + delay;
		const deadline = due + Math.floor((observedTtl - delay) / 2);
		if (timer === undefined && !(observedTtl > (armedTtlMs ?? 0) && d.now() <= deadline)) return;
		const policy = d.policy();
		if (!policy.enabled || !policy.warm.enabled || !policy.warm.apis.includes(captured.api)) { clearTimer(); clearArmed(); return; }
		armedTtlMs = observedTtl;
		schedule(due);
	});

	return {
		rearm(context) {
			abort();
			clearArmed();
			ctx = context;
			spent = 0;
			lastWarmCost = undefined;
			turnUsage = undefined;
			lastWarmUsage = undefined;
			const captured = d.latest();
			const policy = d.policy();
			if (!captured?.payload || !policy.enabled || !policy.warm.enabled || !policy.warm.apis.includes(captured.api)) { clearTimer(); return; }
			// A capped replay changes a fixed thinking budget, which the provider keys the message cache on.
			if (payloadThinkingBudget(captured.payload) !== undefined) return stop("thinking-budget");
			const ttlMs = lifetimeFor(context, captured);
			const delay = warmDelayMs(ttlMs);
			if (delay === undefined) { clearTimer(); return; }
			armedFor = captured;
			armedTtlMs = ttlMs;
			schedule(captured.at + delay);
		},
		cancel() { clearTimer(); clearArmed(); abort(); turnUsage = undefined; lastWarmUsage = undefined; },
	};
}
