import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import assert from "node:assert/strict";
import { buildCard, cardText, expectedAgents, SwarmCard, type CardAnswer, type CardInput } from "../lib/swarm/card.ts";
import { parseSwarmConfig } from "../lib/swarm/config.ts";
import { parseScript } from "../lib/swarm/script.ts";
import { sandboxLevel } from "../lib/swarm/sandbox-level.ts";

const FULL = sandboxLevel({ setpriv: "/usr/bin/setpriv", sh: "/bin/sh", env: "/usr/bin/env", unshare: "/usr/bin/unshare", systemdRun: "/usr/bin/systemd-run", runtimeDir: "/run/user/1000" }, "linux", "26.13.1");

const plain = { fg: (_key: string, text: string) => text, bold: (text: string) => text };
const SOURCE = `export const meta = { name: "audit-subagents", description: "Find unchecked errors", phases: ["Audit", "Synthesize"] }
const out = await pipeline(args.files, (f) => agent("Audit " + f, { label: f }))
phase("Synthesize")
return await agent("Rank: " + JSON.stringify(out), { model: "synth" })`;

function input(extra: Partial<CardInput> = {}): CardInput {
	const parsed = parseScript(SOURCE);
	assert.ok(parsed.ok);
	return { script: parsed.script, config: parseSwarmConfig({}), mainModel: "anthropic/claude-opus-5-5", goWindow: { units: 12, source: "model list", multiplier: 1 },
		now: Date.UTC(2026, 11, 16, 18), windowPct: (provider) => (provider === "anthropic" ? 22 : undefined), sandbox: FULL, ...extra };
}

