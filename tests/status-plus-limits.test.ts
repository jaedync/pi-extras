import { test } from "node:test";
import assert from "node:assert/strict";
import {
	FORCED_POLL_FLOOR_MS,
	LIMIT_POLLERS,
	MAX_BACKOFF_MS,
	anthropicPollInterval,
	headerOnly,
	limitFamily,
	openCodeGoEntries,
	parseAnthropicLimits,
	codexRateLimitEventHeaders,
	parseCodexLimits,
	parseLimitHeaders,
	pollGapMs,
	topEntries,
} from "../lib/status-plus-limits.ts";

const NOW = 1_800_000_000_000;

test("codex headers map to window labels and absolute resets", () => {
	const entries = parseCodexLimits({
		"x-codex-primary-used-percent": "35",
		"x-codex-primary-window-minutes": "300",
		"x-codex-primary-resets-in-seconds": "600",
		"x-codex-secondary-used-percent": "80",
		"x-codex-secondary-reset-after-seconds": "86400",
	}, NOW);
	assert.deepEqual(entries, [
		{ label: "5h", key: "five_hour", windowSeconds: 18000, usedPct: 35, resetMs: NOW + 600_000 },
		{ label: "7d", key: "seven_day", usedPct: 80, resetMs: NOW + 86_400_000 },
	]);
});

// As the Codex WebSocket sent it on 2026-12-11 (Pi 1.9.1, transport "auto").
const CODEX_RATE_LIMITS_EVENT = {
	type: "codex.rate_limits",
	plan_type: "plus",
	rate_limits: {
		allowed: true,
		limit_reached: false,
		primary: { used_percent: 7, window_minutes: 300, reset_after_seconds: 17470, reset_at: 1797039332 },
		secondary: { used_percent: 1, window_minutes: 10080, reset_after_seconds: 604270, reset_at: 1797626132 },
	},
	code_review_rate_limits: null,
	additional_rate_limits: null,
	credits: { has_credits: false, unlimited: false, balance: "0" },
	promo: null,
};

test("a codex.rate_limits stream event reads as the Codex reply headers", () => {
	const headers = codexRateLimitEventHeaders(CODEX_RATE_LIMITS_EVENT);
	assert.ok(headers);
	assert.deepEqual(parseCodexLimits(headers, NOW), [
		{ label: "5h", key: "five_hour", windowSeconds: 18000, usedPct: 7, resetMs: NOW + 17_470_000 },
		{ label: "7d", key: "seven_day", windowSeconds: 604800, usedPct: 1, resetMs: NOW + 604_270_000 },
	]);
});

test("other stream events and malformed rate-limit events give no headers", () => {
	assert.equal(codexRateLimitEventHeaders({ type: "response.output_text.delta", delta: "OK" }), undefined);
	assert.equal(codexRateLimitEventHeaders(undefined), undefined);
	assert.equal(codexRateLimitEventHeaders({ type: "codex.rate_limits", rate_limits: null }), undefined);
	assert.equal(codexRateLimitEventHeaders({ type: "codex.rate_limits", rate_limits: { primary: { used_percent: "x" } } }), undefined);
	const onlySecondary = codexRateLimitEventHeaders({ type: "codex.rate_limits", rate_limits: { primary: null, secondary: { used_percent: 3 } } });
	assert.deepEqual(onlySecondary, { "x-codex-secondary-used-percent": "3" });
});

test("anthropic unified headers win over api-key triplets and drop overage", () => {
	const unified = parseAnthropicLimits({
		"anthropic-ratelimit-unified-5h-utilization": "0.25",
		"anthropic-ratelimit-unified-7d-utilization": "60",
		"anthropic-ratelimit-unified-overage-utilization": "0.9",
		"anthropic-ratelimit-unified-reset": "1800003600",
	}, NOW);
	assert.deepEqual(unified, [
		{ label: "7d", key: "seven_day", windowSeconds: 604800, usedPct: 60, resetMs: 1_800_003_600_000 },
		{ label: "5h", key: "five_hour", windowSeconds: 18000, usedPct: 25, resetMs: 1_800_003_600_000 },
	]);
	const triplets = parseAnthropicLimits({
		"anthropic-ratelimit-tokens-limit": "1000",
		"anthropic-ratelimit-tokens-remaining": "250",
		"anthropic-ratelimit-tokens-reset": "2033-05-18T03:33:20Z",
	});
	assert.deepEqual(triplets, [{ label: "tokens", kind: "rate", usedPct: 75, resetMs: Date.parse("2033-05-18T03:33:20Z") }]);
});

