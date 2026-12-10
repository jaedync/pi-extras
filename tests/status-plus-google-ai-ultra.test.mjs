import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const agentDir = mkdtempSync(join(tmpdir(), "status-plus-ultra-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_OFFLINE;
delete process.env.STATUS_PLUS_POLL_LIMITS;

const { default: statusPlus } = await import("../extensions/status-plus.ts");
const { default: usageGuard } = await import("../extensions/usage-guard.ts");
const { stripAnsi } = await import("../lib/ansi.ts");

const STORE = Symbol.for("pi-extras.limit-store");
const NOW = Date.now();
const ULTRA_MODEL = {
	id: "gemini-4-neon",
	provider: "google-ai-ultra",
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const GOOGLE_MODEL = {
	id: "gemini-4-neon",
	provider: "google",
	cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
};

after(() => {
	rmSync(agentDir, { recursive: true, force: true });
});

beforeEach(() => {
	delete globalThis[STORE];
	rmSync(join(agentDir, "sessions"), { recursive: true, force: true });
	rmSync(join(agentDir, "usage-dollars"), { recursive: true, force: true });
});

function writeUltraSession() {
	const dir = join(agentDir, "sessions", "--dev--");
	mkdirSync(dir, { recursive: true });
	const line = JSON.stringify({
		type: "message",
		id: "m1",
		timestamp: new Date(NOW - 5_000).toISOString(),
		message: {
			role: "assistant",
			provider: "google-ai-ultra",
			model: "gemini-4-neon",
			responseId: "resp_ultra_1",
			timestamp: NOW - 5_000,
			content: [{ type: "text", text: "ok" }],
			usage: {
				input: 100_000,
				output: 10_000,
				cacheRead: 200_000,
				cacheWrite: 0,
				reasoning: 2_000,
				totalTokens: 310_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		},
	}) + "\n";
	writeFileSync(join(dir, "session.jsonl"), line);
}

test("status-plus renders Ultra row with API list-price estimate and 30-day tracked token note", async (t) => {
	writeUltraSession();
	const handlers = new Map();
	let component;
	let resolveRender;
	const renderedWithUltra = new Promise((resolve) => { resolveRender = resolve; });
	const branch = [{
		type: "message",
		id: "r1",
		timestamp: new Date(NOW - 2_000).toISOString(),
		message: {
			role: "assistant",
			provider: "google-ai-ultra",
			model: "gemini-4-neon",
			timestamp: NOW - 5_000,
			content: [],
			usage: {
				input: 100_000,
				output: 10_000,
				cacheRead: 200_000,
				cacheWrite: 0,
				cost: { total: 0 },
			},
		},
	}];
	const ctx = {
		mode: "tui",
		model: ULTRA_MODEL,
		modelRegistry: {
			getAll: () => [ULTRA_MODEL, GOOGLE_MODEL],
			find: (provider, id) => [ULTRA_MODEL, GOOGLE_MODEL].find((m) => m.provider === provider && m.id === id),
			getApiKeyForProvider: async () => undefined,
			getProvider: () => undefined,
		},
		sessionManager: {
			getBranch: () => branch,
			getEntries: () => branch,
			getLeafId: () => "r1",
			getSessionDir: () => join(agentDir, "sessions", "--dev--"),
			getSessionFile: () => undefined,
			getCwd: () => "~/dev",
			getSessionName: () => undefined,
			getSessionId: () => "sess-1",
		},
		getContextUsage: () => ({ tokens: 300_000, contextWindow: 1_048_576, percent: 28.6 }),
		ui: {
			setWidget() {},
			setStatus() {},
			setFooter(factory) {
				component = factory({
					requestRender() {
						if (!component) return;
						const text = component.render(200).map(stripAnsi).join("\n");
						if (text.includes("30d 310k tok")) resolveRender();
					},
				}, { fg: (_tone, text) => text }, {
					getGitBranch: () => null,
					getExtensionStatuses: () => new Map(),
					onBranchChange: () => () => {},
				});
			},
		},
	};
	statusPlus({ on: (name, handler) => handlers.set(name, handler), events: { on() {}, emit() {} }, appendEntry() {} });
	await handlers.get("session_start")({}, ctx);
	t.after(() => handlers.get("session_shutdown")({}, ctx));
	await renderedWithUltra;

	const lines = component.render(200).map(stripAnsi);
	const row = lines.find((line) => line.startsWith("Ultra"));
	assert.ok(row, lines.join("\n"));
	assert.match(row, /\$0\.48/);
	assert.match(row, /30d 310k tok \(~\$0\.48\) · no meter/);
});

test("usage-guard usage tool reports googleAiUltra 30d totals and does not mark it unmetered", async () => {
	writeUltraSession();
	let registeredTool;
	usageGuard(
		{
			on() {},
			registerTool(tool) { registeredTool = tool; },
			registerCommand() {},
			appendEntry() {},
			sendMessage() {},
		},
		{ configFile: join(agentDir, "pi-extras.json"), now: () => NOW },
	);
	assert.ok(registeredTool);
	const ctx = {
		model: ULTRA_MODEL,
		scopedModels: [{ model: ULTRA_MODEL }],
		modelRegistry: {
			getAll: () => [ULTRA_MODEL, GOOGLE_MODEL],
			getAvailable: () => [ULTRA_MODEL, GOOGLE_MODEL],
			getApiKeyForProvider: async () => undefined,
			getProvider: () => undefined,
		},
		sessionManager: {
			getEntries: () => [],
			getBranch: () => [],
		},
		isIdle: () => true,
		ui: { notify() {} },
	};
	const res = await registeredTool.execute("tc1", { all: true }, undefined, undefined, ctx);
	const report = JSON.parse(res.content[0].text);
	assert.equal(report.model.provider, "google-ai-ultra");
	assert.equal(report.model.unmetered, undefined);
	assert.doesNotMatch(report.notes.join(" "), /zero token cost and reports no usage limits/);
	assert.ok(report.googleAiUltra);
	assert.equal(report.googleAiUltra.requests, 1);
	assert.equal(report.googleAiUltra.tokens.total, 310_000);
	assert.equal(report.googleAiUltra.estimatedListUsd, 0.48);
	assert.equal(report.dollars?.providers?.["google-ai-ultra"]?.listSpentTodayUsd, 0.48);
});
