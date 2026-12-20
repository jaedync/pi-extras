import assert from "node:assert/strict";
import test from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { bandLine, bandParts, segmentedBar } from "../lib/swarm/band.ts";
import { liveFrame } from "../lib/swarm/hive.ts";
import { SwarmView, colorless } from "../lib/swarm/view.ts";
import { detailLines, toolCalls } from "../lib/swarm/view-lines.ts";
import { RedrawGate } from "../lib/swarm/redraw.ts";
import { painter } from "../lib/computer-use/paint.ts";
import { quiet } from "./support/quiet-theme.ts";

function fakeRun(overrides: Record<string, unknown> = {}) {
	const agents = (overrides.agents as any[]) ?? [
		{ seq: 1, label: "settings.ts", phase: "Scan", model: "flash", modelLabel: "flash", vote: false, state: "done", units: 0.0007, usage: { input: 1000, output: 150, cost: 0.001 }, toolCalls: 2, startedAt: 0, endedAt: 4100 },
		{ seq: 2, label: "thinking.ts", phase: "Scan", model: "flash", modelLabel: "flash", vote: false, state: "live", name: "w2", units: 0.0008, usage: { input: 1200, output: 180, cost: 0.001 }, toolCalls: 2, startedAt: 0 },
		{ seq: 3, label: "palette.ts", phase: "Scan", model: "flash", modelLabel: "flash", vote: false, state: "failed", reason: "schema mismatch", units: 0.0004, usage: { input: 900, output: 50, cost: 0.0005 }, toolCalls: 1, startedAt: 0, endedAt: 2000 },
		{ seq: 4, label: "foreign.ts", phase: "Scan", model: "flash", modelLabel: "flash", vote: false, state: "queued", units: 0, usage: { input: 0, output: 0, cost: 0 }, toolCalls: 0 },
	];
	let paused = false;
	return {
		id: "ux-probe-1234",
		name: "ux-probe",
		description: "Audit files",
		state: (overrides.state as any) ?? "running",
		phase: "Scan",
		phases: ["Scan", "Verify"],
		startedAt: 0,
		endedAt: overrides.endedAt as number | undefined,
		stopReason: overrides.stopReason as string | undefined,
		agents,
		logs: [],
		counts: () => ({
			done: agents.filter((a) => ["done", "failed", "stopped", "not-run"].includes(a.state)).length,
			total: agents.length,
			live: agents.filter((a) => a.state === "live").length,
		}),
		total: () => (overrides.total as number | undefined) ?? agents.length,
		goUse: () => ({ units: 0.0028, cap: 0.05 }),
		outputTokens: () => 380,
		caps: { limits: { maxAgents: 10, maxConcurrent: 4, maxWallMinutes: 3 } },
		controls: {
			get paused() { return paused; },
			pause() { paused = true; },
			resume() { paused = false; },
			tally: () => ({ verified: 0, refuted: 0, unverified: 0 }),
			stopAgent: async () => undefined,
			restartAgent: async () => undefined,
		},
		stop: async () => undefined,
	};
}

test("stopped run with 0 completed agents never shows a 100% full 6/6 bar", () => {
	const agents = [
		...Array.from({ length: 4 }, (_, i) => ({ seq: i + 1, label: `a${i}`, phase: "Scan", model: "flash", vote: false, state: "stopped", units: 0.0005, usage: { input: 100, output: 20, cost: 0 }, toolCalls: 1 })),
		...Array.from({ length: 2 }, (_, i) => ({ seq: i + 5, label: `q${i}`, phase: "Scan", model: "flash", vote: false, state: "not-run", units: 0, usage: { input: 0, output: 0, cost: 0 }, toolCalls: 0 })),
	];
	const run = fakeRun({ state: "stopped", endedAt: 7000, stopReason: "user stopped", agents, total: 6 });
	const parts = bandParts(run as any, 7000, 0);
	const line = stripTerminalSequences(bandLine(run as any, 7000, 0, painter(quiet() as unknown as Theme), 120));
	assert.ok(!parts.some((p) => p.includes("6/6")), `must not claim 6/6 when 0 succeeded: ${parts.join(" | ")}`);
	assert.ok(!line.includes("██████████"), `must not draw 100% full bar on stopped run: ${line}`);
	assert.match(line, /0\/6/);
	assert.match(line, /4 stopped/);
});

test("segmentedBar uses largest-remainder rounding so 1 error in 52 agents still gets at least 1 red cell", () => {
	const bar = segmentedBar({ ok: 50, live: 1, failed: 1, stopped: 0, queued: 0 }, 52, painter(quiet() as unknown as Theme), 10);
	const plain = stripTerminalSequences(bar);
	assert.equal(visibleWidth(plain), 12); // ▕ + 10 cells + ▏
	// Must contain error color escape for the 1 failed agent
	assert.ok(bar.includes("242;131;131"), `expected error color in segmented bar: ${JSON.stringify(bar)}`);
});

test("hive liveFrame is synced across all live cells", () => {
	assert.equal(liveFrame(1, 320), liveFrame(2, 320));
	assert.equal(liveFrame(1, 320), liveFrame(9, 320));
});

