import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const agentDir = mkdtempSync(join(tmpdir(), "status-plus-antigravity-"));
const agyDir = join(agentDir, "agy-quota");
process.env.AGY_QUOTA_STATE_DIR = agyDir;
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_OFFLINE;
delete process.env.STATUS_PLUS_POLL_LIMITS;
const { default: statusPlus } = await import("../extensions/status-plus.ts");
const { stripAnsi } = await import("../lib/ansi.ts");

const SHARE = join(agentDir, "status-plus-limits");
const STORE = Symbol.for("pi-extras.limit-store");
const NOW = Date.now();
const CLAUDE = { id: "claude", provider: "anthropic", baseUrl: "https://api.anthropic.com" };
const GLM = { id: "glm-5.3", provider: "opencode-go", cost: { input: 1, output: 2 } };
const LOCAL = { id: "local", provider: "lan-box", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };

const realFetch = globalThis.fetch;
let requests = 0;
globalThis.fetch = async () => { requests++; return new Response("{}", { status: 500 }); };
after(() => {
	globalThis.fetch = realFetch;
	rmSync(agentDir, { recursive: true, force: true });
});

beforeEach(() => {
	delete globalThis[STORE];
	rmSync(SHARE, { recursive: true, force: true });
	requests = 0;
});

/** A fresh poll by another Pi process, so no test reaches the network for these providers. */
function share(provider, entries) {
	mkdirSync(SHARE, { recursive: true });
	writeFileSync(join(SHARE, `${provider}.json`), JSON.stringify({ atMs: NOW - 5_000, entries, triedAtMs: NOW - 5_000, failures: 0 }));
}

function app() {
	const handlers = new Map();
	let component;
	const branch = [{ type: "message", id: "r1", timestamp: new Date(NOW - 1000).toISOString(), message: {
		role: "assistant", provider: "anthropic", model: "claude", timestamp: NOW - 3000, content: [],
		usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.5 } },
	} }];
	const ctx = {
		mode: "tui", model: CLAUDE,
		modelRegistry: { getAll: () => [CLAUDE, GLM, LOCAL], find: () => undefined, getApiKeyForProvider: async () => "test-token", getProvider: () => undefined },
		sessionManager: {
			getBranch: () => branch, getLeafId: () => "r1",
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
		ctx,
		emit: (name, event = {}) => handlers.get(name)(event, ctx),
		lines: () => component.render(240).map(stripAnsi),
	};
}

/** Let the poll that session_start began finish: it reads a local file, so a few turns of the event loop are enough. */
async function until(check) {
	for (let turn = 0; turn < 1000 && !check(); turn++) await new Promise((resolve) => setImmediate(resolve));
}


const window = (bucket, group, seconds, remaining) => ({
	group_id: group, bucket_id: bucket, window_seconds: seconds, remaining_fraction: remaining,
	reset_at: new Date(NOW + 3 * 3_600_000).toISOString(),
});

test("agy-quota's reading is kept for the usage tool, but the footer draws no Antigravity line", async (t) => {
	share("anthropic", [{ label: "5h", key: "five_hour", usedPct: 12 }]);
	mkdirSync(agyDir, { recursive: true });
	writeFileSync(join(agyDir, "latest.json"), JSON.stringify({ schema: 1, read_at: new Date(NOW - 60_000).toISOString(), windows: [
		window("gemini-5h", "gemini-models", 18_000, 0.77),
		window("3p-5h", "claude-and-gpt-models", 18_000, 0),
	] }));
	const footer = app();
	await footer.emit("session_start");
	t.after(() => footer.emit("session_shutdown"));
	await until(() => (globalThis[STORE]?.get("antigravity")?.entries.length ?? 0) > 0);
	assert.equal(globalThis[STORE]?.get("antigravity")?.entries.length, 2, "the reading is still taken, for the usage tool");
	await until(() => footer.lines().some((line) => line.startsWith("Ant")));
	const lines = footer.lines();
	assert.ok(lines.some((line) => line.startsWith("Ant")), lines.join("\n"));
	assert.ok(!lines.some((line) => line.startsWith("Agy") || line.includes("via agy")), lines.join("\n"));
	assert.equal(requests, 0);
});
