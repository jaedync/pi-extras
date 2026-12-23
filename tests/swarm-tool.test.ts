/**
 * The gate: a run starts at once in any main session, with no approval
 * prompt (owner decision, 2026-12-16), and never from a subagent. Checked
 * over every combination of the conditions, then the tool's other actions.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { markChildSession } from "../lib/child-session.ts";
import { parseSwarmConfig } from "../lib/swarm/config.ts";
import { gateRefusal } from "../lib/swarm/gate.ts";
import { SWARM_DESCRIPTION, swarmTool, type Launch, type SwarmToolDeps, type ToolContextLike } from "../lib/swarm/tool.ts";
import { sandboxLevel, type SandboxLevel } from "../lib/swarm/sandbox-level.ts";

const FULL = sandboxLevel({ sh: "/bin/sh", env: "/usr/bin/env", unshare: "/usr/bin/unshare", systemdRun: "/usr/bin/systemd-run", runtimeDir: "/run/user/1000" }, "linux", "26.13.1");
const OPEN = sandboxLevel({ sh: "/bin/sh" }, "darwin", "24.4.0");

const VALID = 'export const meta = { name: "audit" }\nreturn await pipeline(args.files, (f) => agent("Audit " + f))';
const INVALID = 'const fs = require("fs")';

function deps(served = true, sandbox: SandboxLevel = FULL, config: Record<string, unknown> = {}) {
	const launched: Launch[] = [];
	const d: SwarmToolDeps = {
		served: () => served,
		registry: { get: () => undefined, list: () => [], stop: async () => false },
		config: () => parseSwarmConfig(config),
		sandbox: () => sandbox,
		goWindow: async () => ({ units: 12, source: "default", multiplier: 1 }),
		windowPct: () => undefined,
		now: () => Date.UTC(2026, 11, 16, 18),
		launch: (launch) => { launched.push(launch); return "audit-1a2b"; },
		journal: (id) => ({ ok: false, error: `No swarm run ${id} to resume in this session.` }),
	};
	return { d, launched };
}

/** A tool call's context: the terminal fields are there as Pi gives them, and the gate reads none of them. */
function context(hasUI: boolean, mode: string, child: boolean): ToolContextLike {
	const sessionManager = { getSessionFile: () => "/s/main.jsonl" };
	if (child) markChildSession(sessionManager);
	const ctx: ToolContextLike & { hasUI: boolean; mode: string } = { hasUI, mode, sessionManager, model: { provider: "anthropic", id: "claude-opus-5-5" } };
	return ctx;
}

async function call(d: SwarmToolDeps, params: Record<string, unknown>, ctx: ToolContextLike, signal?: AbortSignal) {
	return swarmTool(d).execute("call-1", params as never, signal, undefined, ctx as never);
}

test("a run starts at once in any main session, with or without a terminal, and never from a subagent", async () => {
	let cases = 0;
	for (const hasUI of [true, false]) for (const mode of ["tui", "rpc", "json", "print"]) for (const child of [false, true])
		for (const served of [true, false]) for (const aborted of [false, true]) for (const valid of [true, false]) {
			cases++;
			const { d, launched } = deps(served);
			const controller = new AbortController();
			if (aborted) controller.abort();
			const params = { script: valid ? VALID : INVALID, args: { files: ["a.ts"] }, agents: 20 };
			const outcome = await call(d, params, context(hasUI, mode, child), controller.signal).then((result) => ({ ok: true as const, result }), (error: unknown) => ({ ok: false as const, error }));
			const shouldStart = !child && served && valid && !aborted;
			const label = JSON.stringify({ hasUI, mode, child, served, aborted, valid });
			assert.equal(launched.length, shouldStart ? 1 : 0, `run started: ${label}`);
			assert.equal(outcome.ok, shouldStart, `refused: ${label}`);
			if (child) assert.match(String(outcome.ok ? "" : outcome.error), /A subagent cannot start a swarm/);
			else if (shouldStart) assert.match(outcome.ok && outcome.result.content[0]?.type === "text" ? outcome.result.content[0].text : "", /^Started swarm audit-1a2b\./);
			else if (served && valid) assert.match(String(outcome.ok ? "" : outcome.error), /aborted before its run started: no run started/);
		}
	assert.equal(cases, 128);
});

test("a started run gets the parsed script, the args, main's model, the expected count and its plan, which the result shows", async () => {
	const { d, launched } = deps();
	const result = await call(d, { script: VALID, args: { files: ["a.ts", "b.ts"] }, agents: 20 }, context(false, "print", false));
	const shown = result.content[0]?.type === "text" ? result.content[0].text : "";
	assert.match(shown, /^Started swarm audit-1a2b\. It runs in the background/);
	assert.match(shown, /\n\nSwarm audit\nArgs: \{"files":\["a\.ts","b\.ts"\]\}\nPhases: none named\nAgents: about 20/);
	assert.deepEqual((result.details as { plan?: unknown }).plan, launched[0]?.plan, "the plan is data in details for the transcript row");
	assert.equal(launched[0]?.script.name, "audit");
	assert.deepEqual(launched[0]?.args, { files: ["a.ts", "b.ts"] });
	assert.equal(launched[0]?.mainModel, "anthropic/claude-opus-5-5");
	assert.equal(launched[0]?.expected, 20);
	assert.equal(launched[0]?.sessionFile, "/s/main.jsonl");
	assert.equal(launched[0]?.plan.name, "audit");
});

