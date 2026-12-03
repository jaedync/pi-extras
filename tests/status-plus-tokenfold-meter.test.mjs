import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The footer's monthly budget from a Tokenfold server, when no Meridian proxy reports it.
const agentDir = mkdtempSync(join(tmpdir(), "status-plus-tokenfold-meter-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_OFFLINE;
delete process.env.STATUS_PLUS_POLL_LIMITS;
const { default: statusPlus } = await import("../extensions/status-plus.ts");
const { stripAnsi } = await import("../lib/ansi.ts");
const { parseTokenfoldMeter, readTokenfoldMeterConfig } = await import("../lib/tokenfold-meter.ts");
const { noteAnthropicApiKey, setPlanAuthFile } = await import("../lib/plan-billing.ts");

const STORE = Symbol.for("pi-extras.limit-store");
const SHARE = join(agentDir, "status-plus-limits");
const CONFIG = join(agentDir, "pi-extras.json");
const KEY_FILE = join(agentDir, "tokenfold-key");
const NOW = Date.now();
const MONTH_END = Math.floor(NOW / 1000) + 20 * 86400;
const METER = { budget_usd: 3000, spent_usd: 330.8, source: "meter", month_end_epoch: MONTH_END, updated_epoch: Math.floor(NOW / 1000) - 120 };
const PROXY_QUOTA = { buckets: [], extraUsage: { isEnabled: true, monthlyLimit: 3000, usedCredits: 2631.04, currency: "USD" } };
const PRICE = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 };
const CLAUDE_CODE = { id: "claude-opus-5-5", provider: "claude-code", baseUrl: "process://claude-code", cost: PRICE };

const realFetch = globalThis.fetch;
let calls = [];
globalThis.fetch = async (url, init) => {
	const target = String(url);
	calls.push({ url: target, key: new Headers(init?.headers).get("x-api-key") });
	if (target.endsWith("/api/enterprise-meter")) return new Response(JSON.stringify(METER), { status: 200 });
	if (target.endsWith("/v1/usage/quota")) return new Response(JSON.stringify(PROXY_QUOTA), { status: 200 });
	return new Response("{}", { status: 404 });
};
after(() => {
	globalThis.fetch = realFetch;
	rmSync(agentDir, { recursive: true, force: true });
});

beforeEach(() => {
	delete globalThis[STORE];
	rmSync(SHARE, { recursive: true, force: true });
	rmSync(CONFIG, { force: true });
	calls = [];
	setPlanAuthFile(undefined);
	noteAnthropicApiKey(false);
});

function configure() {
	writeFileSync(KEY_FILE, "ingest-key-0123456789abcdef\n");
	writeFileSync(CONFIG, JSON.stringify({ statusPlus: { tokenfoldMeter: { url: "http://127.0.0.1:18475", keyFile: KEY_FILE } } }));
}

const reply = (id, provider, cost) => ({ type: "message", id, timestamp: new Date(NOW - 1000).toISOString(), message: {
	role: "assistant", provider, model: "claude-opus-5-5", timestamp: NOW - 3000, content: [],
	usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: cost } },
} });

