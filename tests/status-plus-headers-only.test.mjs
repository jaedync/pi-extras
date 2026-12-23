import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Anthropic and Codex limits come only from the rate-limit headers of real
 * replies: no poll of an undocumented usage endpoint, and no read of another
 * app's login. Each Pi process shares its last header reading with the others.
 */
const agentDir = mkdtempSync(join(tmpdir(), "status-plus-headers-only-"));
const claudeDir = join(agentDir, "claude-config");
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_CLAUDE_CODE_CONFIG_DIR = claudeDir;
process.env.CLAUDE_CONFIG_DIR = claudeDir;
// An empty agy-quota folder: a real one on this machine would add an Antigravity read to each session.
process.env.AGY_QUOTA_STATE_DIR = join(agentDir, "agy-quota");
delete process.env.PI_OFFLINE;
delete process.env.STATUS_PLUS_POLL_LIMITS;
const { default: statusPlus } = await import("../extensions/status-plus.ts");
const { stripAnsi } = await import("../lib/ansi.ts");
const { noteAnthropicApiKey, setPlanAuthFile } = await import("../lib/plan-billing.ts");

const SHARE = join(agentDir, "status-plus-limits");
const STORE = Symbol.for("pi-extras.limit-store");
const AUTH = join(agentDir, "auth.json");
const NOW = Date.now();
const PRICE = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 };
const CLAUDE = { id: "claude-opus-5-5", provider: "anthropic", baseUrl: "https://api.anthropic.com", cost: PRICE };
const CLAUDE_CODE = { id: "claude-opus-5-5", provider: "claude-code", baseUrl: "process://claude-code", cost: PRICE };
const CODEX = { id: "gpt-6.2-sol", provider: "openai-codex", baseUrl: "https://chatgpt.com/backend-api", cost: PRICE };

const realFetch = globalThis.fetch;
let calls = [];
// Any request from the footer fails the test: it records the URL and throws.
globalThis.fetch = async (url) => {
	calls.push(String(url));
	throw new Error(`unexpected request to ${String(url)}`);
};
after(() => {
	globalThis.fetch = realFetch;
	rmSync(agentDir, { recursive: true, force: true });
});

beforeEach(() => {
	delete globalThis[STORE];
	rmSync(SHARE, { recursive: true, force: true });
	calls = [];
	// Every login a removed poll used: Pi's Codex login, and Claude Code's own credentials file.
	writeFileSync(AUTH, JSON.stringify({ "openai-codex": { type: "oauth", access: "codex-test-token", accountId: "acct-test" }, openai: { type: "oauth" } }));
	setPlanAuthFile(undefined);
	mkdirSync(claudeDir, { recursive: true });
	writeFileSync(join(claudeDir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "cc-test-token", expiresAt: NOW + 3_600_000 } }));
	noteAnthropicApiKey(false);
});

const reply = (id, provider) => ({ type: "message", id, timestamp: new Date(NOW - 1000).toISOString(), message: {
	role: "assistant", provider, model: "m", timestamp: NOW - 3000, content: [],
	usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.5 } },
} });

function app({ model, branch = [] }) {
	const handlers = new Map();
	let component;
	const ctx = {
		mode: "tui", model,
		modelRegistry: {
			getAll: () => [CLAUDE, CLAUDE_CODE, CODEX], find: () => undefined,
			// Pi holds an OAuth login for both plans: the removed polls sent it to the usage endpoints.
			getApiKeyForProvider: async (provider) => ({ anthropic: "pi-oauth-token", "openai-codex": "codex-test-token" })[provider],
			getProvider: () => undefined,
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
		ctx,
		emit: (name, event = {}) => handlers.get(name)(event, ctx),
		lines: () => component.render(240).map(stripAnsi),
	};
}

/** Lets the extension's unawaited reads finish: they are file reads, so a few turns of the event loop are enough. */
const settle = async () => { for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setImmediate(resolve)); };
const row = (footer, tag) => footer.lines().find((line) => line.startsWith(tag)) ?? "";

