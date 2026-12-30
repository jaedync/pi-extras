/**
 * A run's plan: what the approval card showed, kept as plain data on the run
 * since the owner removed the card (2026-12-16).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPlan, MAX_ARGS_SHOWN, planText, expectedAgents, type PlanInput } from "../lib/swarm/plan.ts";
import { lowerCaps, parseSwarmConfig } from "../lib/swarm/config.ts";
import { goWindow } from "../lib/swarm/allowance.ts";
import { parseScript } from "../lib/swarm/script.ts";
import { sandboxLevel } from "../lib/swarm/sandbox-level.ts";

const FULL = sandboxLevel({ setpriv: "/usr/bin/setpriv", sh: "/bin/sh", env: "/usr/bin/env", unshare: "/usr/bin/unshare", systemdRun: "/usr/bin/systemd-run", runtimeDir: "/run/user/1000" }, "linux", "26.13.1");

const SOURCE = `export const meta = { name: "audit-subagents", description: "Find unchecked errors", phases: ["Audit", "Synthesize"] }
const out = await pipeline(args.files, (f) => agent("Audit " + f, { label: f }))
phase("Synthesize")
return await agent("Rank: " + JSON.stringify(out), { model: "synth" })`;

function input(extra: Partial<PlanInput> = {}): PlanInput {
	const parsed = parseScript(SOURCE);
	assert.ok(parsed.ok);
	return { script: parsed.script, config: parseSwarmConfig({}), mainModel: "anthropic/claude-opus-5-5", goWindow: { units: 12, source: "model list", multiplier: 1 },
		now: Date.UTC(2026, 11, 16, 18), windowPct: (provider) => (provider === "anthropic" ? 22 : undefined), sandbox: FULL, ...extra };
}

test("the plan shows phases, agents, how full each model's window is, and what limits the run", () => {
	const text = planText(buildPlan(input({ expected: 20 })));
	assert.match(text, /^Swarm audit-subagents: Find unchecked errors\n/);
	assert.doesNotMatch(text, /Args:/, "a run with no args shows no args line");
	assert.match(text, /Phases: Audit → Synthesize/);
	assert.match(text, /Agents: about 20 \(the model's estimate; the script shows 2 agent calls inside a fan-out\)\n/);
	assert.match(text, /synth \(anthropic\/claude-opus-5-5\): 5-hour window 22% used\n/);
	assert.match(text, /flash \(opencode-go\/deepseek-v4\.1-flash\)\n/, "nothing is known of its window");
	assert.match(text, /Caps: 16 at once; no limit on agents, turns, time or spend\n/);
	assert.doesNotMatch(text, /Warning/);
	assert.match(text, /Files: read-only/);
});

test("the plan names the limits that the owner set", () => {
	const text = planText(buildPlan(input({ expected: 20, config: parseSwarmConfig({ maxAgents: 10, maxConcurrent: 4, maxWallMinutes: 90, maxTurns: 40, workerMaxMinutes: 30 }) })));
	assert.match(text, /\), cap 10\n/);
	assert.match(text, /Caps: 4 at once; 10 agents; 90 min; each agent at most 40 turns and 30 min\n/);
	assert.match(planText(buildPlan(input({ config: parseSwarmConfig({ maxTurns: 40 }) }))), /Caps: 16 at once; each agent at most 40 turns\n/);
});

test("the plan says when workers write, and holds no terminal control codes from model text (review round 2, H-C, M-d)", () => {
	const parsed = parseScript('export const meta = { name: "fix", description: "Fix \\u001b[2K\\u001b[1Ahidden\\u0007 it", phases: ["P\\u001b[8m"] }\nreturn agent("Fix a.ts \\u001b]0;title\\u0007", { readOnly: false, isolation: "worktree" })');
	assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
	const plan = buildPlan(input({ script: parsed.script, args: { note: "a\u001b]0;x\u0007b" } }));
	assert.match(planText(plan), /Files: some workers write, each only in its own git worktree, and a shell or a check there has no network; the report lists the worktrees for one merge step/);
	for (const line of planText(plan).split("\n")) assert.doesNotMatch(line, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/, JSON.stringify(line));
	assert.match(planText(plan), /Fix hidden it/);
});

test("the plan warns about peak hours, a closed local window and models off the list", () => {
	const parsed = parseScript('await agent("a", { model: "local" })\nreturn agent("b", { model: "gpt-6-luna" })');
	assert.ok(parsed.ok);
	const local = parseSwarmConfig({ models: ["opencode-go/deepseek-v4.1-flash", "local/my-model"], aliases: { local: "local/my-model" }, localModels: { "local/my-model": { maxConcurrent: 2, hours: "09:00-17:00", timeZone: "America/Chicago" } } });
	const text = planText(buildPlan(input({ script: parsed.script, config: local, goWindow: { units: 12, source: "default", multiplier: 2 }, now: Date.UTC(2026, 11, 16, 3) })));
	assert.match(text, /Agents: 2\n/);
	assert.match(text, /local \(local\/my-model\): free, at most 2 at a time on this machine across all runs and sessions, 09:00 to 17:00 America\/Chicago \(closed now: local agents are refused\)/);
	const open = planText(buildPlan(input({ script: parsed.script, config: local, now: Date.UTC(2026, 11, 16, 18) })));
	assert.match(open, /local \(local\/my-model\): .*\(open now\)/);
	const synth = parseScript('return agent("s", { model: "synth" })');
	assert.ok(synth.ok);
	const broken = planText(buildPlan(input({ script: synth.script, mainModel: "local/m", config: parseSwarmConfig({ localModels: { "local/m": { hours: "09:00-17:00" } } }) })));
	assert.match(broken, /synth \(local\/m\): refused: its swarm\.localModels entry has hours but no timeZone/);
	assert.match(text, /Warning: Model "gpt-6-luna" is not a swarm worker model\. Allowed: .* That call fails\./);
	assert.match(text, /Warning: OpenCode peak hours now: Go counts each token 2 times\./);
	const dropped = planText(buildPlan(input({ config: parseSwarmConfig({ models: ["opencode-go/deepseek-v4.1-flash-fast", "opencode-go/deepseek-v4.1-flash"] }) })));
	assert.match(dropped, /Warning: pi-extras\.json swarm: swarm\.models: opencode-go\/deepseek-v4\.1-flash-fast is never a worker model/);
	assert.equal(expectedAgents({ script: parsed.script, config: parseSwarmConfig({ maxAgents: 10 }), expected: 500 }), 10);
	assert.equal(expectedAgents({ script: parsed.script, config: parseSwarmConfig({}), expected: 500 }), 500);
});

test("the plan names the sandbox level and whether workers have the web (M2)", () => {
	const text = planText(buildPlan(input()));
	assert.match(text, /Sandbox: the script runs in process \+ namespaces \+ cgroup \(Node 26.13 permission model with no network; user, network and process namespaces; cgroup of 512 MB and 64 tasks\)/);
	assert.match(text, /Files: read-only: workers can read what you can, without your logins, keys and other sessions/);
	assert.match(text, /Web: on: workers may search and fetch web pages; a URL can carry data out \(meta web: false turns it off\)/);
	const local = parseScript('export const meta = { name: "audit", web: false }\nreturn agent("Read a.ts")');
	assert.ok(local.ok);
	assert.match(planText(buildPlan(input({ script: local.script }))), /Web: off: workers get no web tools \(meta web: false\)/);
	const reduced = planText(buildPlan(input({ sandbox: sandboxLevel({ sh: "/bin/sh" }, "darwin", "24.4.0"), config: parseSwarmConfig({ allowReducedSandbox: true }) })));
	assert.match(reduced, /Sandbox: the script runs in process \(Node 24.4 permission model\)/);
	assert.match(reduced, /Warning: reduced sandbox \(swarm\.allowReducedSandbox\): no namespaces: .*; Node 24\.4's permission model does not cover the network/);
	assert.doesNotMatch(text, /reduced sandbox/);
});

test("the plan shows the args the script reads, cut, so a resumed or saved run's input is visible (review M3 round 1, M1)", () => {
	const text = planText(buildPlan(input({ args: { files: ["a.ts", "b.ts"] } })));
	assert.match(text, /\nArgs: \{"files":\["a\.ts","b\.ts"\]\}\n/);
	const long = buildPlan(input({ args: { blob: "x".repeat(2000) } }));
	assert.equal(long.args?.length, MAX_ARGS_SHOWN + " (2011 characters)".length + 1);
	assert.match(long.args ?? "", /… \(2011 characters\)$/);
});

test("the plan warns about peak hours with their schedule: now, or when they start within the hour (M4)", () => {
	const rules = goWindow(parseSwarmConfig({}), "opencode-go/deepseek-v4.1-flash", { plan: "go", caps: {}, now: Date.UTC(2026, 11, 17, 7) });
	const now = planText(buildPlan(input({ goWindow: rules, now: Date.UTC(2026, 11, 17, 7) })));
	assert.match(now, /Warning: OpenCode peak hours now \(weekdays 01:00 to 04:00 and 06:00 to 10:00 UTC\): Go counts each token 2 times until 10:00 UTC\./);
	const soon = planText(buildPlan(input({ goWindow: { ...rules, multiplier: 1 }, now: Date.UTC(2026, 11, 17, 5, 30) })));
	assert.match(soon, /Warning: OpenCode peak hours start at 06:00 UTC, in 30 min \(weekdays/);
	const later = planText(buildPlan(input({ goWindow: { ...rules, multiplier: 1 }, now: Date.UTC(2026, 11, 17, 11) })));
	assert.doesNotMatch(later, /peak/);
	// A run with no Go model gets no Go warning.
	const haiku = parseScript('export const meta = { name: "h" }\nreturn agent("a", { model: "haiku" })');
	assert.ok(haiku.ok);
	assert.doesNotMatch(planText(buildPlan(input({ script: haiku.script, config: parseSwarmConfig({ defaultModel: "haiku" }), goWindow: rules, now: Date.UTC(2026, 11, 17, 7) }))), /peak/);
});

test("a script's meta.caps limits its run, and the plan names each limit that it set (M4)", () => {
	const plan = (caps: string, config = {}) => {
		const parsed = parseScript(`export const meta = { name: "small", caps: ${caps} }\nreturn agent("a")`);
		assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
		return planText(buildPlan(input({ script: parsed.script, config: lowerCaps(parseSwarmConfig(config), parsed.script.caps) })));
	};
	assert.match(plan("{ goUnits: 0.005, maxAgents: 6, maxConcurrent: 3, maxWallMinutes: 10 }"), /Caps: 3 at once; 6 agents; 10 min; 0\.0050 Go units; set by the script's meta\.caps: maxAgents, maxConcurrent, maxWallMinutes, goUnits\n/);
	assert.match(plan("{ maxAgents: 200, maxConcurrent: 2 }", { maxAgents: 100 }), /Caps: 2 at once; 100 agents; set by the script's meta\.caps: maxConcurrent\n/, "only those that it lowered");
	assert.match(plan("{}"), /Caps: 16 at once; no limit on agents, turns, time or spend\n/);
});
