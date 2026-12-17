import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSwarmConfig } from "../lib/swarm/config.ts";
import { localHoursText, localOpen, modelList, providerKind, resolveWorkerModel } from "../lib/swarm/models.ts";

const config = parseSwarmConfig({});
const MAIN = "anthropic/claude-opus-5-5";
const MINE = "local/my-model";
const withLocal = parseSwarmConfig({
	models: ["opencode-go/deepseek-v4.1-flash", MINE, "anthropic/claude-haiku-5-5"], aliases: { local: MINE },
	localModels: { [MINE]: { maxConcurrent: 2, hours: "09:00-17:00", timeZone: "America/Chicago" } },
});

test("aliases, references and bare ids resolve to the allowed models", () => {
	const flash = resolveWorkerModel("flash", config, MAIN);
	assert.ok(flash.ok);
	assert.deepEqual(flash.model, { ref: "opencode-go/deepseek-v4.1-flash", provider: "opencode-go", kind: "go", label: "flash" });
	const local = resolveWorkerModel(MINE, withLocal, MAIN);
	assert.ok(local.ok && local.model.kind === "local" && local.model.label === "local");
	assert.ok(!resolveWorkerModel("local", config, MAIN).ok, "no local alias by default");
	const haiku = resolveWorkerModel("claude-haiku-5-5", config, MAIN);
	assert.ok(haiku.ok && haiku.model.ref === "anthropic/claude-haiku-5-5" && haiku.model.kind === "window");
});

test("no model means the configured default", () => {
	const chosen = resolveWorkerModel(undefined, config, MAIN);
	assert.ok(chosen.ok && chosen.model.ref === "opencode-go/deepseek-v4.1-flash");
});

test("synth is main's model, whatever the list says", () => {
	const synth = resolveWorkerModel("synth", config, MAIN);
	assert.ok(synth.ok);
	assert.deepEqual(synth.model, { ref: MAIN, provider: "anthropic", kind: "window", label: "synth" });
	const none = resolveWorkerModel("synth", config, undefined);
	assert.ok(!none.ok && /main session's model/.test(none.error));
});

test("every other model is refused with the allowed list", () => {
	for (const query of ["opencode-go/deepseek-v4.1-flash-fast", MAIN, "gpt-6-luna", "fast", ""]) {
		const refused = resolveWorkerModel(query, config, MAIN);
		assert.ok(!refused.ok, query);
		assert.match(refused.error, /flash \(opencode-go\/deepseek-v4\.1-flash\)/);
		assert.match(refused.error, /synth \(main's model, anthropic\/claude-opus-5-5\)/);
	}
});

test("provider kinds: Go units, a model listed in swarm.localModels, or a usage window", () => {
	assert.equal(providerKind("opencode-go/deepseek-v4.1-flash"), "go");
	assert.equal(providerKind(MINE, withLocal.localModels), "local");
	assert.equal(providerKind(MINE), "window", "a model that swarm.localModels does not list has a usage window");
	assert.equal(providerKind("fw01/qwen3.8-flash-next"), "window");
	assert.equal(providerKind("anthropic/claude-haiku-5-5"), "window");
	assert.equal(providerKind("openai-codex/gpt-6-luna"), "window");
});

test("a local model runs only inside its hours, in its time zone; hours can pass midnight, and none means any hour", () => {
	const hours = withLocal.localModels[MINE];
	assert.ok(hours);
	// 2026-12-16 is CST (UTC-6): 09:00 CST is 15:00 UTC, 17:00 CST is 23:00 UTC.
	assert.equal(localOpen(Date.parse("2026-12-16T14:59:00Z"), hours), false);
	assert.equal(localOpen(Date.parse("2026-12-16T15:00:00Z"), hours), true);
	assert.equal(localOpen(Date.parse("2026-12-16T22:59:00Z"), hours), true);
	assert.equal(localOpen(Date.parse("2026-12-16T23:00:00Z"), hours), false);
	assert.equal(localHoursText(hours), "09:00 to 17:00 America/Chicago");
	const night = { maxConcurrent: 1, hours: { start: 22 * 60, end: 6 * 60 + 30 }, timeZone: "UTC" };
	assert.deepEqual(["21:59", "22:00", "03:00", "06:29", "06:30"].map((at) => localOpen(Date.parse(`2026-12-16T${at}:00Z`), night)), [false, true, true, true, false]);
	assert.equal(localHoursText(night), "22:00 to 06:30 UTC");
	const always = { maxConcurrent: 1, timeZone: "UTC" };
	assert.equal(localOpen(Date.parse("2026-12-16T03:00:00Z"), always), true);
	assert.equal(localHoursText(always), "at any hour");
});

test("the model list names each alias and synth", () => {
	assert.equal(modelList(config, MAIN), "flash (opencode-go/deepseek-v4.1-flash), haiku (anthropic/claude-haiku-5-5), synth (main's model, anthropic/claude-opus-5-5)");
	assert.equal(modelList(withLocal, MAIN), "flash (opencode-go/deepseek-v4.1-flash), local (local/my-model), haiku (anthropic/claude-haiku-5-5), synth (main's model, anthropic/claude-opus-5-5)");
	assert.match(modelList(config, undefined), /synth \(main's model, unknown now\)/);
});

test("synth on a refused model is refused too (review M2)", () => {
	const synth = resolveWorkerModel("synth", parseSwarmConfig({}), "opencode-go/deepseek-v4.1-flash-fast");
	assert.equal(synth.ok, false);
	assert.match(synth.ok ? "" : synth.error, /deepseek-v4\.1-flash-fast/);
});

test("a local model whose entry can't be used is never open, whatever its hours say (review local, 1)", () => {
	const bad = { maxConcurrent: 0, timeZone: "UTC", bad: "has the unknown key \"hour\"" };
	assert.equal(localOpen(Date.parse("2026-12-16T12:00:00Z"), bad), false);
	assert.equal(localOpen(Date.parse("2026-12-16T12:00:00Z"), { ...bad, hours: { start: 0, end: 1440 } }), false);
});
