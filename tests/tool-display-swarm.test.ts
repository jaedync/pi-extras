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

test("the plan shows from the start: size, files, web, model names collapsed, full details expanded, and every warning", () => {
	const { run, now } = fixture("swarm-starting");
	const shown = lines(run, now).join("\n");
	assert.match(shown, /plan +about 52 agents · read-only · web on/);
	assert.match(shown, /models +flash · opus\n/);
	assert.match(shown, /⚠ Go peak hours/);
	assert.match(shown, /phases +◆ Scout 0\/8 +○ Verify +○ Synthesize/);
	assert.doesNotMatch(shown, /sandbox|caps|window/, "the rest waits for the expand key");
	const expanded = lines(run, now, 120, true).join("\n");
	for (const model of PLAN.models) assert.ok(expanded.includes(model), model);
	assert.match(expanded, /caps +8 at once; no limit on agents, turns, time or spend/);
	assert.match(expanded, /sandbox +the script runs in process \+ namespaces/);
	assert.match(expanded, /web +on: workers may search and fetch web pages/);
});

test("collapsed, a model that the script names by provider and id shows that name alone", () => {
	const { run, now } = fixture("swarm-starting");
	assert.match(lines({ ...run, plan: { ...PLAN, agents: "1 (what the script text shows)" } }, now).join("\n"), /plan +1 agent \(what the script text shows\) · read-only/);
	assert.match(lines({ ...run, plan: { ...PLAN, web: "on: workers may search and fetch web pages" } }, now).join("\n"), /· read-only · web on\n/);
	const plan = { ...PLAN, models: ["opencode-go/glm-5.1: 5-hour window 41% used", "local/my-model:7b: free, at most 2 at a time on this machine"] };
	assert.match(lines({ ...run, plan }, now).join("\n"), /models +opencode-go\/glm-5\.1 · local\/my-model:7b\n/);
});

test("the band names the run and carries progress, live agents, rate and allowance; it runs and times with the run, not the call", () => {
	const { run, now } = fixture("swarm-verify");
	const h = swarmRow(run, now - T0);
	const band = h.script.lines(120)[0]!;
	assert.match(band, /^\S swarm audit-routes +30\/52 +12 live +4\.9k tok\/s +\$[\d.]+ · [\d.]+[kM] tok +2m14s$/, band);
	assert.ok(h.running(), "the row asks for frames while the run lives, though its call has returned");
	const script = h.script;
	assert.match(swarmLead(run).map((seg) => seg.text).join(""), /^30\/52  12 live  \$[\d.]+ · [\d.]+[kM] tok$/, "no rate known, no rate shown");
	const lead = (rate: number) => swarmLead(run, rate, { rate: 4, live: 3 }).map((seg) => seg.text).join("");
	assert.match(lead(950), /^30\/52 {3}12 live {3}950 tok\/s {2}\$/, "the speed and the live count keep the most room they have had");
	assert.equal(lead(950).length, lead(1_300).length);
	assert.equal(lead(0).length, lead(1_300).length);
	const narrow = script.lines(80)[0]!;
	assert.match(narrow, /swarm audit-routes/, "the name stays whole at 80 columns");
});

test("a failed agent keeps its line and why; agents a cap kept from starting are counted, not listed, until expanded", () => {
	const { run, now } = fixture("swarm-capped");
	const shown = lines(run, now);
	const failed = shown.findIndex((line) => /scout files\/upload +failed/.test(line));
	assert.ok(failed > 0, shown.join("\n"));
	assert.match(shown[failed + 1]!, /╰ the worker ended without a reply/);
	assert.match(shown.join("\n"), /✓ Verify 9\/12 3 not run ✓4 ✗1 \?2/);
	assert.ok(!shown.some((line) => /not run +$/.test(line) || /finding +not run/.test(line)), "no line for each agent that never ran");
	assert.match(shown.join("\n"), /⋯ 32 earlier · 29 ok, 3 not run/);
	assert.match(shown.join("\n"), /findings +4 verified · 1 refuted · 2 unverified/);
	assert.match(shown.join("\n"), /ended +the Go allowance cap of 3\.0 units was reached; no new agent started after 1m36s/);
	assert.equal(lines(run, now, 120, true).filter((line) => /finding +not run/.test(line)).length, 3, "expanded, each one with its word");
});

test("a failed run fails the band and keeps its figures, and says why under the agents", () => {
	const { run, now } = fixture("swarm-failed");
	const h = swarmRow(run, now - T0);
	const drawn = h.script.lines(80);
	assert.equal(h.running(), false, "an ended run asks for no frames");
	assert.match(drawn[0]!, /swarm audit-routes +9\/52 +\$[\d.]+ · [\d.]+[kM] tok +failed +12\.3s$/, drawn[0]);
	assert.match(drawn.slice(-2).join("\n"), /failed +script error: TypeError: findings\.map is not a function[\s\S]*line 41\) after 12\.3s/);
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

test("collapsed swarm view compacts models onto one line, widens label gutter, and avoids orphan wraps at 80 cols", () => {
	const { run, now } = fixture("swarm-starting");
	const collapsed = lines(run, now, 80, false);
	assert.match(collapsed.join("\n"), /models +flash · opus\n/, collapsed.join("\n"));
	assert.equal(collapsed.filter((line) => /flash|opus/.test(line) && !/scout/.test(line)).length, 1, "models fit on one line collapsed");
	const expanded = lines(run, now, 80, true);
	// Label gutter has at least 2 spaces after "sandbox".
	assert.match(expanded.join("\n"), /sandbox  the script runs in process/, expanded.join("\n"));
	// No orphan single-word wrapped lines like lone "agent" or "85%".
	assert.ok(!expanded.some((line) => /^\s+\S{1,6}$/.test(line)), `orphan wrap found:\n${expanded.join("\n")}`);
});

test("swarm votes include verified, refuted, and unverified without truncation at 80 cols, plus findings and full 2-line end summary", () => {
	const capped = fixture("swarm-capped");
	const capped80 = lines(capped.run, capped.now, 80, false).join("\n");
	assert.match(capped80, /✓4 ✗1 \?2/, `all three vote counts must show at 80 cols:\n${capped80}`);
	assert.match(capped80, /○ Synthesize/, `trailing phase must wrap rather than cut off:\n${capped80}`);
	assert.match(capped80, /findings +4 verified · 1 refuted · 2 unverified/, `findings summary must show:\n${capped80}`);
	assert.match(capped80, /no new agent started[\s\S]*after 1m36s/, `full stop reason wraps up to 2 lines:\n${capped80}`);
	// "wrapped" jargon replaced with "cut short".
	const wrappedAgent = capped.run.agents.find((agent) => agent.wrapped)!;
	assert.equal(agentItem(wrappedAgent, capped.run.startedAt).tag?.text, "cut short");

	const failed = fixture("swarm-failed");
	const failed80 = lines(failed.run, failed.now, 80, false).join("\n");
	assert.match(failed80, /\(script\s+line 41\)/, `script error line number must not be cut off at 80 cols:\n${failed80}`);
});
