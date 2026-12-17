/**
 * The swarm feature as the subagents extension installs it: the tool at
 * load, a run approved on the real card, the report through main's mail, and
 * a session end that stops live runs and still reports them.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Component } from "@earendil-works/pi-tui";
import type { HostState } from "../lib/subagents/contract.ts";
import type { MainDelivery } from "../lib/subagents/types.ts";
import { parseSwarmConfig } from "../lib/swarm/config.ts";
import { installSwarm, journalPath, runId, swarmCommand } from "../lib/swarm/extension.ts";
import { teamHarness } from "./support/team-harness.ts";

async function until(check: () => boolean, what: string): Promise<void> {
	for (let attempt = 0; attempt < 2_000; attempt++) {
		if (check()) return;
		await sleep(5);
	}
	throw new Error(`timed out waiting for ${what}`);
}

const theme = { fg: (_key: string, text: string) => text, bold: (text: string) => text };
const UP = "\x1b[A", ENTER = "\r";

function setup() {
	const h = teamHarness({ warn: () => undefined });
	const delivered: MainDelivery[] = [];
	const warnings: string[] = [];
	const host = { team: h.team, mail: { deliver: (delivery: MainDelivery) => delivered.push(delivery) } } as unknown as HostState;
	let open = true;
	const tools: Array<{ name: string; execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }> }> }> = [];
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const pi = { registerTool: (tool: never) => tools.push(tool), registerCommand: (name: string, command: never) => commands.set(name, command) };
	const dir = mkdtempSync(join(tmpdir(), "swarm-ext-"));
	const swarm = installSwarm(pi as never, {
		host: () => (open ? host : null), agentDir: () => dir, warn: (message) => warnings.push(message), config: () => parseSwarmConfig({}),
		goWindow: async () => ({ units: 12, source: "default", multiplier: 1 }), windowPct: () => undefined,
	});
	const widgets: unknown[] = [];
	const notes: string[] = [];
	const cards: string[] = [];
	const ui = {
		setWidget: (_id: string, content: unknown) => widgets.push(content),
		notify: (text: string) => notes.push(text),
		/** The person at the terminal: reads the card, moves up twice to Run, presses Enter. */
		custom: async <T>(factory: (tui: unknown, theme: unknown, keys: unknown, done: (result: T) => void) => Component) => new Promise<T>((resolve) => {
			const card = factory({ terminal: { rows: 40 }, requestRender: () => undefined }, theme, {}, resolve);
			cards.push(card.render(100).join("\n"));
			for (const key of [UP, UP, ENTER]) card.handleInput?.(key);
		}),
	};
	const ctx = { hasUI: true, mode: "tui", ui, sessionManager: { getSessionFile: () => join(dir, "main.jsonl") }, model: { provider: "anthropic", id: "claude-opus-5-5" } };
	const workers = () => h.team.list().filter((record) => record.swarm !== undefined && record.state === "running");
	return { h, swarm, tools, commands, ctx, delivered, widgets, notes, cards, workers, warnings, close: () => { open = false; }, cleanup: () => rmSync(dir, { recursive: true, force: true }), dir };
}

test("the tool is registered at load; an approved run reports once through main's mail", async () => {
	const s = setup();
	try {
		assert.deepEqual(s.tools.map((tool) => tool.name), ["swarm"]);
		assert.ok(s.commands.has("swarm"));
		s.swarm.attach(s.ctx as never);
		const tool = s.tools[0];
		assert.ok(tool);
		const result = await tool.execute("c1", { script: 'export const meta = { name: "audit" }\nreturn await pipeline(args.files, (f) => agent("Audit " + f))', args: { files: ["a.ts", "b.ts"] }, agents: 2 }, undefined, undefined, s.ctx);
		assert.match(s.cards[0] ?? "", /Run swarm audit\?/);
		const id = /approved swarm (\S+)\./.exec(result.content[0]?.text ?? "")?.[1] ?? "";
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
		assert.match(s.cards.at(-1) ?? "", new RegExp(`swarm audit[\\s\\S]*start +✓ 2 +done`), "in a terminal, /swarm opens the view at the only run");
	} finally { s.cleanup(); }
});

test("a session end stops a live run, and its report still reaches main", async () => {
	const s = setup();
	try {
		s.swarm.attach(s.ctx as never);
		await s.tools[0]?.execute("c1", { script: 'return await agent("Wait for me")' }, undefined, undefined, s.ctx);
		await until(() => s.workers().length === 1, "the worker");
		await s.swarm.close("quit");
		assert.equal(s.delivered.length, 1);
		assert.match(s.delivered[0]?.kind === "swarm" ? s.delivered[0].text : "", /was stopped after .*: the session ended/);
		assert.equal(s.widgets.at(-1), undefined, "the band line is gone");
	} finally { s.cleanup(); }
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
		const id = /approved swarm (\S+)\./.exec(result?.content[0]?.text ?? "")?.[1] ?? "";
		await until(() => s.workers().length === 1, "the worker");
		const worker = s.workers()[0]?.name ?? "";
		s.close();
		s.h.lastCall(worker).finish("late");
		await until(() => s.warnings.some((warning) => warning.includes("report")), "the warning");
		const journal = journalPath(join(s.dir, "main.jsonl"), s.dir, id);
		assert.match(s.warnings.find((warning) => warning.includes("report")) ?? "", new RegExp(`swarm ${id}: the session's subagents closed before its report reached main; it is in `));
		assert.equal(s.delivered.length, 0);
		await until(() => existsSync(journal) && /"report": "Swarm/.test(readFileSync(journal, "utf8")), "the journal");
	} finally { s.cleanup(); }
});
