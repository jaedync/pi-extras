/**
 * The /swarm view (M2): the four levels, their keys and footer, the hive
 * grid and tally, clean layout at 60, 80, 120 and 200 columns, no color
 * with NO_COLOR, and the keys acting on a real run: pause, stop one agent,
 * stop the run.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { Sheet, type SheetTheme } from "../lib/band/sheet.ts";
import { RunRates } from "../lib/swarm/rates.ts";
import { RedrawGate } from "../lib/swarm/redraw.ts";
import { Feed, feedItems } from "../lib/swarm/feed.ts";
import type { AgentEntry } from "../lib/swarm/report.ts";
import { noColor } from "../lib/swarm/hive.ts";
import { colorless, openSwarmView, SwarmView, type SwarmViewSource } from "../lib/swarm/view.ts";
import type { ViewRun } from "../lib/swarm/view-lines.ts";
import { describeCall, toolCalls } from "../lib/swarm/view-lines.ts";
import { quiet } from "./support/quiet-theme.ts";
import { setup, until } from "./support/swarm-run-harness.ts";

const theme = quiet() as unknown as SheetTheme;
const NOW = 200_000;
const usage = (output: number) => ({ input: 1_000, output, cacheRead: 0, cacheWrite: 0, cost: 0 });

function agent(seq: number, phase: string | undefined, state: AgentEntry["state"], extra: Partial<AgentEntry> = {}): AgentEntry {
	return {
		seq, label: `file ${seq}`, phase, model: "opencode-go/deepseek-v4.1-flash", modelLabel: "flash", kind: "go", provider: "opencode-go", vote: false,
		prompt: `Audit file ${seq} for unchecked input.`, state, name: state === "queued" ? undefined : `sw-${seq}`, units: 0.012, measured: true,
		usage: usage(seq * 100), toolCalls: seq % 4, startedAt: state === "queued" ? undefined : NOW - 30_000, endedAt: state === "live" || state === "queued" ? undefined : NOW - 5_000, ...extra,
	};
}

interface FakeRun extends ViewRun { paused: boolean; stopped: string[]; stoppedRun?: string }

/** A run in its Verify phase: a finished Scout phase, a live Audit phase and a vote phase. */
function fakeRun(extra: Partial<ViewRun> = {}): FakeRun {
	const agents: AgentEntry[] = [
		agent(1, "Scout", "done", { label: "map the routes", result: "12 routes" }),
		...Array.from({ length: 24 }, (_, index) => agent(index + 2, "Audit", (["done", "done", "live", "queued", "failed", "stopped"] as const)[index % 6]!, index % 6 === 4 ? { reason: "the provider said 500" } : {})),
		...Array.from({ length: 6 }, (_, index) => agent(index + 26, "Verify", index < 4 ? "done" : "live", { vote: true, result: index < 4 ? { verdict: index !== 1, reason: "checked" } : undefined })),
	];
	const run: FakeRun = {
		id: "audit-routes-1a2b", name: "audit-routes", description: "Audit every route handler for unchecked input.", state: "running", phase: "Verify",
		phases: ["Scout", "Audit", "Verify", "Synthesize"], startedAt: NOW - 134_000, endedAt: undefined, stopReason: undefined, agents, logs: [],
		counts: () => ({ done: agents.filter((entry) => entry.state === "done").length, total: agents.length, live: agents.filter((entry) => entry.state === "live").length }),
		total: () => 40, goUse: () => ({ units: 1.83, cap: 6 }), outputTokens: () => 0,
		caps: { limits: { maxAgents: 40, maxConcurrent: 8 } } as never,
		paused: false, stopped: [],
		controls: {
			get paused() { return run.paused; },
			pause: () => { run.paused = true; }, resume: () => { run.paused = false; },
			stopAgent: async (seq: number) => { run.stopped.push(`stop ${seq}`); return undefined; },
			restartAgent: async (seq: number) => { run.stopped.push(`restart ${seq}`); return seq === 1 ? "agent 1 is not live" : undefined; },
			tally: (phase: string | undefined) => (phase === "Verify" ? { verified: 3, refuted: 1, unverified: 0 } : { verified: 0, refuted: 0, unverified: 0 }),
		} as never,
		stop: async (reason: string) => { run.stoppedRun = reason; return true; },
		...extra,
	} as FakeRun;
	return run;
}

