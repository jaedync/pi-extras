import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	STALE_READING_MS,
	antigravityConfigured,
	antigravityEntries,
	antigravityStateDir,
	pollAntigravityEntries,
} from "../lib/antigravity-quota.ts";
import { LIMIT_POLLERS } from "../lib/status-plus-limits.ts";
import { dollarsSummary, entryDollars } from "../lib/usage-dollars/core.ts";
import { DEFAULT_GUARD_CONFIG, usageReport, type CollectedDollars } from "../lib/usage-guard-core.ts";

const READ_AT = "2026-11-22T20:24:12Z";
const NOW = Date.parse(READ_AT) + 60_000;
const WEEK = 7 * 86400;

function bucket(overrides: Record<string, unknown> = {}) {
	return {
		group: "Gemini Models", group_id: "gemini-models", bucket_id: "gemini-weekly", name: "Weekly Limit Remaining",
		window: "weekly", window_seconds: WEEK, remaining_fraction: 0.9997068, used_pct: 0.0293,
		reset_at: "2026-11-29T20:19:14Z", precision: "fraction", implied_window_usd: 104.98, implied_samples: 1,
		...overrides,
	};
}

function latest(windows: unknown[] = [bucket()], readAt = READ_AT) {
	return { schema: 1, source: "agy -p /quota --output-format json", read_at: readAt, windows };
}

const FULL = latest([
	bucket({ remaining_fraction: 0.75 }),
	bucket({ bucket_id: "gemini-5h", window: "5h", window_seconds: 18000, remaining_fraction: 0.5, reset_at: "2026-11-23T01:19:14Z", implied_window_usd: 30 }),
	bucket({ group: "Claude and GPT models", group_id: "claude-and-gpt-models", bucket_id: "3p-weekly", remaining_fraction: 1, implied_window_usd: null, implied_samples: 0 }),
	bucket({ group: "Gemini 4 Argon", group_id: "gemini-4-argon", bucket_id: "gemini-argon-wtu-weekly", remaining_fraction: 0, implied_window_usd: null, implied_samples: 0 }),
]);

test("latest.json becomes one window entry per bucket with a group suffix", () => {
	const entries = antigravityEntries(FULL, NOW)!;
	assert.deepEqual(entries.map((entry) => entry.label), ["7d-gemini", "5h-gemini", "7d-claude-gpt", "7d-argon"]);
	assert.deepEqual(entries[0], {
		label: "7d-gemini", key: "gemini-weekly", kind: "window", windowSeconds: WEEK, usedPct: 25,
		resetMs: Date.parse("2026-11-29T20:19:14Z"), sampledMs: Date.parse(READ_AT),
		calibratedLimitUsd: 104.98, calibrationSamples: 1,
	});
	assert.equal(entries[3]!.exhausted, true);
	assert.equal(entries[2]!.calibratedLimitUsd, undefined);
});

test("float noise in remaining_fraction rounds to a short percent", () => {
	assert.equal(antigravityEntries(latest(), NOW)![0]!.usedPct, 0.029);
});

test("a bad bucket or an unknown schema gives no reading, never a full window", () => {
	for (const doc of [
		latest([bucket({ remaining_fraction: 1.5 })]),
		latest([bucket({ remaining_fraction: "1" })]),
		latest([bucket(), bucket({ reset_at: "soon" })]),
		latest([bucket({ bucket_id: "../x" })]),
		latest([]),
		{ ...latest(), schema: 2 },
		latest([bucket()], "yesterday"),
		latest([bucket()], "2099-01-01T00:00:00Z"),
		latest([bucket()], "2026-11-22T20:24:12"),
		null,
		"text",
	]) {
		assert.equal(antigravityEntries(doc, NOW), undefined, JSON.stringify(doc));
	}
});

test("a reading older than three timer runs is stale and approximate", () => {
	const fresh = antigravityEntries(latest(), Date.parse(READ_AT) + STALE_READING_MS)![0]!;
	assert.equal(fresh.stale, undefined);
	const old = antigravityEntries(latest(), Date.parse(READ_AT) + STALE_READING_MS + 1)![0]!;
	assert.equal(old.stale, true);
	assert.equal(old.approximate, true);
});

test("the poller reads the state directory and reports no file as no reading", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-quota-test-"));
	try {
		assert.equal(antigravityConfigured(dir), false);
		assert.equal(await pollAntigravityEntries(dir, NOW), undefined);
		writeFileSync(join(dir, "latest.json"), JSON.stringify(FULL));
		assert.equal(antigravityConfigured(dir), true);
		assert.equal((await pollAntigravityEntries(dir, NOW))!.length, 4);
		writeFileSync(join(dir, "latest.json"), "{not json");
		await assert.rejects(pollAntigravityEntries(dir, NOW));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	assert.ok(Object.hasOwn(LIMIT_POLLERS, "antigravity"));
});

