import { test } from "node:test";
import assert from "node:assert/strict";
import { allowedModels, resolveModel, thinkingFor, modelTable } from "../lib/subagents/models.ts";

const model = (provider: string, id: string, name = id) => ({ provider, id, name }) as any;
const opus = model("anthropic", "claude-opus-5-5", "Claude Opus 5.5");
const fable = model("anthropic", "claude-fable-5-1", "Claude Fable 5.1");
const luna = model("openai-codex", "gpt-6-luna", "GPT-6 Luna");
const sol = model("openai-codex", "gpt-6.1-sol", "GPT-6.1 Sol");
const scoped = [{ model: opus }, { model: fable }, { model: luna, thinkingLevel: "low" as const }, { model: sol }];

test("allowed models are the scoped models, deduplicated by reference", () => {
	const allowed = allowedModels([...scoped, { model: opus }], opus);
	assert.deepEqual(allowed.map((choice) => choice.ref), [
		"anthropic/claude-opus-5-5", "anthropic/claude-fable-5-1", "openai-codex/gpt-6-luna", "openai-codex/gpt-6.1-sol",
	]);
	assert.equal(allowed[2]!.patternThinking, "low");
});

test("allowed models always include the parent's active model alongside scoped models", () => {
	const astra = model("openai-codex", "gpt-6.3-astra", "GPT-6.3 Astra");
	const withUnscopedParent = allowedModels(scoped, astra);
	assert.deepEqual(withUnscopedParent.map((choice) => choice.ref), [
		"anthropic/claude-opus-5-5", "anthropic/claude-fable-5-1", "openai-codex/gpt-6-luna", "openai-codex/gpt-6.1-sol", "openai-codex/gpt-6.3-astra",
	]);
	assert.equal(withUnscopedParent[2]?.patternThinking, "low");
	assert.equal(withUnscopedParent[4]?.patternThinking, undefined);
	// When parent is already in scoped, keep its configured position and patternThinking.
	const withScopedParent = allowedModels(scoped, luna);
	assert.deepEqual(withScopedParent.map((choice) => choice.ref), [
		"anthropic/claude-opus-5-5", "anthropic/claude-fable-5-1", "openai-codex/gpt-6-luna", "openai-codex/gpt-6.1-sol",
	]);
	assert.equal(withScopedParent[2]?.patternThinking, "low");
});

test("without scoping, only the parent's model is listed", () => {
	assert.deepEqual(allowedModels([], opus).map((choice) => choice.ref), ["anthropic/claude-opus-5-5"]);
	assert.deepEqual(allowedModels([], undefined), []);
});

test("resolves exact references, bare ids and unique short names", () => {
	const allowed = allowedModels(scoped, opus);
	const ref = (query: string) => { const r = resolveModel(query, allowed); return r.ok ? r.choice.ref : r.error; };
	assert.equal(ref("openai-codex/gpt-6-luna"), "openai-codex/gpt-6-luna");
	assert.equal(ref("GPT-6-LUNA"), "openai-codex/gpt-6-luna");
	assert.equal(ref("luna"), "openai-codex/gpt-6-luna");
	assert.equal(ref("sol"), "openai-codex/gpt-6.1-sol");
	assert.equal(ref("gpt 6.1"), "openai-codex/gpt-6.1-sol");
	assert.equal(ref("Opus 5.5"), "anthropic/claude-opus-5-5");
	assert.equal(ref("fable"), "anthropic/claude-fable-5-1");
});

test("ambiguous and unknown names fail with the allowed list", () => {
	const allowed = allowedModels(scoped, opus);
	const ambiguous = resolveModel("claude", allowed);
	assert.equal(ambiguous.ok, false);
	assert.match(!ambiguous.ok ? ambiguous.error : "", /matches 2 models.*claude-opus-5-5.*claude-fable-5-1/s);
	const unknown = resolveModel("gemini", allowed);
	assert.equal(unknown.ok, false);
	assert.match(!unknown.ok ? unknown.error : "", /not one of the allowed models.*gpt-6-luna/s);
});

