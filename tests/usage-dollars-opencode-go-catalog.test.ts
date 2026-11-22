import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LimitSnapshot } from "../lib/limit-store.ts";
import type { LimitEntry } from "../lib/status-plus-logic.ts";
import { createDollarsCollector } from "../lib/usage-dollars/collect.ts";
import { entryDollars } from "../lib/usage-dollars/core.ts";
import {
	CATALOG_TTL_MS,
	FAILED_FETCH_BACKOFF_MS,
	OPENCODE_GO_MODELS_URL,
	activeMultiplier,
	createGoCatalogSource,
	parseGoCatalog,
} from "../lib/usage-dollars/opencode-go-catalog.ts";

delete process.env.PI_OFFLINE;

const NOW = Date.UTC(2026, 10, 23, 2, 30); // Monday 02:30 UTC: inside a peak window
const HOUR = 3_600_000;
const made: string[] = [];
after(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

const PEAK = [{
	when: {
		utc_days: { in: ["mon", "tue", "wed", "thu", "fri"] },
		any: [
			{ all: [{ utc_hours: { gte: "01:00" } }, { utc_hours: { lt: "04:00" } }] },
			{ all: [{ utc_hours: { gte: "06:00" } }, { utc_hours: { lt: "10:00" } }] },
		],
	},
	factor: 2,
}];

/** Synthetic: the shape of the public model list, with made-up figures. */
const LIST = {
	object: "list",
	data: [
		{ id: "flash-a", go: { monthly_usage: { go: 100, "go-plus": 200 } }, cost: { multipliers: PEAK } },
		{ id: "big-b", go: { monthly_usage: { go: 200, "go-plus": 400 } } },
		{ id: "free-c" },
		{ id: "bad-d", go: { monthly_usage: { go: -5 } } },
	],
};

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "go-catalog-"));
	made.push(dir);
	return dir;
}

test("the model list gives each paid model's monthly allowance per plan; free and bad rows drop out", () => {
	const catalog = parseGoCatalog(LIST, NOW)!;
	assert.deepEqual(Object.keys(catalog.models).sort(), ["big-b", "flash-a"]);
	assert.deepEqual(catalog.models["flash-a"]!.monthly, { go: 100, "go-plus": 200 });
	assert.equal(catalog.readAtMs, NOW);
	for (const bad of [null, {}, { data: [] }, { data: [{ id: "free" }] }, { data: "x" }]) {
		assert.equal(parseGoCatalog(bad, NOW), undefined, JSON.stringify(bad));
	}
});

test("a price multiplier applies only inside its UTC days and hours", () => {
	assert.equal(activeMultiplier(PEAK, NOW), 2);
	assert.equal(activeMultiplier(PEAK, NOW + 2 * HOUR), 1); // 04:30 Monday
	assert.equal(activeMultiplier(PEAK, Date.UTC(2026, 10, 22, 2, 30)), 1); // Sunday
	assert.equal(activeMultiplier([{ when: { date: { gte: "2026-12-01" } }, factor: 2 }], NOW), 1);
	assert.equal(activeMultiplier([{ when: { date: { gte: "2026-12-01" } }, factor: 2 }], Date.UTC(2026, 11, 1, 1)), 2);
	// A condition we cannot read gives no multiplier, not a guess.
	assert.equal(activeMultiplier([{ when: { moon: "full" }, factor: 3 }], NOW), undefined);
	assert.equal(activeMultiplier([{ when: { utc_days: { in: ["mon"], not_in: ["mon"] } }, factor: 2 }], NOW), undefined);
	assert.equal(activeMultiplier([{ when: { utc_days: { in: ["Mon"] } }, factor: 2 }], NOW), undefined);
	assert.equal(activeMultiplier([{ when: { utc_hours: { gte: "22:00", lt: "02:00" } }, factor: 2 }], NOW), undefined);
	assert.equal(activeMultiplier([{ when: { utc_hours: { gte: "99:99" } }, factor: 2 }], NOW), undefined);
	assert.equal(activeMultiplier([{ when: { utc_hours: {} }, factor: 2 }], NOW), undefined);
	assert.equal(activeMultiplier(undefined, NOW), 1);
});

