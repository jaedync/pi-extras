import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const agentDir = mkdtempSync(join(tmpdir(), "status-plus-refresh-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";
const { default: statusPlus } = await import("../extensions/status-plus.ts");
const { stripAnsi } = await import("../lib/ansi.ts");
const { clearSwarmSource, shareSwarmSource } = await import("../lib/tool-row.ts");

const START = 1_750_000_000_000;
const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
let ids = 0;

function reply(provider, cost, seconds = 2) {
	return { type: "message", id: `e${++ids}`, timestamp: new Date(START + seconds * 1000).toISOString(), message: {
		role: "assistant", provider, model: "m", timestamp: START,
		usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: cost } }, content: [],
	} };
}

/** Status Plus wired to a fake Pi whose transcript walks are counted. */
function app(branch, models = [], find = () => undefined, session = {}) {
	const handlers = new Map();
	let component;
	const counts = { walks: 0 };
	// A session keeps the entries that its branch leaves.
	const entries = [...branch];
	const ctx = {
		mode: "tui", model: { id: "m", provider: "anthropic" },
		modelRegistry: { getAll: () => models, find },
		sessionManager: {
			getBranch: () => { counts.walks++; return [...branch]; },
			getEntries: () => entries,
			getLeafId: () => branch.at(-1)?.id ?? null,
			getSessionDir: () => "/nonexistent-status-plus-test", getSessionFile: () => undefined, getCwd: () => "~", getSessionName: () => undefined,
			...session,
		},
		getContextUsage: () => undefined,
		ui: { setWidget() {}, setStatus() {}, setFooter(factory) {
			component = factory({ requestRender() {} }, { fg: (_tone, text) => text }, {
				getGitBranch: () => null, getExtensionStatuses: () => new Map(), onBranchChange: () => () => {},
			});
		} },
	};
	statusPlus({ on: (name, handler) => handlers.set(name, handler), events: { on() {}, emit() {} }, appendEntry() {} });
	return {
		counts,
		emit: (name, event = {}) => handlers.get(name)(event, ctx),
		lines: () => component.render(200).map(stripAnsi),
	};
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("a request's start and its limit headers repaint the footer without walking the transcript again", async (t) => {
	const footer = app([reply("anthropic", 0.5)]);
	await footer.emit("session_start");
	t.after(() => footer.emit("session_shutdown"));
	await settle();
	const walks = footer.counts.walks;
	await footer.emit("turn_start");
	await footer.emit("before_provider_request");
	await footer.emit("after_provider_response", { headers: { "anthropic-ratelimit-unified-5h-utilization": "0.3" } });
	assert.match(footer.lines().join("\n"), /5h 30%/);
	await settle();
	assert.equal(footer.counts.walks, walks);
});

test("a reply's cost shows once Pi has saved it, not only after its tools ran", async (t) => {
	const branch = [reply("anthropic", 0.5)];
	const footer = app(branch);
	await footer.emit("session_start");
	t.after(() => footer.emit("session_shutdown"));
	await footer.emit("turn_start");
	await footer.emit("before_provider_request");
	const saved = reply("anthropic", 0.5, 4);
	// Pi tells extensions about the reply first and saves it to the session after.
	await footer.emit("message_end", { message: saved.message });
	branch.push(saved);
	await settle();
	assert.match(footer.lines().find((line) => line.startsWith("Ant")), /^Ant {2}\$1\.00/);
	// turn_end with nothing new on the branch does not walk it again.
	const walks = footer.counts.walks;
	await footer.emit("turn_end");
	await settle();
	assert.equal(footer.counts.walks, walks);
});

test("after /undo or a move in /tree, the footer shows the branch it moved to at once", async (t) => {
	const branch = [reply("anthropic", 0.5), reply("anthropic", 0.25)];
	const [kept, undone] = branch;
	const worker = { model: "opencode-go/deepseek-v4.1-flash", provider: "opencode-go", toolCalls: 1, turns: 1, airtimeMs: 3_000, usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: 0.02 } };
	const source = { runOf: () => undefined, runs: () => [
		{ id: "kept-0a1b", startedAt: START, startedOn: kept.id, agents: [worker] },
		{ id: "gone-0a1b", startedAt: START, startedOn: undone.id, agents: [worker] },
	] };
	shareSwarmSource(source);
	const footer = app(branch);
	await footer.emit("session_start");
	t.after(async () => { clearSwarmSource(source); await footer.emit("session_shutdown"); });
	const rows = () => footer.lines().slice(2).map((line) => line.split(" · ")[0].replace(/\s+/g, " "));
	assert.deepEqual(rows(), ["Ant $0.75", "Go $0.040"]);
	branch.pop();
	await footer.emit("session_tree", { oldLeafId: undone.id, newLeafId: kept.id });
	await settle();
	assert.deepEqual(rows(), ["Ant $0.50", "Go $0.020"]);
});

