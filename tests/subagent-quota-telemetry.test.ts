import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";

const execFileAsync = promisify(execFile);
import { createLimitStore } from "../lib/limit-store.ts";
import { claimSharedPoll, readShared, writeShared } from "../lib/limit-share.ts";
import { adoptSharedHeaderReading, applyLimitHeaders, recordPlanLimitExhaustion } from "../lib/limit-headers.ts";
import { limitTelemetry } from "../lib/subagents/limit-telemetry.ts";
import { windowReading } from "../lib/subagents/windows.ts";
import { createChildRateLimitGuard } from "../lib/rate-limit-recovery/child.ts";
import type { CapturedLimit } from "../lib/rate-limit-recovery/core.ts";
import { recordPlanHint, resetFromReadings } from "../lib/rate-limit-recovery/plan-limit.ts";
import { agedReading } from "../lib/limit-merge.ts";
import { VIRTUAL_MODEL_API } from "../lib/routed-model.ts";
import { createDollarsCollector } from "../lib/usage-dollars/collect.ts";
import usageGuard from "../extensions/usage-guard.ts";
import { Recovery } from "../lib/rate-limit-recovery/controller.ts";

const dirs: string[] = [];
function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

const NOW = 1_797_717_000_000;
const CODEX_MODEL = { id: "gpt-6.3-astra", provider: "openai-codex", api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api" };
const CLAUDE_MODEL = { id: "claude-opus-5-5", provider: "anthropic", api: "anthropic-messages", baseUrl: "https://api.anthropic.com" };
const MERIDIAN_MODEL = { id: "claude-opus-5-5", provider: "anthropic", api: "anthropic-messages", baseUrl: "http://127.0.0.1:3456" };
const VIRTUAL_MODEL = { id: "auto", provider: "virtual", api: VIRTUAL_MODEL_API, baseUrl: "virtual://" };

function makeHarness(ext: InlineExtension, model: { id: string; provider: string; api: string; baseUrl?: string }) {
	const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
	const pi = {
		on(name: string, fn: (event: unknown, ctx: unknown) => unknown) {
			const list = handlers.get(name) ?? [];
			list.push(fn);
			handlers.set(name, list);
		},
		appendEntry() {},
	};
	const factory = typeof ext === "function" ? ext : ext.factory;
	Reflect.apply(factory, undefined, [pi]);
	const ctx = {
		model,
		signal: new AbortController().signal,
		abort() {},
		modelRegistry: {
			getProvider(id: string) {
				if (id === model.provider) return { baseUrl: model.baseUrl };
				return undefined;
			},
			getRegisteredNativeProvider: () => undefined,
			getRegisteredProviderConfig: () => undefined,
			registerProvider() {},
			unregisterProvider() {},
			getApiKeyForProvider: async () => undefined,
		},
		ui: { notify() {} },
	};
	return {
		ctx,
		async emit(name: string, event: unknown = {}) {
			let last: unknown;
			for (const fn of handlers.get(name) ?? []) last = await fn(event, ctx);
			return last;
		},
	};
}

test("child limitTelemetry captures Codex WebSocket codex.rate_limits into store, disk share, and maxWindowPct", async () => {
	const shareDir = join(tempDir("subagent-ws-"), "status-plus-limits");
	const store = createLimitStore();
	const notified: string[] = [];
	store.subscribe((provider) => notified.push(provider));

	const h = makeHarness(limitTelemetry({ shareDir, store, now: () => NOW }), CODEX_MODEL);
	await h.emit("provider_stream_event", {
		type: "provider_stream_event",
		provider: "openai-codex",
		api: "openai-codex-responses",
		model: CODEX_MODEL.id,
		data: {
			type: "codex.rate_limits",
			rate_limits: {
				allowed: true,
				limit_reached: false,
				primary: { used_percent: 94, window_minutes: 10080, reset_after_seconds: 400_000 },
				secondary: null,
			},
		},
	});

	assert.deepEqual(notified, ["openai-codex"]);
	const reading = windowReading((p) => store.get(p), "openai-codex/gpt-6.3-astra", NOW);
	assert.ok("reading" in reading, JSON.stringify(reading));
	assert.equal(reading.reading.label, "openai-codex 7d");
	assert.equal(reading.reading.pct, 94);

	const onDisk = readShared(shareDir, "openai-codex", NOW);
	assert.equal(onDisk?.source, "headers");
	assert.equal(onDisk?.entries?.[0]?.key, "seven_day");
	assert.equal(onDisk?.entries?.[0]?.usedPct, 94);
});

test("child limitTelemetry captures HTTP response headers directly and defers virtual-model headers to message_end", async () => {
	const shareDir = join(tempDir("subagent-http-"), "status-plus-limits");
	const store = createLimitStore();

	// Direct Anthropic model.
	const direct = makeHarness(limitTelemetry({ shareDir, store, now: () => NOW }), CLAUDE_MODEL);
	await direct.emit("after_provider_response", {
		headers: {
			"anthropic-ratelimit-unified-5h-utilization": "0.87",
			"anthropic-ratelimit-unified-5h-reset": String(Math.round((NOW + 3_600_000) / 1000)),
		},
	});
	assert.equal(store.get("anthropic")?.entries[0]?.usedPct, 87);
	assert.equal(readShared(shareDir, "anthropic", NOW)?.entries?.[0]?.usedPct, 87);

	// Virtual model buffers headers until message_end names the routed provider.
	const virt = makeHarness(limitTelemetry({ shareDir, store, now: () => NOW + 1_000 }), VIRTUAL_MODEL);
	await virt.emit("after_provider_response", {
		headers: {
			"x-codex-primary-used-percent": "61",
			"x-codex-primary-window-minutes": "300",
			"x-codex-primary-reset-after-seconds": "600",
		},
	});
	assert.equal(store.get("openai-codex"), undefined, "virtual headers wait for message_end provider");
	await virt.emit("message_end", {
		message: { role: "assistant", provider: "openai-codex", model: "gpt-6.3-astra", stopReason: "stop" },
	});
	assert.equal(store.get("openai-codex")?.entries[0]?.usedPct, 61);
	assert.equal(readShared(shareDir, "openai-codex", NOW + 1_000)?.entries?.[0]?.usedPct, 61);
});

test("structured usage_limit_reached PlanHint in child guard marks window 100% exhausted in store and disk share, and later headroom clears it", async () => {
	const shareDir = join(tempDir("subagent-plan-"), "status-plus-limits");
	const store = createLimitStore();
	const resetAtMs = NOW + 4 * 86_400_000;

	// Seed stale 92% 7d + 40% 5h from yesterday (exact Dec 19 failure mode).
	writeShared(shareDir, "openai-codex", {
		atMs: NOW - 86_400_000,
		triedAtMs: NOW - 86_400_000,
		failures: 0,
		source: "headers",
		entries: [
			{ label: "5h", key: "five_hour", windowSeconds: 18_000, usedPct: 40, resetMs: NOW + 7_200_000, sampledMs: NOW - 86_400_000 },
			{ label: "7d", key: "seven_day", windowSeconds: 604_800, usedPct: 92, resetMs: resetAtMs, sampledMs: NOW - 86_400_000 },
		],
	});

	const captured: CapturedLimit[] = [];
	const guard = createChildRateLimitGuard({
		onLimit(limit) {
			captured.push(limit);
			if (limit.kind === "plan") {
				recordPlanLimitExhaustion({
					member: limit.provider,
					window: limit.window,
					resetAtMs: limit.resetAtMs,
					store,
					shareDir,
					sharedOnly: true,
					now: NOW,
				});
			}
		},
	});
	const h = makeHarness(guard.extension, CODEX_MODEL);
	await h.emit("session_start");
	recordPlanHint(h.ctx.signal, { type: "usage_limit_reached", resetAtMs, windowMinutes: 10080 });
	await h.emit("message_end", {
		message: { role: "assistant", provider: "openai-codex", model: CODEX_MODEL.id, stopReason: "error", errorMessage: "You have hit your ChatGPT usage limit" },
	});

	assert.equal(captured.length, 1);
	const snap = store.get("openai-codex");
	const sevenDay = snap?.entries.find((e) => e.key === "seven_day");
	const fiveHour = snap?.entries.find((e) => e.key === "five_hour");
	assert.equal(sevenDay?.usedPct, 100);
	assert.equal(sevenDay?.exhausted, true);
	assert.equal(sevenDay?.resetMs, resetAtMs);
	assert.equal(fiveHour?.usedPct, 40, "other windows stay intact");

	const onDisk = readShared(shareDir, "openai-codex", NOW);
	assert.equal(onDisk?.entries?.find((e) => e.key === "seven_day")?.exhausted, true);
	assert.equal(onDisk?.entries?.find((e) => e.key === "seven_day")?.usedPct, 100);

	// Later granted reset header clears exhausted cleanly.
	applyLimitHeaders({
		member: "openai-codex",
		headers: {
			"x-codex-primary-used-percent": "0",
			"x-codex-primary-window-minutes": "10080",
			"x-codex-primary-reset-after-seconds": "604800",
		},
		store,
		shareDir,
		sharedOnly: true,
		complete: true,
		now: NOW + 60_000,
	});
	const refreshed = store.get("openai-codex")?.entries.find((e) => e.key === "seven_day");
	assert.equal(refreshed?.usedPct, 0);
	assert.notEqual(refreshed?.exhausted, true);
	guard.dispose();
});

test("child limitTelemetry nudges store.refresh on polled providers (Meridian proxy) and records rejections/successes", async () => {
	const shareDir = join(tempDir("subagent-polled-"), "status-plus-limits");
	const store = createLimitStore();
	const refreshed: Array<[string, boolean]> = [];
	store.setRefresher(async (provider, force) => { refreshed.push([provider, force]); });
	store.set("anthropic", {
		atMs: NOW - 10_000,
		source: "poll",
		entries: [{ label: "5h", key: "five_hour", usedPct: 50, proxyRejected: true, resetMs: NOW + 3_600_000 }],
	});
	assert.equal(store.get("anthropic")?.entries[0]?.exhausted, true);

	const h = makeHarness(limitTelemetry({ shareDir, store, now: () => NOW }), MERIDIAN_MODEL);
	await h.emit("message_end", {
		message: { role: "assistant", provider: "anthropic", model: MERIDIAN_MODEL.id, stopReason: "stop" },
	});
	assert.equal(store.get("anthropic")?.entries[0]?.exhausted, false, "successful child turn clears stale proxy rejection");
	assert.deepEqual(refreshed, [["anthropic", false]]);
});

test("claimSharedPoll prevents poll stampedes across concurrent callers and leaves no lock files behind", () => {
	const shareDir = join(tempDir("stampede-"), "status-plus-limits");
	const results = Array.from({ length: 8 }, () => claimSharedPoll(shareDir, "anthropic", 0, 60_000, NOW));
	const winners = results.filter((r) => r.claimed);
	assert.equal(winners.length, 1, "exactly one process claims a poll window");
	assert.equal(readShared(shareDir, "anthropic", NOW)?.triedAtMs, NOW);
	assert.deepEqual(readdirSync(shareDir), ["anthropic.json"], "no stray lock or temp files");

	// After the gap passes, a new caller claims it cleanly.
	const afterGap = claimSharedPoll(shareDir, "anthropic", 0, 60_000, NOW + 60_001);
	assert.equal(afterGap.claimed, true);
	assert.equal(readShared(shareDir, "anthropic", NOW + 60_001)?.triedAtMs, NOW + 60_001);
});

test("updateShared and applyLimitHeaders merge partial readings from two writers without losing windows or regressing timestamps", () => {
	const shareDir = join(tempDir("merge-"), "status-plus-limits");
	const storeA = createLimitStore();
	const storeB = createLimitStore();

	// Writer A reports 5h at t=1000.
	applyLimitHeaders({
		member: "anthropic",
		headers: {
			"anthropic-ratelimit-unified-5h-utilization": "0.45",
			"anthropic-ratelimit-unified-5h-reset": String(Math.round((NOW + 3_600_000) / 1000)),
		},
		store: storeA,
		shareDir,
		sharedOnly: true,
		now: NOW + 1_000,
	});

	// Writer B reports only 7d at t=900 (older timestamp) — must keep A's newer 5h AND add B's 7d!
	applyLimitHeaders({
		member: "anthropic",
		headers: {
			"anthropic-ratelimit-unified-7d-utilization": "0.62",
			"anthropic-ratelimit-unified-7d-reset": String(Math.round((NOW + 5 * 86_400_000) / 1000)),
		},
		store: storeB,
		shareDir,
		sharedOnly: true,
		now: NOW + 900,
	});

	const onDisk = readShared(shareDir, "anthropic", NOW + 1_000);
	assert.equal(onDisk?.atMs, NOW + 1_000, "file timestamp never regresses");
	assert.equal(onDisk?.entries?.find((e) => e.key === "five_hour")?.usedPct, 45);
	assert.equal(onDisk?.entries?.find((e) => e.key === "seven_day")?.usedPct, 62);
	assert.deepEqual(readdirSync(shareDir), ["anthropic.json"]);
});

test("property: randomized multi-writer interleavings of headers, complete WS snapshots, and plan exhaustions preserve per-window freshness", () => {
	const shareDir = join(tempDir("prop-"), "status-plus-limits");
	const storeA = createLimitStore();
	const storeB = createLimitStore();
	let seed = 0x5eed1234;
	const nextRand = () => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return seed / 0x1_0000_0000;
	};

	let now = NOW;
	// Track the newest non-expired reading written for five_hour and seven_day (before complete drops).
	let latest7d: { pct: number; exhausted: boolean; at: number } | undefined;

	for (let step = 0; step < 60; step++) {
		const dt = Math.floor(nextRand() * 20_000) + 1_000;
		now += dt;
		const store = nextRand() < 0.5 ? storeA : storeB;
		const kind = nextRand();
		if (kind < 0.4) {
			const pct = Math.floor(nextRand() * 99);
			applyLimitHeaders({
				member: "openai-codex",
				headers: {
					"x-codex-primary-used-percent": String(pct),
					"x-codex-primary-window-minutes": "10080",
					"x-codex-primary-reset-after-seconds": "400000",
				},
				store,
				shareDir,
				sharedOnly: true,
				complete: true,
				now,
			});
			latest7d = { pct, exhausted: false, at: now };
		} else if (kind < 0.7) {
			recordPlanLimitExhaustion({
				member: "openai-codex",
				window: "7d",
				resetAtMs: now + 400_000_000,
				store,
				shareDir,
				sharedOnly: true,
				now,
			});
			latest7d = { pct: 100, exhausted: true, at: now };
		} else {
			// Out-of-order stale writer from 60 s ago must never overwrite a newer reading.
			const staleAt = now - 60_000;
			applyLimitHeaders({
				member: "openai-codex",
				headers: {
					"x-codex-primary-used-percent": "11",
					"x-codex-primary-window-minutes": "10080",
					"x-codex-primary-reset-after-seconds": "400000",
				},
				store,
				shareDir,
				sharedOnly: true,
				complete: false,
				now: staleAt,
			});
		}
		if (latest7d) {
			const disk = readShared(shareDir, "openai-codex", now);
			const e7 = disk?.entries?.find((e) => e.key === "seven_day");
			assert.equal(e7?.usedPct, latest7d.pct, `step ${step}: newest 7d pct must survive stale writers`);
			assert.equal(e7?.exhausted === true, latest7d.exhausted, `step ${step}: exhausted flag must match newest evidence`);
		}
	}
	assert.deepEqual(readdirSync(shareDir), ["openai-codex.json"], "zero leftover lock/tmp files after 60 operations");
});