function fakeFetch(responses: Array<() => Response>) {
	const calls: string[] = [];
	const fetch = async (url: string) => {
		calls.push(url);
		const next = responses.shift();
		if (!next) throw new Error("no more responses");
		return next();
	};
	return { calls, fetch };
}

test("the source fetches once a day, shares the file, and keeps the last good list when a fetch fails", async () => {
	const file = join(tempDir(), "opencode-go-models.json");
	const { calls, fetch } = fakeFetch([
		() => new Response(JSON.stringify(LIST)),
		() => new Response("busy", { status: 503 }),
	]);
	const source = createGoCatalogSource({ file, fetch });
	const first = await source.load(NOW);
	assert.equal(first.catalog?.models["big-b"]!.monthly.go, 200);
	assert.equal(first.stale, false);
	assert.deepEqual(calls, [OPENCODE_GO_MODELS_URL]);
	// Within the day: no fetch, from the file (another process reads the same file).
	const other = createGoCatalogSource({ file, fetch });
	assert.equal((await other.load(NOW + HOUR)).catalog?.readAtMs, NOW);
	assert.equal(calls.length, 1);
	// After a day the fetch fails: the last good list stays, marked stale.
	const later = await other.load(NOW + CATALOG_TTL_MS + 1);
	assert.equal(calls.length, 2);
	assert.equal(later.catalog?.readAtMs, NOW);
	assert.equal(later.stale, true);
	assert.equal(later.error, "HTTP 503");
	assert.equal(JSON.parse(readFileSync(file, "utf8")).catalog.readAtMs, NOW);
});

test("after a failed fetch the process waits before it asks again; a future or bad cache file is read again", async () => {
	const file = join(tempDir(), "opencode-go-models.json");
	const { calls, fetch } = fakeFetch([() => new Response("down", { status: 502 }), () => new Response(JSON.stringify(LIST))]);
	const source = createGoCatalogSource({ file, fetch });
	assert.equal((await source.load(NOW)).error, "HTTP 502");
	assert.equal((await source.load(NOW + 60_000)).error, "HTTP 502");
	assert.equal(calls.length, 1);
	assert.ok((await source.load(NOW + FAILED_FETCH_BACKOFF_MS)).catalog);
	assert.equal(calls.length, 2);
	for (const stored of [
		{ catalog: { ...parseGoCatalog(LIST, NOW)!, readAtMs: Date.UTC(2100, 0, 1) } },
		{ catalog: { readAtMs: NOW, models: { "flash-a": { monthly: { go: 100 }, multipliers: {} } } } },
	]) {
		writeFileSync(file, JSON.stringify(stored));
		const again = fakeFetch([() => new Response(JSON.stringify(LIST))]);
		const result = await createGoCatalogSource({ file, fetch: again.fetch }).load(NOW);
		assert.equal(again.calls.length, 1, JSON.stringify(stored).slice(0, 60));
		assert.equal(result.catalog?.readAtMs, NOW);
	}
});

test("with no good list ever, the source gives none, and a bad body never replaces a good file", async () => {
	const file = join(tempDir(), "opencode-go-models.json");
	const none = createGoCatalogSource({ file, fetch: fakeFetch([() => new Response("{}")]).fetch });
	const empty = await none.load(NOW);
	assert.equal(empty.catalog, undefined);
	assert.equal(empty.error, "no paid models in the answer");
	writeFileSync(file, "{cut");
	const cut = createGoCatalogSource({ file, fetch: fakeFetch([() => { throw new TypeError("fetch failed"); }]).fetch });
	assert.deepEqual(await cut.load(NOW), { stale: false, error: "request failed (TypeError)" });
	writeFileSync(file, JSON.stringify({ catalog: parseGoCatalog(LIST, NOW) }));
	const bad = createGoCatalogSource({ file, fetch: fakeFetch([() => new Response(JSON.stringify({ data: [] }))]).fetch });
	const result = await bad.load(NOW + CATALOG_TTL_MS + 1);
	assert.equal(result.catalog?.readAtMs, NOW);
	assert.equal(result.stale, true);
});

