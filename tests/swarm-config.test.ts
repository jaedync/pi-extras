import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HARD_MAX, SWARM_DEFAULTS, loadSwarmConfig, parseSwarmConfig, lowerCaps } from "../lib/swarm/config.ts";

test("swarm config defaults to two public worker models, no local model, and the caps", () => {
	const config = parseSwarmConfig({});
	assert.deepEqual(config.models, ["opencode-go/deepseek-v4.1-flash", "anthropic/claude-haiku-5-5"]);
	assert.deepEqual(config.aliases, { flash: "opencode-go/deepseek-v4.1-flash", haiku: "anthropic/claude-haiku-5-5" });
	assert.deepEqual(config.localModels, {});
	assert.equal(config.maxAgents, 128);
	assert.equal(config.maxConcurrent, 12);
	assert.equal(config.maxWallMinutes, 60);
	assert.equal(config.allowanceShare, 0.5);
	assert.equal(config.maxTurns, 12);
	assert.deepEqual(config, SWARM_DEFAULTS);
});

test("swarm config keeps valid values and clamps them to the hard maxes", () => {
	const config = parseSwarmConfig({ maxAgents: 999, maxConcurrent: 2, maxWallMinutes: 5, allowanceShare: 0.25, maxTurns: 4, workerMaxMinutes: 3 });
	assert.equal(config.maxAgents, HARD_MAX.agents);
	assert.equal(config.maxConcurrent, 2);
	assert.equal(config.maxWallMinutes, 5);
	assert.equal(config.allowanceShare, 0.25);
	assert.equal(config.maxTurns, 4);
	assert.equal(config.workerMaxMinutes, 3);
	assert.equal(parseSwarmConfig({ maxConcurrent: 1000 }).maxConcurrent, HARD_MAX.concurrent);
	assert.equal(parseSwarmConfig({ allowanceShare: 3 }).allowanceShare, 1);
});

test("swarm config drops invalid values for the defaults", () => {
	const config = parseSwarmConfig({ maxAgents: 0, maxConcurrent: "8", maxWallMinutes: -1, allowanceShare: 0, maxTurns: 1.5, models: "flash", aliases: [1] });
	assert.deepEqual(config, SWARM_DEFAULTS);
});

test("a configured model list keeps only the aliases that point into it, and takes new ones", () => {
	const config = parseSwarmConfig({ models: ["opencode-go/deepseek-v4.1-flash", " ", 3], aliases: { quick: "opencode-go/deepseek-v4.1-flash", gone: "x/y", "bad alias": "opencode-go/deepseek-v4.1-flash" } });
	assert.deepEqual(config.models, ["opencode-go/deepseek-v4.1-flash"]);
	assert.deepEqual(config.aliases, { flash: "opencode-go/deepseek-v4.1-flash", quick: "opencode-go/deepseek-v4.1-flash" });
});

test("the fast DeepSeek model is never allowed, even when configured", () => {
	const config = parseSwarmConfig({ models: ["opencode-go/deepseek-v4.1-flash-fast", "opencode-go/deepseek-v4.1-flash"] });
	assert.deepEqual(config.models, ["opencode-go/deepseek-v4.1-flash"]);
	assert.match(config.warnings.join("\n"), /deepseek-v4\.1-flash-fast/);
});

test("Go window units parse with their bounds", () => {
	assert.equal(parseSwarmConfig({ goWindowUnits: 10 }).goWindowUnits, 10);
	assert.equal(parseSwarmConfig({ goWindowUnits: -1 }).goWindowUnits, undefined);
});

const MINE = "local/my-model";

test("swarm.localModels names the local models, each with its limit on the machine, its hours and its time zone", () => {
	const config = parseSwarmConfig({
		models: ["opencode-go/deepseek-v4.1-flash", MINE, "night/model", "any/model"], aliases: { local: MINE },
		localModels: { [MINE]: { maxConcurrent: 99, hours: "08:30-18:00", timeZone: "America/Chicago" }, "night/model": { maxConcurrent: 2, hours: "22:00-06:00", timeZone: "UTC" }, "any/model": {} },
	});
	assert.deepEqual(config.localModels, {
		[MINE]: { maxConcurrent: HARD_MAX.local, hours: { start: 510, end: 1080 }, timeZone: "America/Chicago" },
		"night/model": { maxConcurrent: 2, hours: { start: 1320, end: 360 }, timeZone: "UTC" },
		"any/model": { maxConcurrent: 1, timeZone: "UTC" },
	});
	assert.deepEqual(config.models, ["opencode-go/deepseek-v4.1-flash", MINE, "night/model", "any/model"]);
	assert.equal(config.aliases.local, MINE);
	assert.deepEqual(config.warnings, ["swarm.localModels: local/my-model has maxConcurrent 99, above the hard limit of 8; 8 is used."], "a clamped limit is told (review local, 2)");
});