test("agent detail toolCalls unpacks nestedCalls file targets instead of generic 'codemode: read'", () => {
	const msgs = [
		{ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode", arguments: { code: "await tools.read({path:'a.ts'})" } }] },
		{
			role: "toolResult",
			toolCallId: "c1",
			toolName: "codemode",
			isError: false,
			nestedCalls: {
				calls: [
					{ id: "c1/1", name: "find", args: JSON.stringify({ pattern: "thinking.ts" }), status: "ok", durationMs: 18 },
					{ id: "c1/2", name: "read", args: JSON.stringify({ path: "lib/tool-display/thinking.ts" }), status: "ok", durationMs: 31 },
				],
			},
		},
	];
	const calls = toolCalls(msgs);
	assert.equal(calls.length, 2);
	assert.match(calls[0]!.label, /find.*thinking\.ts/);
	assert.match(calls[1]!.label, /read.*lib\/tool-display\/thinking\.ts/);
});

test("SwarmView renders split layout >= 100 cols, puts notices above persistent keys, and closes single-run view on one Esc", () => {
	const run = fakeRun();
	let now = 5_000;
	const view = new SwarmView(quiet(), {
		runs: () => [run as any],
		rates: () => undefined,
		messages: () => [],
		gate: new RedrawGate(() => now),
		now: () => now,
	});

	// Split layout at 120 cols shows both phases and Scan's agents side by side,
	// with selection highlight strictly contained to the left phase pane (never bleeding past │)
	const wideRaw = view.body(120);
	const wideBody = wideRaw.map(stripTerminalSequences).join("\n");
	assert.ok(wideBody.includes("│"), `expected side-by-side split divider at 120 cols:\n${wideBody}`);
	assert.ok(wideBody.includes("settings.ts") && wideBody.includes("thinking.ts"), `expected Scan agents visible beside phases:\n${wideBody}`);
	for (const rawLine of wideRaw.slice(0, 2)) {
		const parts = rawLine.split("│");
		assert.equal(parts.length, 2, `expected split divider in raw line: ${rawLine}`);
		assert.ok(parts[0]!.includes("\x1b[48;2;44;51;64m"), "left pane carries selection highlight");
		assert.ok(!parts[1]!.includes("\x1b[48;2;44;51;64m"), "selection highlight must not bleed into right agent pane");
	}

	// Narrow 76-col layout drops split cleanly and fits width
	const narrowBody = view.body(76);
	assert.ok(narrowBody.every((l) => visibleWidth(stripTerminalSequences(l)) <= 76));

	// Pressing 'p' puts the notice in foot() ABOVE keys, never returning notice() that hides keys
	view.key("p");
	assert.equal(view.notice(), undefined, "notice() must not overwrite the key footer");
	const footLines = (view.foot?.(120) ?? []).map(stripTerminalSequences).join("\n");
	assert.match(footLines, /holds new starts/i, `expected notice in foot(): ${footLines}`);

	// Single Esc on a single-run view returns false (lets Sheet close directly instead of popping to 1-run list)
	assert.equal(view.key("\x1b"), false, "single Esc closes when opened directly on 1 run");
});

test("review H2, H3, H4 & M1: multiline nested args stay 1-line, NO_COLOR split has 0 ESC, X->x stops run on agents level, segmentedBar proportions", () => {
	// H2: multiline nested bash args never emit embedded newlines in detailLines
	const msgs = [
		{ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode", arguments: { code: "await tools.bash({command:'a\\nb'})" } }] },
		{
			role: "toolResult",
			toolCallId: "c1",
			toolName: "codemode",
			isError: false,
			nestedCalls: { calls: [{ id: "c1/1", name: "bash", args: { command: "echo line1\necho line2\necho line3" }, status: "ok" }] },
		},
	];
	const run = fakeRun();
	const details = detailLines(run.agents[0] as any, msgs, painter(quiet() as unknown as Theme), 100, 5_000);
	assert.ok(details.lines.every((l) => !l.includes("\n")), "every detailLine element must be strictly single-line");

	// H3: NO_COLOR split view at 120 cols emits zero ANSI escape bytes
	const noColorView = new SwarmView(colorless(quiet()), {
		runs: () => [run as any],
		rates: () => undefined,
		messages: () => [],
		gate: new RedrawGate(() => 5_000),
		now: () => 5_000,
	});
	assert.ok(noColorView.body(120).every((l) => !/\x1b\[(?:3[0-9]|4[0-9]|9[0-7]|10[0-7])[;m]/.test(l)), "NO_COLOR split view must emit zero ANSI color escapes");

	// H4: pressing X on agents level arms whole-run stop, and pressing x confirms whole-run stop (not single agent)
	let stoppedAgent = 0;
	let stoppedRun = 0;
	const interactiveRun = fakeRun();
	interactiveRun.controls.stopAgent = async () => { stoppedAgent++; return undefined; };
	interactiveRun.stop = async () => { stoppedRun++; return undefined; };
	const view = new SwarmView(quiet(), {
		runs: () => [interactiveRun as any],
		rates: () => undefined,
		messages: () => [],
		gate: new RedrawGate(() => 5_000),
		now: () => 5_000,
	});
	view.key("\r"); // enter Scan agents
	view.key("X");  // arm whole-run stop
	view.key("x");  // confirm whole-run stop with lowercase x as banner says
	assert.equal(stoppedRun, 1, "X then x on agents level must stop the whole run");
	assert.equal(stoppedAgent, 0, "X then x must not stop only the single agent");

	// M1: largest-remainder uses raw[i] - alloc[i] so bumped 1-cell buckets never steal extra cells
	const barPlain = stripTerminalSequences(segmentedBar({ ok: 48, live: 9, failed: 0, stopped: 0, queued: 43 }, 100, painter(quiet() as unknown as Theme), 10));
	assert.equal(barPlain, "▕█████▓░░░░▏", `expected 5 ok + 1 live + 4 queued, got ${barPlain}`);
});