function app({ proxy } = {}) {
	const handlers = new Map();
	let component;
	const branch = [reply("r1", "claude-code", 0.5)];
	const ctx = {
		mode: "tui", model: CLAUDE_CODE,
		modelRegistry: {
			getAll: () => [CLAUDE_CODE], find: () => undefined,
			getApiKeyForProvider: async () => undefined,
			getProvider: (id) => (id === "anthropic" && proxy ? { baseUrl: proxy } : undefined),
		},
		sessionManager: {
			getBranch: () => branch, getLeafId: () => branch.at(-1)?.id,
			getSessionDir: () => "/nonexistent-status-plus-test", getSessionFile: () => undefined, getCwd: () => "~", getSessionName: () => undefined,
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
		emit: (name, event = {}) => handlers.get(name)(event, ctx),
		lines: () => component.render(240).map(stripAnsi),
	};
}

const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Wait for the condition, up to about 2 s; then the assertion after it reports the failure. */
async function until(condition) {
	for (let i = 0; i < 100 && !condition(); i++) await tick(20);
}
/** Several event-loop turns, for checks that nothing happens. */
async function drain() {
	for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}
const antRows = (lines) => lines.filter((line) => line.startsWith("Ant"));

test("without Meridian, a claude-code session shows the monthly budget from Tokenfold", async (t) => {
	configure();
	const footer = app();
	await footer.emit("session_start");
	t.after(() => footer.emit("session_shutdown"));
	await until(() => /\$2669/.test(antRows(footer.lines())[0] ?? ""));
	const ant = antRows(footer.lines());
	assert.equal(ant.length, 1, footer.lines().join("\n"));
	assert.match(ant[0], /\$2669\/\$3000/);
	const meter = calls.filter((call) => call.url === "http://127.0.0.1:18475/api/enterprise-meter");
	assert.equal(meter.length, 1);
	assert.equal(meter[0].key, "ingest-key-0123456789abcdef");
});

test("a Meridian proxy stays the first source: Tokenfold is not asked", async (t) => {
	configure();
	const footer = app({ proxy: "http://127.0.0.1:3456" });
	await footer.emit("session_start");
	t.after(() => footer.emit("session_shutdown"));
	await until(() => /\$369/.test(antRows(footer.lines())[0] ?? ""));
	await drain();
	const ant = antRows(footer.lines());
	assert.match(ant[0] ?? "", /\$369\/\$3000/, footer.lines().join("\n"));
	assert.deepEqual(calls.filter((call) => call.url.endsWith("/api/enterprise-meter")), []);
});

test("with no tokenfoldMeter setting, the footer makes no Tokenfold request", async (t) => {
	const footer = app();
	await footer.emit("session_start");
	t.after(() => footer.emit("session_shutdown"));
	await drain();
	assert.deepEqual(calls, []);
});

test("offline, the footer makes no Tokenfold request", async (t) => {
	configure();
	process.env.PI_OFFLINE = "1";
	t.after(() => { delete process.env.PI_OFFLINE; });
	const footer = app();
	await footer.emit("session_start");
	t.after(() => footer.emit("session_shutdown"));
	await drain();
	assert.deepEqual(calls, []);
});

test("parseTokenfoldMeter: a budget entry, or nothing for a bad or empty answer", () => {
	const entry = parseTokenfoldMeter(METER, NOW);
	assert.equal(entry.kind, "budget");
	assert.equal(entry.key, "extra_usage");
	assert.equal(entry.remainingText, "$2669/$3000");
	assert.equal(entry.usedUsd, 330.8);
	assert.equal(entry.limitUsd, 3000);
	assert.equal(entry.resetMs, MONTH_END * 1000);
	assert.equal(entry.sampledMs, METER.updated_epoch * 1000);
	assert.equal(entry.approximate, undefined);
	assert.equal(parseTokenfoldMeter({ ...METER, source: "estimate" }, NOW).approximate, true, "an estimate is not the billed meter");
	assert.equal(parseTokenfoldMeter({ budget_usd: null }, NOW), undefined);
	assert.equal(parseTokenfoldMeter({ ...METER, budget_usd: -1 }, NOW), undefined);
	assert.equal(parseTokenfoldMeter({ ...METER, spent_usd: "330" }, NOW), undefined);
	assert.equal(parseTokenfoldMeter("nope", NOW), undefined);
});

test("readTokenfoldMeterConfig: https or this machine only, and a key file", () => {
	writeFileSync(CONFIG, JSON.stringify({ statusPlus: { tokenfoldMeter: { url: "http://10.0.0.5:18475", keyFile: KEY_FILE } } }));
	assert.equal(readTokenfoldMeterConfig(CONFIG), undefined, "plain http to another machine would send the key in clear");
	writeFileSync(CONFIG, JSON.stringify({ statusPlus: { tokenfoldMeter: { url: "https://usage.example.com/" } } }));
	assert.equal(readTokenfoldMeterConfig(CONFIG), undefined, "no key file");
	writeFileSync(CONFIG, JSON.stringify({ statusPlus: { tokenfoldMeter: { url: "https://usage.example.com/", keyFile: KEY_FILE } } }));
	assert.deepEqual(readTokenfoldMeterConfig(CONFIG), { url: "https://usage.example.com", keyFile: KEY_FILE });
});