test("resolves unscoped parent by exact ref, bare id, and partial name, and flags duplicate bare ids across providers", () => {
	const astraCodex = model("openai-codex", "gpt-6.3-astra", "GPT-6.3 Astra");
	const astraOpenAi = model("openai", "gpt-6.3-astra", "GPT-6.3 Astra");
	const uniqueAllowed = allowedModels(scoped, astraCodex);
	const ref = (query: string, list = uniqueAllowed) => { const r = resolveModel(query, list); return r.ok ? r.choice.ref : r.error; };
	assert.equal(ref("openai-codex/gpt-6.3-astra"), "openai-codex/gpt-6.3-astra");
	assert.equal(ref("gpt-6.3-astra"), "openai-codex/gpt-6.3-astra");
	assert.equal(ref("astra"), "openai-codex/gpt-6.3-astra");
	// Same model id under a scoped provider and a different parent provider.
	const duplicateAllowed = allowedModels([...scoped, { model: astraOpenAi }], astraCodex);
	assert.equal(ref("openai-codex/gpt-6.3-astra", duplicateAllowed), "openai-codex/gpt-6.3-astra");
	assert.equal(ref("openai/gpt-6.3-astra", duplicateAllowed), "openai/gpt-6.3-astra");
	const bareAmbiguous = resolveModel("gpt-6.3-astra", duplicateAllowed);
	assert.equal(bareAmbiguous.ok, false);
	assert.match(!bareAmbiguous.ok ? bareAmbiguous.error : "", /matches 2 models: openai\/gpt-6\.3-astra, openai-codex\/gpt-6\.3-astra\. Name one exactly\./);
	const partialAmbiguous = resolveModel("astra", duplicateAllowed);
	assert.equal(partialAmbiguous.ok, false);
	assert.match(!partialAmbiguous.ok ? partialAmbiguous.error : "", /matches 2 models: openai\/gpt-6\.3-astra, openai-codex\/gpt-6\.3-astra\. Name one exactly\./);
	// Exact provider/id ref wins over another provider whose model id contains a slash.
	const proxyModel = model("openrouter", "openai/gpt-6.3-astra", "OpenRouter Astra");
	const proxyFirst = allowedModels([{ model: proxyModel }], astraOpenAi);
	assert.equal(ref("openai/gpt-6.3-astra", proxyFirst), "openai/gpt-6.3-astra");
	assert.equal(ref("openrouter/openai/gpt-6.3-astra", proxyFirst), "openrouter/openai/gpt-6.3-astra");
});

test("an empty allowed list refuses every model", () => {
	const result = resolveModel("luna", []);
	assert.equal(result.ok, false);
	assert.match((result as { error: string }).error, /No models are allowed for subagents\. Scope some with enabledModels\./, "the fix is to scope models, not to name one");
});

test("thinking: per call, then scoped pattern, then per-model setting, then default", () => {
	const [opusChoice, , lunaChoice, solChoice] = allowedModels(scoped, opus);
	const settings = { modelThinkingLevels: { "openai-codex/gpt-6.1-sol": "high" as const }, defaultThinkingLevel: "medium" as const };
	assert.equal(thinkingFor(lunaChoice!, "xhigh", settings), "xhigh");
	assert.equal(thinkingFor(lunaChoice!, undefined, settings), "low");
	assert.equal(thinkingFor(solChoice!, undefined, settings), "high");
	assert.equal(thinkingFor(opusChoice!, undefined, settings), "medium");
	assert.equal(thinkingFor(opusChoice!, undefined, {}), undefined);
});

test("a call without a level on the caller's own model gets the caller's level, over every configured default", () => {
	const [opusChoice, , lunaChoice] = allowedModels(scoped, opus);
	const settings = { modelThinkingLevels: { "anthropic/claude-opus-5-5": "high" as const }, defaultThinkingLevel: "medium" as const };
	const caller = { model: "anthropic/claude-opus-5-5", thinking: "xhigh" };
	assert.equal(thinkingFor(opusChoice!, undefined, settings, caller), "xhigh", "over modelThinkingLevels");
	assert.equal(thinkingFor(opusChoice!, "low", settings, caller), "low", "a level the call names still wins");
	assert.equal(thinkingFor(lunaChoice!, undefined, settings, { model: "openai-codex/gpt-6-luna", thinking: "max" }), "max", "over a level in the enabledModels pattern");
	assert.equal(thinkingFor(lunaChoice!, undefined, settings, caller), "low", "another model keeps its own default");
	assert.equal(thinkingFor(opusChoice!, undefined, settings, { model: "anthropic/claude-opus-5-5", thinking: "turbo" }), "high", "an unknown caller level is ignored");
	assert.equal(thinkingFor(opusChoice!, undefined, settings, { model: "anthropic/claude-opus-5-5" }), "high", "a caller without a level changes nothing");
	// An unscoped parent model gets the caller's live thinking level when no per-call level is passed.
	const astra = model("openai-codex", "gpt-6.3-astra", "GPT-6.3 Astra");
	const astraChoice = allowedModels(scoped, astra).find((choice) => choice.ref === "openai-codex/gpt-6.3-astra");
	assert.ok(astraChoice);
	assert.equal(thinkingFor(astraChoice, undefined, settings, { model: "openai-codex/gpt-6.3-astra", thinking: "high" }), "high");
	assert.equal(thinkingFor(astraChoice, "low", settings, { model: "openai-codex/gpt-6.3-astra", thinking: "high" }), "low");
});

test("model table lists each model ref with its effective thinking level; display names only repeat the ref", () => {
	const allowed = allowedModels(scoped, opus);
	const table = modelTable(allowed, { modelThinkingLevels: { "openai-codex/gpt-6.1-sol": "high" }, defaultThinkingLevel: "medium" });
	assert.equal(table, [
		"- anthropic/claude-opus-5-5: medium",
		"- anthropic/claude-fable-5-1: medium",
		"- openai-codex/gpt-6-luna: low",
		"- openai-codex/gpt-6.1-sol: high",
	].join("\n"));
});