test("usage({ all: true }) adopts fresh disk readings for header-only providers already cached in store, and main message_end records PlanHint", async () => {
	const agentDir = tempDir("usage-guard-sync-");
	const shareDir = join(agentDir, "status-plus-limits");
	const store = createLimitStore();
	const resetAtMs = NOW + 4 * 86_400_000;

	// Stale 92% cached in-memory in this process.
	store.set("openai-codex", {
		atMs: NOW - 86_400_000,
		source: "headers",
		entries: [{ label: "7d", key: "seven_day", windowSeconds: 604_800, usedPct: 92, resetMs: resetAtMs, sampledMs: NOW - 86_400_000 }],
	});
	// Another process or subagent wrote 100% exhausted to disk.
	writeShared(shareDir, "openai-codex", {
		atMs: NOW - 1_000,
		triedAtMs: NOW - 1_000,
		failures: 0,
		source: "headers",
		entries: [{ label: "7d", key: "seven_day", windowSeconds: 604_800, usedPct: 100, exhausted: true, allowed: false, resetMs: resetAtMs, sampledMs: NOW - 1_000 }],
	});

	let toolExecute: ((id: string, params: Record<string, unknown>, signal: AbortSignal, onUpdate: undefined, ctx: unknown) => Promise<{ content: Array<{ text: string }> }>) | undefined;
	const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
	const pi = {
		on(name: string, fn: (event: unknown, ctx: unknown) => unknown) {
			const list = handlers.get(name) ?? [];
			list.push(fn);
			handlers.set(name, list);
		},
		registerTool(def: { name: string; execute: typeof toolExecute }) {
			if (def.name === "usage") toolExecute = def.execute;
		},
		registerCommand() {},
		appendEntry() {},
		sendMessage() {},
	};
	const configFile = join(agentDir, "pi-extras.json");
	const dollars = createDollarsCollector({
		agentDir,
		configFile,
		fetch: async () => { throw new TypeError("no network in tests"); },
	});
	Reflect.apply(usageGuard, undefined, [pi, {
		store,
		configFile,
		logFile: join(agentDir, "usage-guard.log"),
		now: () => NOW,
		dollars,
	}]);

	const ctx = {
		model: CLAUDE_MODEL,
		isIdle: () => true,
		modelRegistry: {
			getAll: () => [CLAUDE_MODEL, CODEX_MODEL],
			getAvailable: () => [CLAUDE_MODEL, CODEX_MODEL],
			getProvider: (id: string) => (id === "anthropic" ? { baseUrl: CLAUDE_MODEL.baseUrl } : undefined),
		},
		sessionManager: { getBranch: () => [], getEntries: () => [] },
		ui: { notify() {} },
	};
	assert.ok(toolExecute);
	const out = await toolExecute("t1", { all: true }, new AbortController().signal, undefined, ctx);
	const parsed = JSON.parse(out.content[0].text) as { limits?: Array<{ provider: string; usedPct?: number; exhausted?: boolean }> };
	const codexEntry = store.get("openai-codex")?.entries.find((e) => e.key === "seven_day");
	assert.equal(codexEntry?.usedPct, 100, "usage({ all: true }) adopted 100% exhausted from disk without refresh: true");
	assert.equal(codexEntry?.exhausted, true);
	assert.ok(parsed.limits?.some((l) => l.provider === "openai-codex" && l.usedPct === 100));

	// Main-session message_end with sanitized usage_limit_reached PlanHint also updates store and disk.
	const nextReset = NOW + 5 * 86_400_000;
	for (const fn of handlers.get("message_end") ?? []) {
		await fn({
			message: {
				role: "assistant",
				provider: "openai-codex",
				model: CODEX_MODEL.id,
				stopReason: "error",
				errorMessage: `Provider usage limit: ${JSON.stringify({ type: "usage_limit_reached", resets_at: Math.round(nextReset / 1000), limit_window_minutes: 10080 })}`,
			},
		}, ctx);
	}
	assert.equal(adoptSharedHeaderReading(shareDir, "openai-codex", createLimitStore(), NOW), true);
	assert.equal(readShared(shareDir, "openai-codex", NOW)?.entries?.find((e) => e.key === "seven_day")?.resetMs, Math.round(nextReset / 1000) * 1000);
});

