import assert from "node:assert/strict";
import test from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { swarmSpec } from "../lib/tool-display/swarm.ts";
import { agentItem, swarmLead, swarmLines, type SwarmRunView } from "../lib/tool-display/swarm-view.ts";
import { toolRenderers } from "../lib/tool-display/tool.ts";
import { PLAN, SWARM_RUNS, T0 } from "../scripts/tool-display-lab/swarm-fixtures.ts";
import { harness, row, text, theme } from "./support/tool-rows.ts";

const fixture = (name: string) => {
	const found = SWARM_RUNS.find((entry) => entry.name === name);
	assert.ok(found, name);
	return found;
};
const lines = (run: SwarmRunView, now: number, width = 120, expanded = false) =>
	swarmLines(theme, run, { width, indent: 4, now, motion: "full", expanded }).map((line) => stripTerminalSequences(line).trimEnd());

/** The swarm tool's row through Tool Display's real renderers, at `now` ms after the run started. */
function swarmRow(run: SwarmRunView, nowMs: number, expanded = false) {
	const h = harness();
	h.advance(T0 - h.now());
	const script = row(toolRenderers(h.kit, swarmSpec({ name: "swarm" }, { runOf: (id) => (id === run.id ? run : undefined), rateOf: () => 4_870 })), { script: "…" }, "swarm-call");
	script.update({ executionStarted: true });
	h.advance(40);
	const done = { executionStarted: true, isPartial: false, expanded, result: text("Started.", { id: run.id, plan: run.plan }) };
	script.update(done);
	h.advance(nowMs - 40);
	script.update(done);
	return { ...h, script };
}

test("the plan shows from the start: size, files, web, every model with its allowance, and every warning", () => {
	const { run, now } = fixture("swarm-starting");
	const shown = lines(run, now).join("\n");
	assert.match(shown, /plan +about 52 agents, at most 60 · read-only · web off/);
	for (const model of PLAN.models) assert.ok(shown.includes(model), model);
	assert.match(shown, /⚠ Go peak hours/);
	assert.match(shown, /phases +◆ Scout 0\/8 +○ Verify +○ Synthesize/);
	assert.doesNotMatch(shown, /sandbox|caps|window/, "the rest waits for the expand key");
	const expanded = lines(run, now, 120, true).join("\n");
	assert.match(expanded, /caps +60 agents/);
	assert.match(expanded, /sandbox +process \+ namespaces/);
	assert.match(expanded, /window +Go window 41% full/);
});

test("the band names the run and carries progress, live agents, rate and allowance; it runs and times with the run, not the call", () => {
	const { run, now } = fixture("swarm-verify");
	const h = swarmRow(run, now - T0);
	const band = h.script.lines(120)[0]!;
	assert.match(band, /^\S swarm audit-routes +30\/52 +12 live +4\.9k tok\/s +1\.80\/3\.00 units +2m14s$/, band);
	assert.ok(h.running(), "the row asks for frames while the run lives, though its call has returned");
	const script = h.script;
	assert.match(swarmLead(run).map((seg) => seg.text).join(""), /^30\/52  12 live  1\.80\/3\.00 units$/, "no rate known, no rate shown");
	const narrow = script.lines(80)[0]!;
	assert.match(narrow, /swarm audit-routes/, "the name stays whole at 80 columns");
});

test("a failed agent keeps its line and why; agents a cap kept from starting are counted, not listed, until expanded", () => {
	const { run, now } = fixture("swarm-capped");
	const shown = lines(run, now);
	const failed = shown.findIndex((line) => /scout files\/upload +failed/.test(line));
	assert.ok(failed > 0, shown.join("\n"));
	assert.match(shown[failed + 1]!, /╰ the worker ended without a reply/);
	assert.match(shown.join("\n"), /✓ Verify 9\/12 3 not run 4 verified 1 refuted/);
	assert.ok(!shown.some((line) => /not run +$/.test(line) || /finding +not run/.test(line)), "no line for each agent that never ran");
	assert.match(shown.join("\n"), /⋯ 35 more agents/);
	assert.match(shown.join("\n"), /ended +the Go allowance cap of 3\.0 units was reached; no new agent started after 1m36s/);
	assert.equal(lines(run, now, 120, true).filter((line) => /finding +not run/.test(line)).length, 3, "expanded, each one with its word");
});

test("a failed run fails the band and keeps its figures, and says why under the agents", () => {
	const { run, now } = fixture("swarm-failed");
	const h = swarmRow(run, now - T0);
	const drawn = h.script.lines(80);
	assert.equal(h.running(), false, "an ended run asks for no frames");
	assert.match(drawn[0]!, /swarm audit-routes +9\/52 +0\.20\/3\.00 units +failed +12\.3s$/, drawn[0]);
	assert.match(drawn.at(-1)!, /failed +script error: TypeError: findings\.map is not a function/);
});

test("a resumed run says what it reuses, and a reused agent says so", () => {
	const { run, now } = fixture("swarm-resumed");
	assert.match(lines(run, now).join("\n"), /resume +from run s3 \(done at a cap\): 31 done results reused, 9 run again/);
	const reused = run.agents.find((agent) => agent.replay === "reused")!;
	assert.equal(agentItem(reused, run.startedAt).tag?.text, "reused");
	const restarted = run.agents.find((agent) => agent.restarts)!;
	assert.equal(agentItem(restarted, run.startedAt).tag?.text, "restarted ×1");
});

test("every swarm line fits its width, collapsed and expanded, from 30 to 200 columns", () => {
	for (const { name, run, now } of SWARM_RUNS) {
		for (let width = 30; width <= 200; width += 17) {
			for (const expanded of [false, true]) {
				const drawn = swarmRow(run, now - T0, expanded).script.raw(width);
				assert.ok(drawn.every((line) => visibleWidth(line) <= width), `${name} at ${width}${expanded ? " expanded" : ""}`);
			}
		}
	}
});

test("a swarm tool result without a known run keeps the tool's own text", () => {
	const h = harness();
	const script = row(toolRenderers(h.kit, swarmSpec({ name: "swarm" }, { runOf: () => undefined })), { script: "…" }, "swarm-call");
	script.update({ executionStarted: true, isPartial: false, result: text("Started swarm audit-routes (s9).", { id: "s9" }) });
	assert.match(script.lines(80).join("\n"), /Started swarm audit-routes \(s9\)/);
});