test("args that are too big or not JSON are refused", async () => {
	const { d, launched } = deps();
	await assert.rejects(call(d, { script: VALID, args: { big: "x".repeat(4_000_001) } }, context(true, "tui", false)), /args is longer than/);
	const cyclic: Record<string, unknown> = {};
	cyclic.self = cyclic;
	await assert.rejects(call(d, { script: VALID, args: cyclic }, context(true, "tui", false)), /args must be a JSON value/);
	await assert.rejects(call(d, {}, context(true, "tui", false)), /action run needs script/);
	assert.equal(launched.length, 0);
});

test("a host whose sandbox leaves the network open starts no run, unless config allows a reduced sandbox (M2, fail closed)", async () => {
	const closed = deps(true, OPEN);
	await assert.rejects(call(closed.d, { script: VALID }, context(true, "tui", false)), /runs Node 24\.4.*Node 25\.3 or later.*swarm\.allowReducedSandbox/s);
	assert.equal(closed.launched.length, 0);
	const allowed = deps(true, OPEN, { allowReducedSandbox: true });
	await call(allowed.d, { script: VALID }, context(true, "tui", false));
	assert.equal(allowed.launched.length, 1);
	assert.match(allowed.launched[0]?.plan.warnings.join("\n") ?? "", /reduced sandbox/);
});

test("status and stop say when a run is unknown", async () => {
	const { d } = deps();
	const none = await call(d, { action: "status" }, context(false, "print", false));
	assert.match(none.content[0]?.type === "text" ? none.content[0].text : "", /No swarm runs in this session/);
	await assert.rejects(call(d, { action: "status", id: "nope" }, context(true, "tui", false)), /No swarm run nope/);
	await assert.rejects(call(d, { action: "stop" }, context(true, "tui", false)), /action stop needs id/);
	await assert.rejects(call(d, { action: "stop", id: "nope" }, context(true, "tui", false)), /No swarm run nope/);
});

test("the description is fixed text that names the gate, the models and the caps", () => {
	assert.equal(swarmTool(deps().d).description, SWARM_DESCRIPTION);
	assert.match(SWARM_DESCRIPTION, /no length limit of their own/);
	assert.match(SWARM_DESCRIPTION, /details: true gives \{ reply, turns, atTurnLimit \}/);
	assert.doesNotMatch(SWARM_DESCRIPTION, /card|approv(e|al) (it|the run)/i);
	assert.equal(gateRefusal({ sessionManager: {} }), undefined);
	for (const needed of [/The run starts at once, with no approval prompt; its caps and its sandbox hold it/, /A subagent's call is refused/, /flash \(the default, opencode-go\/deepseek-v4\.1-flash\)/, /untrusted data/, /128 agents, 12 at once, 60 minutes/,
		/meta may also set web: true .* and caps: \{ maxAgents, maxConcurrent, maxWallMinutes, goUnits \}, which only lower this run's caps/, /no Go agent starts once the OpenCode Go 5-hour window, counted across all runs and sessions, would pass 90%/]) assert.match(SWARM_DESCRIPTION, needed);
	assert.doesNotMatch(SWARM_DESCRIPTION, /deepseek-v4\.1-flash-fast/);
});

test("a run whose models are all Go starts no run when the Go window guard refuses; a mixed run starts with the guard's line in its plan (M4)", async () => {
	const { d, launched } = deps();
	const refusing = { ...d, goGuard: () => ({ text: "91% used (OpenCode's usage reading of 91%, 1 min old, plus 0.00 swarm units since); no Go agent starts once one would pass 90%", refusal: "the OpenCode Go 5-hour window would pass 90%: 91% used" }) };
	await assert.rejects(call(refusing, { script: VALID }, context(true, "tui", false)), /No swarm started: the OpenCode Go 5-hour window would pass 90%: 91% used/);
	assert.equal(launched.length, 0);
	const mixed = 'export const meta = { name: "mixed" }\nawait agent("a", { model: "haiku" })\nreturn agent("b")';
	const result = await call(refusing, { script: mixed }, context(true, "tui", false));
	assert.equal(launched.length, 1);
	assert.match(result.content[0]?.type === "text" ? result.content[0].text : "", /Go window: 91% used/);
	const room = { ...d, goGuard: () => ({ text: "10% used (no OpenCode reading; swarm runs on this machine used 0.00 units in the last 5 hours); no Go agent starts once one would pass 90%" }) };
	const ok = await call(room, { script: VALID }, context(true, "tui", false));
	assert.match(ok.content[0]?.type === "text" ? ok.content[0].text : "", /Go window: 10% used/);
});

test("a script's meta.caps reaches the run's config (M4)", async () => {
	const { d, launched } = deps();
	await call(d, { script: 'export const meta = { name: "small", caps: { goUnits: 0.005, maxAgents: 6 } }\nreturn agent("a")' }, context(true, "tui", false));
	assert.equal(launched[0]?.config.maxAgents, 6);
	assert.equal(launched[0]?.config.maxGoUnits, 0.005);
});

test("args that come as a string of a JSON object or list reach the script parsed; other strings stay strings (Found-by: test, M4)", async () => {
	for (const [given, expected] of [
		['{"files":["a.ts"]}', { files: ["a.ts"] }], [' [1, 2] ', [1, 2]], ["plain words", "plain words"], ['"quoted"', '"quoted"'], ["{not json", "{not json"], ["42", "42"],
	] as const) {
		const { d, launched } = deps();
		await call(d, { script: VALID, args: given }, context(true, "tui", false));
		assert.deepEqual(launched[0]?.args, expected, JSON.stringify(given));
	}
});