test("the card shows phases, agents, each model with its cap, and the run caps", () => {
	const text = cardText(buildCard(input({ expected: 20 })));
	assert.match(text, /^Run swarm audit-subagents\?\nFind unchecked errors\n/);
	assert.match(text, /Phases: Audit → Synthesize/);
	assert.match(text, /Agents: about 20 \(the model's estimate; the script shows 2 agent calls inside a fan-out\), cap 64/);
	assert.match(text, /synth \(anthropic\/claude-opus-5-5\): anthropic 5-hour window 22% now; no agent starts after it rises 50 points or reaches 90%/);
	assert.match(text, /flash \(opencode-go\/deepseek-v4\.1-flash\): Go allowance up to about 0\.19 units; cap 6\.00 units \(50% of a 12\.0-unit 5-hour window, from the model list\)/);
	assert.match(text, /Caps: 64 agents, 12 at once, 60 min; each agent at most 12 turns and 10 min/);
	assert.doesNotMatch(text, /Warning/);
	assert.match(text, /Files: read-only/);
});

test("the card says when workers write, and shows no terminal control codes from model text (review round 2, H-C, M-d)", () => {
	const parsed = parseScript('export const meta = { name: "fix", description: "Fix \\u001b[2K\\u001b[1Ahidden\\u0007 it", phases: ["P\\u001b[8m"] }\nreturn agent("Fix a.ts \\u001b]0;title\\u0007", { readOnly: false, isolation: "worktree" })');
	assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
	const card = buildCard(input({ script: parsed.script }));
	assert.match(cardText(card), /Files: some workers write, each in its own git worktree and with no shell; the report lists the worktrees for one merge step/);
	const drawn = [...new SwarmCard(card, plain, () => undefined).render(120)];
	const viewer = new SwarmCard(card, plain, () => undefined, () => 40);
	viewer.handleInput("\x1b[A");
	viewer.handleInput("\r");
	drawn.push(...viewer.render(120));
	// The resets pi-tui adds where it cuts a line are its own; nothing else may reach the terminal.
	for (const line of [...drawn, cardText(card)]) assert.doesNotMatch(line.replaceAll("\x1b[0m", ""), /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/, JSON.stringify(line));
	assert.match(cardText(card), /Fix hidden it/);
});

test("the card warns about peak hours, a closed local window and models off the list", () => {
	const parsed = parseScript('await agent("a", { model: "local" })\nreturn agent("b", { model: "gpt-6-luna" })');
	assert.ok(parsed.ok);
	const text = cardText(buildCard(input({ script: parsed.script, goWindow: { units: 12, source: "default", multiplier: 2 }, now: Date.UTC(2026, 11, 16, 3) })));
	assert.match(text, /Agents: 2, cap 64/);
	assert.match(text, /local \(fw01\/qwen3\.8-flash-next\): free, at most 2 at a time, and 2 on this machine across all runs and sessions, .*closed now: local agents are refused/);
	assert.match(text, /Warning: Model "gpt-6-luna" is not a swarm worker model\. Allowed: .* That call fails\./);
	assert.match(text, /Warning: OpenCode peak hours now: Go counts each token 2 times\./);
	const dropped = cardText(buildCard(input({ config: parseSwarmConfig({ models: ["opencode-go/deepseek-v4.1-flash-fast", "opencode-go/deepseek-v4.1-flash"] }) })));
	assert.match(dropped, /Warning: pi-extras\.json swarm: swarm\.models: opencode-go\/deepseek-v4\.1-flash-fast is never a worker model/);
	const haiku = parseScript('return agent("a", { model: "haiku" })');
	assert.ok(haiku.ok);
	const noReading = cardText(buildCard(input({ script: haiku.script, windowPct: () => undefined, config: parseSwarmConfig({ fallbackCostUsd: 1.5 }) })));
	assert.match(noReading, /haiku \(anthropic\/claude-haiku-5-5\): anthropic 5-hour window: no reading now, so the run may spend up to \$1\.50 list on it \(swarm\.fallbackCostUsd\)/, "M2: a list-dollar cap in place of the window cap");
	assert.doesNotMatch(noReading, /only the agent, time and turn caps limit it/);
	assert.equal(expectedAgents({ script: parsed.script, config: parseSwarmConfig({ maxAgents: 10 }), expected: 500 }), 10);
});

test("the card names the sandbox level and whether workers have the web (M2)", () => {
	const text = cardText(buildCard(input()));
	assert.match(text, /Sandbox: process \+ namespaces \+ cgroup \(Node 26.13 permission model with no network; user, network and process namespaces; cgroup of 512 MB and 64 tasks\)/);
	assert.match(text, /Web: off: workers get no web tools/);
	const web = parseScript('export const meta = { name: "research", web: true }\nreturn agent("Find the docs")');
	assert.ok(web.ok);
	assert.match(cardText(buildCard(input({ script: web.script }))), /Web: on: workers may search and fetch web pages \(meta web: true\); a URL can carry data out/);
	const reduced = cardText(buildCard(input({ sandbox: sandboxLevel({ sh: "/bin/sh" }, "darwin", "24.4.0"), config: parseSwarmConfig({ allowReducedSandbox: true }) })));
	assert.match(reduced, /Sandbox: process \(Node 24.4 permission model\)/);
	assert.match(reduced, /Warning: reduced sandbox \(swarm\.allowReducedSandbox\): no namespaces: .*; Node 24\.4's permission model does not cover the network/);
	assert.doesNotMatch(text, /reduced sandbox/);
});

function keys(card: SwarmCard, ...pressed: string[]): void {
	for (const key of pressed) card.handleInput(key);
}
const UP = "\x1b[A", DOWN = "\x1b[B", ENTER = "\r", ESC = "\x1b";

test("the cursor starts on Cancel: a stray Enter starts nothing", () => {
	const answers: CardAnswer[] = [];
	const card = new SwarmCard(buildCard(input()), plain, (answer) => answers.push(answer));
	assert.match(card.render(80).join("\n"), /→ Cancel/);
	keys(card, ENTER, ENTER, UP, UP, ENTER);
	assert.deepEqual(answers, ["cancel"], "answers once");
});

test("Run needs the cursor moved up twice; View script shows the script and comes back", () => {
	const answers: CardAnswer[] = [];
	const card = new SwarmCard(buildCard(input()), plain, (answer) => answers.push(answer), () => 12);
	keys(card, UP, ENTER);
	const script = card.render(80).join("\n");
	assert.match(script, /Script of audit-subagents/);
	assert.match(script, /1  export const meta/);
	assert.match(script, /lines 1-4 of 4/);
	keys(card, DOWN, DOWN, ESC);
	assert.match(card.render(80).join("\n"), /→ View script/);
	assert.deepEqual(answers, []);
	keys(card, UP, ENTER);
	assert.deepEqual(answers, ["run"]);
});

test("escape cancels, and finish() from an abort closes it once", () => {
	const answers: CardAnswer[] = [];
	const card = new SwarmCard(buildCard(input()), plain, (answer) => answers.push(answer));
	card.finish("cancel");
	keys(card, UP, UP, ENTER, ESC);
	assert.deepEqual(answers, ["cancel"]);
	for (const line of card.render(30)) assert.ok(visibleWidth(line) <= 30, line);
});