/** Session start, a reply, the timer's work and a forced refresh (the usage tool's refresh: true). */
async function exercise(footer, member) {
	await footer.emit("session_start");
	await footer.emit("model_select", { model: footer.ctx.model, source: "set" });
	await footer.emit("message_end", { message: reply("r9", member).message });
	await settle();
	await globalThis[STORE].refresh(member, true);
	await globalThis[STORE].refresh(member, false);
	await settle();
}

for (const [name, model] of [["anthropic (Pi OAuth login)", CLAUDE], ["claude-code", CLAUDE_CODE], ["openai-codex", CODEX]]) {
	test(`a ${name} session makes no request for limits`, async (t) => {
		const footer = app({ model, branch: [reply("r1", model.provider)] });
		t.after(() => footer.emit("session_shutdown"));
		await exercise(footer, model.provider);
		assert.deepEqual(calls, []);
	});
}

test("an openai session with Sign in with ChatGPT makes no request for the Codex plan", async (t) => {
	const footer = app({ model: { ...CODEX, provider: "openai" }, branch: [reply("r1", "openai")] });
	t.after(() => footer.emit("session_shutdown"));
	await exercise(footer, "openai");
	assert.deepEqual(calls, []);
});

test("anthropic reply headers set the footer and reach the next Pi process with no request", async (t) => {
	const first = app({ model: CLAUDE, branch: [reply("r1", "anthropic")] });
	t.after(() => first.emit("session_shutdown"));
	await first.emit("session_start");
	await first.emit("after_provider_response", { headers: {
		"anthropic-ratelimit-unified-5h-utilization": "0.3",
		"anthropic-ratelimit-unified-5h-reset": String(Math.round((NOW + 3_600_000) / 1000)),
	} });
	assert.match(row(first, "Ant"), /5h 30%/);
	const shared = JSON.parse(readFileSync(join(SHARE, "anthropic.json"), "utf8"));
	assert.deepEqual(shared.entries.map((entry) => [entry.key, entry.usedPct]), [["five_hour", 30]]);

	// A new process: a claude-code session, whose own requests show Pi no headers.
	delete globalThis[STORE];
	const second = app({ model: CLAUDE_CODE, branch: [reply("r2", "claude-code")] });
	t.after(() => second.emit("session_shutdown"));
	await second.emit("session_start");
	await settle();
	assert.match(row(second, "Ant"), /5h 30%/);
	assert.deepEqual(calls, []);
});

test("codex reply headers reach an openai (Sign in with ChatGPT) session in another process", async (t) => {
	const first = app({ model: CODEX, branch: [reply("r1", "openai-codex")] });
	t.after(() => first.emit("session_shutdown"));
	await first.emit("session_start");
	await first.emit("after_provider_response", { headers: {
		"x-codex-primary-used-percent": "42", "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-after-seconds": "600",
	} });
	assert.match(row(first, "Cdx"), /5h 42%/);
	delete globalThis[STORE];
	const second = app({ model: { ...CODEX, provider: "openai" }, branch: [reply("r2", "openai")] });
	t.after(() => second.emit("session_shutdown"));
	await second.emit("session_start");
	await settle();
	assert.match(row(second, "Cdx"), /5h 42%/);
	assert.deepEqual(calls, []);
});