const tool = (id: string, name: string, args: unknown) => ({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] });
const result = (id: string, isError = false) => ({ role: "toolResult", toolCallId: id, isError, content: [] });
const MESSAGES = [tool("t1", "read", { path: "lib/routes.ts" }), result("t1"), tool("t2", "bash", { command: "rg 'req.body' lib" }), result("t2", true), tool("t3", "grep", { pattern: "parse(" })];

function open(runs: FakeRun[], options: { columns?: number; rows?: number; theme?: SheetTheme; run?: string; source?: Partial<SwarmViewSource> } = {}) {
	const columns = options.columns ?? 100;
	const rates = new RunRates();
	for (let at = 0; at <= 20; at++) rates.sample(NOW - (20 - at) * 1_000, runs[0]?.agents.map((entry) => ({ ...entry, usage: usage(entry.state === "live" ? at * at * 20 : 0) })) ?? []);
	const source: SwarmViewSource = { runs: () => runs, rates: () => rates, messages: (name) => (name === "sw-4" ? MESSAGES : []), gate: new RedrawGate(), now: () => NOW, ...(options.run ? { run: options.run } : {}), ...options.source };
	const drawn = options.theme ?? theme;
	const view = new SwarmView(drawn, source);
	let closed = 0;
	const sheet = new Sheet({ requestRender() {}, terminal: { rows: options.rows ?? 40, columns } }, drawn, view, () => { closed++; });
	const raw = () => sheet.render(columns);
	const lines = () => raw().map((line) => stripTerminalSequences(line));
	const press = (...keys: string[]) => { for (const key of keys) sheet.handleInput(key); };
	return { sheet, view, raw, lines, press, closed: () => closed };
}

const KEY = { up: "\x1b[A", down: "\x1b[B", right: "\x1b[C", left: "\x1b[D", enter: "\r", esc: "\x1b" };
const EMOJI = /\p{Extended_Pictographic}/u;

test("one run opens at its phases: each with its step, counts, tally, state and hive grid", () => {
	const shown = open([fakeRun()], { columns: 96 }).lines();
	const text = shown.join("\n");
	assert.match(shown[0]!, /swarm audit-routes/);
	assert.match(text, /Verify 3\/4/);
	assert.match(text, /agents 31\/40 {2}· {2}8 at once/);
	assert.match(text, /› Scout +1\/4 +✓ 1 +done/);
	assert.match(text, /Audit +2\/4 +⠿ 4 {2}· 4 {2}✓ 8 {2}✗ 4 {2}■ 4 +running/);
	assert.match(text, /Verify +3\/4 .*3 verified · 1 refuted · 0 unverified +running/);
	assert.match(text, /Synthesize +4\/4 +waiting/);
	const audit = shown.findIndex((line) => / Audit +2\/4/.test(line));
	assert.match(shown[audit + 1]!, /^ {4,6}[✓⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏·✗■◆](?: [✓⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏·✗■◆])+/, "the hive grid sits under its phase");
	const verify = shown.findIndex((line) => / Verify +3\/4 +⠿/.test(line));
	assert.match(shown[verify + 1]!, /◆/, "a refuted vote has its own cell");
	assert.match(text, /live {3}· queued {3}✓ done {3}◆ refuted {3}✗ failed {3}■ stopped/);
	assert.match(shown.at(-1)!, /enter\/→ agents.*←\/esc back.*p pause.*x x stop run/);
	const raw = open([fakeRun()], { columns: 96 }).raw();
	const scout = raw.findIndex((line) => stripTerminalSequences(line).includes("› Scout"));
	const lit = (line: string | undefined) => (line ?? "").includes("\x1b[48;2;44;51;64m");
	assert.deepEqual([lit(raw[scout]), lit(raw[scout + 1]), lit(raw[scout + 2])], [true, true, false], "the highlight covers the phase and its grid only");
});

