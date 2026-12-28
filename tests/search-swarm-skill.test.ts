/**
 * Tests for /skill:search-swarm: SKILL.md frontmatter/prose checks and
 * validation of references/seed-template.js and references/compete-template.js
 * against lib/swarm's parser, planner, option validator, and sandboxed runner.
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
const SEED_TEMPLATE = join(SKILL_DIR, "references", "seed-template.js");
const TEMPLATE = join(SKILL_DIR, "references", "compete-template.js");

const CONFIG = parseSwarmConfig({
	models: ["opencode-go/deepseek-v4.1-flash", "anthropic/claude-haiku-4-5", "anthropic/claude-sonnet-4-6"],
	aliases: { flash: "opencode-go/deepseek-v4.1-flash", haiku: "anthropic/claude-haiku-4-5", sonnet: "anthropic/claude-sonnet-4-6" },
	defaultModel: "flash",
});

test("search-swarm SKILL.md loads cleanly, uses no em or en dashes, and covers Stage 0 and Wave 1 contracts", () => {
	const { skills, diagnostics } = loadSkillsFromDir({ dir: SKILL_DIR, source: "test" });
	assert.deepEqual(diagnostics, []);
	assert.equal(skills.length, 1);
	assert.equal(skills[0]!.name, "search-swarm");
	assert.match(skills[0]!.description, /\/skill:search-swarm/);
	assert.match(skills[0]!.description, /rare-context|primary-source/i);
	const body = readFileSync(SKILL_MD, "utf8");
	assert.equal(body.includes("\u2014"), false, "no em dashes in SKILL.md");
	assert.equal(body.includes("\u2013"), false, "no en dashes in SKILL.md");
	for (const required of [
		"Fork-or-Single",
		"attempts.tsv",
		"attempts.md",
		"wave\tcandidate\tmodel\tmechanism\tscore\thard_gates\tverdict\twhy",
		"readOnly: false",
		"isolation: \"worktree\"",
		"2 percent",
		"references/compete-template.js",
		"references/seed-template.js",
		"Stage 0",
		"args.seeds",
		"web: true",
		"web: false",
		"gwern.net/search",
		"blog.clew.se/posts/secret-web",
	]) {
		assert.ok(body.includes(required), `SKILL.md must mention ${required}`);
	}
	assert.match(body, /4\.\s+\*\*Primary-source/i, "Section 3 includes primary-source seeding as 4th diversity axis");
	assert.match(body, /skip Stage 0/i, "SKILL.md documents when to skip Stage 0");
	assert.match(body, /SEO|same web summary/i, "SKILL.md includes trap for identical web summaries or SEO posts");
});

test("seed-template.js parses cleanly, preserves read-only web trust root, and builds a valid plan", () => {
	const source = readFileSync(SEED_TEMPLATE, "utf8");
	assert.equal(source.includes("\u2014"), false, "no em dashes in seed-template.js");
	assert.equal(source.includes("\u2013"), false, "no en dashes in seed-template.js");
	assert.equal(/\breadOnly\s*:\s*false\b/.test(source), false, "seed-template.js must never enable writers");
	assert.equal(/\bisolation\s*:\s*["']worktree["']/.test(source), false, "seed-template.js must never use worktree isolation");
	assert.equal(/\bshell\s*:\s*true\b/.test(source), false, "seed-template.js must never request shell");
	const parsed = parseScript(source);
	assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
	assert.equal(parsed.script.name, "search-swarm-seed");
	assert.equal(parsed.script.web, true);
	assert.equal(parsed.script.webAsked, true);
	assert.deepEqual(parsed.script.read, ["."]);
	assert.deepEqual(parsed.script.phases, ["scout", "screen"]);
	const plan = buildPlan({
		script: parsed.script,
		config: CONFIG,
		mainModel: "anthropic/claude-sonnet-4-6",
		goWindow: { units: 12, multiplier: 1, source: "default" },
		now: 0,
		windowPct: () => undefined,
		sandbox: { text: "process + namespaces + cgroup", detail: "no network", node: "25.3.0", network: true, gaps: [] },
		args: { goal: "Cut KV-cache eviction overhead by 30%" },
	});
	assert.equal(plan.name, "search-swarm-seed");
	assert.match(plan.files, /^read-only:/);
	assert.match(plan.web, /^on:/);
	assert.deepEqual(plan.phases, ["scout", "screen"]);
	assert.deepEqual(plan.warnings, []);
});

test("compete-template.js parses cleanly as a swarm script and builds a valid run plan", () => {
	const source = readFileSync(TEMPLATE, "utf8");
	assert.equal(source.includes("\u2014"), false, "no em dashes in compete-template.js");
	assert.equal(source.includes("\u2013"), false, "no en dashes in compete-template.js");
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

interface SeedPacket {
	lens: string;
	model: string;
	primarySources: Array<{ title: string; locator: string; kind: string; excerpt: string }>;
	mechanismHint: string;
	avoidMidTail: string;
	whyRare: string;
	screen: unknown;
}

interface SeedOutput {
	goal: string;
	seeds: SeedPacket[];
	rejected: Array<{ lens: string; model: string; reason: string; seed: unknown; screen: unknown }>;
}

function makeSeedHost(options?: {
	scoutOutputs?: Record<string, unknown>;
	failLabels?: ReadonlySet<string>;
	voteDecision?: (prompt: string) => { verdict: boolean; reason: string };
}) {
	const calls: RecordedCall[] = [];
	const phases: string[] = [];
	const host: ScriptHost = {
		agent: async (request) => {
			const checked = planAgent(request.prompt, request.options, CONFIG, "anthropic/claude-sonnet-4-6");
			assert.ok(checked.ok, `invalid agent() call ${JSON.stringify(request.options)}: ${checked.ok ? "" : checked.error}`);
			assert.equal(checked.plan.readOnly, true, "seed scouts must stay strictly read-only");
			assert.equal(checked.plan.worktree, false, "seed scouts must never use worktree isolation");
			assert.equal(checked.plan.shell, false, "seed scouts must never request shell");
			calls.push({ kind: "agent", prompt: request.prompt, options: request.options });
			const label = String(request.options.label ?? "");
			if (options?.failLabels?.has(label)) throw new Error(`scout ${label} timed out`);
			if (options?.scoutOutputs && label in options.scoutOutputs) return options.scoutOutputs[label];
			if (label === "seed-1") {
				return {
					lens: "Hardware ISA and vendor errata",
					primarySources: [{
						title: "Intel Optimization Reference Manual Sec 11.4",
						locator: "https://example.org/intel-opt-manual.pdf#page=312",
						kind: "manual",
						excerpt: "256-bit aligned gather avoids split-line stalls on Golden Cove",
					}],
					mechanismHint: "Aligned SIMD 32-byte tiled block scan with prefetch distance 4",
					avoidMidTail: "Generic std::vector push_back loop from blog tutorials",
					whyRare: "Manual errata table documents split-line penalty rarely noted in blog posts",
				};
			}
			if (label === "seed-2") {
				return {
					lens: "Academic PDFs and RFCs",
					primarySources: [{
						title: "Fast Succinct Bitmaps (ACM SIGMOD 2024)",
						locator: "https://arxiv.org/pdf/2401.00001.pdf",
						kind: "paper",
						excerpt: "Rank-select index over 64-byte blocks cuts cache misses by 48%",
					}],
					mechanismHint: "Succinct rank-select bitmap index over cache-line blocks",
					avoidMidTail: "Hash map of integer offsets with chaining",
					whyRare: "Succinct bitmap layout appears in database papers, not general web guides",
				};
			}
			return {
				lens: "Kernel mailing list and commit logs",
				primarySources: [{
					title: "LKML lockless ring epoch reclamation thread",
					locator: "https://lore.kernel.org/lkml/example-msg/",
					kind: "mailing-list",
					excerpt: "Epoch counter batching drops atomic RMW cost by 60%",
				}],
				mechanismHint: "Epoch-batched lockless ring reclamation",
				avoidMidTail: "Mutex-guarded queue with per-item allocation",
				whyRare: "Mailing-list patch discussion is buried outside search engine top results",
			};
		},
		vote: async (request) => {
			calls.push({ kind: "vote", prompt: request.prompt, options: request.options, n: request.n });
			return runVote(request.n, request.prompt, request.options, {
				config: CONFIG,
				mainModel: "anthropic/claude-sonnet-4-6",
				agent: async (prompt, voterOptions) => {
					const checked = planAgent(prompt, voterOptions, CONFIG, "anthropic/claude-sonnet-4-6");
					assert.ok(checked.ok, checked.ok ? "" : checked.error);
					assert.equal(checked.plan.readOnly, true, "seed screen voters must stay read-only");
					assert.equal(checked.plan.shell, false, "seed screen voters must never request shell");
					return options?.voteDecision ? options.voteDecision(prompt) : { verdict: true, reason: "concrete primary source and distinct mechanism" };
				},
				log: () => undefined,
			});
		},
		phase: (title) => { phases.push(title); },
		log: () => undefined,
	};
	return { host, calls, phases };
}

test("seed-template.js rejects missing goal, assigns disjoint lenses and distinct models, and screens seeds", async () => {
	const parsed = parseScript(readFileSync(SEED_TEMPLATE, "utf8"));
	assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);

	const missingGoal = await runScript(parsed.script.body, {}, makeSeedHost().host).done;
	assert.equal(missingGoal.ok, false);
	assert.match(missingGoal.ok ? "" : missingGoal.error, /args\.goal/);

	const { host, calls, phases } = makeSeedHost({
		voteDecision: (prompt) => (
			prompt.includes("Screen Stage 0 seed 3")
				? { verdict: false, reason: "rejected as off-target in test" }
				: { verdict: true, reason: "primary source verified" }
		),
	});
	const outcome = await runScript(parsed.script.body, {
		goal: "Cut index lookup p95 latency by 35%",
		count: 3,
		models: ["flash", "haiku", "sonnet"],
		avoid: ["generic LRU cache", "regex prepass"],
		localPaths: ["docs/perf-notes.md"],
	}, host).done;
	assert.ok(outcome.ok, outcome.ok ? "" : outcome.error);
	assert.deepEqual(phases, ["scout", "screen"]);

	const scouts = calls.filter((call) => call.kind === "agent");
	assert.equal(scouts.length, 3);
	assert.equal(new Set(scouts.map((call) => call.options.model)).size, 3, "three scouts use distinct models");
	for (const scout of scouts) {
		assert.match(scout.prompt, /generic LRU cache/, "scout sees avoid list");
		assert.match(scout.prompt, /docs\/perf-notes\.md/, "scout sees localPaths");
	}
	assert.notEqual(scouts[0]!.prompt, scouts[1]!.prompt, "scouts receive disjoint lenses");
	assert.notEqual(scouts[1]!.prompt, scouts[2]!.prompt, "scouts receive disjoint lenses");

	const votes = calls.filter((call) => call.kind === "vote");
	assert.equal(votes.length, 3);
	for (const v of votes) {
		assert.equal(v.n, 3);
		const voters = v.options.voters as Array<{ angle?: string; model?: string }>;
		assert.equal(voters.length, 3);
		assert.equal(new Set(voters.map((one) => one.angle)).size, 3, "three distinct screening voter angles");
		assert.equal(new Set(voters.map((one) => one.model)).size, 3, "distinct models across screening voters");
	}

	const output = outcome.value as SeedOutput;
	assert.equal(output.goal, "Cut index lookup p95 latency by 35%");
	assert.equal(output.seeds.length, 2, "approved seeds survive");
	assert.equal(output.rejected.length, 1, "vote-rejected seed moves to rejected");
});

test("seed-template.js survives failing scouts, deduplicates identical hints, and supports verify: false", async () => {
	const parsed = parseScript(readFileSync(SEED_TEMPLATE, "utf8"));
	assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);

	const failingRun = makeSeedHost({ failLabels: new Set(["seed-1"]) });
	const res1 = await runScript(parsed.script.body, {
		goal: "Cut parser memory by 40%",
		lenses: ["ISA manuals", "ACM PDFs"],
		models: ["flash", "haiku"],
	}, failingRun.host).done;
	assert.ok(res1.ok, res1.ok ? "" : res1.error);
	const out1 = res1.value as SeedOutput;
	assert.equal(out1.seeds.length, 1, "surviving scout produces a seed");
	assert.equal(out1.rejected.length, 1, "failed scout is recorded in rejected");
	assert.equal(out1.rejected[0]!.seed, null);

	const duplicateRun = makeSeedHost({
		scoutOutputs: {
			"seed-1": {
				lens: "Lens A",
				primarySources: [{ title: "Doc A", locator: "https://example.org/a.pdf", kind: "paper", excerpt: "Quote A" }],
				mechanismHint: "Same Collapsed Mechanism",
				avoidMidTail: "Default loop",
				whyRare: "Rare A",
			},
			"seed-2": {
				lens: "Lens B",
				primarySources: [{ title: "Doc B", locator: "https://example.org/b.pdf", kind: "manual", excerpt: "Quote B" }],
				mechanismHint: "same collapsed mechanism!",
				avoidMidTail: "Default loop",
				whyRare: "Rare B",
			},
		},
	});
	const res2 = await runScript(parsed.script.body, {
		goal: "Cut parser memory by 40%",
		verify: false,
	}, duplicateRun.host).done;
	assert.ok(res2.ok, res2.ok ? "" : res2.error);
	assert.deepEqual(duplicateRun.phases, ["scout"], "verify: false skips screen phase");
	assert.equal(duplicateRun.calls.filter((call) => call.kind === "vote").length, 0);
	const out2 = res2.value as SeedOutput;
	assert.equal(out2.seeds.length, 1, "duplicate mechanismHint is deduplicated");
	assert.equal(out2.rejected.length, 1, "duplicate seed is recorded in rejected");
});

test("Stage 0 to Wave 1 handoff passes all seeds to planner and isolates each seed to its own writer and screen", async () => {
	const seedParsed = parseScript(readFileSync(SEED_TEMPLATE, "utf8"));
	const competeParsed = parseScript(readFileSync(TEMPLATE, "utf8"));
	assert.ok(seedParsed.ok, seedParsed.ok ? "" : seedParsed.error);
	assert.ok(competeParsed.ok, competeParsed.ok ? "" : competeParsed.error);

	const stage0 = makeSeedHost();
	const seedOutcome = await runScript(seedParsed.script.body, {
		goal: "Cut parser p95 below 1.0 ms",
		count: 2,
		models: ["flash", "haiku"],
	}, stage0.host).done;
	assert.ok(seedOutcome.ok, seedOutcome.ok ? "" : seedOutcome.error);
	const seedOutput = seedOutcome.value as SeedOutput;
	assert.equal(seedOutput.seeds.length, 2);

	const wave1 = makeHost({
		candidates: [
			{ name: "aligned-simd", mechanism: "Aligned SIMD 32-byte tiled block scan" },
			{ name: "succinct-bitmap", mechanism: "Succinct rank-select bitmap index" },
		],
	});
	const competeOutcome = await runScript(competeParsed.script.body, {
		wave: 1,
		goal: "Cut parser p95 below 1.0 ms",
		verifier: "npm test && node bench.mjs",
		models: ["flash", "haiku", "sonnet"],
		seeds: seedOutput.seeds,
	}, wave1.host).done;
	assert.ok(competeOutcome.ok, competeOutcome.ok ? "" : competeOutcome.error);
	assert.deepEqual(wave1.phases, ["plan", "implement", "screen"]);

	const planCall = wave1.calls.find((call) => call.kind === "agent" && call.options.label === "plan");
	assert.ok(planCall, "planner ran");
	assert.match(planCall.prompt, /Intel Optimization Reference Manual/, "planner sees Seed 1");
	assert.match(planCall.prompt, /Fast Succinct Bitmaps/, "planner sees Seed 2");
	assert.match(planCall.prompt, /not blend|distinct seed/i, "planner is instructed not to blend seeds");

	const writers = wave1.calls.filter((call) => call.kind === "agent" && call.options.readOnly === false);
	assert.equal(writers.length, 2);
	assert.match(writers[0]!.prompt, /Intel Optimization Reference Manual/, "writer 1 receives Seed 1");
	assert.doesNotMatch(writers[0]!.prompt, /Fast Succinct Bitmaps/, "writer 1 does NOT receive Seed 2");
	assert.match(writers[0]!.prompt, /Succinct rank-select bitmap index/, "writer 1 still excludes candidate 2 mechanism");

	assert.match(writers[1]!.prompt, /Fast Succinct Bitmaps/, "writer 2 receives Seed 2");
	assert.doesNotMatch(writers[1]!.prompt, /Intel Optimization Reference Manual/, "writer 2 does NOT receive Seed 1");
	assert.match(writers[1]!.prompt, /Aligned SIMD 32-byte tiled block scan/, "writer 2 still excludes candidate 1 mechanism");

	const votes = wave1.calls.filter((call) => call.kind === "vote");
	assert.equal(votes.length, 2);
	assert.match(votes[0]!.prompt, /Intel Optimization Reference Manual/, "screen 1 checks Seed 1 adherence");
	assert.doesNotMatch(votes[0]!.prompt, /Fast Succinct Bitmaps/, "screen 1 does not mix Seed 2");
	assert.match(votes[1]!.prompt, /Fast Succinct Bitmaps/, "screen 2 checks Seed 2 adherence");
	assert.doesNotMatch(votes[1]!.prompt, /Intel Optimization Reference Manual/, "screen 2 does not mix Seed 1");

	const value = competeOutcome.value as {
		wave: number;
		goal: string;
		verifier: string;
		candidates: Array<{
			name: string;
			label: string;
			model: string;
			mechanism: string;
			exclusions: string[];
			seed: string | null;
			result: unknown;
			screen: unknown;
		}>;
	};
	assert.equal(value.wave, 1);
	assert.equal(value.candidates.length, 2);
	assert.ok(typeof value.candidates[0]!.seed === "string" && value.candidates[0]!.seed.length > 0);
	assert.ok(typeof value.candidates[1]!.seed === "string" && value.candidates[1]!.seed.length > 0);
});

test("compete-template.js handles string seeds, fewer seeds than candidates, per-candidate overrides, and invalid entries safely", async () => {
	const parsed = parseScript(readFileSync(TEMPLATE, "utf8"));
	assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);

	const { host, calls } = makeHost();
	const outcome = await runScript(parsed.script.body, {
		goal: "Reduce allocation churn",
		verifier: "npm test",
		screen: false,
		seeds: ["", "   ", null, 42, {}, "RFC 9000 Sec 13.2: batch ACK frames by packet threshold"],
		candidates: [
			{ name: "cand-a", mechanism: "Batch ACK threshold" },
			{ name: "cand-b", mechanism: "Static slab allocator", seed: "Hardware manual Sec 4: 64-byte aligned slabs" },
			{ name: "cand-c", mechanism: "Ring buffer reuse" },
		],
	}, host).done;
	assert.ok(outcome.ok, outcome.ok ? "" : outcome.error);

	const writers = calls.filter((call) => call.kind === "agent" && call.options.readOnly === false);
	assert.equal(writers.length, 3);
	assert.match(writers[0]!.prompt, /RFC 9000 Sec 13\.2/, "candidate 1 uses first valid string seed");
	assert.doesNotMatch(writers[0]!.prompt, /64-byte aligned slabs/, "candidate 1 does not see candidate 2 override seed");
	assert.match(writers[1]!.prompt, /64-byte aligned slabs/, "candidate 2 uses per-candidate seed override");
	assert.doesNotMatch(writers[1]!.prompt, /RFC 9000 Sec 13\.2/, "candidate 2 does not see candidate 1 seed");
	assert.doesNotMatch(writers[2]!.prompt, /RFC 9000 Sec 13\.2|64-byte aligned slabs/, "candidate 3 runs cleanly with no seed");

	const value = outcome.value as { candidates: Array<{ name: string; seed: string | null }> };
	assert.match(value.candidates[0]!.seed ?? "", /RFC 9000 Sec 13\.2/);
	assert.match(value.candidates[1]!.seed ?? "", /64-byte aligned slabs/);
	assert.equal(value.candidates[2]!.seed, null);

	// Backward compatibility: callers without args.seeds still receive seed: null and unchanged behavior.
	const compat = makeHost();
	const compatOutcome = await runScript(parsed.script.body, {
		goal: "Reduce allocation churn",
		verifier: "npm test",
		screen: false,
		candidates: [
			{ name: "plain-a", mechanism: "Mechanism A" },
			{ name: "plain-b", mechanism: "Mechanism B" },
		],
	}, compat.host).done;
	assert.ok(compatOutcome.ok, compatOutcome.ok ? "" : compatOutcome.error);
	const compatValue = compatOutcome.value as { candidates: Array<{ seed: string | null }> };
	assert.equal(compatValue.candidates[0]!.seed, null);
	assert.equal(compatValue.candidates[1]!.seed, null);
});
