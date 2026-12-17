/**
 * OpenCode's peak hours (M4): weekdays 01:00 to 04:00 and 06:00 to 10:00 UTC,
 * when Go counts each DeepSeek token twice. The plan warns when the run
 * starts in them or reaches them inside its wall-time cap, and units that
 * the run must estimate use the factor at the time they came in.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { goWindow, multiplierAt, PEAK_RULES, peakFactor, peakText, workerMultiplier } from "../lib/swarm/allowance.ts";
import { parseSwarmConfig } from "../lib/swarm/config.ts";
import { RunCaps } from "../lib/swarm/caps.ts";
import { RunMeter } from "../lib/swarm/meter.ts";
import type { AgentEntry } from "../lib/swarm/report.ts";

const FLASH = "opencode-go/deepseek-v4.1-flash";
const config = parseSwarmConfig({});
// Thursday 2026-12-17.
const at = (hour: number, minute = 0) => Date.UTC(2026, 11, 17, hour, minute);

test("DeepSeek models get the built-in peak rules when the model list has none; other models get none", () => {
	const window = goWindow(config, FLASH, { plan: "go", caps: {}, now: at(7) });
	assert.equal(window.multiplier, 2);
	assert.deepEqual(window.rules, PEAK_RULES);
	assert.equal(goWindow(config, FLASH, { plan: "go", caps: {}, now: at(5) }).multiplier, 1);
	// Saturday 2026-12-19, 03:00 UTC: no peak at the weekend.
	assert.equal(goWindow(config, FLASH, { plan: "go", caps: {}, now: Date.UTC(2026, 11, 19, 3) }).multiplier, 1);
	const other = goWindow(config, "opencode-go/kimi-k3", { plan: "go", caps: {}, now: at(7) });
	assert.equal(other.multiplier, 1);
	assert.equal(other.rules, undefined);
});

test("the model list's own rules win over the built-in ones", () => {
	const rules = [{ when: { utc_hours: { gte: "12:00", lt: "13:00" } }, factor: 3 }];
	const catalog = { readAtMs: at(0), models: { "deepseek-v4.1-flash": { monthly: { go: 100 }, multipliers: rules } } };
	const window = goWindow(config, FLASH, { catalog, plan: "go", caps: {}, now: at(12, 30) });
	assert.equal(window.multiplier, 3);
	assert.deepEqual(window.rules, rules);
});

test("the plan's peak warning: now and until when, or the start inside the wall-time cap, or nothing", () => {
	const window = goWindow(config, FLASH, { plan: "go", caps: {}, now: at(7) });
	assert.equal(peakText(window, at(7), 60), "OpenCode peak hours now (weekdays 01:00 to 04:00 and 06:00 to 10:00 UTC): Go counts each token 2 times until 10:00 UTC.");
	assert.equal(peakText(window, at(5, 30), 60), "OpenCode peak hours start at 06:00 UTC, in 30 min, inside this run's 60-minute cap (weekdays 01:00 to 04:00 and 06:00 to 10:00 UTC): Go then counts each token 2 times.");
	assert.equal(peakText(window, at(5, 30), 20), undefined);
	assert.equal(peakText(window, at(11), 60), undefined);
	const custom = { units: 12, source: "model list" as const, multiplier: 3, rules: [{ when: { utc_hours: { gte: "12:00", lt: "13:00" } }, factor: 3 }] };
	assert.equal(peakText(custom, at(12, 30), 60), "OpenCode peak hours now (from OpenCode's model list): Go counts each token 3 times until 13:00 UTC.");
	// A window from before the rules were kept: the factor at the start only.
	assert.equal(peakText({ units: 12, source: "default", multiplier: 2 }, at(7), 60), "OpenCode peak hours now: Go counts each token 2 times.");
	assert.equal(peakText({ units: 12, source: "default", multiplier: 1 }, at(7), 60), undefined);
});

test("the factor at a time follows the rules, and falls back to the factor at the start", () => {
	const window = goWindow(config, FLASH, { plan: "go", caps: {}, now: at(5) });
	assert.equal(multiplierAt(window, at(5, 59)), 1);
	assert.equal(multiplierAt(window, at(6)), 2);
	assert.equal(multiplierAt({ units: 12, source: "default", multiplier: 2 }, at(5)), 2);
});

test("a worker's estimated units use the peak factor at the time its usage came in", () => {
	let now = at(5, 50);
	const window = goWindow(config, FLASH, { plan: "go", caps: {}, now });
	const caps = new RunCaps({ maxAgents: 4, maxConcurrent: 2, deadline: Number.POSITIVE_INFINITY, goUnits: 10, windowRise: 50, windowMax: 90, local: () => ({ max: 2, open: () => true }) });
	const meter = new RunMeter({ caps, goWindow: window, windowPct: () => undefined, now: () => now });
	const entry = { seq: 1, label: "a", phase: undefined, model: FLASH, kind: "go", provider: "opencode-go", vote: false, state: "live", units: 0, measured: false, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, toolCalls: 0 } as AgentEntry;
	const record = (cost: number, allowance?: number) => ({ name: "w", model: FLASH, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost }, toolCalls: 0, ...(allowance ? { allowance } : {}) }) as never;
	meter.usage(entry, record(1), [entry]);
	assert.equal(entry.units, 0.6);
	// The second dollar comes in peak hours: it counts twice; the first stays as it was.
	now = at(6, 10);
	meter.usage(entry, record(2), [entry]);
	assert.ok(Math.abs(entry.units - 1.8) < 1e-9, String(entry.units));
	assert.ok(Math.abs(caps.units - 1.8) < 1e-9);
	assert.equal(entry.measured, false);
	// Units that OpenCode reported replace the estimate; the run's total keeps its highest value.
	meter.usage(entry, record(2, 0.004), [entry]);
	assert.deepEqual([entry.units, entry.measured], [0.004, true]);
	assert.ok(Math.abs(caps.units - 1.8) < 1e-9);
});

test("each Go worker gets its own model's peak factor, and the guard's reserve the highest of the run's Go models (review M4 round 1, L3 and L4)", () => {
	const GLM = "opencode-go/glm-5.1";
	const window = goWindow(config, GLM, { plan: "go", caps: {}, now: at(7), models: [GLM, FLASH, "local/qwen"] });
	assert.equal(window.multiplier, 1, "the first Go model has no peak hours");
	assert.equal(workerMultiplier(window, FLASH, at(7)), 2);
	assert.equal(workerMultiplier(window, GLM, at(7)), 1);
	assert.equal(workerMultiplier(window, FLASH, at(5)), 1);
	assert.equal(peakFactor(window, at(7)), 2);
	assert.equal(peakFactor(window, at(5)), 1);
	const listed = { readAtMs: at(0), models: { "glm-5.1": { monthly: { go: 100 }, multipliers: [{ when: { utc_hours: { gte: "12:00", lt: "13:00" } }, factor: 3 }] } } };
	const fromList = goWindow(config, FLASH, { catalog: listed, plan: "go", caps: {}, now: at(12, 30), models: [FLASH, GLM] });
	assert.equal(workerMultiplier(fromList, GLM, at(12, 30)), 3);
	assert.equal(peakFactor(fromList, at(12, 30)), 3);
	// A window with no model rules (a test's or an old one) keeps its own factor.
	assert.equal(workerMultiplier({ units: 12, source: "default", multiplier: 2 }, GLM, at(5)), 2);
	assert.equal(peakFactor({ units: 12, source: "default", multiplier: 2 }, at(5)), 2);
});

test("a DeepSeek worker's estimate counts its peak hours when the run's first Go model has none (review M4 round 1, L4)", () => {
	const GLM = "opencode-go/glm-5.1";
	const now = at(7);
	const window = goWindow(config, GLM, { plan: "go", caps: {}, now, models: [GLM, FLASH] });
	const caps = new RunCaps({ maxAgents: 4, maxConcurrent: 2, deadline: Number.POSITIVE_INFINITY, goUnits: 10, windowRise: 50, windowMax: 90, local: () => ({ max: 2, open: () => true }) });
	const meter = new RunMeter({ caps, goWindow: window, windowPct: () => undefined, now: () => now });
	const entry = { seq: 1, label: "a", phase: undefined, model: FLASH, kind: "go", provider: "opencode-go", vote: false, state: "live", units: 0, measured: false, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, toolCalls: 0 } as AgentEntry;
	meter.usage(entry, { name: "w", model: FLASH, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 1 }, toolCalls: 0 } as never, [entry]);
	assert.ok(Math.abs(entry.units - 1.2) < 1e-9, String(entry.units));
});