test("multi-process OS concurrency: 6 parallel Node processes racing claimSharedPoll elect exactly 1 poller and racing applyLimitHeaders keep all windows", async () => {
	const shareDir = join(tempDir("multiproc-"), "status-plus-limits");
	const cwd = join(import.meta.dirname, "..");
	const liveNow = Date.now();
	const claimScript = `
		import { claimSharedPoll } from "./lib/limit-share.ts";
		const res = claimSharedPoll(${JSON.stringify(shareDir)}, "anthropic", 0, 60000, ${liveNow});
		process.stdout.write(res.claimed ? "WIN" : "SKIP");
	`;
	const claimRuns = await Promise.all(
		Array.from({ length: 6 }, () => execFileAsync(process.execPath, ["--input-type=module", "-e", claimScript], { cwd })),
	);
	const winners = claimRuns.filter((r) => r.stdout.trim() === "WIN");
	assert.equal(winners.length, 1, `expected 1 winner across 6 OS processes, got ${winners.length}`);
	assert.deepEqual(readdirSync(shareDir), ["anthropic.json"]);

	const writeHeader = (headerKey: string, headerVal: string, resetKey: string, resetSec: number, atMs: number) => {
		const script = `
			import { createLimitStore } from "./lib/limit-store.ts";
			import { applyLimitHeaders } from "./lib/limit-headers.ts";
			applyLimitHeaders({
				member: "anthropic",
				headers: { ${JSON.stringify(headerKey)}: ${JSON.stringify(headerVal)}, ${JSON.stringify(resetKey)}: ${JSON.stringify(String(resetSec))} },
				store: createLimitStore(),
				shareDir: ${JSON.stringify(shareDir)},
				sharedOnly: true,
				now: ${atMs},
			});
		`;
		return execFileAsync(process.execPath, ["--input-type=module", "-e", script], { cwd });
	};
	const reset5h = Math.round((liveNow + 3_600_000) / 1000);
	const reset7d = Math.round((liveNow + 5 * 86_400_000) / 1000);
	await Promise.all([
		writeHeader("anthropic-ratelimit-unified-5h-utilization", "0.51", "anthropic-ratelimit-unified-5h-reset", reset5h, liveNow + 2_000),
		writeHeader("anthropic-ratelimit-unified-7d-utilization", "0.73", "anthropic-ratelimit-unified-7d-reset", reset7d, liveNow + 2_001),
		writeHeader("anthropic-ratelimit-unified-5h-utilization", "0.55", "anthropic-ratelimit-unified-5h-reset", reset5h, liveNow + 2_005),
		writeHeader("anthropic-ratelimit-unified-7d-utilization", "0.77", "anthropic-ratelimit-unified-7d-reset", reset7d, liveNow + 2_006),
	]);
	const merged = readShared(shareDir, "anthropic", liveNow + 2_010);
	assert.equal(Math.round(merged?.entries?.find((e) => e.key === "five_hour")?.usedPct ?? -1), 55, "newest 5h survived 4 concurrent OS writers");
	assert.equal(Math.round(merged?.entries?.find((e) => e.key === "seven_day")?.usedPct ?? -1), 77, "newest 7d survived 4 concurrent OS writers");
	assert.deepEqual(readdirSync(shareDir), ["anthropic.json"], "zero leftover lock/tmp files after OS race");
});

