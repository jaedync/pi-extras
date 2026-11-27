import { test } from "node:test";
import assert from "node:assert/strict";
import type { LimitSnapshot } from "../lib/limit-store.ts";
import { DEFAULT_GUARD_CONFIG, pendingWarnings, warningMessage } from "../lib/usage-guard-core.ts";

const NOW = 1_800_000_000_000;
const ON = { ...DEFAULT_GUARD_CONFIG, enabled: true };
const SONNET = { provider: "anthropic", id: "claude-sonnet-5" };

test("a reading more than 30 minutes old still fires the session budget, and the warning gives its age", () => {
	const sampledMs = NOW - 45 * 60_000;
	const snapshots: Array<[string, LimitSnapshot]> = [["anthropic", { atMs: sampledMs, source: "headers", entries: [
		{ label: "7d", key: "seven_day", windowSeconds: 604_800, usedPct: 62, resetMs: NOW + 86_400_000, sampledMs, approximate: true, stale: true },
	] }]];
	const warnings = pendingWarnings(snapshots, SONNET, ON, { window: "7d", pct: 60 }, new Set(), NOW);
	assert.equal(warnings.length, 1);
	assert.equal(warnings[0].reason, "budget");
	assert.match(warningMessage(warnings[0], ON, NOW, "UTC"), /reading is 45 minutes old/i);
});

test("an approximate reading that is not just old (Claude Code's) still fires no band", () => {
	const snapshots: Array<[string, LimitSnapshot]> = [["anthropic", { atMs: NOW, source: "poll", entries: [
		{ label: "7d", key: "seven_day", windowSeconds: 604_800, usedPct: 99, resetMs: NOW + 86_400_000, sampledMs: NOW, approximate: true },
	] }]];
	assert.deepEqual(pendingWarnings(snapshots, SONNET, ON, undefined, new Set(), NOW), []);
});