test("the state directory follows AGY_QUOTA_STATE_DIR, then XDG_STATE_HOME", () => {
	assert.equal(antigravityStateDir({ AGY_QUOTA_STATE_DIR: "/s" }), "/s");
	assert.equal(antigravityStateDir({ XDG_STATE_HOME: "/x" }), "/x/agy-quota");
});

test("calibrated windows get implied dollars by group; uncalibrated ones get a sizeless figure", () => {
	const entries = antigravityEntries(FULL, NOW)!;
	const inputs = { now: NOW, timeZone: "UTC" };
	const weekly = entryDollars("antigravity", entries[0]!, inputs) as Record<string, any>;
	assert.equal(weekly.basis, "implied");
	assert.equal(weekly.source, "agy-quota calibration");
	assert.equal(weekly.limitUsd, 104.98);
	assert.equal(weekly.spentUsd, 26.25);
	assert.equal(weekly.remainingUsd, 78.74);
	assert.deepEqual(weekly.perModel, { gemini: { limitUsd: 104.98, remainingUsd: 78.74 } });
	const unsized = entryDollars("antigravity", entries[2]!, inputs) as Record<string, any>;
	assert.equal(unsized.limitUsd, undefined);
	assert.equal(unsized.perModel, undefined);
	const stale = antigravityEntries(FULL, NOW + STALE_READING_MS * 2)!;
	assert.equal(entryDollars("antigravity", stale[0]!, inputs), undefined);
});

test("the usage report lists Antigravity in full only with all, never as applying, with pace and thresholds", () => {
	const entries = antigravityEntries(FULL, NOW)!;
	const snapshots: Array<[string, { entries: typeof entries; atMs: number; source: "poll" }]> = [["antigravity", { entries, atMs: NOW, source: "poll" }]];
	const model = { provider: "anthropic", id: "claude-opus-5-5" };
	assert.deepEqual(usageReport(snapshots, model, DEFAULT_GUARD_CONFIG, undefined, NOW, false, "UTC").limits, []);
	const inputs = { now: NOW, timeZone: "UTC" };
	const dollars: CollectedDollars = { inputs, notes: [] };
	const report = usageReport(snapshots, model, { ...DEFAULT_GUARD_CONFIG, enabled: true }, undefined, NOW, true, "UTC", dollars);
	const weekly = report.limits.find((limit) => limit.window === "7d-gemini")!;
	assert.equal(weekly.applies, false);
	assert.equal(weekly.usedPct, 25);
	assert.deepEqual(weekly.thresholds, [90, 95]);
	assert.ok(weekly.pace);
	assert.ok(weekly.reset);
	const summary = dollarsSummary(report.limits, inputs);
	// The exhausted 7d-argon leaves its group nothing.
	assert.deepEqual(summary.providers.antigravity?.remainingUsdByModel, { gemini: 15, argon: 0 });
	assert.deepEqual(summary.providers.antigravity?.exhausted, ["7d-argon"]);
	assert.equal(summary.providers.antigravity?.remainingUsd, undefined);
	assert.ok(summary.notes.some((note) => note.startsWith("antigravity: remainingUsdByModel keys are agy model groups")));
	assert.ok(!dollarsSummary([], inputs).notes.some((note) => note.startsWith("antigravity:")));
});

test("a window with no calibration is listed as unsized, so its group figure does not hide it", () => {
	const doc = latest([
		bucket({ remaining_fraction: 0.9, implied_window_usd: 100 }),
		bucket({ bucket_id: "gemini-5h", window: "5h", window_seconds: 18000, remaining_fraction: 0.05, reset_at: "2026-11-23T01:19:14Z", implied_window_usd: null, implied_samples: 0 }),
	]);
	const entries = antigravityEntries(doc, NOW)!;
	const inputs = { now: NOW, timeZone: "UTC" };
	const snapshots: Array<[string, { entries: typeof entries; atMs: number; source: "poll" }]> = [["antigravity", { entries, atMs: NOW, source: "poll" }]];
	const report = usageReport(snapshots, { provider: "anthropic", id: "x" }, DEFAULT_GUARD_CONFIG, undefined, NOW, true, "UTC", { inputs, notes: [] });
	const five = report.limits.find((limit) => limit.window === "5h-gemini")!;
	assert.match((five.dollars as { note?: string }).note ?? "", /95% used/);
	const summary = dollarsSummary(report.limits, inputs);
	assert.deepEqual(summary.providers.antigravity, {
		remainingUsdByModel: { gemini: 90 }, unsizedWindows: ["5h-gemini"],
		windows: { "7d-gemini": { usedPct: 10, status: "ok" }, "5h-gemini": { usedPct: 95, status: "ok" } },
	});
});

test("a kept reading with no stale mark still loses its dollars after 20 minutes", () => {
	const entry = antigravityEntries(latest([bucket({ remaining_fraction: 0.5 })]), NOW)![0]!;
	assert.ok(entryDollars("antigravity", entry, { now: NOW, timeZone: "UTC" }));
	assert.equal(entryDollars("antigravity", entry, { now: Date.parse(READ_AT) + STALE_READING_MS + 1, timeZone: "UTC" }), undefined);
});