test("regression H1: main-session Codex WebSocket usage_limit_reached updates store and disk even with prose-only errorMessage", async () => {
	const agentDir = tempDir("main-ws-plan-");
	const shareDir = join(agentDir, "status-plus-limits");
	const store = createLimitStore();
	const resetAtMs = NOW + 4 * 86_400_000;

	const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
	const pi = {
		on(name: string, fn: (event: unknown, ctx: unknown) => unknown) {
			const list = handlers.get(name) ?? [];
			list.push(fn);
			handlers.set(name, list);
		},
		registerCommand() {},
		appendEntry() {},
		sendMessage() {},
	};
	const recovery = Reflect.construct(Recovery, [pi, {
		configFile: join(agentDir, "pi-extras.json"),
		limits: store,
		now: () => NOW,
	}]) as Recovery;
	recovery.register();

	const signal = new AbortController().signal;
	const ctx = {
		mode: "tui",
		hasUI: true,
		model: CODEX_MODEL,
		signal,
		abort() {},
		isIdle: () => true,
		modelRegistry: {
			getProvider: () => undefined,
			getRegisteredNativeProvider: () => undefined,
			getRegisteredProviderConfig: () => undefined,
			registerProvider() {},
			unregisterProvider() {},
		},
		sessionManager: { getBranch: () => [], getEntries: () => [] },
		ui: { notify() {}, setStatus() {} },
	};
	for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx);
	recordPlanHint(signal, { type: "usage_limit_reached", resetAtMs, windowMinutes: 10080 });
	for (const fn of handlers.get("message_end") ?? []) {
		await fn({
			message: {
				role: "assistant",
				provider: "openai-codex",
				model: CODEX_MODEL.id,
				stopReason: "error",
				errorMessage: "You have hit your ChatGPT usage limit",
			},
		}, ctx);
	}
	const sevenDay = store.get("openai-codex")?.entries.find((e) => e.key === "seven_day");
	assert.equal(sevenDay?.usedPct, 100);
	assert.equal(sevenDay?.exhausted, true);
	assert.equal(sevenDay?.resetMs, resetAtMs);
	assert.equal(readShared(shareDir, "openai-codex", NOW)?.entries?.find((e) => e.key === "seven_day")?.exhausted, true);
	for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, ctx);
});