test("a codex.rate_limits event on the WebSocket transport sets the footer and the shared reading", async (t) => {
	const footer = app({ model: CODEX, branch: [reply("r1", "openai-codex")] });
	t.after(() => footer.emit("session_shutdown"));
	await footer.emit("session_start");
	// The WebSocket transport sends no HTTP reply headers: other stream events must change nothing.
	await footer.emit("provider_stream_event", { type: "provider_stream_event", provider: "openai-codex", api: "openai-codex-responses", model: CODEX.id,
		data: { type: "response.output_text.delta", delta: "OK" } });
	await footer.emit("provider_stream_event", { type: "provider_stream_event", provider: "openai-codex", api: "openai-codex-responses", model: CODEX.id,
		data: { type: "codex.rate_limits", rate_limits: {
			allowed: true, limit_reached: false,
			primary: { used_percent: 37, window_minutes: 300, reset_after_seconds: 600 },
			secondary: { used_percent: 12, window_minutes: 10080, reset_after_seconds: 86_400 },
		} } });
	assert.match(row(footer, "Cdx"), /5h 37%/);
	const shared = JSON.parse(readFileSync(join(SHARE, "openai-codex.json"), "utf8"));
	assert.deepEqual(shared.entries.map((entry) => [entry.key, entry.usedPct]), [["five_hour", 37], ["seven_day", 12]]);
	assert.deepEqual(calls, []);
});

test("a codex.rate_limits event is the whole plan: a window it leaves out goes, as after a move from Plus to Pro", async (t) => {
	const footer = app({ model: CODEX, branch: [reply("r1", "openai-codex")] });
	t.after(() => footer.emit("session_shutdown"));
	await footer.emit("session_start");
	const event = (planType, rateLimits) => ({ type: "provider_stream_event", provider: "openai-codex", api: "openai-codex-responses", model: CODEX.id,
		data: { type: "codex.rate_limits", plan_type: planType, rate_limits: { allowed: true, limit_reached: false, ...rateLimits } } });
	await footer.emit("provider_stream_event", event("plus", {
		primary: { used_percent: 100, window_minutes: 300, reset_after_seconds: 3600 },
		secondary: { used_percent: 40, window_minutes: 10080, reset_after_seconds: 86_400 },
	}));
	assert.match(row(footer, "Cdx"), /5h 100%/);
	// Pro plans have no 5h window: the backend sends the weekly window in the primary slot and no secondary.
	await footer.emit("provider_stream_event", event("prolite", {
		primary: { used_percent: 0, window_minutes: 10080, reset_after_seconds: 604_000 },
		secondary: null,
	}));
	const cdx = row(footer, "Cdx");
	assert.doesNotMatch(cdx, /5h/, cdx);
	assert.match(cdx, /7d 0%/);
	const shared = JSON.parse(readFileSync(join(SHARE, "openai-codex.json"), "utf8"));
	assert.deepEqual(shared.entries.map((entry) => [entry.key, entry.usedPct]), [["seven_day", 0]]);
});

test("a Codex reply with no window length updates the same window, not a second one", async (t) => {
	const footer = app({ model: CODEX, branch: [reply("r1", "openai-codex")] });
	t.after(() => footer.emit("session_shutdown"));
	await footer.emit("session_start");
	await footer.emit("after_provider_response", { headers: {
		"x-codex-primary-used-percent": "90", "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-after-seconds": "600",
	} });
	await footer.emit("after_provider_response", { headers: {
		"x-codex-primary-used-percent": "20", "x-codex-primary-reset-after-seconds": "600",
	} });
	const entries = globalThis[STORE].get("openai-codex").entries;
	assert.deepEqual(entries.map((entry) => [entry.key, entry.usedPct]), [["five_hour", 20]], "one 5h window with the newer reading");
	const cdx = row(footer, "Cdx");
	assert.match(cdx, /5h 20%/);
	assert.equal(cdx.match(/5h /g)?.length, 1, `one 5h window in the row: ${cdx}`);
});

