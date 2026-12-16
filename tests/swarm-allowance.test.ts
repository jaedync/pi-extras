import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSwarmConfig } from "../lib/swarm/config.ts";
import { estimateUnits, goWindow, windowPct, workerUnits } from "../lib/swarm/allowance.ts";

const FLASH = "opencode-go/deepseek-v4.1-flash";
const config = parseSwarmConfig({});
const NOW = Date.parse("2026-12-16T20:00:00Z");

test("the Go window is 20% of the monthly allowance: list dollars times 0.6", () => {
	const catalog = { readAtMs: NOW, models: { "deepseek-v4.1-flash": { monthly: { go: 100, "go-plus": 200 } } } };
	assert.deepEqual(goWindow(config, FLASH, { catalog, plan: "go", caps: {}, now: NOW }), { units: 12, source: "model list", multiplier: 1 });
	assert.equal(goWindow(config, FLASH, { catalog, plan: "go-plus", caps: {}, now: NOW }).units, 24);
	assert.deepEqual(goWindow(config, FLASH, { plan: "go", caps: {}, now: NOW }), { units: 12, source: "built-in table", multiplier: 1 });
	assert.deepEqual(goWindow(config, "opencode-go/unknown-model", { plan: "go", caps: {}, now: NOW }), { units: 12, source: "default", multiplier: 1 });
	assert.deepEqual(goWindow(parseSwarmConfig({ goWindowUnits: 9 }), FLASH, { plan: "go", caps: {}, now: NOW }), { units: 9, source: "config", multiplier: 1 });
});

test("peak hours double the price factor", () => {
	const peak = [{ when: { utc_days: { in: ["wed"] }, any: [{ all: [{ utc_hours: { gte: "19:00" } }, { utc_hours: { lt: "21:00" } }] }] }, factor: 2 }];
	const catalog = { readAtMs: NOW, models: { "deepseek-v4.1-flash": { monthly: { go: 100 }, multipliers: peak } } };
	assert.equal(goWindow(config, FLASH, { catalog, plan: "go", caps: {}, now: NOW }).multiplier, 2);
});

test("a worker's units are what its responses reported, else an estimate from its cost", () => {
	assert.deepEqual(workerUnits({ model: FLASH, allowance: 0.004, usage: { cost: 1 } }), { units: 0.004, measured: true });
	assert.deepEqual(workerUnits({ model: FLASH, usage: { cost: 0.01 } }), { units: 0.006, measured: false });
	assert.deepEqual(workerUnits({ model: FLASH, usage: { cost: 0.01 } }, 2), { units: 0.012, measured: false });
	assert.ok(Math.abs(estimateUnits(20, 12) - 0.192) < 1e-9);
});

test("the 5-hour window percent comes from the limit store, if fresh", () => {
	const store = new Map([
		["anthropic", { atMs: NOW, source: "headers" as const, entries: [{ label: "7d", key: "seven_day", usedPct: 30 }, { label: "5h", key: "five_hour", usedPct: 42, resetMs: NOW + 1000 }] }],
		["opencode-go", { atMs: NOW, source: "poll" as const, entries: [{ label: "5h", key: "rolling", usedPct: 4 }] }],
		["stale", { atMs: NOW, source: "poll" as const, entries: [{ label: "5h", key: "five_hour", usedPct: 80, resetMs: NOW - 1 }] }],
		["fable", { atMs: NOW, source: "poll" as const, entries: [{ label: "5h", key: "five_hour", modelFamily: "fable", usedPct: 80 }] }],
	]);
	const read = (id: string) => store.get(id);
	assert.equal(windowPct("anthropic", NOW, read), 42);
	assert.equal(windowPct("opencode-go", NOW, read), 4);
	assert.equal(windowPct("stale", NOW, read), undefined);
	assert.equal(windowPct("fable", NOW, read), undefined);
	assert.equal(windowPct("none", NOW, read), undefined);
});