test("regression H3 & M1 & L5: out-of-order complete readings preserve newer windows, same-store partial merge works, unchanged adopt does not fire listeners, and complete drop propagates across processes", () => {
	const shareDir = join(tempDir("h3-m1-l5-"), "status-plus-limits");
	const store = createLimitStore();
	const reset5h = NOW + 3_600_000;
	const reset7d = NOW + 5 * 86_400_000;

	// H3a: same-store older partial reading is NOT dropped by store.set.
	applyLimitHeaders({
		member: "anthropic",
		headers: {
			"anthropic-ratelimit-unified-5h-utilization": "0.45",
			"anthropic-ratelimit-unified-5h-reset": String(Math.round(reset5h / 1000)),
		},
		store,
		shareDir,
		sharedOnly: true,
		now: NOW + 1_000,
	});
	applyLimitHeaders({
		member: "anthropic",
		headers: {
			"anthropic-ratelimit-unified-7d-utilization": "0.62",
			"anthropic-ratelimit-unified-7d-reset": String(Math.round(reset7d / 1000)),
		},
		store,
		shareDir,
		sharedOnly: true,
		now: NOW + 900,
	});
	assert.equal(Math.round(store.get("anthropic")?.entries.find((e) => e.key === "seven_day")?.usedPct ?? -1), 62);
	assert.equal(store.get("anthropic")?.atMs, NOW + 1_000);

	// H3b: stale complete: true reading does NOT wipe a newer disk window.
	writeShared(shareDir, "openai-codex", {
		atMs: NOW + 2_000,
		triedAtMs: NOW + 2_000,
		failures: 0,
		source: "headers",
		entries: [
			{ label: "5h", key: "five_hour", windowSeconds: 18_000, usedPct: 40, resetMs: reset5h, sampledMs: NOW + 2_000 },
			{ label: "7d", key: "seven_day", windowSeconds: 604_800, usedPct: 80, resetMs: reset7d, sampledMs: NOW + 2_000 },
		],
	});
	const codexStore = createLimitStore();
	applyLimitHeaders({
		member: "openai-codex",
		headers: {
			"x-codex-primary-used-percent": "70",
			"x-codex-primary-window-minutes": "10080",
			"x-codex-primary-reset-after-seconds": "86400",
		},
		store: codexStore,
		shareDir,
		sharedOnly: true,
		complete: true,
		now: NOW + 1_000,
	});
	assert.equal(codexStore.get("openai-codex")?.entries.find((e) => e.key === "five_hour")?.usedPct, 40);
	assert.equal(codexStore.get("openai-codex")?.entries.find((e) => e.key === "seven_day")?.usedPct, 80);

	// M1: unchanged adoptSharedHeaderReading returns false and triggers zero subscriber calls.
	let fires = 0;
	codexStore.subscribe(() => { fires++; });
	assert.equal(adoptSharedHeaderReading(shareDir, "openai-codex", codexStore, NOW + 2_500), false);
	assert.equal(fires, 0);

	// L5: newer complete: true reading on disk drops removed window in another process.
	applyLimitHeaders({
		member: "openai-codex",
		headers: {
			"x-codex-primary-used-percent": "10",
			"x-codex-primary-window-minutes": "10080",
			"x-codex-primary-reset-after-seconds": "604000",
		},
		store: createLimitStore(),
		shareDir,
		sharedOnly: true,
		complete: true,
		now: NOW + 3_000,
	});
	assert.equal(adoptSharedHeaderReading(shareDir, "openai-codex", codexStore, NOW + 3_500), true);
	assert.equal(codexStore.get("openai-codex")?.entries.find((e) => e.key === "five_hour"), undefined);
	assert.equal(codexStore.get("openai-codex")?.entries.find((e) => e.key === "seven_day")?.usedPct, 10);
});

