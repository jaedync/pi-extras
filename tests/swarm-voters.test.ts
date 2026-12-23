/**
 * vote() with voters that differ: a model, an angle, or both for each one,
 * all checked before the first voter starts. A call that gives none asks
 * what it always asked, so an earlier journal still answers it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { runVote, voteTask } from "../lib/swarm/calls.ts";
import { parseSwarmConfig } from "../lib/swarm/config.ts";
import { parseScript } from "../lib/swarm/script.ts";
import { setup, until } from "./support/swarm-run-harness.ts";

const JUDGE = "Judge this on your own evidence. verdict is true only when you confirmed it; false when you found it wrong. Give the evidence in reason.";

async function asked(n: number, options: Record<string, unknown>) {
	const calls: Array<{ prompt: string; options: Record<string, unknown> }> = [];
	const agent = async (prompt: string, given: Record<string, unknown>) => { calls.push({ prompt, options: given }); return { verdict: true, reason: "seen" }; };
	const result = await runVote(n, " Is it so? ", options, { config: parseSwarmConfig({}), mainModel: undefined, agent, log: () => undefined });
	return { calls, result };
}

test("a vote with no voters asks each one the same, word for word as before", async () => {
	const { calls } = await asked(2, { label: "claim", model: "haiku" });
	assert.equal(voteTask(" Is it so? "), `Is it so?\n\n${JUDGE}`);
	assert.deepEqual(calls.map((call) => call.prompt), [`Is it so?\n\n${JUDGE}`, `Is it so?\n\n${JUDGE}`]);
	assert.deepEqual(calls.map((call) => Object.keys(call.options).sort()), [["label", "model", "schema"], ["label", "model", "schema"]]);
	assert.deepEqual(calls.map((call) => call.options.label), ["claim 1/2", "claim 2/2"]);
});

test("each voter takes its own angle and model; one with neither, or past the list, takes the shared options", async () => {
	const { calls, result } = await asked(4, { label: "claim", model: "flash", voters: [{ angle: "Refute the trigger." }, { model: "haiku" }, { angle: "Look for a test that shows intent.", model: "haiku" }] });
	assert.deepEqual(calls.map((call) => call.options.model), ["flash", "haiku", "haiku", "flash"]);
	assert.equal(calls[0]?.prompt, `Is it so?\n\nStart from this angle: Refute the trigger.\nYour verdict is still on the whole claim.\n\n${JUDGE}`);
	assert.equal(calls[1]?.prompt, `Is it so?\n\n${JUDGE}`);
	assert.match(calls[2]?.prompt ?? "", /angle: Look for a test that shows intent\./);
	assert.equal(calls[3]?.prompt, `Is it so?\n\n${JUDGE}`);
	assert.ok(calls.every((call) => !("voters" in call.options)));
	assert.deepEqual(result, { verdict: true, votes: Array.from({ length: 4 }, () => ({ verdict: true, reason: "seen" })), unverified: 0 });
});

test("a wrong voter fails the call once, before any voter starts", async () => {
	const cases: Array<[Record<string, unknown>, RegExp]> = [
		[{ voters: "haiku" }, /^vote\(\): voters must be a list of 1 to 2 objects, one for each voter in order\.$/],
		[{ voters: [] }, /list of 1 to 2 objects/],
		[{ voters: [{}, {}, {}] }, /list of 1 to 2 objects/],
		[{ voters: ["refute it"] }, /^vote\(\): voter 1 must be an object with angle, model or both\.$/],
		[{ voters: [{ angle: "a" }, { angel: "b" }] }, /^vote\(\): voter 2 has an unknown key angel\. Keys: angle, model\.$/],
		[{ voters: [{ angle: " " }] }, /^vote\(\): voter 1's angle must be a non-empty string\.$/],
		[{ voters: [{ model: 5 }] }, /^vote\(\): voter 1's model must be a string\.$/],
		[{ voters: [{ angle: "a" }, { model: "gpt-6-luna" }] }, /"gpt-6-luna" is not a swarm worker model\. Allowed: flash/],
		[{ voters: [{ angle: "x".repeat(30_001) }] }, /longer than 30000 characters/],
		[{ tools: ["bash"] }, /^vote\(\): unknown option tools\. Options: model, label, readOnly, shell, isolation, maxTurns, voters\.$/],
		[{ details: true }, /^vote\(\): details is an option of agent\(\) only\.$/],
	];
	for (const [options, message] of cases) {
		let started = 0;
		const logs: string[] = [];
		const vote = runVote(2, "Is it so?", options, { config: parseSwarmConfig({}), mainModel: undefined, agent: async () => { started++; return null; }, log: (text) => logs.push(text) });
		await assert.rejects(vote, (error: Error) => { assert.match(error.message, message); return true; }, JSON.stringify(options).slice(0, 80));
		assert.equal(started, 0);
		assert.equal(logs.length, 1);
	}
});

test("in a run: the workers get their angle and model, and the plan knows a model that only a voter names", async () => {
	const script = 'return await vote(2, "Is it so?", { label: "claim", voters: [{ angle: "Look for a guard." }, { model: "haiku" }] })';
	const parsed = parseScript(script);
	assert.ok(parsed.ok);
	assert.deepEqual(parsed.script.models, ["haiku"]);
	const s = setup(script, { windowPct: () => 5 });
	try {
		const done = s.run.start();
		await until(() => s.running().length === 2, "two voters");
		const [one, two] = s.running();
		assert.match(one?.task ?? "", /Start from this angle: Look for a guard\./);
		assert.equal(one?.model, "opencode-go/deepseek-v4.1-flash");
		assert.match(two?.model ?? "", /^anthropic\/claude-haiku-/);
		s.h.lastCall(one?.name ?? "").finish('{"verdict": false, "reason": "a guard at a.ts:3"}');
		s.h.lastCall(two?.name ?? "").finish('{"verdict": true, "reason": "confirmed"}');
		await done;
		assert.match(s.delivered[0]?.text ?? "", /"verdict": null/);
	} finally { await s.cleanup(); }
});