test("unknown providers fall back to generic x-ratelimit headers", () => {
	assert.deepEqual(parseLimitHeaders("mystery", {
		"x-ratelimit-limit": "10", "x-ratelimit-remaining": "4", "x-ratelimit-reset": "1750000000",
	}), [{ label: "req", kind: "rate", usedPct: 60, resetMs: 1_750_000_000_000 }]);
	assert.deepEqual(parseLimitHeaders("mystery", {}), []);
});

test("topEntries keeps the three highest-pressure windows", () => {
	const entries = topEntries([
		{ label: "a", usedPct: 10 }, { label: "b", usedPct: 90 }, { label: "c" }, { label: "d", usedPct: 50 },
	]);
	assert.deepEqual(entries.map((entry) => entry.label), ["b", "d", "a"]);
});

test("OpenCode Go poll windows become footer entries with short labels", () => {
	assert.deepEqual(openCodeGoEntries({
		provider: "opencode-go",
		windows: [
			{ key: "rolling", pct: 100, windowSeconds: 18000, resetsAtMs: 3, exhausted: true },
			{ key: "monthly", pct: 9, windowSeconds: 2_592_000, exhausted: false },
		],
	}), [
		{ label: "5h", key: "rolling", windowSeconds: 18000, usedPct: 100, resetMs: 3, exhausted: true },
		{ label: "mo", key: "monthly", windowSeconds: 2592000, usedPct: 9, resetMs: undefined, exhausted: false },
	]);
});

test("poll gaps tighten when hot, back off on failures, and cap", () => {
	const interval = { normalMs: 60_000, hotMs: 20_000 };
	assert.equal(pollGapMs(interval, 0, false), 60_000);
	assert.equal(pollGapMs(interval, 0, true), 20_000);
	assert.equal(pollGapMs(interval, 1, false), 120_000);
	assert.equal(pollGapMs(interval, 3, true), 160_000);
	assert.equal(pollGapMs(interval, 20, false), MAX_BACKOFF_MS);
	// A slow poller's own interval is never shortened by the cap.
	assert.equal(pollGapMs({ normalMs: 15 * 60_000, hotMs: 5 * 60_000 }, 9, false), 15 * 60_000);
	assert.ok(FORCED_POLL_FLOOR_MS < interval.hotMs);
});

test("Codex never polls; anthropic polls only a proxy's quota route, and reads reply headers otherwise", () => {
	const registry = (baseUrl?: string) => ({
		async getApiKeyForProvider() { return undefined; },
		getProvider: () => (baseUrl ? { baseUrl } : undefined),
	});
	assert.equal(Object.hasOwn(LIMIT_POLLERS, "openai-codex"), false);
	assert.equal(headerOnly("openai-codex", { modelRegistry: registry() }), true);
	assert.equal(limitFamily("openai-codex"), "openai-codex", "the shared header reading is still asked for");
	assert.deepEqual(anthropicPollInterval(), { normalMs: 60_000, hotMs: 20_000 });
	assert.equal(headerOnly("anthropic", { modelRegistry: registry("http://127.0.0.1:3456") }), false);
	assert.equal(headerOnly("anthropic", { modelRegistry: registry() }), true);
	assert.equal(headerOnly("anthropic", { model: { provider: "anthropic", baseUrl: "https://api.anthropic.com" }, modelRegistry: registry("http://127.0.0.1:3456") }), true);
	assert.equal(headerOnly("opencode-go", { modelRegistry: registry() }), false);
});
