/**
 * The gate: a run starts only when a person approved its card in an
 * interactive main session. Checked over every combination of the
 * conditions, then the tool's other actions.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { markChildSession } from "../lib/child-session.ts";
import type { Card, CardAnswer } from "../lib/swarm/card.ts";
import { parseSwarmConfig } from "../lib/swarm/config.ts";
import { approveCard, gateRefusal } from "../lib/swarm/gate.ts";
import { SWARM_DESCRIPTION, swarmTool, type Launch, type SwarmToolDeps, type ToolContextLike } from "../lib/swarm/tool.ts";
import { sandboxLevel, type SandboxLevel } from "../lib/swarm/sandbox-level.ts";

const FULL = sandboxLevel({ sh: "/bin/sh", env: "/usr/bin/env", unshare: "/usr/bin/unshare", systemdRun: "/usr/bin/systemd-run", runtimeDir: "/run/user/1000" }, "linux", "26.13.1");
const OPEN = sandboxLevel({ sh: "/bin/sh" }, "darwin", "24.4.0");

const VALID = 'export const meta = { name: "audit" }\nreturn await pipeline(args.files, (f) => agent("Audit " + f))';
const INVALID = 'const fs = require("fs")';

function deps(answer: CardAnswer, served = true, sandbox: SandboxLevel = FULL, config: Record<string, unknown> = {}) {
	const launched: Launch[] = [];
	const cards: Card[] = [];
	const d: SwarmToolDeps = {
		served: () => served,
		registry: { get: () => undefined, list: () => [], stop: async () => false },
		config: () => parseSwarmConfig(config),
		sandbox: () => sandbox,
		goWindow: async () => ({ units: 12, source: "default", multiplier: 1 }),
		windowPct: () => undefined,
		now: () => Date.UTC(2026, 11, 16, 18),
		approve: async (_ctx, card) => { cards.push(card); return answer; },
		launch: (launch) => { launched.push(launch); return "audit-1a2b"; },
		journal: (id) => ({ ok: false, error: `No swarm run ${id} to resume in this session.` }),
	};
	return { d, launched, cards };
}

function context(hasUI: boolean, mode: string, child: boolean): ToolContextLike {
	const sessionManager = { getSessionFile: () => "/s/main.jsonl" };
	if (child) markChildSession(sessionManager);
	return { hasUI, mode, sessionManager, model: { provider: "anthropic", id: "claude-opus-5-5" } };
}

async function call(d: SwarmToolDeps, params: Record<string, unknown>, ctx: ToolContextLike, signal?: AbortSignal) {
	return swarmTool(d).execute("call-1", params as never, signal, undefined, ctx as never);
}

test("a run starts if and only if a person approved the card in an interactive main session", async () => {
	let cases = 0;
	for (const hasUI of [true, false]) for (const mode of ["tui", "rpc", "json", "print"]) for (const child of [false, true])
		for (const served of [true, false]) for (const answer of ["run", "cancel"] as const) for (const aborted of [false, true]) for (const valid of [true, false]) {
			cases++;
			const { d, launched, cards } = deps(answer, served);
			const controller = new AbortController();
			if (aborted) controller.abort();
			const params = { script: valid ? VALID : INVALID, args: { files: ["a.ts"] }, agents: 20 };
			const outcome = await call(d, params, context(hasUI, mode, child), controller.signal).then((result) => ({ ok: true as const, result }), (error: unknown) => ({ ok: false as const, error }));
			const gateOpen = hasUI && mode === "tui" && !child;
			const shouldAsk = gateOpen && served && valid && !aborted;
			const shouldStart = shouldAsk && answer === "run";
			const label = JSON.stringify({ hasUI, mode, child, served, answer, aborted, valid });
			assert.equal(cards.length, shouldAsk ? 1 : 0, `card shown: ${label}`);
			assert.equal(launched.length, shouldStart ? 1 : 0, `run started: ${label}`);
			assert.equal(outcome.ok, gateOpen && served && valid, `refused: ${label}`);
			if (!gateOpen) assert.match(String(outcome.ok ? "" : outcome.error), child ? /A subagent cannot start a swarm/ : /approves its card in Pi's terminal UI/);
		}
	assert.equal(cases, 256);
});

test("an approved run gets the parsed script, the args, main's model and the expected count", async () => {
	const { d, launched, cards } = deps("run");
	const result = await call(d, { script: VALID, args: { files: ["a.ts", "b.ts"] }, agents: 20 }, context(true, "tui", false));
	assert.match(result.content[0]?.type === "text" ? result.content[0].text : "", /The user approved swarm audit-1a2b\. It runs in the background/);
	assert.equal(launched[0]?.script.name, "audit");
	assert.deepEqual(launched[0]?.args, { files: ["a.ts", "b.ts"] });
	assert.equal(launched[0]?.mainModel, "anthropic/claude-opus-5-5");
	assert.equal(launched[0]?.expected, 20);
	assert.equal(launched[0]?.sessionFile, "/s/main.jsonl");
	assert.equal(cards[0]?.title, "Run swarm audit?");
});

test("a cancelled card returns a plain answer, and args that are too big or not JSON are refused", async () => {
	const { d } = deps("cancel");
	const result = await call(d, { script: VALID }, context(true, "tui", false));
	assert.match(result.content[0]?.type === "text" ? result.content[0].text : "", /The user cancelled the swarm/);
	await assert.rejects(call(d, { script: VALID, args: { big: "x".repeat(200_001) } }, context(true, "tui", false)), /args is longer than/);
	const cyclic: Record<string, unknown> = {};
	cyclic.self = cyclic;
	await assert.rejects(call(d, { script: VALID, args: cyclic }, context(true, "tui", false)), /args must be a JSON value/);
	await assert.rejects(call(d, {}, context(true, "tui", false)), /action run needs script/);
});

test("a host whose sandbox leaves the network open gets no card, unless config allows a reduced sandbox (M2, fail closed)", async () => {
	const closed = deps("run", true, OPEN);
	await assert.rejects(call(closed.d, { script: VALID }, context(true, "tui", false)), /runs Node 24\.4.*Node 25\.3 or later.*swarm\.allowReducedSandbox/s);
	assert.equal(closed.cards.length, 0);
	assert.equal(closed.launched.length, 0);
	const allowed = deps("run", true, OPEN, { allowReducedSandbox: true });
	await call(allowed.d, { script: VALID }, context(true, "tui", false));
	assert.equal(allowed.launched.length, 1);
	assert.match(allowed.cards[0]?.warnings.join("\n") ?? "", /reduced sandbox/);
});

test("status and stop need no card, and say when a run is unknown", async () => {
	const { d } = deps("cancel");
	const none = await call(d, { action: "status" }, context(false, "print", false));
	assert.match(none.content[0]?.type === "text" ? none.content[0].text : "", /No swarm runs in this session/);
	await assert.rejects(call(d, { action: "status", id: "nope" }, context(true, "tui", false)), /No swarm run nope/);
	await assert.rejects(call(d, { action: "stop" }, context(true, "tui", false)), /action stop needs id/);
	await assert.rejects(call(d, { action: "stop", id: "nope" }, context(true, "tui", false)), /No swarm run nope/);
});

test("the description is fixed text that names the gate, the models and the caps", () => {
	assert.equal(swarmTool(deps("run").d).description, SWARM_DESCRIPTION);
	for (const needed of [/A person must approve the run on a card/, /flash \(the default, opencode-go\/deepseek-v4\.1-flash\)/, /untrusted data/, /64 agents, 12 at once, 60 minutes/]) assert.match(SWARM_DESCRIPTION, needed);
	assert.doesNotMatch(SWARM_DESCRIPTION, /deepseek-v4\.1-flash-fast/);
});

test("approveCard: no custom UI or an abort is a cancel; only Run is a run", async () => {
	const card = { title: "Run swarm a?", phases: [], agents: "1", models: [], caps: "", files: "read-only", web: "off", sandbox: "process", warnings: [], script: "return 1" };
	assert.equal(await approveCard({ hasUI: true, mode: "tui" }, card), "cancel");
	const controller = new AbortController();
	controller.abort();
	assert.equal(await approveCard({ hasUI: true, mode: "tui", ui: { custom: async () => "run" as never } }, card, controller.signal), "cancel");
	const answering = (answer: unknown) => ({ hasUI: true, mode: "tui", ui: { custom: async () => answer as never } });
	assert.equal(await approveCard(answering("run"), card), "run");
	assert.equal(await approveCard(answering(undefined), card), "cancel");
	assert.equal(await approveCard(answering("yes"), card), "cancel");
	assert.equal(gateRefusal({ hasUI: true, mode: "tui" }), undefined);
});