test("a local model entry that can't be read leaves the worker models and stays a local model that never runs, so no agent runs on it at the wrong time (review local, 1 and 2)", () => {
	const bad = { "a/one": { hours: "9-17", timeZone: "UTC" }, "b/two": { hours: "25:00-26:00", timeZone: "UTC" }, "c/three": { hours: "09:00-09:00", timeZone: "UTC" }, "d/four": { timeZone: "Mars/Base" }, "e/five": "fast",
		"f/six": { hour: "09:00-17:00" }, "g/seven": { hours: "09:00-17:00" }, "h/eight": { maxConcurrent: 0 }, "i/nine": { maxConcurrent: "2" }, "j/ten": { maxConcurrent: 2.5 } };
	const config = parseSwarmConfig({ models: ["opencode-go/deepseek-v4.1-flash", ...Object.keys(bad)], localModels: bad });
	assert.deepEqual(config.models, ["opencode-go/deepseek-v4.1-flash"]);
	assert.deepEqual(Object.keys(config.localModels), Object.keys(bad));
	for (const entry of Object.values(config.localModels)) assert.ok(entry.bad && entry.maxConcurrent === 0, JSON.stringify(entry));
	const text = config.warnings.join("\n");
	assert.match(text, /f\/six has the unknown key "hour"; it may hold only maxConcurrent, hours and timeZone/);
	assert.match(text, /g\/seven has hours but no timeZone/);
	assert.match(text, /h\/eight has maxConcurrent 0, which is not a whole number of 1 or more/);
	assert.doesNotMatch(text, /is not in swarm\.models/, "a bad entry is told once, as bad");
	for (const ref of Object.keys(bad)) assert.match(config.warnings.join("\n"), new RegExp(`swarm\\.localModels: ${ref.replace("/", "\\/")} .*left out of swarm\\.models`), ref);
	assert.equal(parseSwarmConfig({ models: ["x/y"], localModels: { "x/y": { hours: "00:00-24:00", timeZone: "UTC" } } }).localModels["x/y"]?.hours?.end, 1440);
});

test("a Go model is never a local model, and a local model that is not a worker model is told", () => {
	const config = parseSwarmConfig({ models: ["opencode-go/deepseek-v4.1-flash"], localModels: { "opencode-go/deepseek-v4.1-flash": {}, "local/unused": {} } });
	assert.deepEqual(config.models, ["opencode-go/deepseek-v4.1-flash"]);
	assert.deepEqual(Object.keys(config.localModels), ["local/unused"]);
	assert.match(config.warnings.join("\n"), /swarm\.localModels: opencode-go\/deepseek-v4\.1-flash is a Go model/);
	assert.match(config.warnings.join("\n"), /swarm\.localModels: local\/unused is not in swarm\.models/);
	assert.deepEqual(parseSwarmConfig({ localModels: [1] }).localModels, {});
});

test("no code default names a local provider or model (owner, 2026-12-17)", () => {
	const source = readFileSync(join(import.meta.dirname, "..", "lib", "swarm", "config.ts"), "utf8") + readFileSync(join(import.meta.dirname, "..", "lib", "swarm", "models.ts"), "utf8");
	assert.doesNotMatch(source, /fw01|qwen|America\/Chicago/);
});

test("the fallback list-dollar cap and the reduced sandbox switch parse with their bounds (M2)", () => {
	assert.equal(SWARM_DEFAULTS.fallbackCostUsd, 2);
	assert.equal(SWARM_DEFAULTS.allowReducedSandbox, false);
	assert.equal(parseSwarmConfig({ fallbackCostUsd: 0.5 }).fallbackCostUsd, 0.5);
	assert.equal(parseSwarmConfig({ fallbackCostUsd: 1e9 }).fallbackCostUsd, HARD_MAX.fallbackCostUsd);
	assert.equal(parseSwarmConfig({ fallbackCostUsd: 0 }).fallbackCostUsd, 2);
	assert.equal(parseSwarmConfig({ fallbackCostUsd: "3" }).fallbackCostUsd, 2);
	assert.equal(parseSwarmConfig({ allowReducedSandbox: true }).allowReducedSandbox, true);
	assert.equal(parseSwarmConfig({ allowReducedSandbox: "true" }).allowReducedSandbox, false, "only the JSON value true turns it on");
});