test("while a swarm works the footer counts its spend every few seconds, and at rest it does not walk again", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const branch = [reply("anthropic", 0.5)];
	const spend = (cost) => [{ model: "opencode-go/deepseek-v4.1-flash", provider: "opencode-go", toolCalls: 1, usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost } }];
	const run = { id: "audit-0a1b", startedAt: START, startedOn: branch[0].id, endedAt: undefined, agents: spend(0.02) };
	const source = { runOf: () => undefined, rateOf: () => 0, runs: () => [run] };
	shareSwarmSource(source);
	t.after(() => clearSwarmSource(source));
	const footer = app(branch);
	await footer.emit("session_start");
	t.after(() => footer.emit("session_shutdown"));
	await settle();
	run.agents = spend(0.07);
	t.mock.timers.tick(3_000);
	assert.match(footer.lines().join("\n"), /\nGo +\$0\.070 /);
	run.agents = spend(0.09);
	run.endedAt = START + 1;
	t.mock.timers.tick(3_000);
	assert.match(footer.lines().join("\n"), /\nGo +\$0\.090 /, "what its last replies cost counts soon after the end too");
	const walks = footer.counts.walks;
	t.mock.timers.tick(15_000);
	assert.equal(footer.counts.walks, walks);
});

test("a fork's footer counts the swarm run whose start it copied, from the journal beside its parent", async (t) => {
	const branch = [reply("anthropic", 0.5)];
	const parent = join(agentDir, "parent.jsonl");
	writeFileSync(parent, `${JSON.stringify({ type: "session", id: "parent" })}\n`);
	const worker = { model: "opencode-go/deepseek-v4.1-flash", provider: "opencode-go", toolCalls: 1, usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: 0.02 } };
	writeFileSync(join(agentDir, "parent.swarm-audit-0a1b.json"), JSON.stringify({ id: "audit-0a1b", startedAt: START, startedOn: branch[0].id, agents: [worker] }));
	const footer = app(branch, [], undefined, { getSessionFile: () => join(agentDir, "fork.jsonl"), getHeader: () => ({ type: "session", id: "fork", parentSession: parent }) });
	await footer.emit("session_start");
	t.after(() => footer.emit("session_shutdown"));
	assert.match(footer.lines().join("\n"), /\nGo +\$0\.020 /);
});

test("providers whose models cost nothing get a $0.00 row with their tokens and airtime", async (t) => {
	const models = [
		{ provider: "anthropic", id: "m", cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } },
		{ provider: "local-bonsai", id: "m", cost: ZERO },
		{ provider: "sparky", id: "m", cost: ZERO },
	];
	const footer = app([reply("anthropic", 0.5), reply("local-bonsai", 0, 130)], models);
	await footer.emit("session_start");
	t.after(() => {
		footer.emit("session_shutdown");
		rmSync(agentDir, { recursive: true, force: true });
	});
	const rows = footer.lines().slice(2);
	assert.equal(rows.length, 2, rows.join("\n"));
	assert.match(rows[0], /^Ant /);
	assert.match(rows[1], /^local-bonsai {2}\$0\.00 · +2m10s │ 1\.0k in · 100 out$/);
});

test("a model whose price loads late is charged for the replies it already gave", async (t) => {
	// More replies than a walk counts again.
	const branch = [reply("anthropic", 0.5), ...Array.from({ length: 99 }, () => reply("late", 0))];
	let cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const footer = app(branch, [], (provider) => provider === "late" ? { cost } : undefined);
	await footer.emit("session_start");
	t.after(() => footer.emit("session_shutdown"));
	assert.match(footer.lines().join("\n"), /\$0\.50/);
	// 1,000 tokens in and 100 out: two dollars for each of the hundred replies.
	cost = { input: 1000, output: 10000, cacheRead: 0, cacheWrite: 0 };
	branch.push(reply("late", 0, 4));
	await footer.emit("message_end", { message: branch.at(-1).message });
	await settle();
	assert.match(footer.lines().join("\n"), /late\s+\$200 /);
});