test("a window named by slot and by length joins into one entry", async () => {
	const { mergeReadings } = await import("../lib/limit-merge.ts");
	const atMs = NOW - 60_000;
	const slot = { label: "5h", key: "primary", usedPct: 90, resetMs: NOW + 600_000, sampledMs: atMs };
	const length = { label: "5h", key: "five_hour", windowSeconds: 18_000, usedPct: 20, resetMs: NOW + 600_000, sampledMs: atMs + 1000 };
	assert.deepEqual(mergeReadings([{ atMs, entries: [slot] }, { atMs: atMs + 1000, entries: [length] }], NOW)
		.map((entry) => [entry.key, entry.usedPct]), [["five_hour", 20]]);
	// The older reading first: the newer sample still wins.
	assert.deepEqual(mergeReadings([{ atMs: atMs + 1000, entries: [length] }, { atMs, entries: [slot] }], NOW)
		.map((entry) => [entry.key, entry.usedPct]), [["five_hour", 20]]);
});

test("a shared reading with the same stamp joins the windows this process lacks", async (t) => {
	const footer = app({ model: CLAUDE, branch: [reply("r1", "anthropic")] });
	t.after(() => footer.emit("session_shutdown"));
	await footer.emit("session_start");
	await footer.emit("after_provider_response", { headers: {
		"anthropic-ratelimit-unified-5h-utilization": "0.3", "anthropic-ratelimit-unified-5h-reset": RESET_S,
	} });
	assert.match(row(footer, "Ant"), /5h 30%/);
	// Another process shared a reading with the same stamp and one window more.
	const shared = JSON.parse(readFileSync(join(SHARE, "anthropic.json"), "utf8"));
	writeFileSync(join(SHARE, "anthropic.json"), JSON.stringify({ ...shared, entries: [
		...shared.entries,
		{ label: "7d", key: "seven_day", windowSeconds: 604_800, usedPct: 80, resetMs: NOW + 5 * 86_400_000, sampledMs: shared.atMs },
	] }));
	await globalThis[STORE].refresh("anthropic", false);
	const ant = row(footer, "Ant");
	assert.match(ant, /5h 30%/);
	assert.match(ant, /7d 80%/);
});

test("a shared header reading older than 30 minutes shows as approximate until its reset", async (t) => {
	mkdirSync(SHARE, { recursive: true });
	const atMs = NOW - 40 * 60_000;
	writeFileSync(join(SHARE, "anthropic.json"), JSON.stringify({ atMs, triedAtMs: atMs, failures: 0, source: "headers", entries: [
		{ label: "5h", key: "five_hour", windowSeconds: 18_000, usedPct: 55, resetMs: NOW + 3_600_000, sampledMs: atMs },
		{ label: "7d", key: "seven_day", windowSeconds: 604_800, usedPct: 20, resetMs: NOW - 60_000, sampledMs: atMs },
	] }));
	const footer = app({ model: CLAUDE, branch: [reply("r1", "anthropic")] });
	t.after(() => footer.emit("session_shutdown"));
	await footer.emit("session_start");
	await settle();
	const ant = row(footer, "Ant");
	assert.match(ant, /5h ~55%/);
	assert.doesNotMatch(ant, /7d ~?20%/, "a window past its reset says nothing about now");
	assert.deepEqual(calls, []);
});

test("no source file names a removed usage endpoint or reads Claude Code's credentials", () => {
	const root = new URL("..", import.meta.url).pathname;
	const files = [];
	const walk = (dir) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) walk(path);
			else if (/\.(ts|mts|mjs|js)$/.test(entry.name)) files.push(path);
		}
	};
	walk(join(root, "lib"));
	walk(join(root, "extensions"));
	const banned = [/api\/oauth\/usage/, /backend-api\/wham/, /\.credentials\.json/, /claudeAiOauth/];
	// The list of logins that swarm workers may not read names that file, and opens none of them.
	const hides = join(root, "lib", "subagents", "secrets.ts");
	assert.doesNotMatch(readFileSync(hides, "utf8"), /readFile|openSync|createReadStream/);
	const found = files.filter((file) => file !== hides).flatMap((file) => banned.filter((pattern) => pattern.test(readFileSync(file, "utf8"))).map((pattern) => `${file.slice(root.length)}: ${pattern}`));
	assert.deepEqual(found, []);
	assert.equal(existsSync(join(root, "lib", "claude-code-login.ts")), false);
});