test("regression H4 & M6: recordPlanLimitExhaustion handles missing window on cold store and deduplicates 24h vs 1d window", () => {
	const shareDir = join(tempDir("h4-m6-"), "status-plus-limits");
	const store = createLimitStore();
	const resetAtMs = NOW + 86_400_000;

	// H4: cold store with resetAtMs and no window still records an exhausted plan entry.
	const cold = recordPlanLimitExhaustion({
		member: "openai-codex",
		resetAtMs,
		store,
		shareDir,
		sharedOnly: true,
		now: NOW,
	});
	assert.equal(cold?.entries.find((e) => e.key === "plan")?.exhausted, true);
	assert.equal(readShared(shareDir, "openai-codex", NOW)?.entries?.find((e) => e.key === "plan")?.usedPct, 100);

	// M6: existing 24h window from Codex header is updated in place when plan limit names "1d".
	const store24 = createLimitStore();
	applyLimitHeaders({
		member: "openai-codex",
		headers: {
			"x-codex-primary-used-percent": "88",
			"x-codex-primary-window-minutes": "1440",
			"x-codex-primary-reset-after-seconds": "43200",
		},
		store: store24,
		shareDir: join(tempDir("m6-24h-"), "status-plus-limits"),
		sharedOnly: true,
		now: NOW,
	});
	const updated = recordPlanLimitExhaustion({
		member: "openai-codex",
		window: "1d",
		resetAtMs,
		store: store24,
		shareDir: join(tempDir("m6-24h-2-"), "status-plus-limits"),
		sharedOnly: true,
		now: NOW + 1_000,
	});
	assert.equal(updated?.entries.length, 1, "1d plan exhaustion updates existing 24h window without duplicating");
	assert.equal(updated?.entries[0]?.usedPct, 100);
	assert.equal(updated?.entries[0]?.exhausted, true);
});

test("regression R2-H1, R2-H2, R2-M1, R2-M2: fresh exhaustion strips stale/approximate, >5m buffered virtual headers never wipe newer disk exhaustion, stale headers never resurrect dropped complete windows, and whole-plan exhaustion skips modelFamily entries", async () => {
	// R2-H1: aged stale/approximate 92% reading replaced cleanly by fresh 100% exhaustion.
	const shareDir1 = join(tempDir("r2-h1-"), "status-plus-limits");
	const store1 = createLimitStore();
	const resetAtMs = NOW + 4 * 86_400_000;
	const aged = agedReading([{
		label: "7d",
		key: "seven_day",
		windowSeconds: 604_800,
		usedPct: 92,
		resetMs: resetAtMs,
		sampledMs: NOW - 86_400_000,
	}], NOW - 86_400_000, NOW);
	assert.equal(aged[0]?.stale, true);
	assert.equal(aged[0]?.approximate, true);
	store1.set("openai-codex", { atMs: NOW - 86_400_000, source: "headers", entries: aged });

	const snap1 = recordPlanLimitExhaustion({
		member: "openai-codex",
		window: "7d",
		resetAtMs,
		store: store1,
		shareDir: shareDir1,
		sharedOnly: true,
		now: NOW,
	});
	assert.equal(snap1?.entries[0]?.usedPct, 100);
	assert.equal(snap1?.entries[0]?.exhausted, true);
	assert.equal(snap1?.entries[0]?.stale, undefined, "fresh exhaustion must clear stale");
	assert.equal(snap1?.entries[0]?.approximate, undefined, "fresh exhaustion must clear approximate");
	const rr = resetFromReadings(store1.get("openai-codex"), NOW);
	assert.ok(typeof rr === "object" && rr.resetAtMs === resetAtMs, `resetFromReadings should accept fresh exhaustion, got ${JSON.stringify(rr)}`);

	// R2-H2: virtual-model headers buffered >5m before message_end never overwrite a newer disk exhaustion (even past CLOCK_SKEW_MS).
	const shareDir2 = join(tempDir("r2-h2-"), "status-plus-limits");
	const store2 = createLimitStore();
	let clock = NOW;
	const virt = makeHarness(limitTelemetry({ shareDir: shareDir2, store: store2, now: () => clock }), VIRTUAL_MODEL);
	await virt.emit("after_provider_response", {
		headers: {
			"x-codex-primary-used-percent": "50",
			"x-codex-primary-window-minutes": "10080",
			"x-codex-primary-reset-after-seconds": "400000",
		},
	});
	// 5m 5s later (past 5m CLOCK_SKEW_MS), another process writes 100% exhaustion to disk.
	clock = NOW + 305_000;
	recordPlanLimitExhaustion({
		member: "openai-codex",
		window: "7d",
		resetAtMs: clock + 400_000_000,
		store: createLimitStore(),
		shareDir: shareDir2,
		sharedOnly: true,
		now: clock,
	});
	// 5s later, virtual child's message_end flushes the 5m10s-old buffered headers.
	clock = NOW + 310_000;
	await virt.emit("message_end", {
		message: { role: "assistant", provider: "openai-codex", model: CODEX_MODEL.id, stopReason: "stop" },
	});
	const disk2 = readShared(shareDir2, "openai-codex", clock);
	assert.equal(disk2?.atMs, NOW + 305_000, "5m+ buffered headers must not regress disk atMs");
	assert.equal(disk2?.entries?.find((e) => e.key === "seven_day")?.usedPct, 100, "5m+ buffered headers must not wipe newer exhaustion");
	assert.equal(disk2?.entries?.find((e) => e.key === "seven_day")?.exhausted, true);

	// R2-M1: older partial header never resurrects a window dropped by a newer complete: true snapshot.
	const shareDir3 = join(tempDir("r2-m1-"), "status-plus-limits");
	applyLimitHeaders({
		member: "openai-codex",
		headers: {
			"x-codex-primary-used-percent": "20",
			"x-codex-primary-window-minutes": "10080",
			"x-codex-primary-reset-after-seconds": "604000",
		},
		store: createLimitStore(),
		shareDir: shareDir3,
		sharedOnly: true,
		complete: true,
		now: NOW + 2_000,
	});
	applyLimitHeaders({
		member: "openai-codex",
		headers: {
			"x-codex-primary-used-percent": "90",
			"x-codex-primary-window-minutes": "300",
			"x-codex-primary-reset-after-seconds": "10000",
		},
		store: createLimitStore(),
		shareDir: shareDir3,
		sharedOnly: true,
		complete: false,
		now: NOW + 2_000,
		sampledAtMs: NOW + 1_500,
	});
	const disk3 = readShared(shareDir3, "openai-codex", NOW + 2_000);
	assert.equal(disk3?.entries?.find((e) => e.key === "five_hour"), undefined, "older header must not resurrect dropped 5h window");
	assert.equal(disk3?.entries?.find((e) => e.key === "seven_day")?.usedPct, 20);

	// R2-M2: whole-plan 7d exhaustion does not hit a modelFamily-scoped window sorted ahead of seven_day.
	const store4 = createLimitStore();
	store4.set("anthropic", {
		atMs: NOW - 1_000,
		source: "headers",
		entries: [
			{ label: "7d-opus", key: "seven_day_opus", modelFamily: "opus", windowSeconds: 604_800, usedPct: 10, resetMs: resetAtMs, sampledMs: NOW - 1_000 },
			{ label: "7d", key: "seven_day", windowSeconds: 604_800, usedPct: 95, resetMs: resetAtMs, sampledMs: NOW - 1_000 },
		],
	});
	const snap4 = recordPlanLimitExhaustion({
		member: "anthropic",
		window: "7d",
		resetAtMs,
		store: store4,
		shareDir: join(tempDir("r2-m2-"), "status-plus-limits"),
		sharedOnly: false,
		now: NOW,
	});
	assert.equal(snap4?.entries.find((e) => e.key === "seven_day_opus")?.usedPct, 10, "model-family window stays untouched");
	assert.equal(snap4?.entries.find((e) => e.key === "seven_day")?.usedPct, 100);
	assert.equal(snap4?.entries.find((e) => e.key === "seven_day")?.exhausted, true);
});