test("a narrow phase line leaves out a tally count of zero before it cuts the line", () => {
	const run = fakeRun();
	(run.controls as { tally: unknown }).tally = (phase: string | undefined) => (phase === "Verify" ? { verified: 2, refuted: 1, unverified: 0 } : { verified: 0, refuted: 0, unverified: 0 });
	const wide = open([run], { columns: 96 }).lines().join("\n");
	assert.match(wide, /2 verified · 1 refuted · 0 unverified/);
	const narrow = open([run], { columns: 80 }).lines().join("\n");
	assert.match(narrow, /2 verified · 1 refuted +running/);
	assert.doesNotMatch(narrow, /unveri/);
});

test("enter goes in, esc and left come back; f filters; the detail shows prompt, tools, result and spend", () => {
	const { press, lines, closed, view } = open([fakeRun()]);
	const footer = () => view.keys().map((key) => `${key.key} ${key.label}`).join(" · ");
	press(KEY.down, KEY.enter);
	let text = lines().join("\n");
	assert.match(lines()[0]!, /swarm audit-routes › Audit/);
	assert.match(text, /showing all \(f to filter\)/);
	assert.match(text, /› ✓ +file 2 +flash +done +25\.0s +200 out +\$0\.00/);
	assert.match(lines().at(-1)!, /enter\/→ open · m messages · ←\/esc back · f filter · p pause/, "a done agent can't be stopped or restarted");
	press("f");
	text = lines().join("\n");
	assert.match(text, /showing live/);
	assert.match(text, /Showing live agents\./);
	assert.ok(!/file 2 /.test(text), "a done agent is filtered out");
	press("f", "f", "f", "f", "f", "f", "f");
	assert.match(lines().join("\n"), /showing all/, "the filter comes round to all");
	press(KEY.down, KEY.down, KEY.right);
	text = lines().join("\n");
	assert.equal(footer(), "j/k ↑↓ scroll · ←/esc back · x stop agent · r restart · p pause");
	assert.match(lines()[0]!, /swarm audit-routes › Audit › file 4/);
	assert.match(text, /file 4 {2}agent 4/);
	assert.match(text, /live · flash( \(opencode-go\/deepseek-v4\.1-flash\))? · 30\.0s · 1\.0k in, 400 out · \$0\.00 · 0 tool calls/);
	assert.match(text, /─ prompt ─+/);
	assert.match(text, /Audit file 4 for unchecked input\./);
	assert.match(text, /✓ read lib\/routes\.ts/);
	assert.match(text, /✗ bash rg 'req\.body' lib/);
	assert.match(text, /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] .*parse\(/, "a call without a result yet spins");
	assert.match(text, /─ result ─+ *\n working/);
	press(KEY.left);
	assert.match(lines()[0]!, /› Audit$|› Audit /);
	press(KEY.esc, KEY.left);
	assert.match(lines()[0]!, /Swarm runs · 1/);
	assert.equal(closed(), 0);
	press(KEY.esc);
	assert.equal(closed(), 1, "esc at the top closes the view");
});

test("p lets go a held run that reached a limit meanwhile, since a worker that its provider turned away waits for that", () => {
	const run = fakeRun({ state: "stopping" });
	run.paused = true;
	const { press, view } = open([run]);
	assert.ok(view.keys().some((key) => key.key === "p" && key.label === "resume"), "the footer offers it");
	press("p");
	assert.equal(run.paused, false);
	assert.ok(!view.keys().some((key) => key.key === "p"), "a run that starts nobody can't be held");
	press("p");
	assert.equal(run.paused, false);
});

