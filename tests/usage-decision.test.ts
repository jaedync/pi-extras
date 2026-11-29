import { test } from "node:test";
import assert from "node:assert/strict";
import type { LimitSnapshot } from "../lib/limit-store.ts";
import type { LimitEntry } from "../lib/status-plus-logic.ts";
import { DEFAULT_GUARD_CONFIG, modelView, usageReport, warningMessage, type Warning } from "../lib/usage-guard-core.ts";
import { NEAR_LIMIT_PCT } from "../lib/usage-decision.ts";

const NOW = Date.parse("2026-11-29T03:00:00Z");
const WEEK_S = 7 * 86_400;
const MODEL = { provider: "anthropic", id: "claude-opus-5-5" };
const ON = { ...DEFAULT_GUARD_CONFIG, enabled: true };

/** A 7d window that is `used` percent full with `elapsed` of the week gone. */
function week(used: number, elapsed: number, extra: Partial<LimitEntry> = {}): LimitEntry {
	return { label: "7d", key: "seven_day", usedPct: used, windowSeconds: WEEK_S, resetMs: NOW + Math.round((1 - elapsed) * WEEK_S * 1000), allowed: true, ...extra };
}

function report(entries: LimitEntry[], provider = "anthropic", includeAll = false, extra: Array<[string, LimitSnapshot]> = []) {
	const snapshots: Array<[string, LimitSnapshot]> = [[provider, { entries, atMs: NOW - 5_000, source: "poll" }], ...extra];
	return usageReport(snapshots, MODEL, ON, undefined, NOW, includeAll, "UTC");
}

/** Words that would turn a figure into advice about how much to do. */
const SCOPE_WORDS = /pace|projected|trend|spend|more|room|headroom|cheap|save|bigger|smaller|less|ahead|behind|under|over/i;

test("47% at 40% of the week elapsed is no reason to act: action none, and the sentence names no pace", () => {
	const result = report([week(47, 0.40)]);
	assert.equal(result.action, "none");
	assert.doesNotMatch(result.says, SCOPE_WORDS);
	assert.match(result.says, /model, scope, depth (and|or) review rounds/);
	assert.equal(result.walls, undefined);
});

test("20% at 60% elapsed is also none, with no hint to spend more", () => {
	const result = report([week(20, 0.60)]);
	assert.equal(result.action, "none");
	assert.doesNotMatch(result.says, SCOPE_WORDS);
	assert.doesNotMatch(JSON.stringify(modelView(result)), /spend more|use more|pace|projected/i, "the agent's copy carries no pace verdict");
});

test("a window at 92% is near-limit: keep the plan, and the sentence names the window and its reset", () => {
	const result = report([week(92, 0.9)]);
	assert.equal(result.action, "near-limit");
	assert.match(result.says, /anthropic 7d/);
	assert.match(result.says, /92%/);
	assert.match(result.says, /[Kk]eep the model and the scope/);
	assert.deepEqual(result.walls?.map((wall) => [wall.window, wall.action]), [["7d", "near-limit"]]);
});

test(`the near-limit point is ${NEAR_LIMIT_PCT}%: one point below it is none`, () => {
	assert.equal(report([week(NEAR_LIMIT_PCT - 1, 0.5)]).action, "none");
	assert.equal(report([week(NEAR_LIMIT_PCT, 0.5)]).action, "near-limit");
});

test("100%, or a window that refuses requests, is exhausted", () => {
	assert.equal(report([week(100, 0.9, { allowed: undefined })]).action, "exhausted");
	const refused = report([week(40, 0.9, { exhausted: true })]);
	assert.equal(refused.action, "exhausted");
	assert.match(refused.says, /refuses requests/);
});

test("Codex at 100% while it still accepts requests is near-limit, not exhausted", () => {
	assert.equal(report([week(100, 0.9, { allowed: true })]).action, "near-limit");
});

test("an exhausted window that resets soon says to sleep through the reset; a far one says to tell the user once", () => {
	const soon = report([{ label: "5h", key: "five_hour", usedPct: 100, windowSeconds: 18_000, resetMs: NOW + 3_600_000, exhausted: true }]);
	assert.equal(soon.action, "exhausted");
	assert.match(soon.says, /sleep \d+/);
	assert.match(soon.says, /Wait for usage reset/);
	const far = report([week(100, 0.5, { exhausted: true })]);
	assert.match(far.says, /tell the user once/);
	assert.match(far.says, /do not move the work to another model/i);
});

test("the action is the worst window of the active model; other providers' walls are listed but do not set it", () => {
	const other: Array<[string, LimitSnapshot]> = [["openai-codex", { entries: [week(97, 0.8, { key: "secondary" })], atMs: NOW - 5_000, source: "poll" }]];
	const result = report([week(47, 0.4), { label: "5h", key: "five_hour", usedPct: 95, windowSeconds: 18_000, resetMs: NOW + 3_600_000 }], "anthropic", true, other);
	assert.equal(result.action, "near-limit");
	assert.match(result.says, /anthropic 5h/);
	assert.deepEqual(result.walls?.map((wall) => [wall.provider, wall.window, wall.applies]), [["anthropic", "5h", true], ["openai-codex", "7d", false]]);
	const onlyOther = report([week(47, 0.4)], "anthropic", true, other);
	assert.equal(onlyOther.action, "none");
	assert.equal(onlyOther.walls?.length, 1);
});

test("a window whose reset has passed is not a wall", () => {
	assert.equal(report([{ ...week(99, 0.5), resetMs: NOW - 1_000 }]).action, "none");
});

test("the decision comes first in the report, before notes and figures", () => {
	assert.deepEqual(Object.keys(report([week(47, 0.4)])).slice(0, 2), ["action", "says"]);
});

test("a band warning carries no pace clause: a projection changes nothing at a threshold", () => {
	const entry = { ...week(96, 0.5), windowSeconds: WEEK_S };
	const warning: Warning = { key: "k", provider: "anthropic", entry, reason: "band", threshold: 95, final: false };
	assert.doesNotMatch(warningMessage(warning, ON, NOW, "UTC"), /pace|projected|100% in about/i);
});