test("regression R3-H1, R3-M1, R3-L1: status-plus timestamps & clears virtualHeaders across turns, sharedOnly:false rejects stale headers, and recordPlanLimitExhaustion narrows against newer complete disk snapshot", async () => {
	// R3-M1: sharedOnly === false must not overwrite newer headers when sampledAtMs < existing.atMs.
	const shareDirM1 = join(tempDir("r3-m1-"), "status-plus-limits");
	const storeM1 = createLimitStore();
	const reset5h = Math.round((NOW + 3_600_000) / 1000);
	applyLimitHeaders({
		member: "anthropic",
		headers: {
			"anthropic-ratelimit-unified-5h-utilization": "0.95",
			"anthropic-ratelimit-unified-5h-reset": String(reset5h),
		},
		store: storeM1,
		shareDir: shareDirM1,
		sharedOnly: false,
		now: NOW + 1_000,
	});
	applyLimitHeaders({
		member: "anthropic",
		headers: {
			"anthropic-ratelimit-unified-5h-utilization": "0.40",
			"anthropic-ratelimit-unified-5h-reset": String(reset5h),
		},
		store: storeM1,
		shareDir: shareDirM1,
		sharedOnly: false,
		now: NOW + 2_000,
		sampledAtMs: NOW + 500,
	});
	assert.equal(Math.round(storeM1.get("anthropic")?.entries[0]?.usedPct ?? -1), 95, "older delayed header must not overwrite newer sharedOnly:false reading");

	// R3-L1: recordPlanLimitExhaustion narrows stale in-memory windows when disk has a newer complete: true snapshot.
	const shareDirL1 = join(tempDir("r3-l1-"), "status-plus-limits");
	const storeL1 = createLimitStore();
	const reset7d = NOW + 5 * 86_400_000;
	storeL1.set("openai-codex", {
		atMs: NOW - 500,
		source: "headers",
		entries: [
			{ label: "5h", key: "five_hour", windowSeconds: 18_000, usedPct: 30, resetMs: NOW + 3_600_000, sampledMs: NOW - 500 },
			{ label: "7d", key: "seven_day", windowSeconds: 604_800, usedPct: 80, resetMs: reset7d, sampledMs: NOW - 500 },
		],
	});
	writeShared(shareDirL1, "openai-codex", {
		atMs: NOW - 100,
		triedAtMs: NOW - 100,
		failures: 0,
		source: "headers",
		complete: true,
		entries: [
			{ label: "7d", key: "seven_day", windowSeconds: 604_800, usedPct: 90, resetMs: reset7d, sampledMs: NOW - 100 },
		],
	});
	const snapL1 = recordPlanLimitExhaustion({
		member: "openai-codex",
		window: "7d",
		resetAtMs: reset7d,
		store: storeL1,
		shareDir: shareDirL1,
		sharedOnly: true,
		now: NOW,
	});
	assert.equal(snapL1?.entries.find((e) => e.key === "five_hour"), undefined, "dropped window must not survive newer complete disk snapshot");
	assert.equal(snapL1?.entries.find((e) => e.key === "seven_day")?.exhausted, true);

	// R3-H1: status-plus timestamps virtualHeaders at capture and clears them on turn_end/session boundaries.
	const agentDir = tempDir("r3-h1-status-");
	const cwd = join(import.meta.dirname, "..");
	const script = `
		import assert from "node:assert/strict";
		import { join } from "node:path";
		import { sharedLimitStore } from "./lib/limit-store.ts";
		import { readShared } from "./lib/limit-share.ts";
		import { recordPlanLimitExhaustion } from "./lib/limit-headers.ts";
		import { VIRTUAL_MODEL_API } from "./lib/routed-model.ts";
		import statusPlus from "./extensions/status-plus.ts";

		const handlers = new Map();
		const pi = {
			on(name, fn) {
				const list = handlers.get(name) ?? [];
				list.push(fn);
				handlers.set(name, list);
			},
			events: { on() {}, emit() {} },
			appendEntry() {},
		};
		statusPlus(pi);
		const emit = async (name, event, ctx) => {
			for (const fn of handlers.get(name) ?? []) await fn(event, ctx);
		};
		const virtModel = { id: "auto", provider: "virtual", api: VIRTUAL_MODEL_API, baseUrl: "virtual://" };
		const ctx = {
			mode: "print",
			hasUI: false,
			model: virtModel,
			modelRegistry: { getProvider: () => undefined },
			sessionManager: { getBranch: () => [], getEntries: () => [] },
			ui: { setStatus() {}, setWidget() {}, setFooter() {}, notify() {}, theme: { fg: (_c, s) => s } },
		};
		const shareDir = join(process.env.PI_CODING_AGENT_DIR, "status-plus-limits");
		let fakeNow = Date.now();
		Date.now = () => fakeNow;

		// Case 1: main buffers virtualHeaders at t0, subagent exhausts 7d at t0 + 30s, main finishes at t0 + 60s.
		await emit("after_provider_response", {
			headers: {
				"x-codex-primary-used-percent": "50",
				"x-codex-primary-window-minutes": "10080",
				"x-codex-primary-reset-after-seconds": "400000",
			},
		}, ctx);
		fakeNow += 30_000;
		const tExhaust = fakeNow;
		recordPlanLimitExhaustion({
			member: "openai-codex",
			window: "7d",
			resetAtMs: tExhaust + 400_000_000,
			store: sharedLimitStore(),
			shareDir,
			sharedOnly: true,
			now: tExhaust,
		});
		fakeNow += 30_000;
		await emit("message_end", {
			message: { role: "assistant", provider: "openai-codex", model: "gpt-6.3-astra", stopReason: "stop", timestamp: fakeNow },
		}, ctx);
		const codex7d = sharedLimitStore().get("openai-codex")?.entries.find((e) => e.key === "seven_day");
		assert.equal(codex7d?.usedPct, 100, "stale buffered virtualHeaders must not overwrite newer exhaustion in store");
		assert.equal(codex7d?.exhausted, true);
		const diskCodex = readShared(shareDir, "openai-codex", fakeNow);
		assert.equal(diskCodex?.entries?.find((e) => e.key === "seven_day")?.usedPct, 100, "stale buffered virtualHeaders must not overwrite newer exhaustion on disk");

		// Case 2: aborted turn clears buffered virtualHeaders at turn_end so next turn cannot apply stale headers.
		await emit("after_provider_response", {
			headers: {
				"anthropic-ratelimit-unified-5h-utilization": "0.33",
				"anthropic-ratelimit-unified-5h-reset": String(Math.round((fakeNow + 3_600_000) / 1000)),
			},
		}, ctx);
		await emit("turn_end", {}, ctx);
		await emit("message_end", {
			message: { role: "assistant", provider: "anthropic", model: "claude-opus-5-5", stopReason: "stop", timestamp: fakeNow },
		}, ctx);
		assert.equal(sharedLimitStore().get("anthropic"), undefined, "aborted turn's virtualHeaders must be cleared at turn_end");
	`;
	await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
		cwd,
		env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, STATUS_PLUS_POLL_LIMITS: "0" },
	});
});