test("an own header reading ages too: approximate after 30 minutes, gone after its reset", async () => {
	const { agedReading } = await import("../lib/limit-merge.ts");
	const atMs = NOW - 31 * 60_000;
	const entries = [
		{ label: "5h", key: "five_hour", usedPct: 40, resetMs: NOW + 60_000, sampledMs: atMs },
		{ label: "7d", key: "seven_day", usedPct: 10, resetMs: NOW - 1, sampledMs: atMs },
		{ label: "", kind: "budget", remainingText: "$1/$2" },
	];
	assert.deepEqual(agedReading(entries, atMs, NOW), [{ ...entries[0], approximate: true, stale: true }, entries[2]]);
	const fresh = entries.map((entry) => ({ ...entry, sampledMs: NOW - 60_000 }));
	assert.equal(agedReading(fresh, NOW - 60_000, NOW), fresh, "a recent reading is the same array");
	const aged = agedReading(entries, atMs, NOW);
	assert.equal(agedReading(aged, atMs, NOW), aged, "aging twice changes nothing");
	assert.deepEqual(agedReading(aged, atMs, NOW + 120_000), [entries[2]], "a stale window goes at its reset");
});

const RESET_S = String(Math.round((NOW + 3_600_000) / 1000));
const WEEK_S = String(Math.round((NOW + 5 * 86_400_000) / 1000));

test("a newer shared reading with fewer windows keeps the windows this process had", async (t) => {
	const footer = app({ model: CLAUDE, branch: [reply("r1", "anthropic")] });
	t.after(() => footer.emit("session_shutdown"));
	await footer.emit("session_start");
	await footer.emit("after_provider_response", { headers: {
		"anthropic-ratelimit-unified-5h-utilization": "0.3", "anthropic-ratelimit-unified-5h-reset": RESET_S,
		"anthropic-ratelimit-unified-7d-utilization": "0.8", "anthropic-ratelimit-unified-7d-reset": WEEK_S,
	} });
	assert.match(row(footer, "Ant"), /7d 80%/);
	// Another process saw a reply that carried only the 5h window.
	const atMs = Date.now() + 1000;
	writeFileSync(join(SHARE, "anthropic.json"), JSON.stringify({ atMs, triedAtMs: atMs, failures: 0, source: "headers", entries: [
		{ label: "5h", key: "five_hour", windowSeconds: 18_000, usedPct: 40, resetMs: NOW + 3_600_000, sampledMs: atMs },
	] }));
	await globalThis[STORE].refresh("anthropic", false);
	const ant = row(footer, "Ant");
	assert.match(ant, /5h 40%/);
	assert.match(ant, /7d 80%/);
});

test("a reply with fewer windows keeps the others, and the shared file gets them all", async (t) => {
	const footer = app({ model: CLAUDE, branch: [reply("r1", "anthropic")] });
	t.after(() => footer.emit("session_shutdown"));
	await footer.emit("session_start");
	await footer.emit("after_provider_response", { headers: {
		"anthropic-ratelimit-unified-5h-utilization": "0.3", "anthropic-ratelimit-unified-5h-reset": RESET_S,
		"anthropic-ratelimit-unified-7d-utilization": "0.8", "anthropic-ratelimit-unified-7d-reset": WEEK_S,
	} });
	await footer.emit("after_provider_response", { headers: {
		"anthropic-ratelimit-unified-5h-utilization": "0.35", "anthropic-ratelimit-unified-5h-reset": RESET_S,
	} });
	const ant = row(footer, "Ant");
	assert.match(ant, /5h 35%/);
	assert.match(ant, /7d 80%/);
	const shared = JSON.parse(readFileSync(join(SHARE, "anthropic.json"), "utf8"));
	assert.deepEqual(shared.entries.map((entry) => [entry.key, entry.usedPct]).sort(), [["five_hour", 35], ["seven_day", 80]]);
});

