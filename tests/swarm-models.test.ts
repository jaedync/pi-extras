import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSwarmConfig } from "../lib/swarm/config.ts";
import { localHoursText, localOpen, modelList, providerKind, resolveWorkerModel } from "../lib/swarm/models.ts";

const config = parseSwarmConfig({});
const MAIN = "anthropic/claude-opus-5-5";

test("aliases, references and bare ids resolve to the allowed models", () => {
	const flash = resolveWorkerModel("flash", config, MAIN);
	assert.ok(flash.ok);
	assert.deepEqual(flash.model, { ref: "opencode-go/deepseek-v4.1-flash", provider: "opencode-go", kind: "go", label: "flash" });
	const local = resolveWorkerModel("fw01/qwen3.8-flash-next", config, MAIN);
	assert.ok(local.ok && local.model.kind === "local" && local.model.label === "local");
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

test("provider kinds: Go units, a local model, or a usage window", () => {
	assert.equal(providerKind("opencode-go/deepseek-v4.1-flash"), "go");
	assert.equal(providerKind("fw01/qwen3.8-flash-next"), "local");
	assert.equal(providerKind("anthropic/claude-haiku-5-5"), "window");
	assert.equal(providerKind("openai-codex/gpt-6-luna"), "window");
});

test("the local model runs only inside its hours, in its time zone", () => {
	const hours = config.local;
	// 2026-12-16 is CST (UTC-6): 09:00 CST is 15:00 UTC, 17:00 CST is 23:00 UTC.
	assert.equal(localOpen(Date.parse("2026-12-16T14:59:00Z"), hours), false);
	assert.equal(localOpen(Date.parse("2026-12-16T15:00:00Z"), hours), true);
	assert.equal(localOpen(Date.parse("2026-12-16T22:59:00Z"), hours), true);
	assert.equal(localOpen(Date.parse("2026-12-16T23:00:00Z"), hours), false);
	assert.equal(localHoursText(hours), "09:00 to 17:00 America/Chicago");
});

test("the model list names each alias and synth", () => {
	assert.equal(modelList(config, MAIN), "flash (opencode-go/deepseek-v4.1-flash), local (fw01/qwen3.8-flash-next), haiku (anthropic/claude-haiku-5-5), synth (main's model, anthropic/claude-opus-5-5)");
	assert.match(modelList(config, undefined), /synth \(main's model, unknown now\)/);
});

test("synth on a refused model is refused too (review M2)", () => {
	const synth = resolveWorkerModel("synth", parseSwarmConfig({}), "opencode-go/deepseek-v4.1-flash-fast");
	assert.equal(synth.ok, false);
	assert.match(synth.ok ? "" : synth.error, /deepseek-v4\.1-flash-fast/);
});
