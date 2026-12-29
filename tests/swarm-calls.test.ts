import { test } from "node:test";
import assert from "node:assert/strict";
import { correction, planAgent, resultOf, runVote, tally, voteTask, workerTask } from "../lib/swarm/calls.ts";
import { parseSwarmConfig } from "../lib/swarm/config.ts";

const config = parseSwarmConfig({});
const MAIN = "anthropic/claude-opus-5-5";

test("an agent call is read-only on the default model, with no turn limit", () => {
	const planned = planAgent("Audit a.ts", {}, config, MAIN);
	assert.ok(planned.ok);
	assert.equal(planned.plan.model.ref, "opencode-go/deepseek-v4.1-flash");
	assert.equal(planned.plan.readOnly, true);
	assert.equal(planned.plan.shell, false);
	assert.equal(planned.plan.worktree, false);
	assert.equal(planned.plan.maxTurns, undefined);
});

test("a writer needs a worktree, and every option is checked", () => {
	const writer = planAgent("Fix a.ts", { readOnly: false, isolation: "worktree", label: "fix a", maxTurns: 8 }, config, MAIN);
	assert.ok(writer.ok && !writer.plan.readOnly && writer.plan.worktree && writer.plan.label === "fix a" && writer.plan.maxTurns === 8);
	for (const [options, why] of [
		[{ readOnly: false }, /needs isolation: "worktree"/],
		[{ readOnly: false, isolation: "worktree", shell: true }, /read-only sandbox/],
		[{ model: "gpt-6-luna" }, /not a swarm worker model/],
		[{ model: "opencode-go/deepseek-v4.1-flash-fast" }, /not a swarm worker model/],
		[{ schema: { type: "object", oneOf: [] } }, /oneOf is not supported/],
		[{ maxTurns: 0 }, /maxTurns/],
		[{ maxTurns: 2.5 }, /maxTurns/],
		[{ tools: ["bash"] }, /unknown option tools/],
		[{ label: 5 }, /label/],
		[{ phase: 5 }, /phase must be a non-empty string/],
		[{ phase: " " }, /phase must be a non-empty string/],
		[{ isolation: "vm" }, /isolation/],
		[{ readOnly: "yes" }, /readOnly/],
		[{ board: "" }, /board must be a name of 1 to 60 characters on one line/],
		[{ board: "a\nb" }, /board must be a name/],
		[{ board: 3 }, /board must be a name/],
	] as const) {
		const planned = planAgent("x", options, config, MAIN);
		assert.ok(!planned.ok, JSON.stringify(options));
		assert.match(planned.error, why);
	}
	assert.ok(!planAgent("", {}, config, MAIN).ok);
	assert.ok(planAgent("x".repeat(3_000_000), {}, config, MAIN).ok, "a prompt has no length limit of its own");
	assert.ok(!planAgent("x", [], config, MAIN).ok);
});

test("a schema goes into the task, and the reply is checked against it", () => {
	const schema = { type: "object", required: ["n"], properties: { n: { type: "integer" } } };
	assert.match(workerTask(" Count ", { schema }), /^Count\n\nReply with only one JSON value that matches this JSON Schema/);
	assert.equal(workerTask(" Count ", {}), "Count");
	assert.deepEqual(resultOf('{"n": 3}', { schema }), { ok: true, value: { n: 3 } });
	assert.equal(resultOf('{"n": "3"}', { schema }).ok, false);
	assert.deepEqual(resultOf(" text ", {}), { ok: true, value: "text" });
	assert.equal(resultOf(undefined, {}).ok, false);
	assert.match(correction("The reply does not match the schema: $.n: expected integer, got string"), /Reply again with only the corrected JSON value/);
});

test("votes: a failed voter is unverified, never a refute, and a tie decides nothing", () => {
	const yes = { verdict: true, reason: "seen at a.ts:3" };
	const no = { verdict: false, reason: "guarded at a.ts:2" };
	assert.deepEqual(tally([yes, yes, no]), { verdict: true, votes: [yes, yes, no], unverified: 0 });
	assert.deepEqual(tally([yes, null, null]), { verdict: true, votes: [yes, null, null], unverified: 2 });
	assert.deepEqual(tally([null, null, null]), { verdict: null, votes: [null, null, null], unverified: 3 });
	assert.deepEqual(tally([yes, no, null]), { verdict: null, votes: [yes, no, null], unverified: 1 });
	assert.deepEqual(tally([no, "junk", { verdict: "yes" }]), { verdict: false, votes: [no, null, null], unverified: 2 });
	assert.match(voteTask("Is a.ts:3 a bug?"), /verdict is true only when you confirmed it/);
});

test("runVote checks n itself: a forged n starts no voter (review M3 round 1, H1)", async () => {
	for (const n of [0, 10, 500, 2.5, Number.NaN, "3" as unknown as number]) {
		let voters = 0;
		await assert.rejects(runVote(n, "claim", {}, { config: parseSwarmConfig({}), mainModel: undefined, agent: async () => { voters++; return null; }, log: () => undefined }), /vote\(\): n must be a whole number from 1 to 9/, String(n));
		assert.equal(voters, 0);
	}
});

test("a script's maxTurns can only lower the owner's swarm.maxTurns cap (review M4 round 1, M1)", () => {
	for (const [cap, asked, got] of [[12, 100, 12], [12, 13, 12], [12, 4, 4], [30, 20, 20], [100, 100, 100]] as const) {
		const planned = planAgent("x", { maxTurns: asked }, parseSwarmConfig({ maxTurns: cap }), MAIN);
		assert.ok(planned.ok, `${cap} ${asked}`);
		assert.equal(planned.plan.maxTurns, got, `cap ${cap}, asked ${asked}`);
	}
});