test("p holds new starts, x stops the selected agent, r restarts it, x x stops the run", async () => {
	const run = fakeRun();
	const { press, lines } = open([run]);
	press("p");
	assert.equal(run.paused, true);
	assert.match(lines().join("\n"), /holds new starts; live agents go on/);
	assert.match(lines()[1]!, /paused/);
	assert.ok(open([run]).view.keys().some((key) => key.key === "p" && key.label === "resume"), "the footer offers resume");
	press("p");
	assert.equal(run.paused, false);
	press("x");
	assert.equal(run.stoppedRun, undefined, "one x only arms the stop");
	assert.match(lines().join("\n"), /Press x or X again to stop swarm audit-routes/);
	assert.match(lines().at(-1)!, /x x stop run/, "persistent footer keys remain visible below the stop banner");
	press("x");
	assert.equal(run.stoppedRun, "the user stopped it in the swarm view");
	press(KEY.down, KEY.enter, KEY.down, KEY.down);
	press("x");
	press("r");
	await until(() => run.stopped.length === 2, "the controls");
	assert.deepEqual(run.stopped, ["stop 4", "restart 4"]);
	assert.match(lines().join("\n"), /Restarting agent 4; it counts against the agent cap\./);
});

test("a control that fails says why in the view, and leaves no unhandled rejection", async () => {
	const run = fakeRun();
	const controls = run.controls as unknown as Record<string, unknown>;
	controls.stopAgent = async () => { throw new Error("the team is closed"); };
	controls.restartAgent = async () => { throw new Error("no slot"); };
	(run as { stop: unknown }).stop = async () => { throw new Error("already gone"); };
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);
	try {
		const { press, lines } = open([run]);
		press("x", "x");
		await until(() => /Can't stop swarm audit-routes: already gone/.test(lines().join("\n")), "the run stop's failure");
		press(KEY.down, KEY.enter, KEY.down, KEY.down, "x");
		await until(() => /Can't stop it: the team is closed/.test(lines().join("\n")), "the agent stop's failure");
		press("r");
		await until(() => /Can't restart it: no slot/.test(lines().join("\n")), "the restart's failure");
		await new Promise((resolve) => setImmediate(resolve));
		assert.deepEqual(unhandled, []);
	} finally { process.off("unhandledRejection", onUnhandled); }
});

test("every level lays out at 60, 80, 120 and 200 columns with no line too wide and no emoji", () => {
	for (const columns of [60, 80, 120, 200]) {
		const views = [open([fakeRun(), fakeRun({ id: "b", name: "second", state: "done", endedAt: NOW - 1_000 })], { columns })];
		const { press, raw } = views[0]!;
		const check = (where: string) => {
			const lines = raw();
			assert.equal(lines.length, 40, where);
			for (const line of lines) {
				assert.ok(visibleWidth(line) <= columns, `${where} at ${columns}: ${visibleWidth(line)} columns: ${stripTerminalSequences(line)}`);
				assert.ok(!EMOJI.test(stripTerminalSequences(line).replace(/[✓✗]/g, "")), `${where}: emoji in ${stripTerminalSequences(line)}`);
			}
		};
		check("runs");
		press(KEY.up, KEY.enter);
		check("phases");
		press(KEY.down, KEY.enter);
		check("agents");
		press(KEY.down, KEY.down, KEY.enter);
		check("agent");
	}
	const narrow = open([fakeRun()], { columns: 60 });
	narrow.press(KEY.down, KEY.enter);
	assert.ok(!narrow.lines().join("\n").includes(" out"), "the token column drops under 80 columns");
	const wide = open([fakeRun()], { columns: 120 });
	wide.press(KEY.down, KEY.enter);
	assert.match(wide.lines().join("\n"), /3 tools/, "the tool column shows from 110 columns");
	assert.match(open([fakeRun()], { columns: 120 }).lines()[1]!, /tok\/s {2}[▁▂▃▄▅▆▇█]{15,30}/, "the run header draws the last minute's rate");
	assert.doesNotMatch(open([fakeRun()], { columns: 60 }).lines()[1]!, /[▁▂▃▄▅▆▇]{4}/, "no sparkline at 60 columns");
});

test("with NO_COLOR the view draws no color at all, and glyphs still tell the states apart", () => {
	assert.equal(noColor({ NO_COLOR: "1" }), true);
	assert.equal(noColor({ NO_COLOR: "" }), false);
	assert.equal(noColor({}), false);
	const { raw, press } = open([fakeRun()], { theme: colorless(theme) });
	for (const step of [[], [KEY.down, KEY.enter], [KEY.down, KEY.down, KEY.enter]]) {
		press(...step);
		for (const line of raw()) assert.doesNotMatch(line, /\x1b\[(?:3[0-9]|4[0-9]|9[0-7]|10[0-7])[;m]/, `a color escape in ${JSON.stringify(line)}`);
	}
	const text = open([fakeRun()], { theme: colorless(theme) }).lines().join("\n");
	for (const glyph of ["✓", "·", "✗", "■", "◆"]) assert.ok(text.includes(glyph), glyph);
	assert.match(text, /› Scout/, "the selection mark carries the selection");
});

test("a codemode call names the tools its code calls; a long prompt wraps at words", () => {
	assert.equal(describeCall("codemode", { code: "const a = await tools.read({ path: 'x' });\nawait tools.read({ path: 'y' }); await tools.bash({ command: 'rg' })" }), "codemode: read ×2, bash");
	assert.equal(describeCall("codemode", { code: "return 1" }), "codemode");
	assert.equal(describeCall("read", { path: "lib/a/b/c.ts" }), "read …/b/c.ts");
	const run = fakeRun();
	(run.agents[3] as { prompt?: string }).prompt = "Read the TypeScript file lib/subagents/placement.ts and audit it for unchecked errors only, then report each finding with its line.";
	const wide = open([run], { columns: 120 });
	wide.press(KEY.down, KEY.enter, KEY.down, KEY.down, KEY.enter);
	const shown = wide.lines().join("\n");
	assert.match(shown, /live · flash \(opencode-go\/deepseek-v4\.1-flash\) · 30\.0s/, "the full reference fits 120 columns");
	const narrow = open([run], { columns: 60 });
	narrow.press(KEY.down, KEY.enter, KEY.down, KEY.down, KEY.enter);
	const lines = narrow.lines().map((line) => line.trim()).filter((line) => /TypeScript|unchecked|finding/.test(line));
	assert.ok(lines.length >= 2);
	for (const line of lines) assert.match(line, /(?:^|\s)\S+$/, "no word is cut");
	assert.ok(lines.every((line) => !/unchecke$|placeme$/.test(line)), lines.join("\n"));
});

test("tool calls come from the session's messages, newest last, with their state", () => {
	assert.deepEqual(toolCalls(MESSAGES).map((call) => call.state), ["ok", "error", "running"]);
	assert.equal(toolCalls(MESSAGES, 2).length, 2);
	assert.deepEqual(toolCalls([{ role: "user", content: "hi" }, null, { role: "toolResult", toolCallId: "x" }]), []);
});

test("model text cannot move the cursor or recolor the view", () => {
	const run = fakeRun();
	run.agents[3]!.result = "ok\x1b[2J\x1b]8;;http://x\x07link\x1b]8;;\x07\x1b[31mred";
	run.agents[3]!.state = "done";
	const { press, raw } = open([run]);
	press(KEY.down, KEY.enter, KEY.down, KEY.down, KEY.enter);
	const text = raw().join("\n");
	assert.ok(!text.includes("\x1b[2J") && !text.includes("\x1b]8;;http") && !text.includes("\x1b[31m"));
	assert.match(stripTerminalSequences(text), /oklinkred/);
});

test("a real run: the view pauses it, stops one agent, and follows it to its end", async () => {
	const s = setup("phase('Work')\nreturn await parallel([1, 2, 3].map((n) => () => agent('task ' + n, { label: 'worker ' + n })))", { windowPct: () => 5 });
	try {
		const done = s.run.start();
		await until(() => s.running().length === 3, "three workers");
		const source: SwarmViewSource = { runs: () => [s.run], rates: () => undefined, messages: () => [], gate: new RedrawGate() };
		const view = new SwarmView(theme, source);
		const sheet = new Sheet({ requestRender() {}, terminal: { rows: 30, columns: 100 } }, theme, view, () => undefined);
		const lines = () => sheet.render(100).map((line) => stripTerminalSequences(line)).join("\n");
		assert.match(lines(), /Work +1\/1 +⠿ 3 +running/);
		sheet.handleInput("p");
		assert.equal(s.run.controls.paused, true);
		sheet.handleInput("p");
		assert.equal(s.run.controls.paused, false);
		sheet.handleInput(KEY.enter);
		sheet.handleInput(KEY.down);
		sheet.handleInput("x");
		await until(() => s.run.agents[1]?.state === "stopped", "worker 2 to stop");
		for (const entry of [s.run.agents[0], s.run.agents[2]]) s.h.lastCall(entry?.name ?? "").finish("ok");
		await done;
		assert.match(lines(), /■ +worker 2 +flash +stopped/);
		assert.match(s.delivered[0]?.text ?? "", /- "worker 2" \(flash\): stopped: the user stopped it/);
		assert.equal(view.moving(), false, "an ended run asks for no more redraws");
	} finally { await s.cleanup(); }
});

test("the opened view redraws only through the gate, and stops asking once its runs end", async () => {
	const run = fakeRun();
	let renders = 0;
	let made: { render(width: number): string[]; handleInput?(data: string): void } | undefined;
	let finish: (() => void) | undefined;
	const ui = {
		custom: <T>(factory: (tui: never, theme: SheetTheme, keybindings: unknown, done: (result: T) => void) => { render(width: number): string[] }) => new Promise<T>((resolve) => {
			made = factory({ requestRender: () => { renders++; }, terminal: { rows: 30, columns: 100 } } as never, theme, undefined, (value) => resolve(value));
			finish = () => resolve(undefined as T);
		}),
	};
	let now = 0;
	let tick: (() => void) | undefined;
	let paced = 0;
	const gate = new RedrawGate(() => now, { set: () => 1, clear: () => undefined });
	const shown = openSwarmView(ui as never, { runs: () => [run], rates: () => undefined, messages: () => [], gate }, {
		env: {}, frames: (fn, ms) => { tick = fn; paced = ms; return () => { tick = undefined; }; },
	});
	assert.ok(made);
	assert.equal(paced, 180, "spinners step every 180 ms");
	for (let frame = 0; frame < 4; frame++) { now += 180; tick?.(); }
	assert.equal(renders, 4, "each spinner step asks the gate once");
	(run as { state: string }).state = "done";
	for (let frame = 0; frame < 4; frame++) { now += 180; tick?.(); }
	assert.equal(renders, 4, "no redraws once nothing moves");
	assert.ok(open([run]).view.keys().every((key) => !/pause|stop/.test(key.label)), "an ended run offers no pause or stop");
	finish?.();
	await shown.closed;
	assert.equal(tick, undefined, "closing stops the frames");
});

test("enter on an agent opens its chat; one that has none yet shows its task here", () => {
	const opened: Array<[string, number]> = [];
	const run = fakeRun({ phases: ["Audit"], phase: "Audit", agents: [agent(1, "Audit", "live"), agent(2, "Audit", "queued")] });
	const { press, lines, sheet } = open([run], { source: { openAgent: (id, seq) => { if (run.agents[seq - 1]?.name === undefined) return false; opened.push([id, seq]); return true; } } });
	press(KEY.enter);
	assert.match(lines().join("\n"), /enter\/→ open/);
	press(KEY.enter);
	assert.deepEqual(opened, [[run.id, 1]]);
	assert.match(lines()[0]!, /› Audit\s/, "the list waits under the chat");
	press(KEY.down, KEY.enter);
	assert.equal(opened.length, 1);
	assert.match(lines().join("\n"), /Audit file 2 for unchecked input\.[\s\S]*waiting to start/);
	assert.ok(sheet);
});

test("m shows what went between the script and its agents, the newest last, and enter opens that agent", () => {
	const opened: number[] = [];
	const run = fakeRun({ phases: ["Audit"], phase: "Audit", agents: [
		agent(1, "Audit", "done", { startedAt: NOW - 90_000, endedAt: NOW - 20_000, result: { findings: ["req.body is unchecked"] } }),
		agent(2, "Audit", "failed", { startedAt: NOW - 80_000, endedAt: NOW - 70_000, reason: "its reply did not match its schema" }),
		agent(3, "Audit", "live", { startedAt: NOW - 10_000 }), agent(4, "Audit", "queued"),
		agent(5, "Audit", "done", { replay: "reused", startedAt: NOW - 100_000, endedAt: NOW - 100_000, result: "from before" }),
	] });
	const { press, lines } = open([run], { source: { openAgent: (_id, seq) => { opened.push(seq); return true; } } });
	press("m");
	const text = lines().join("\n");
	const at = (what: RegExp) => { const line = lines().findIndex((each) => what.test(each)); assert.ok(line >= 0, `${what}\n${text}`); return line; };
	assert.match(lines()[0]!, /› messages/);
	const order = [at(/script → file 1/), at(/script → file 2/), at(/file 2 → script/), at(/file 1 → script/), at(/script → file 3/)];
	assert.deepEqual(order, [...order].sort((a, b) => a - b), "in time order");
	assert.match(text, /req\.body is unchecked/);
	assert.match(text, /its reply did not match its schema/);
	assert.doesNotMatch(text, /file 4|file 5/, "nothing went to one in line, or to one an earlier run answered for");
	press(KEY.enter);
	assert.deepEqual(opened, [3], "the newest is selected");
	press(KEY.up, KEY.enter);
	assert.deepEqual(opened, [3, 1]);
	press(KEY.left);
	assert.doesNotMatch(lines()[0]!, /messages/);
});

test("the messages name an agent that never started, and one that did not end in time", () => {
	const run = fakeRun({ phases: ["Audit"], phase: "Audit", agents: [
		agent(1, "Audit", "failed", { startedAt: undefined, name: undefined, endedAt: NOW - 40_000, reason: "no such model" }),
		agent(2, "Audit", "failed", { startedAt: NOW - 80_000, endedAt: NOW - 10_000, reason: "did not end within 30 s after its run ended" }),
	] });
	const { press, lines } = open([run]);
	press("m");
	const text = lines().join("\n");
	assert.match(text, /file 1 → script[\s\S]*no such model/);
	assert.doesNotMatch(text, /script → file 1/, "it got nothing");
	assert.match(text, /file 2 → script[\s\S]*did not end within 30 s/);
});

test("in the messages, x stops the agent whose message is selected, not the run", async () => {
	const run = fakeRun({ phases: ["Audit"], phase: "Audit", agents: [agent(1, "Audit", "live", { startedAt: NOW - 20_000 }), agent(2, "Audit", "live", { startedAt: NOW - 10_000 })] });
	const { press, lines } = open([run]);
	press("m", KEY.up);
	assert.match(lines().at(-1)!, /x stop/);
	press("x", "x");
	assert.deepEqual(run.stopped, ["stop 1", "stop 1"]);
	assert.equal(run.stoppedRun, undefined);
	press("X", "X");
	assert.notEqual(run.stoppedRun, undefined, "X is still the whole run");
});

test("a message is written out once for each width, and only its start is read", () => {
	let reads = 0;
	const reply = { toJSON: () => { reads++; return "found it"; } };
	const long = "x\u001b[31m ".repeat(500_000);
	const items = feedItems(fakeRun({ agents: [
		agent(1, "Audit", "done", { startedAt: 1_000, endedAt: 2_000, result: reply }),
		agent(2, "Audit", "done", { startedAt: 1_500, endedAt: 2_500, result: long }),
	] }));
	const feed = new Feed();
	const paint = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as never;
	const draw = (selected: number, width: number) => feed.lines(items, { id: "r", startedAt: 0 }, selected, paint, width);
	const first = draw(3, 80);
	for (let frame = 0; frame < 50; frame++) draw(frame % 4, 80);
	assert.equal(reads, 1);
	draw(3, 60);
	assert.equal(reads, 2, "another width wraps it again");
	assert.deepEqual(draw(3, 80).lines.length, first.lines.length);
	assert.ok(first.lines.every((line) => visibleWidth(line) <= 80 && !line.includes("\u001b[31m")));
	const text = first.lines.join("\n");
	assert.match(text, /found it/);
	assert.equal(first.items.filter((item) => item === 3).length, first.focus?.rows);
});
