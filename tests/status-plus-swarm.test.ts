/**
 * What a session's swarm runs spent, in the footer's totals: from memory while
 * a run is in this process, from its journal after that, on the provider that
 * billed it, and only on the branch that started the run.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collect, type BranchEntry, type SessionStats, TranscriptCollector } from "../lib/status-plus-transcript.ts";
import type { SwarmRunSpend } from "../lib/status-plus-swarm.ts";

const T = 1_750_000_000_000;
const iso = (at: number) => new Date(at).toISOString();
const made: string[] = [];
after(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

const FLASH = { model: "opencode-go/deepseek-v4.1-flash", provider: "opencode-go" };
const HAIKU = { model: "anthropic/claude-haiku-4-5", provider: "anthropic" };
const NONE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
const spent = (cost: number) => ({ input: 100, output: 20, cacheRead: 300, cacheWrite: 4, cost });
const agent = (cost: number, over: object = {}) => ({ seq: 1, ...FLASH, state: "done", usage: spent(cost), toolCalls: 3, turns: 2, airtimeMs: 5_000, ...over });

const prompt = (id: string, at = T): BranchEntry => ({ type: "message", id, timestamp: iso(at), message: { role: "user", timestamp: at, content: id } as never });
const reply = (id: string, at = T): BranchEntry => ({ type: "message", id, timestamp: iso(at + 1_000), message: { role: "assistant", provider: "anthropic", model: "claude-opus-5-5", timestamp: at, content: [], usage: { input: 10, output: 2, cost: { total: 0.5 } } } });
const main = [prompt("p1"), reply("a1")];

function home() {
	const dir = mkdtempSync(join(tmpdir(), "status-plus-swarm-"));
	made.push(dir);
	const file = join(dir, "main.jsonl");
	const journal = (id: string, agents: object[], over: object = {}, session = "main") => {
		const path = join(dir, `${session}.swarm-${id}.json`);
		writeFileSync(path, JSON.stringify({ version: 2, id, name: id.slice(0, -5), state: "done", startedAt: T, startedOn: "a1", agents, ...over }));
		return path;
	};
	const source = (branch: BranchEntry[], live: SwarmRunSpend[] = [], over: object = {}) => ({
		getBranch: () => branch, getSessionDir: () => dir, getSessionFile: (): string | undefined => file, getSwarmRuns: () => live, costOf: (m: { usage: { cost: { total: number } } }) => m.usage.cost.total, ...over,
	});
	const stats = (branch: BranchEntry[], live: SwarmRunSpend[] = [], over: object = {}) => collect(source(branch, live, over) as never);
	return { dir, file, journal, source, stats };
}
const costs = (stats: SessionStats) => Object.fromEntries([...stats.providers].map(([id, provider]) => [id, Number(provider.cost.toFixed(6))]));

test("a finished run counts from its journal, each worker on the provider that billed it", () => {
	const h = home();
	h.journal("audit-0a1b", [agent(0.02), agent(0.03, { seq: 2 }), agent(0.25, { seq: 3, ...HAIKU })]);
	const stats = h.stats(main);
	assert.deepEqual(costs(stats), { anthropic: 0.75, "opencode-go": 0.05 });
	assert.deepEqual(stats.providers.get("opencode-go"), { cost: 0.05, airtimeMs: 10_000, inputTokens: 808, outputTokens: 40 });
	assert.deepEqual([stats.prompts, stats.turns, stats.toolCalls], [1, 7, 9], "main's one reply, and two of each worker");
	assert.deepEqual(stats.tokens, { input: 310, output: 62, cacheRead: 900, cacheWrite: 12 });
	assert.equal(stats.lastApiEndMs, T + 1_000, "main's own cache clock");
});

test("a run counts on the branch that started it: gone after /undo, and back with the branch", () => {
	const h = home();
	h.journal("audit-0a1b", [agent(0.02)]);
	h.journal("first-0a1b", [agent(0.1)], { startedOn: null });
	const walks = new TranscriptCollector();
	const walk = (branch: BranchEntry[]) => costs(walks.collect(h.source(branch) as never));
	assert.deepEqual(walk(main), { anthropic: 0.5, "opencode-go": 0.12 });
	assert.deepEqual(walk([prompt("p2")]), { "opencode-go": 0.1 }, "started before the first entry, a run is on every branch");
	assert.deepEqual(walk(main), { anthropic: 0.5, "opencode-go": 0.12 });
});

test("a resumed run adds what it ran, not the results it reused", () => {
	const h = home();
	h.journal("audit-0a1b", [agent(0.02), agent(0.03, { seq: 2, state: "stopped" })], { state: "stopped" });
	h.journal("audit-2c3d", [agent(0, { usage: NONE, toolCalls: 0, turns: undefined, airtimeMs: undefined, replay: "reused" }), agent(0.04, { seq: 2, replay: "rerun" })], { resumedFrom: "audit-0a1b" });
	const stats = h.stats(main);
	assert.deepEqual(costs(stats), { anthropic: 0.5, "opencode-go": 0.09 });
	assert.deepEqual([stats.turns, stats.toolCalls], [7, 9]);
});

test("a run in this process counts from memory: before its first journal, and once when both are there", () => {
	const h = home();
	const live = (id: string, cost: number, over: object = {}): SwarmRunSpend => ({ id, startedAt: T, startedOn: "a1", journalFile: join(h.dir, `main.swarm-${id}.json`), agents: [agent(cost)], ...over });
	assert.deepEqual(costs(h.stats(main, [live("audit-0a1b", 0.01)])), { anthropic: 0.5, "opencode-go": 0.01 });
	h.journal("audit-0a1b", [agent(0.01)]);
	assert.deepEqual(costs(h.stats(main, [live("audit-0a1b", 0.05)])), { anthropic: 0.5, "opencode-go": 0.05 }, "memory is ahead of the disk");
	assert.deepEqual(costs(h.stats([prompt("p2")], [live("audit-0a1b", 0.05)])), {});
	assert.deepEqual(costs(h.stats(main, [live("other-0a1b", 1, { journalFile: join(h.dir, "older.swarm-other-0a1b.json") })])), { anthropic: 0.5, "opencode-go": 0.01 }, "a run of the session this process had before");
});

test("a session with no file counts the runs in memory only: the journals there are of every such session", () => {
	const h = home();
	h.journal("audit-0a1b", [agent(1)], { startedOn: null });
	const live = { id: "mine-0a1b", startedAt: T, startedOn: null, journalFile: join(h.dir, "swarms", "runs", "mine-0a1b.json"), agents: [agent(0.02)] };
	assert.deepEqual(costs(h.stats(main, [live], { getSessionFile: () => undefined })), { anthropic: 0.5, "opencode-go": 0.02 });
});

test("a journal from before 0.52.0 counts where the branch names its run: the tool's result, or its report", () => {
	const h = home();
	const old = { startedOn: undefined };
	h.journal("tool-0a1b", [agent(0.01)], old);
	h.journal("script-0a1b", [agent(0.02)], { ...old, startedAt: T + 5 });
	h.journal("lost-0a1b", [agent(0.4)], { ...old, startedAt: T + 9 });
	const called: BranchEntry = { type: "message", id: "r1", timestamp: iso(T), message: { role: "toolResult", toolName: "swarm", details: { id: "tool-0a1b", plan: {} } } };
	const report = (model: string, startedAt: number): BranchEntry => ({ type: "custom_message", customType: "subagent-report", id: `c${startedAt}`, timestamp: iso(T), details: { id: "sa-1", kind: "report", reports: [{ name: "swarm script", model, startedAt }] } });
	assert.deepEqual(costs(h.stats(main)), { anthropic: 0.5 });
	assert.deepEqual(costs(h.stats([...main, called])), { anthropic: 0.5, "opencode-go": 0.01 });
	assert.deepEqual(costs(h.stats([...main, called, report("swarm", T + 5), report("openai/gpt-6.3", T + 9)])), { anthropic: 0.5, "opencode-go": 0.03 });
	h.journal("new-0a1b", [agent(0.8)], { startedOn: "gone", startedAt: T + 7 });
	assert.deepEqual(costs(h.stats([...main, report("swarm", T + 7)])), { anthropic: 0.5 }, "a run that knows its start counts there, wherever its report landed");
});

test("a journal from before 0.52.0 whose run started inside a script, or by a command, counts after the entry that was newest then", () => {
	const h = home();
	const at = (ms: number) => ({ startedOn: undefined, startedAt: T + ms });
	const ask = prompt("p1", T);
	const script: BranchEntry = { ...reply("a1", T + 1_000), id: "a1" };
	const result: BranchEntry = { type: "message", id: "r1", timestamp: iso(T + 9_000), message: { role: "toolResult", toolName: "codemode", details: { calls: [{ name: "swarm", status: "ok" }] } } };
	const other = prompt("p2", T + 20_000);
	const all = [ask, script, result, other];
	h.journal("live-0a1b", [agent(0.02, { state: "live" })], at(3_000));
	h.journal("other-0a1b", [agent(0.4)], at(21_000));
	h.journal("older-0a1b", [agent(0.9)], at(-5_000));
	const on = (branch: BranchEntry[]) => costs(h.stats(branch, [], { getEntries: () => all }));
	assert.deepEqual(on([ask, script]), { anthropic: 0.5, "opencode-go": 0.02 }, "while the script still runs");
	assert.deepEqual(on([ask, script, result]), { anthropic: 0.5, "opencode-go": 0.02 });
	assert.deepEqual(on([ask, other]), { "opencode-go": 0.4 }, "on the other branch, that branch's run");
	const fork = { getSessionFile: () => join(h.dir, "fork.jsonl"), getParentSession: () => h.file, getEntries: () => all };
	assert.deepEqual(costs(h.stats(all, [], fork)), { anthropic: 0.5 }, "a fork can't tell which of its parent's runs came before it");
});

test("a worker counts once when its script also started a subagent", () => {
	const h = home();
	h.journal("audit-0a1b", [agent(0.02)]);
	const team = join(h.dir, "team");
	mkdirSync(team);
	// Each replied at a time of its own: two equal replies would count as one copy, and hide a worker counted twice.
	const child = (name: string, at: number, over: object) => {
		const sessionFile = join(team, `${name}.jsonl`);
		writeFileSync(sessionFile, [prompt(`${name}-p`, at), { ...reply(`${name}-a`, at + 100), message: { ...reply(`${name}-a`, at + 100).message, provider: "opencode-go" } }].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
		return { name, parent: "main", createdAt: T + 1_400, state: "idle", sessionFile, ...over };
	};
	const index = join(team, "index.json");
	writeFileSync(index, JSON.stringify({ version: 1, records: [child("audit-1", T + 500, { swarm: "audit-0a1b" }), child("helper", T + 700, {})] }));
	const script = { ...reply("a1"), message: { ...reply("a1").message, content: [{ type: "toolCall", id: "s1", name: "codemode", arguments: { code: "await tools.swarm({}); await tools.subagent({})" } }] } } as unknown as BranchEntry;
	const result = { type: "message", id: "r1", timestamp: iso(T + 2_000), message: { role: "toolResult", toolName: "codemode", toolCallId: "s1", nestedCalls: { calls: [{ id: "s1/1", name: "swarm" }, { id: "s1/2", name: "subagent" }] } } } as unknown as BranchEntry;
	const stats = h.stats([prompt("p1"), script, result], [], { getChildIndex: () => index });
	assert.deepEqual(costs(stats), { anthropic: 0.5, "opencode-go": 0.52 }, "the subagent's 0.50 and the worker's 0.02 from the journal");
});

test("a fork keeps the spend of the runs it copied the start of", () => {
	const h = home();
	const header = (file: string, parentSession?: string) => writeFileSync(join(h.dir, file), `${JSON.stringify({ type: "session", id: file, timestamp: iso(T), cwd: "/", ...(parentSession ? { parentSession } : {}) })}\n`);
	header("oldest.jsonl");
	header("main.jsonl", join(h.dir, "oldest.jsonl"));
	h.journal("first-0a1b", [agent(0.01)], { startedOn: "p1" }, "oldest");
	h.journal("audit-0a1b", [agent(0.02)]);
	h.journal("later-0a1b", [agent(0.4)], { startedOn: "a9" });
	const fork = { getSessionFile: () => join(h.dir, "fork.jsonl"), getParentSession: () => h.file };
	assert.deepEqual(costs(h.stats(main, [], fork)), { anthropic: 0.5, "opencode-go": 0.03 });
	header("oldest.jsonl", h.file);
	assert.deepEqual(costs(h.stats(main, [], fork)), { anthropic: 0.5, "opencode-go": 0.03 }, "headers that name each other end the search");
	assert.deepEqual(costs(h.stats(main, [], { ...fork, getParentSession: () => join(h.dir, "deleted.jsonl") })), { anthropic: 0.5 });
});

test("a parent session that can't be read leaves the footer its other totals", { skip: process.getuid?.() === 0 }, () => {
	const h = home();
	h.journal("audit-0a1b", [agent(0.02)]);
	const parent = join(h.dir, "locked.jsonl");
	writeFileSync(parent, `${JSON.stringify({ type: "session", id: "locked" })}\n`);
	chmodSync(parent, 0o000);
	assert.deepEqual(costs(h.stats(main, [], { getParentSession: () => parent })), { anthropic: 0.5, "opencode-go": 0.02 });
	assert.deepEqual(costs(h.stats(main, [], { getParentSession: () => join(parent, "below-a-file.jsonl") })), { anthropic: 0.5, "opencode-go": 0.02 });
	assert.deepEqual(costs(h.stats(main, [], { getParentSession: () => h.dir })), { anthropic: 0.5, "opencode-go": 0.02 });
});

test("a parent whose header was read once still leads to its own parent when it can't be read any more", { skip: process.getuid?.() === 0 }, () => {
	const h = home();
	const parent = join(h.dir, "parent.jsonl");
	writeFileSync(parent, `${JSON.stringify({ type: "session", id: "parent", parentSession: join(h.dir, "grand.jsonl") })}\n`);
	writeFileSync(join(h.dir, "grand.swarm-audit-0a1b.json"), JSON.stringify({ id: "audit-0a1b", startedAt: T, startedOn: null, agents: [agent(0.02)] }));
	assert.deepEqual(costs(h.stats([], [], { getParentSession: () => parent })), { "opencode-go": 0.02 });
	chmodSync(parent, 0o000);
	assert.deepEqual(costs(h.stats([], [], { getParentSession: () => parent })), { "opencode-go": 0.02 });
});

test("a worker that went on with another model counts on the row of each provider that answered it", () => {
	const h = home();
	const share = (provider: string, model: string, cost: number) => ({ provider, model, usage: spent(cost), turns: 1, airtimeMs: 2_000 });
	const shares = [share("opencode-go", "deepseek-v4.1-flash", 0.01), share("anthropic", "claude-haiku-4-5", 1)];
	const moved = agent(1.01, { usage: { input: 200, output: 40, cacheRead: 600, cacheWrite: 8, cost: 1.01 }, shares });
	h.journal("audit-0a1b", [moved]);
	const saved = h.stats([], [], {});
	assert.deepEqual(costs(saved), {});
	h.journal("audit-0a1b", [moved], { startedOn: null });
	const stats = h.stats([]);
	assert.deepEqual(costs(stats), { "opencode-go": 0.01, anthropic: 1 });
	assert.deepEqual([stats.turns, stats.toolCalls, stats.tokens.output, stats.providers.get("anthropic")?.airtimeMs], [2, 3, 40, 2_000], "its tool calls count once");
	const live = { id: "audit-0a1b", startedAt: T, startedOn: null, journalFile: join(h.dir, "main.swarm-audit-0a1b.json"), agents: [moved] };
	assert.deepEqual(costs(h.stats([], [live])), { "opencode-go": 0.01, anthropic: 1 });
	h.journal("audit-0a1b", [{ ...moved, shares: [null, { provider: 5 }] }], { startedOn: null });
	assert.deepEqual(costs(h.stats([])), { "opencode-go": 1.01 }, "shares that can't be read leave the worker's own total");
	h.journal("audit-0a1b", [{ ...moved, shares: [shares[0], null] }], { startedOn: null });
	assert.deepEqual(costs(h.stats([])), { "opencode-go": 1.01 }, "one of them too: its spend would be missing");
	const refused = { provider: "anthropic", model: "claude-haiku-4-5", usage: NONE, turns: 1, airtimeMs: 0 };
	h.journal("audit-0a1b", [agent(0.01, { shares: [share("opencode-go", "deepseek-v4.1-flash", 0.01), refused] })], { startedOn: null });
	const failed = h.stats([]);
	assert.deepEqual([costs(failed), failed.turns], [{ "opencode-go": 0.01 }, 2], "a request that used nothing is a turn, with no row");
});

test("many large journals are read over a few walks, not in one block", () => {
	const h = home();
	for (const id of ["a-0a1b", "b-0a1b", "c-0a1b"]) h.journal(id, [agent(0.01)], { script: "x".repeat(7_000_000) });
	const walks = new TranscriptCollector();
	const first = walks.collect(h.source(main) as never);
	assert.deepEqual([costs(first), first.partial], [{ anthropic: 0.5, "opencode-go": 0.02 }, true]);
	const second = walks.collect(h.source(main) as never);
	assert.deepEqual([costs(second), second.partial], [{ anthropic: 0.5, "opencode-go": 0.03 }, undefined]);
});

test("a journal larger than one walk reads still counts", () => {
	const h = home();
	h.journal("audit-0a1b", [agent(0.02)], { script: "x".repeat(17 * 1024 * 1024) });
	const stats = h.stats(main);
	assert.deepEqual([costs(stats), stats.partial], [{ anthropic: 0.5, "opencode-go": 0.02 }, undefined]);
});

test("a worker whose provider recorded no cost is priced like any other reply", () => {
	const h = home();
	h.journal("audit-0a1b", [agent(0, { provider: "google-ai-ultra", model: "google-ai-ultra/gemini-4/neon" }), agent(0.02)]);
	const asked: unknown[] = [];
	const costOf = (m: { provider: string; model: string; usage: { input: number; cost: { total: number } } }) => { asked.push([m.provider, m.model, m.usage.input]); return m.usage.cost.total || 0.07; };
	assert.deepEqual(costs(h.stats([], [], { costOf })), {});
	h.journal("first-0a1b", [agent(0, { provider: "google-ai-ultra", model: "google-ai-ultra/gemini-4/neon" })], { startedOn: null });
	assert.deepEqual(costs(h.stats([], [], { costOf })), { "google-ai-ultra": 0.07 });
	assert.deepEqual(asked, [["google-ai-ultra", "gemini-4/neon", 100]]);
});

test("a journal that is broken, empty or another run's adds nothing", () => {
	const h = home();
	writeFileSync(join(h.dir, "main.swarm-cut-0a1b.json"), '{"version": 2, "id": "cut-0a1b", "agents": [');
	writeFileSync(join(h.dir, "main.swarm-list-0a1b.json"), "[]");
	writeFileSync(join(h.dir, "main.swarm-NOT AN ID.json"), JSON.stringify({ id: "x", startedOn: null, agents: [agent(9)] }));
	h.journal("copy-0a1b", [agent(9)], { id: "audit-0a1b" });
	h.journal("odd-0a1b", [null, "text", { usage: null }, agent(0.02, { usage: { input: "9", output: -4, cost: Number.NaN }, toolCalls: "many", turns: -1, airtimeMs: null }), agent(0.01)] as never);
	const stats = h.stats(main);
	assert.deepEqual(costs(stats), { anthropic: 0.5, "opencode-go": 0.01 });
	assert.deepEqual([stats.turns, stats.toolCalls], [3, 3]);
	assert.deepEqual(costs(h.stats(main, [], { getSessionFile: () => join(h.dir, "missing", "main.jsonl") })), { anthropic: 0.5 });
});