test("loadSwarmConfig reads the swarm section of pi-extras.json", () => {
	const dir = mkdtempSync(join(tmpdir(), "swarm-config-"));
	try {
		const file = join(dir, "pi-extras.json");
		writeFileSync(file, JSON.stringify({ swarm: { maxAgents: 20 } }));
		assert.equal(loadSwarmConfig(file).maxAgents, 20);
		assert.deepEqual(loadSwarmConfig(join(dir, "missing.json")), SWARM_DEFAULTS);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("lowerCaps takes the lower of config and the script's meta.caps, never a higher one (M4)", () => {
	const base = parseSwarmConfig({ maxAgents: 20, maxConcurrent: 4, maxWallMinutes: 30 });
	assert.equal(lowerCaps(base, undefined), base);
	const low = lowerCaps(base, { maxAgents: 6, maxConcurrent: 8, maxWallMinutes: 90, goUnits: 0.005 });
	assert.deepEqual([low.maxAgents, low.maxConcurrent, low.maxWallMinutes, low.maxGoUnits], [6, 4, 30, 0.005]);
	assert.equal(lowerCaps(low, { goUnits: 1 }).maxGoUnits, 0.005);
});

test("no Fast model entry: only the refusal names deepseek-v4.1-flash-fast in the package's code (M4, owner decision)", () => {
	const root = join(import.meta.dirname, "..");
	const found: string[] = [];
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) walk(path);
			else if (/\.(ts|mts|js|mjs|json)$/.test(entry.name) && readFileSync(path, "utf8").includes("deepseek-v4.1-flash-fast")) found.push(path.slice(root.length + 1));
		}
	};
	for (const dir of ["extensions", "lib"]) walk(join(root, dir));
	assert.deepEqual(found, ["lib/swarm/config.ts"]);
	const configured = parseSwarmConfig({ models: ["opencode-go/deepseek-v4.1-flash-fast"], aliases: { fast: "opencode-go/deepseek-v4.1-flash-fast" } });
	assert.ok(!configured.models.includes("opencode-go/deepseek-v4.1-flash-fast"));
	assert.equal(configured.aliases.fast, undefined);
});

test("a swarm.localModels key that is not a provider/id reference is a closed local model with a warning, and can't change the object's prototype", () => {
	const section = JSON.parse('{"models": ["opencode-go/deepseek-v4.1-flash", "local/ok"], "localModels": {"__proto__": {"maxConcurrent": 2}, "no slash": {}, "local/ok": {}}}');
	const config = parseSwarmConfig(section);
	assert.deepEqual(Object.keys(config.localModels), ["__proto__", "no slash", "local/ok"]);
	assert.ok(Object.hasOwn(config.localModels, "__proto__") && config.localModels["no slash"]?.bad);
	assert.equal(config.localModels["local/ok"]?.bad, undefined);
	assert.equal(Object.getPrototypeOf(config.localModels), Object.prototype);
	assert.match(config.warnings.join("\n"), /swarm\.localModels: "__proto__" is not a provider\/id reference/);
	assert.match(config.warnings.join("\n"), /swarm\.localModels: "no slash" is not a provider\/id reference/);
});

test("time zones that this runtime knows by any name are valid (review local, 3)", () => {
	for (const zone of ["Asia/Kolkata", "Europe/Kyiv", "US/Central", "Etc/UTC", "UTC", "America/Chicago"]) {
		const config = parseSwarmConfig({ models: ["x/y"], localModels: { "x/y": { hours: "09:00-17:00", timeZone: zone } } });
		assert.deepEqual(config.localModels["x/y"], { maxConcurrent: 1, hours: { start: 540, end: 1020 }, timeZone: zone }, `${zone}: ${config.warnings.join("; ")}`);
		assert.deepEqual(config.models, ["x/y"]);
	}
});

test("the old swarm.local key is told: it is no longer read (review local, 5)", () => {
	assert.match(parseSwarmConfig({ local: { maxConcurrent: 2 } }).warnings.join("\n"), /swarm\.local is no longer read; list each local model in swarm\.localModels/);
	assert.deepEqual(parseSwarmConfig({}).warnings, []);
});

test("explicit null for timeZone or maxConcurrent fails closed instead of using defaults (review local recheck)", () => {
	const nullZone = parseSwarmConfig({ models: ["opencode-go/deepseek-v4.1-flash", "local/m"], localModels: { "local/m": { hours: "09:00-17:00", timeZone: null } } });
	assert.ok(nullZone.localModels["local/m"]?.bad, "timeZone: null must fail closed");
	assert.equal(nullZone.localModels["local/m"]?.maxConcurrent, 0);
	assert.deepEqual(nullZone.models, ["opencode-go/deepseek-v4.1-flash"]);
	const nullMax = parseSwarmConfig({ models: ["opencode-go/deepseek-v4.1-flash", "local/m"], localModels: { "local/m": { maxConcurrent: null } } });
	assert.ok(nullMax.localModels["local/m"]?.bad, "maxConcurrent: null must fail closed");
	assert.equal(nullMax.localModels["local/m"]?.maxConcurrent, 0);
	assert.deepEqual(nullMax.models, ["opencode-go/deepseek-v4.1-flash"]);
});