const ROLLING: LimitEntry = { label: "5h", key: "rolling", usedPct: 40, windowSeconds: 5 * 3600, resetMs: NOW + HOUR };

test("Go dollars use the live list for every listed model, with the shared percent", () => {
	const catalog = parseGoCatalog(LIST, NOW)!;
	const dollars = entryDollars("opencode-go", ROLLING, {
		now: NOW, timeZone: "UTC",
		openCodeGo: { plan: "go", caps: {}, models: ["flash-a", "retired-z"], catalog: { catalog, stale: false } },
	}) as Record<string, any>;
	assert.equal(dollars.source, "opencode-go model list");
	assert.deepEqual(dollars.perModel, {
		"flash-a": { limitUsd: 20, remainingUsd: 12, priceMultiplierNow: 2 },
		"big-b": { limitUsd: 40, remainingUsd: 24 },
	});
	assert.match(dollars.note, /No published cap for: retired-z\./);
	assert.match(dollars.note, /model list read Mon, Nov 23, 2:30 AM UTC\./);
});

test("a settings override still wins over the live list", () => {
	const catalog = parseGoCatalog(LIST, NOW)!;
	const dollars = entryDollars("opencode-go", ROLLING, {
		now: NOW, timeZone: "UTC",
		openCodeGo: { plan: "go-plus", caps: { "big-b": 50 }, models: [], catalog: { catalog, stale: true, error: "HTTP 503" } },
	}) as Record<string, any>;
	assert.deepEqual(dollars.perModel["big-b"], { limitUsd: 10, remainingUsd: 6 });
	assert.deepEqual(dollars.perModel["flash-a"], { limitUsd: 40, remainingUsd: 24, priceMultiplierNow: 2 });
	assert.match(dollars.note, /last fetch failed \(HTTP 503\)/);
});

test("without a list the table stays the source, as before", () => {
	const dollars = entryDollars("opencode-go", ROLLING, {
		now: NOW, timeZone: "UTC", openCodeGo: { plan: "go", caps: {}, models: ["glm-5.3"] },
	}) as Record<string, any>;
	assert.equal(dollars.source, "plan table");
	assert.deepEqual(Object.keys(dollars.perModel), ["glm-5.3"]);
});

test("the collector reads the list only for an OpenCode Go user, and keeps it out when offline", async () => {
	const dir = tempDir();
	const calls: string[] = [];
	const collector = createDollarsCollector({
		agentDir: dir, timeZone: "UTC",
		fetch: async (url) => { calls.push(String(url)); return new Response(JSON.stringify(LIST)); },
	});
	const go: [string, LimitSnapshot] = ["opencode-go", { entries: [ROLLING], atMs: NOW, source: "poll" }];
	const base = { model: { provider: "anthropic", id: "x" }, scopedModels: [], getApiKey: async () => undefined, now: NOW };
	const without = await collector.collect({ ...base, snapshots: [] });
	assert.equal(without.inputs.openCodeGo?.catalog, undefined);
	assert.deepEqual(calls, []);
	const withGo = await collector.collect({ ...base, snapshots: [go] });
	assert.equal(withGo.inputs.openCodeGo?.catalog?.catalog?.models["big-b"]?.monthly.go, 200);
	assert.deepEqual(calls, [OPENCODE_GO_MODELS_URL]);
	process.env.PI_OFFLINE = "1";
	try {
		const failing = createDollarsCollector({ agentDir: tempDir(), timeZone: "UTC", fetch: async () => new Response("", { status: 500 }) });
		delete process.env.PI_OFFLINE;
		const failed = await failing.collect({ ...base, snapshots: [go] });
		assert.equal(failed.inputs.openCodeGo?.catalog, undefined);
		assert.ok(failed.notes.some((note) => note.includes("could not be read (HTTP 500)")));
		process.env.PI_OFFLINE = "1";
		const offline = createDollarsCollector({ agentDir: tempDir(), timeZone: "UTC", fetch: async () => { throw new Error("must not fetch"); } });
		assert.equal((await offline.collect({ ...base, snapshots: [go] })).inputs.openCodeGo?.catalog, undefined);
	} finally {
		delete process.env.PI_OFFLINE;
	}
});
