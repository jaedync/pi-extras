/**
 * Tests for /skill:search-swarm: SKILL.md frontmatter/prose checks and
 * validation of references/compete-template.js against lib/swarm's parser,
 * planner, option validator, and sandboxed script runner.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadSkillsFromDir } from "@earendil-works/pi-coding-agent";
import { planAgent, runVote } from "../lib/swarm/calls.ts";
import { parseSwarmConfig } from "../lib/swarm/config.ts";
import { buildPlan } from "../lib/swarm/plan.ts";
import { runScript, type ScriptHost } from "../lib/swarm/sandbox.ts";
import { parseScript } from "../lib/swarm/script.ts";

const ROOT = join(import.meta.dirname, "..");
const SKILL_DIR = join(ROOT, "skills", "search-swarm");
const SKILL_MD = join(SKILL_DIR, "SKILL.md");
const TEMPLATE = join(SKILL_DIR, "references", "compete-template.js");

const CONFIG = parseSwarmConfig({
	models: ["opencode-go/deepseek-v4.1-flash", "anthropic/claude-haiku-4-5", "anthropic/claude-sonnet-4-6"],
	aliases: { flash: "opencode-go/deepseek-v4.1-flash", haiku: "anthropic/claude-haiku-4-5", sonnet: "anthropic/claude-sonnet-4-6" },
	defaultModel: "flash",
});

test("search-swarm SKILL.md loads cleanly, uses no em dashes, and covers the required contract", () => {
	const { skills, diagnostics } = loadSkillsFromDir({ dir: SKILL_DIR, source: "test" });
	assert.deepEqual(diagnostics, []);
	assert.equal(skills.length, 1);
	assert.equal(skills[0]!.name, "search-swarm");
	assert.match(skills[0]!.description, /\/skill:search-swarm/);
	const body = readFileSync(SKILL_MD, "utf8");
	assert.equal(body.includes("\u2014"), false, "no em dashes in SKILL.md");
	for (const required of ["Fork-or-Single", "attempts.tsv", "readOnly: false", "isolation: \"worktree\"", "2 percent", "references/compete-template.js"]) {
		assert.ok(body.includes(required), `SKILL.md must mention ${required}`);
	}
});

test("compete-template.js parses cleanly as a swarm script and builds a valid run plan", () => {
	const source = readFileSync(TEMPLATE, "utf8");
	assert.equal(source.includes("\u2014"), false, "no em dashes in compete-template.js");
	const parsed = parseScript(source);
	assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
	assert.equal(parsed.script.name, "search-swarm");
	assert.equal(parsed.script.web, false);
	assert.deepEqual(parsed.script.read, ["."]);
	assert.deepEqual(parsed.script.phases, ["plan", "implement", "screen"]);
	const plan = buildPlan({
		script: parsed.script,
		config: CONFIG,
		mainModel: "anthropic/claude-sonnet-4-6",
		goWindow: { units: 12, multiplier: 1, source: "default" },
		now: 0,
		windowPct: () => undefined,
		sandbox: { text: "process + namespaces + cgroup", detail: "no network", node: "25.3.0", network: true, gaps: [] },
		args: { goal: "Cut p95 latency by 30%", verifier: "npm test && npm run bench" },
	});
	assert.equal(plan.name, "search-swarm");
	assert.match(plan.files, /some workers write, each in its own git worktree and with no shell/);
	assert.match(plan.web, /^off:/);
	assert.deepEqual(plan.phases, ["plan", "implement", "screen"]);
});

interface RecordedCall { kind: "agent" | "vote"; prompt: string; options: Record<string, unknown>; n?: number }

function makeHost(planOutput?: unknown) {
	const calls: RecordedCall[] = [];
	const phases: string[] = [];
	const host: ScriptHost = {
		agent: async (request) => {
			const checked = planAgent(request.prompt, request.options, CONFIG, "anthropic/claude-sonnet-4-6");
			assert.ok(checked.ok, `invalid agent() call ${JSON.stringify(request.options)}: ${checked.ok ? "" : checked.error}`);
			calls.push({ kind: "agent", prompt: request.prompt, options: request.options });
			const label = String(request.options.label ?? "");
			if (label === "plan") {
				return planOutput ?? {
					candidates: [
						{ name: "arena-pool", mechanism: "Pre-allocated arena buffer for zero-copy packet slicing" },
						{ name: "simd-scan", mechanism: "SIMD 16-byte chunk scanner replacing byte loop" },
					],
				};
			}
			return { mechanism: label, files: ["src/parser.ts"], summary: `Implemented ${label}`, risks: "none" };
		},
		vote: async (request) => {
			calls.push({ kind: "vote", prompt: request.prompt, options: request.options, n: request.n });
			return runVote(request.n, request.prompt, request.options, {
				config: CONFIG,
				mainModel: "anthropic/claude-sonnet-4-6",
				agent: async () => ({ verdict: true, reason: "matches mechanism and contract" }),
				log: () => undefined,
			});
		},
		phase: (title) => { phases.push(title); },
		log: () => undefined,
	};
	return { host, calls, phases };
}

test("compete-template.js plans orthogonal mechanisms, runs isolated worktree writers without shell, and screens with heterogeneous voters", async () => {
	const parsed = parseScript(readFileSync(TEMPLATE, "utf8"));
	assert.ok(parsed.ok);
	const { host, calls, phases } = makeHost();
	const outcome = await runScript(parsed.script.body, {
		wave: 2,
		goal: "Cut parser p95 below 1.2 ms",
		verifier: "npm test && node bench.mjs",
		baseline: "p95 = 2.1 ms",
		models: ["flash", "haiku", "sonnet"],
		forbidden: ["regex rewrite"],
		attempts: "wave\tcandidate\tmodel\tmechanism\tscore\thard_gates\tverdict\twhy\n1\tregex\tflash\tregex rewrite\t2.0ms\tpass\tdiscarded\t<5% gain",
	}, host).done;
	assert.ok(outcome.ok, outcome.ok ? "" : outcome.error);
	assert.deepEqual(phases, ["plan", "implement", "screen"]);

	const planCall = calls.find((call) => call.kind === "agent" && call.options.label === "plan");
	assert.ok(planCall, "planner ran");
	assert.match(planCall.prompt, /regex rewrite/, "planner sees forbidden mechanisms");
	assert.match(planCall.prompt, /attempts\.tsv|2\.0ms/, "planner sees prior attempt ledger");

	const writers = calls.filter((call) => call.kind === "agent" && call.options.readOnly === false);
	assert.equal(writers.length, 2);
	for (const writer of writers) {
		assert.equal(writer.options.isolation, "worktree", "writers must use worktree isolation");
		assert.notEqual(writer.options.shell, true, "writers must not request shell");
		assert.match(writer.prompt, /regex rewrite/, "writer sees forbidden mechanisms");
		assert.match(writer.prompt, /npm test && node bench\.mjs/, "writer sees locked verifier");
	}
	assert.notEqual(writers[0]!.options.model, writers[1]!.options.model, "writers use distinct models");
	assert.match(writers[0]!.prompt, /SIMD 16-byte chunk scanner/, "candidate 1 explicitly excludes candidate 2's mechanism");
	assert.match(writers[1]!.prompt, /Pre-allocated arena buffer/, "candidate 2 explicitly excludes candidate 1's mechanism");

	const votes = calls.filter((call) => call.kind === "vote");
	assert.equal(votes.length, 2);
	for (const v of votes) {
		assert.equal(v.n, 3);
		const voters = v.options.voters as Array<{ angle?: string; model?: string }>;
		assert.equal(voters.length, 3);
		assert.equal(new Set(voters.map((one) => one.angle)).size, 3, "three distinct voter angles");
		assert.equal(new Set(voters.map((one) => one.model)).size, 3, "distinct models across voters");
	}
});

test("compete-template.js supports pre-defined candidates, screen: false, and rejects missing goal or verifier", async () => {
	const parsed = parseScript(readFileSync(TEMPLATE, "utf8"));
	assert.ok(parsed.ok);

	const missingGoal = await runScript(parsed.script.body, { verifier: "npm test" }, makeHost().host).done;
	assert.equal(missingGoal.ok, false);
	assert.match(missingGoal.ok ? "" : missingGoal.error, /args\.goal/);

	const missingVerifier = await runScript(parsed.script.body, { goal: "Speed up build" }, makeHost().host).done;
	assert.equal(missingVerifier.ok, false);
	assert.match(missingVerifier.ok ? "" : missingVerifier.error, /args\.verifier/);

	const { host, calls, phases } = makeHost();
	const outcome = await runScript(parsed.script.body, {
		goal: "Cut build time by 40%",
		verifier: "npm test && npm run bench",
		screen: false,
		models: ["flash", "haiku"],
		candidates: [
			{ name: "cache-ast", mechanism: "Disk cache for parsed ASTs" },
			{ name: "worker-pool", mechanism: "Parallel worker thread pool" },
		],
	}, host).done;
	assert.ok(outcome.ok, outcome.ok ? "" : outcome.error);
	assert.deepEqual(phases, ["implement"]);
	assert.equal(calls.filter((call) => call.kind === "vote").length, 0);
	assert.equal(calls.filter((call) => call.kind === "agent" && call.options.readOnly === false).length, 2);
});

test("compete-template.js skips screening for a failed candidate without aborting surviving candidates", async () => {
	const parsed = parseScript(readFileSync(TEMPLATE, "utf8"));
	assert.ok(parsed.ok);
	let votes = 0;
	const host: ScriptHost = {
		agent: async (request) => {
			const label = String(request.options.label ?? "");
			if (label === "w1-fail-one") throw new Error("worker timed out");
			return { mechanism: label, files: ["src/a.ts"], summary: "ok", risks: "low" };
		},
		vote: async (request) => {
			votes++;
			return runVote(request.n, request.prompt, request.options, {
				config: CONFIG,
				mainModel: "anthropic/claude-sonnet-4-6",
				agent: async () => ({ verdict: true, reason: "looks sound" }),
				log: () => undefined,
			});
		},
		phase: () => undefined,
		log: () => undefined,
	};
	const outcome = await runScript(parsed.script.body, {
		goal: "Optimize indexing",
		verifier: "npm test",
		candidates: [
			{ name: "fail-one", mechanism: "Mechanism A" },
			{ name: "keep-two", mechanism: "Mechanism B" },
		],
	}, host).done;
	assert.ok(outcome.ok, outcome.ok ? "" : outcome.error);
	const result = outcome.value as { candidates: Array<{ name: string; result: unknown; screen: unknown }> };
	assert.equal(result.candidates[0]!.result, null);
	assert.equal(result.candidates[0]!.screen, null);
	assert.ok(result.candidates[1]!.result !== null);
	assert.ok(result.candidates[1]!.screen !== null);
	assert.equal(votes, 1, "only surviving candidate is screened");
});