test("a reply that started before a refusal does not clear it, in a child and in main; a later one does", async () => {
	const window = { label: "5h", key: "five_hour", usedPct: 100, noPercent: true, proxyRejected: true, resetMs: NOW + 3_600_000 };
	const refused = () => {
		const store = createLimitStore();
		store.set("anthropic", { atMs: NOW - 60_000, source: "poll", entries: [window] });
		store.recordRejection("anthropic", MERIDIAN_MODEL.id, NOW);
		return store;
	};
	const said = (timestamp: number) => ({ message: { role: "assistant", provider: "anthropic", model: MERIDIAN_MODEL.id, stopReason: "stop", timestamp } });
	const store = refused();
	const child = makeHarness(limitTelemetry({ shareDir: join(tempDir("subagent-late-"), "status-plus-limits"), store, now: () => NOW + 30_000 }), MERIDIAN_MODEL);
	await child.emit("message_end", said(NOW - 5_000));
	assert.equal(store.get("anthropic")?.entries[0]?.exhausted, true, "accepted before the refusal, so no evidence against it");
	await child.emit("message_end", said(NOW + 5_000));
	assert.equal(store.get("anthropic")?.entries[0]?.exhausted, false);

	const mainStore = refused(), dir = tempDir("usage-guard-late-"), configFile = join(dir, "pi-extras.json");
	const dollars = createDollarsCollector({ agentDir: dir, configFile, fetch: async () => { throw new TypeError("no network in tests"); } });
	const guard = { name: "usage-guard", factory: (pi: unknown) => {
		Reflect.apply(usageGuard, undefined, [Object.assign(pi as object, { registerTool() {}, registerCommand() {}, sendMessage() {} }), { store: mainStore, configFile, logFile: join(dir, "usage-guard.log"), now: () => NOW + 30_000, dollars }]);
	} } as InlineExtension;
	const main = makeHarness(guard, MERIDIAN_MODEL);
	await main.emit("message_end", said(NOW - 5_000));
	assert.equal(mainStore.get("anthropic")?.entries[0]?.exhausted, true);
	await main.emit("message_end", said(NOW + 5_000));
	assert.equal(mainStore.get("anthropic")?.entries[0]?.exhausted, false);
});

test("a plan refusal that names no window ends with the next newer header reading, in the store and on disk", () => {
	const shareDir = join(tempDir("subagent-nameless-"), "status-plus-limits");
	const store = createLimitStore();
	const headers = (used: number) => ({
		"x-codex-primary-used-percent": String(used), "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-after-seconds": "9000",
		"x-codex-secondary-used-percent": "41", "x-codex-secondary-window-minutes": "10080", "x-codex-secondary-reset-after-seconds": "200000",
	});
	const reply = (used: number, now: number) => applyLimitHeaders({ member: "openai-codex", headers: headers(used), store, shareDir, sharedOnly: true, now });
	const nameless = () => [store.get("openai-codex")?.entries, readShared(shareDir, "openai-codex", NOW + 120_000)?.entries]
		.map((entries) => entries?.some((entry) => entry.key === "plan"));
	reply(2, NOW - 60_000);
	recordPlanLimitExhaustion({ member: "openai-codex", resetAtMs: NOW + 6 * 86_400_000, store, shareDir, sharedOnly: true, now: NOW });
	assert.deepEqual(nameless(), [true, true]);
	applyLimitHeaders({ member: "openai-codex", headers: headers(2), store, shareDir, sharedOnly: true, now: NOW + 1_000, sampledAtMs: NOW - 1_000 });
	assert.deepEqual(nameless(), [true, true], "headers from before the refusal say nothing about it");
	reply(3, NOW + 60_000);
	assert.deepEqual(nameless(), [false, false]);
	assert.deepEqual(store.get("openai-codex")?.entries.map((entry) => entry.usedPct), [3, 41]);
});