test("every unified header window is kept, not only the three fullest", async () => {
	const { parseAnthropicLimits } = await import("../lib/status-plus-limits.ts");
	const entries = parseAnthropicLimits({
		"anthropic-ratelimit-unified-5h-utilization": "0.1", "anthropic-ratelimit-unified-7d-utilization": "0.2",
		"anthropic-ratelimit-unified-7d_opus-utilization": "0.3", "anthropic-ratelimit-unified-7d_sonnet-utilization": "0.4",
	}, NOW);
	assert.equal(entries.length, 4);
});

test("after a plan limit, a fresh full Codex header window gives Rate Limit Recovery its reset", async () => {
	const { parseCodexLimits } = await import("../lib/status-plus-limits.ts");
	const { resetFromReadings } = await import("../lib/rate-limit-recovery/plan-limit.ts");
	const entries = parseCodexLimits({ "x-codex-primary-used-percent": "100", "x-codex-primary-window-minutes": "300", "x-codex-primary-resets-in-seconds": "1800" }, NOW)
		.map((entry) => ({ ...entry, sampledMs: NOW }));
	assert.deepEqual(resetFromReadings({ entries, atMs: NOW, source: "headers" }, NOW), { resetAtMs: NOW + 1_800_000, window: "5h" });
	// A window that the provider says still accepts requests is not the block.
	assert.equal(resetFromReadings({ entries: entries.map((entry) => ({ ...entry, allowed: true })), atMs: NOW, source: "headers" }, NOW), "not-blocked");
});

test("Anthropic per-window status headers mark a rejected window exhausted", async () => {
	const { parseAnthropicLimits } = await import("../lib/status-plus-limits.ts");
	const entries = parseAnthropicLimits({
		"anthropic-ratelimit-unified-5h-utilization": "1", "anthropic-ratelimit-unified-5h-status": "rejected", "anthropic-ratelimit-unified-5h-reset": RESET_S,
		"anthropic-ratelimit-unified-7d-utilization": "0.5", "anthropic-ratelimit-unified-7d-status": "allowed",
	}, NOW);
	const byKey = Object.fromEntries(entries.map((entry) => [entry.key, entry]));
	assert.equal(byKey.five_hour.exhausted, true);
	assert.equal(byKey.seven_day.exhausted, false);
});

test("a rejected unified status with a representative claim marks that window exhausted", async () => {
	const { parseAnthropicLimits } = await import("../lib/status-plus-limits.ts");
	const entries = parseAnthropicLimits({
		"anthropic-ratelimit-unified-status": "rejected",
		"anthropic-ratelimit-unified-representative-claim": "5h",
		"anthropic-ratelimit-unified-5h-utilization": "0.5",
		"anthropic-ratelimit-unified-7d-utilization": "0.2",
	}, NOW);
	const byKey = Object.fromEntries(entries.map((entry) => [entry.key, entry]));
	assert.equal(byKey.five_hour.exhausted, true);
	assert.equal(byKey.seven_day.exhausted, undefined, "the other window is not the claim");
	// A claim in quota-key form names the same window.
	const keyed = parseAnthropicLimits({
		"anthropic-ratelimit-unified-status": "rejected",
		"anthropic-ratelimit-unified-representative-claim": "five_hour",
		"anthropic-ratelimit-unified-5h-utilization": "0.5",
	}, NOW);
	assert.equal(keyed[0].exhausted, true);
	// The window's own status wins over the plan-level one.
	const allowed = parseAnthropicLimits({
		"anthropic-ratelimit-unified-status": "rejected",
		"anthropic-ratelimit-unified-representative-claim": "5h",
		"anthropic-ratelimit-unified-5h-utilization": "0.5",
		"anthropic-ratelimit-unified-5h-status": "allowed",
	}, NOW);
	assert.equal(allowed[0].exhausted, false);
});
