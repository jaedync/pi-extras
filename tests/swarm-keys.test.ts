/**
 * Each agent() and vote() call's key (M3): its place in the script (seq) and
 * a hash of what it asks. The seq counts calls inside each parallel() or
 * pipeline() task, so it stays the same when workers end in another order.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { runScript, type ScriptHost } from "../lib/swarm/sandbox.ts";
import { keyOptions, VERDICT_SCHEMA } from "../lib/swarm/calls.ts";
import { checkSchema } from "../lib/swarm/schema.ts";
import { callHash, canonicalJson, scriptSeq, voterSeq } from "../lib/swarm/keys.ts";

test("the hash covers the prompt, each option, the model and web, and no key order", () => {
	const base = callHash("Audit a.ts", { label: "a", schema: { type: "object", required: ["x"] } }, "opencode-go/deepseek-v4.1-flash", false);
	assert.match(base, /^[0-9a-f]{32}$/);
	assert.equal(callHash("Audit a.ts", { schema: { required: ["x"], type: "object" }, label: "a" }, "opencode-go/deepseek-v4.1-flash", false), base);
	for (const other of [
		callHash("Audit b.ts", { label: "a", schema: { type: "object", required: ["x"] } }, "opencode-go/deepseek-v4.1-flash", false),
		callHash("Audit a.ts", { label: "b", schema: { type: "object", required: ["x"] } }, "opencode-go/deepseek-v4.1-flash", false),
		callHash("Audit a.ts", { label: "a", schema: { type: "object", required: ["y"] } }, "opencode-go/deepseek-v4.1-flash", false),
		callHash("Audit a.ts", { label: "a", schema: { type: "object", required: ["x"] } }, "anthropic/claude-haiku-5-5", false),
		callHash("Audit a.ts", { label: "a", schema: { type: "object", required: ["x"] } }, "opencode-go/deepseek-v4.1-flash", true),
	]) assert.notEqual(other, base);
	assert.equal(canonicalJson({ b: [{ d: 1, c: 2 }], a: null }), '{"a":null,"b":[{"c":2,"d":1}]}');
});

test("a seq from the script is taken only in its own shape; a voter's seq adds its number", () => {
	for (const good of ["1", "12", "3.0/1", "3.0/1.11/2"]) assert.equal(scriptSeq(good), good);
	for (const bad of [undefined, null, 3, "", "0x1", "1:2", "1/", "a", "3.0/", "1 ", "x".repeat(10), "1".repeat(401)]) assert.equal(scriptSeq(bad), undefined, String(bad));
	assert.equal(voterSeq("4", 2), "4:2");
});

interface Seen { kind: string; prompt: string; site: unknown }

/** A host that answers each call only when the test releases it. */
function heldHost() {
	const seen: Seen[] = [];
	const held: Array<{ prompt: string; release: () => void }> = [];
	const value: ScriptHost = {
		agent: (request) => new Promise((resolve) => {
			seen.push({ kind: "agent", prompt: request.prompt, site: (request as { site?: unknown }).site });
			held.push({ prompt: request.prompt, release: () => resolve(`r(${request.prompt})`) });
		}),
		vote: async (request) => {
			seen.push({ kind: "vote", prompt: request.prompt, site: (request as { site?: unknown }).site });
			return { verdict: true, votes: [], unverified: 0 };
		},
		phase: () => undefined,
		log: () => undefined,
	};
	return { value, seen, held };
}

async function waitFor(check: () => boolean, what: string): Promise<void> {
	for (let attempt = 0; attempt < 2_000; attempt++) {
		if (check()) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error(`timed out waiting for ${what}`);
}

const TWO_STAGES = `
const out = await pipeline(["a", "b", "c"], async (x) => {
	const first = await agent("scan " + x);
	await null;
	return agent("check " + first);
});
return out;`;

/** Runs the two-stage pipeline and releases the first stage in \`order\`; returns each call's site by prompt. */
async function sitesFor(order: readonly string[]): Promise<Map<string, unknown>> {
	const h = heldHost();
	const run = runScript(TWO_STAGES, undefined, h.value);
	await waitFor(() => h.held.length === 3, "the first stage");
	for (const name of order) {
		h.held.find((call) => call.prompt === `scan ${name}`)?.release();
		await waitFor(() => h.seen.some((call) => call.prompt === `check r(scan ${name})`), `the second stage of ${name}`);
	}
	for (const call of h.held.filter((each) => each.prompt.startsWith("check"))) call.release();
	const outcome = await run.done;
	assert.equal(outcome.ok, true);
	return new Map(h.seen.map((call) => [call.prompt, call.site]));
}

test("a two-stage pipeline keeps each call's seq when its first stage ends in another order", async () => {
	const forward = await sitesFor(["a", "b", "c"]);
	const backward = await sitesFor(["c", "a", "b"]);
	assert.deepEqual([...backward].sort(), [...forward].sort());
	assert.equal(forward.get("scan a"), "1.0/1");
	assert.equal(forward.get("check r(scan a)"), "1.0/2");
	assert.equal(forward.get("check r(scan c)"), "1.2/2");
});

test("seq counts calls at the top, in parallel() tasks, nested fan-outs and votes", async () => {
	const h = heldHost();
	const run = runScript(`
await agent("first");
const both = await parallel([() => agent("left"), async () => { await agent("right 1"); return agent("right 2"); }]);
const nested = await pipeline([1], () => pipeline(["x", "y"], (y) => agent("deep " + y)));
await vote(3, "is it so?");
return agent("last");`, undefined, h.value);
	const releaseAll = setInterval(() => { for (const call of h.held.splice(0)) call.release(); }, 5);
	try {
		assert.equal((await run.done).ok, true);
	} finally { clearInterval(releaseAll); }
	const sites = Object.fromEntries(h.seen.map((call) => [call.prompt, call.site]));
	assert.deepEqual(sites, {
		"first": "1",
		"left": "2.0/1",
		"right 1": "2.1/1",
		"right 2": "2.1/2",
		"deep x": "3.0/1.0/1",
		"deep y": "3.0/1.1/1",
		"is it so?": "4",
		"last": "5",
	});
});

test("a voter's reason has no length limit, and a journal from before that still answers its votes", () => {
	assert.equal(checkSchema(JSON.stringify({ verdict: true, reason: "r".repeat(50_000) }), VERDICT_SCHEMA).ok, true);
	const before = { type: "object", required: ["verdict", "reason"], additionalProperties: false, properties: { verdict: { type: "boolean" }, reason: { type: "string", maxLength: 2_000 } } };
	const hash = (options: Record<string, unknown>) => callHash("Is it so?", options, "opencode-go/deepseek-v4.1-flash", false);
	assert.equal(hash(keyOptions({ label: "v 1/3", schema: VERDICT_SCHEMA }, true)), hash({ label: "v 1/3", schema: before }));
	const own = { schema: { type: "object" } };
	assert.deepEqual(keyOptions(own, false), own, "a call that is no vote keeps its own schema");
});
