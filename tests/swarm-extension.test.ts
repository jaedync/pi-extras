/**
 * The swarm feature as the subagents extension installs it: the tool at
 * load, a run started at once (no approval card), the report through main's mail, and
 * a session end that stops live runs and still reports them.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { journalPath, runId, swarmCommand } from "../lib/swarm/extension.ts";
import { ENTER, setup, theme, until } from "./support/swarm-ext-harness.ts";
import { GoLedger } from "../lib/swarm/go-ledger.ts";
import { swarmSource } from "../lib/tool-row.ts";

test("the tool is registered at load; a started run reports once through main's mail", async () => {
	const s = setup();
	try {
		assert.deepEqual(s.tools.map((tool) => tool.name), ["swarm"]);
		assert.ok(s.commands.has("swarm"));
		s.swarm.attach(s.ctx as never);
		const tool = s.tools[0];
		assert.ok(tool);
		const result = await tool.execute("c1", { script: 'export const meta = { name: "audit" }\nreturn await pipeline(args.files, (f) => agent("Audit " + f))', args: { files: ["a.ts", "b.ts"] }, agents: 2 }, undefined, undefined, s.ctx);
		assert.match(s.plans()[0] ?? "", /^Swarm audit\n/);
		const id = /^Started swarm (\S+)\./.exec(result.content[0]?.text ?? "")?.[1] ?? "";
		assert.match(id, /^audit-[0-9a-f]{4}$/);
		await until(() => s.workers().length === 2, "two workers");
		assert.equal(typeof s.widgets.at(-1), "function", "the band line shows");
		for (const record of s.workers()) s.h.lastCall(record.name).finish(`ok ${record.name}`);
		await until(() => s.delivered.length === 1, "the report");
		const delivery = s.delivered[0];
		assert.equal(delivery?.kind, "swarm");
		assert.match(delivery?.kind === "swarm" ? delivery.text : "", /^Swarm audit finished in/);
		assert.match(delivery?.kind === "swarm" ? delivery.text : "", new RegExp(`Journal: ${journalPath(join(s.dir, "main.jsonl"), s.dir, id).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
		await s.commands.get("swarm")?.handler("", { ...s.ctx, hasUI: false });
		assert.match(s.notes.at(-1) ?? "", new RegExp(`^${id}: `));
		await s.commands.get("swarm")?.handler("", s.ctx);
		assert.match(s.screens.at(-1) ?? "", new RegExp(`swarm audit[\\s\\S]*start +✓ 2 +done`), "in a terminal, /swarm opens the view at the only run");
	} finally { await s.cleanup(); }
});

test("main gets the whole of a long result, by the room its context has now", async () => {
	const s = setup();
	try {
		let tokens = 20_000;
		s.swarm.attach({ ...s.ctx, getContextUsage: () => ({ tokens, contextWindow: 200_000, percent: 10 }) } as never);
		const report = async (index: number) => {
			await s.tools[0]?.execute(`c${index}`, { script: 'return await agent("Write it all down")' }, undefined, undefined, s.ctx);
			await until(() => s.workers().length === 1, "the worker");
			s.h.lastCall(s.workers()[0]?.name ?? "").finish("w".repeat(67_000));
			await until(() => s.delivered.length === index, "the report");
			const delivery = s.delivered[index - 1];
			return delivery?.kind === "swarm" ? delivery.text : "";
		};
		assert.match(await report(1), /\nw{67000}\n/);
		tokens = 195_000;
		assert.match(await report(2), /Result shortened to fit 12000 characters/);
	} finally { await s.cleanup(); }
});

test("enter on an agent in /swarm opens that agent's chat, and a stop there goes to its run", async () => {
	const opened: Array<{ name: string; place: string; stop: () => Promise<string | undefined> }> = [];
	const s = setup({ inspect: (name, worker) => { opened.push({ name, ...worker }); return true; } });
	try {
		s.swarm.attach(s.ctx as never);
		await s.tools[0]?.execute("c1", { script: 'phase("Audit"); return await parallel([1, 2, 3].map((n) => () => agent("Look at file " + n, { label: "file " + n })))' }, undefined, undefined, s.ctx);
		await until(() => s.workers().length === 3, "three workers");
		let view: { render(width: number): string[]; handleInput(data: string): void } | undefined;
		const custom = (factory: (...args: unknown[]) => typeof view) => new Promise((resolve) => { view = factory({ terminal: { rows: 40 }, requestRender: () => undefined }, theme, {}, resolve); view?.render(100); });
		void s.commands.get("swarm")?.handler("", { ...s.ctx, ui: { ...s.ctx.ui, custom } });
		await until(() => view !== undefined, "the view");
		for (const key of [ENTER, "\x1b[B", ENTER]) { view?.handleInput(key); view?.render(100); }
		const second = s.swarm.registry.list()[0]?.agents[1];
		assert.deepEqual(opened.map(({ name, place }) => [name, place]), [[second?.name, `swarm ${s.swarm.registry.list()[0]?.name} › Audit › file 2`]]);
		assert.equal(await opened[0]?.stop(), undefined);
		await until(() => second?.state === "stopped", "the stop");
		assert.match(await opened[0]?.stop() ?? "", /not/, "a second stop says why it did nothing");
		assert.equal(s.workers().length, 2);
	} finally { await s.cleanup(); }
});

test("a session end interrupts a live run, and its report still reaches main", async () => {
	const s = setup();
	try {
		s.swarm.attach(s.ctx as never);
		await s.tools[0]?.execute("c1", { script: 'return await agent("Wait for me")' }, undefined, undefined, s.ctx);
		await until(() => s.workers().length === 1, "the worker");
		await s.swarm.close("quit");
		assert.equal(s.delivered.length, 1);
		assert.match(s.delivered[0]?.kind === "swarm" ? s.delivered[0].text : "", /was interrupted after .*: the session ended/);
		assert.equal(s.widgets.at(-1), undefined, "the band line is gone");
	} finally { await s.cleanup(); }
});

test("/swarm: stop, log and unknown words", async () => {
	const notes: string[] = [];
	const ctx = { ui: { notify: (text: string) => notes.push(text) } };
	let stopped = "";
	const run = { id: "a-1", logs: ["one", "two"], state: "running" };
	const registry = {
		list: () => [], get: (id: string) => (id === "a-1" ? run : undefined) as never,
		stop: async (id: string) => { stopped = id; return true; }, stopAll: async () => { stopped = "all"; },
	};
	await swarmCommand(registry, "", ctx as never);
	assert.match(notes.at(-1) ?? "", /No swarm runs in this session/);
	await swarmCommand(registry, "stop", ctx as never);
	assert.match(notes.at(-1) ?? "", /Usage: \/swarm stop/);
	await swarmCommand(registry, "stop b-2", ctx as never);
	assert.match(notes.at(-1) ?? "", /No swarm run b-2/);
	await swarmCommand(registry, "stop a-1", ctx as never);
	assert.equal(stopped, "a-1");
	await swarmCommand(registry, "stop all", ctx as never);
	assert.equal(stopped, "all");
	await swarmCommand(registry, "log a-1", ctx as never);
	assert.equal(notes.at(-1), "Log of a-1:\none\ntwo");
	await swarmCommand(registry, "frobnicate", ctx as never);
	assert.match(notes.at(-1) ?? "", /Unknown \/swarm command frobnicate/);
	assert.equal(runId("audit-routes-and-more-of-the-things", "1a2b"), "audit-routes-and-more-of-1a2b");
	assert.equal(journalPath(undefined, "/agent", "x-1"), "/agent/swarms/runs/x-1.json");
});

test("/swarm in a terminal opens the view, at a run when given its id; stop and log still print (M2)", async () => {
	const notes: string[] = [];
	const ctx = { ui: { notify: (text: string) => notes.push(text) } };
	const opened: Array<string | undefined> = [];
	const run = { id: "a-1", logs: ["one"], state: "running" };
	const registry = { list: () => [run] as never, get: (id: string) => (id === "a-1" ? run : undefined) as never, stop: async () => true, stopAll: async () => undefined };
	const view = (id: string | undefined) => { opened.push(id); };
	await swarmCommand(registry, "", ctx as never, view);
	await swarmCommand(registry, "a-1", ctx as never, view);
	assert.deepEqual(opened, [undefined, "a-1"]);
	assert.equal(notes.length, 0);
	await swarmCommand(registry, "log a-1", ctx as never, view);
	assert.equal(notes.at(-1), "Log of a-1:\none");
	await swarmCommand(registry, "b-2", ctx as never, view);
	assert.match(notes.at(-1) ?? "", /Unknown \/swarm command b-2/);
	assert.equal(opened.length, 2);
});

test("a report with no host to take it is told, and kept in the journal (review M4)", async () => {
	const s = setup();
	try {
		const result = await s.tools[0]?.execute("c1", { script: 'return await agent("one")' }, undefined, undefined, s.ctx);
		const id = /^Started swarm (\S+)\./.exec(result?.content[0]?.text ?? "")?.[1] ?? "";
		await until(() => s.workers().length === 1, "the worker");
		const worker = s.workers()[0]?.name ?? "";
		s.close();
		s.h.lastCall(worker).finish("late");
		await until(() => s.warnings.some((warning) => warning.includes("report")), "the warning");
		const journal = journalPath(join(s.dir, "main.jsonl"), s.dir, id);
		assert.match(s.warnings.find((warning) => warning.includes("report")) ?? "", new RegExp(`swarm ${id}: the session's subagents closed before its report reached main; it is in `));
		assert.equal(s.delivered.length, 0);
		await until(() => existsSync(journal) && /"report": "Swarm/.test(readFileSync(journal, "utf8")), "the journal");
	} finally { await s.cleanup(); }
});

test("the Go window guard sees another session's runs through the shared ledger, and a run's own spend reaches it (M4)", async () => {
	const s = setup({ goReading: () => ({ pct: 87, atMs: Date.now() - 60_000, resetMs: Date.now() + 3_600_000, source: "OpenCode's usage reading" }) });
	try {
		s.swarm.attach(s.ctx as never);
		const tool = s.tools[0];
		assert.ok(tool);
		// 87% read a minute ago, room for one more agent (0.08% each): the run starts, and its plan shows the guard.
		const first = await tool.execute("c1", { script: 'export const meta = { name: "one" }\nreturn await agent("Audit a.ts")' }, undefined, undefined, s.ctx);
		assert.match(first.content[0]?.text ?? "", /\nGo window: 87% used \(OpenCode's usage reading of 87%, 1 min old, plus 0\.00 swarm units since\); no Go agent starts once one would pass 90%\n/);
		await until(() => s.workers().length === 1, "the worker");
		const name = s.workers()[0]?.name ?? "";
		s.h.hooks.get(name)?.update({ allowance: 0.36 });
		// Another Pi on the machine reads the run's 0.36 units (3%) and its live agent's share.
		const other = new GoLedger(join(s.dir, "go-ledger"), { pid: 999_999, alive: () => true });
		await until(() => other.totals(Date.now() - 3_600_000, Date.now()).units > 0.35, "the run's units in the ledger");
		assert.ok(other.totals(Date.now() - 3_600_000, Date.now()).reserved > 0, "a live agent's share is held back");
		// A second start: 87% + 3% + the live agent's share + its own passes 90%, so no all-Go run starts.
		await assert.rejects(tool.execute("c2", { script: 'export const meta = { name: "two" }\nreturn await agent("Audit b.ts")' }, undefined, undefined, s.ctx), /No swarm started: the OpenCode Go 5-hour window would pass 90%: 90% used \(OpenCode's usage reading of 87%, 1 min old, plus 0\.36 swarm units since\), 0\.01 units held for live swarm agents/);
		s.h.lastCall(name).finish("done");
		await until(() => s.delivered.length === 1, "the report");
		assert.equal(other.totals(Date.now() - 3_600_000, Date.now()).reserved, 0, "the ended run holds back nothing");
	} finally { await s.cleanup(); }
});

test("a Go agent that the guard refuses mid-run stops the run, and the report says why (M4)", async () => {
	let pct = 10;
	const s = setup({ goReading: () => ({ pct, atMs: Date.now(), resetMs: Date.now() + 3_600_000, source: "OpenCode's usage reading" }) });
	try {
		s.swarm.attach(s.ctx as never);
		await s.tools[0]?.execute("c1", { script: 'export const meta = { name: "steps" }\nconst a = await agent("one")\nreturn [a, await agent("two")]' }, undefined, undefined, s.ctx);
		await until(() => s.workers().length === 1, "the first worker");
		pct = 95;
		s.h.lastCall(s.workers()[0]?.name ?? "").finish("first");
		await until(() => s.delivered.length === 1, "the report");
		const text = s.delivered[0]?.kind === "swarm" ? s.delivered[0].text : "";
		assert.match(text, /after it stopped starting agents: the OpenCode Go 5-hour window would pass 90%: 95% used/);
		assert.match(text, /Agents: 1 ran \(1 done, 0 failed\), 1 not run/);
		const journal = JSON.parse(readFileSync(/Journal: (\S+)/.exec(text)?.[1] ?? "", "utf8")) as { cappedAt?: number; startedAt: number };
		assert.ok(typeof journal.cappedAt === "number" && journal.cappedAt >= journal.startedAt, "the journal keeps when the guard stopped the run");
	} finally { await s.cleanup(); }
});

test("a usage file that can't be read is told once, and the guard goes on with the ledger (M4)", async () => {
	const s = setup({ goReading: undefined });
	try {
		mkdirSync(join(s.dir, "usage-dollars", "window-readings.json"), { recursive: true });
		s.swarm.attach(s.ctx as never);
		const tool = s.tools[0];
		assert.ok(tool);
		for (const call of ["c1", "c2"]) await tool.execute(call, { script: 'export const meta = { name: "w" }\nreturn await agent("a")' }, undefined, undefined, s.ctx);
		await until(() => s.workers().length === 2, "the workers");
		assert.equal(s.warnings.filter((text) => /usage tool's window readings/.test(text)).length, 1);
	} finally { await s.cleanup(); }
});

test("a new run never takes the id of a run that this Pi still holds or that has a journal (review M4 round 1, L2)", async () => {
	const suffixes = ["aaaa", "aaaa", "bbbb", "cccc", "dddd"];
	const s = setup({ runSuffix: () => suffixes.shift() ?? "ffff" });
	try {
		s.swarm.attach(s.ctx as never);
		const tool = s.tools[0];
		assert.ok(tool);
		writeFileSync(join(s.dir, "main.swarm-same-cccc.json"), "{}");
		const source = 'export const meta = { name: "same" }\nreturn await agent("a")';
		const ids: string[] = [];
		for (const call of ["c1", "c2", "c3"]) {
			const result = await tool.execute(call, { script: source }, undefined, undefined, s.ctx) as unknown as { details: { id: string } };
			ids.push(result.details.id);
		}
		assert.deepEqual(ids, ["same-aaaa", "same-bbbb", "same-dddd"]);
	} finally { await s.cleanup(); }
});

test("main's headless wait counts a live swarm run as busy, and the subagents extension passes it in (review M4 round 3, L1)", async () => {
	const s = setup();
	try {
		s.swarm.attach(s.ctx as never);
		assert.equal(s.swarm.busy(), false);
		await s.tools[0]?.execute("c1", { script: 'return await agent("a")' }, undefined, undefined, s.ctx);
		await until(() => s.workers().length === 1, "the worker");
		assert.equal(s.swarm.busy(), true);
		s.h.lastCall(s.workers()[0]?.name ?? "").finish("ok");
		await until(() => s.delivered.length === 1, "the report");
		assert.equal(s.swarm.busy(), false);
		const source = readFileSync(join(import.meta.dirname, "..", "extensions", "subagents.ts"), "utf8");
		assert.match(source, /awaitChildren\(current\.team, current\.mail, swarm\.busy\)/);
	} finally { await s.cleanup(); }
});

test("a run keeps where in the session it started, from the tool and from /swarm run, and shows itself to the footer", async () => {
	const s = setup();
	let leaf: string | null = "a1";
	const ctx = { ...s.ctx, sessionManager: { ...s.ctx.sessionManager, getLeafId: () => leaf } };
	const journal = (id: string) => JSON.parse(readFileSync(journalPath(join(s.dir, "main.jsonl"), s.dir, id), "utf8")) as { startedOn?: unknown };
	try {
		s.swarm.attach(ctx as never);
		mkdirSync(join(s.dir, "swarms"), { recursive: true });
		writeFileSync(join(s.dir, "swarms", "saved.js"), 'return await agent("two")');
		const starting = s.tools[0]?.execute("c1", { script: 'return await agent("one")' }, undefined, undefined, ctx);
		leaf = "a2";
		await starting;
		leaf = null;
		await s.commands.get("swarm")?.handler("run saved", ctx);
		await s.tools[0]?.execute("c2", { script: 'return await agent("three")' }, undefined, undefined, s.ctx);
		await until(() => s.workers().length === 3, "three workers");
		const runs = swarmSource()?.runs?.() ?? [];
		assert.deepEqual(runs.map((run) => run.startedOn), ["a1", null, undefined], "the last from a Pi that does not say");
		assert.deepEqual(runs.map((run) => run.journalFile), runs.map((run) => journalPath(join(s.dir, "main.jsonl"), s.dir, run.id)));
		assert.equal(runs[0]?.agents.length, 1);
		for (const record of s.workers()) s.h.lastCall(record.name).finish("ok");
		await until(() => s.delivered.length === 3, "the reports");
		assert.deepEqual(runs.map((run) => journal(run.id).startedOn), ["a1", null, undefined]);
	} finally { await s.cleanup(); }
	assert.equal(typeof swarmSource()?.runs, "function");
	await s.swarm.close("quit");
	assert.equal(swarmSource(), undefined);
});

test("a run that starts on a label keeps the entry under it: a fork copies that one, and gives the label a new id", async () => {
	const s = setup();
	const entries: Record<string, { type: string; parentId: string | null }> = { a1: { type: "message", parentId: null }, l1: { type: "label", parentId: "a1" }, l2: { type: "label", parentId: "l1" }, l0: { type: "label", parentId: null } };
	const at = (leaf: string) => ({ ...s.ctx, sessionManager: { ...s.ctx.sessionManager, getLeafId: () => leaf, getEntry: (id: string) => entries[id] } });
	try {
		s.swarm.attach(s.ctx as never);
		for (const leaf of ["l2", "a1", "l0"]) await s.tools[0]?.execute(leaf, { script: 'return await agent("one")' }, undefined, undefined, at(leaf));
		assert.deepEqual(swarmSource()?.runs?.().map((run) => run.startedOn), ["a1", "a1", null]);
	} finally { await s.cleanup(); }
});
