import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STALE_READING_MS, antigravityEntries } from "../lib/antigravity-quota.ts";
import { createLimitStore } from "../lib/limit-store.ts";
import { LIMIT_POLLERS } from "../lib/status-plus-limits.ts";
import { createDollarsCollector } from "../lib/usage-dollars/collect.ts";
import { dollarsSummary } from "../lib/usage-dollars/core.ts";
import {
	DEFAULT_GUARD_CONFIG,
	antigravityWarnings,
	usageReport,
	warningApplies,
	type CollectedDollars,
} from "../lib/usage-guard-core.ts";
import usageGuard, { saveGuardConfig } from "../extensions/usage-guard.ts";

const READ_AT = "2026-11-23T20:30:11Z";
const READ_MS = Date.parse(READ_AT);
const NOW = READ_MS + 4 * 60_000;
const FIVE_RESET = "2026-11-24T01:18:42Z";
const WEEK_RESET = "2026-11-30T20:18:42Z";

function bucket(id: string, group: string, seconds: number, remaining: number, reset: string, implied: number | null = null) {
	return { group_id: group, bucket_id: id, window_seconds: seconds, remaining_fraction: remaining, reset_at: reset, implied_window_usd: implied, implied_samples: implied ? 1 : 0 };
}

/** The shape of the owner's reading on 2026-11-23: the Claude/GPT 5-hour window empty. */
function reading(readAt = READ_AT, claudeFive = 0) {
	return {
		schema: 1, read_at: readAt, windows: [
			bucket("gemini-weekly", "gemini-models", 604_800, 0.9767, "2026-11-30T20:18:08Z", 104.98),
			bucket("gemini-5h", "gemini-models", 18_000, 0.937, "2026-11-24T01:18:08Z", 30),
			bucket("3p-weekly", "claude-and-gpt-models", 604_800, 0.4325, WEEK_RESET),
			bucket("3p-5h", "claude-and-gpt-models", 18_000, claudeFive, FIVE_RESET),
		],
	};
}

function snapshots(doc = reading(), now = NOW): Array<[string, { entries: NonNullable<ReturnType<typeof antigravityEntries>>; atMs: number; source: "poll" }]> {
	return [["antigravity", { entries: antigravityEntries(doc, now)!, atMs: now - 30_000, source: "poll" }]];
}

const MODEL = { provider: "anthropic", id: "claude-opus-5-5" };

test("the default usage report lists each Antigravity window in short form, marked as not governing the active model", () => {
	const report = usageReport(snapshots(), MODEL, DEFAULT_GUARD_CONFIG, undefined, NOW, false, "UTC");
	// The full limits stay for all: true; the short block is always there.
	assert.deepEqual(report.limits, []);
	const block = report.antigravity!;
	assert.match(block.note, /do not govern the active model/);
	assert.deepEqual(block.windows.find((window) => window.window === "5h-claude-gpt"), {
		window: "5h-claude-gpt", usedPct: 100, status: "exhausted", resetsAt: "2026-11-24T01:18:42.000Z", readingAgeSeconds: 240,
	});
	assert.deepEqual(block.windows.map((window) => window.window), ["7d-gemini", "5h-gemini", "7d-claude-gpt", "5h-claude-gpt"]);
	assert.equal(block.windows.find((window) => window.window === "7d-claude-gpt")!.status, "ok");
	assert.deepEqual(block.exhausted, ["5h-claude-gpt"]);
	// The notes come first in the JSON: an exhausted window is named there too.
	assert.ok(report.notes.some((note) => /antigravity 5h-claude-gpt is exhausted until 2026-11-24T01:18:42.000Z/.test(note)), report.notes.join("\n"));
	assert.ok(Object.keys(report).indexOf("antigravity") < Object.keys(report).indexOf("limits"));
	// No reading, no block.
	assert.equal(usageReport([], MODEL, DEFAULT_GUARD_CONFIG, undefined, NOW, false, "UTC").antigravity, undefined);
	// With all: true the block is still there next to the full limits.
	assert.ok(usageReport(snapshots(), MODEL, DEFAULT_GUARD_CONFIG, undefined, NOW, true, "UTC").antigravity);
});

test("a stale reading is marked approximate in the short form", () => {
	const late = READ_MS + STALE_READING_MS + 60_000;
	const block = usageReport(snapshots(reading(), late), MODEL, DEFAULT_GUARD_CONFIG, undefined, late, false, "UTC").antigravity!;
	assert.ok(block.windows.every((window) => window.approximate === true));
});

test("dollars.providers.antigravity gives every window's percent and status, the exhausted list, and $0 for an exhausted group", () => {
	const inputs = { now: NOW, timeZone: "UTC" };
	const dollars: CollectedDollars = { inputs, notes: [] };
	const report = usageReport(snapshots(), MODEL, DEFAULT_GUARD_CONFIG, undefined, NOW, true, "UTC", dollars);
	const agy = report.dollars!.providers.antigravity!;
	assert.deepEqual(agy.windows, {
		"7d-gemini": { usedPct: 2.3, status: "ok" },
		"5h-gemini": { usedPct: 6.3, status: "ok" },
		"7d-claude-gpt": { usedPct: 56.8, status: "ok" },
		"5h-claude-gpt": { usedPct: 100, status: "exhausted" },
	});
	assert.deepEqual(agy.exhausted, ["5h-claude-gpt"]);
	// An empty window leaves its group nothing, sized or not.
	assert.equal(agy.remainingUsdByModel!["claude-gpt"], 0);
	assert.ok(agy.remainingUsdByModel!.gemini! > 0);
	// Without an exhausted window there is no list.
	const open = usageReport(snapshots(reading(READ_AT, 0.5)), MODEL, DEFAULT_GUARD_CONFIG, undefined, NOW, true, "UTC", dollars);
	assert.equal(open.dollars!.providers.antigravity!.exhausted, undefined);
	assert.equal(dollarsSummary(open.limits, inputs).providers.antigravity!.remainingUsdByModel!["claude-gpt"], undefined);
});

test("an Antigravity window at or over 95% warns once per window and reset cycle", () => {
	const config = { ...DEFAULT_GUARD_CONFIG, enabled: true };
	const first = antigravityWarnings(snapshots(reading(READ_AT, 0.04)), config, new Set(), NOW);
	assert.deepEqual(first.map((warning) => warning.entry.label), ["5h-claude-gpt"]);
	assert.match(first[0]!.message, /Antigravity 5h-claude-gpt \(agy jobs on its models\) is at 96%/);
	assert.match(first[0]!.message, /does not limit your own model/);
	const fired = new Set([first[0]!.key]);
	assert.deepEqual(antigravityWarnings(snapshots(), config, fired, NOW), [], "the same cycle, now full, stays quiet");
	// The next cycle warns again.
	const next = reading(READ_AT, 0);
	next.windows[3]!.reset_at = "2026-11-24T06:18:42Z";
	assert.equal(antigravityWarnings(snapshots(next), config, fired, NOW).length, 1);
	assert.match(antigravityWarnings(snapshots(), config, new Set(), NOW)[0]!.message, /is exhausted \(100% used\)/);
	// Below 95%, stale, past its reset, or with warnings off: nothing.
	assert.deepEqual(antigravityWarnings(snapshots(reading(READ_AT, 0.06)), config, new Set(), NOW), []);
	const late = READ_MS + STALE_READING_MS + 60_000;
	assert.deepEqual(antigravityWarnings(snapshots(reading(), late), config, new Set(), late), []);
	assert.deepEqual(antigravityWarnings(snapshots(), config, new Set(), Date.parse(FIVE_RESET) + 1), []);
	assert.deepEqual(antigravityWarnings(snapshots(), DEFAULT_GUARD_CONFIG, new Set(), NOW), []);
});

test("an Antigravity notice stays in requests for any model until its window resets", () => {
	const warning = antigravityWarnings(snapshots(), { ...DEFAULT_GUARD_CONFIG, enabled: true }, new Set(), NOW)[0]!;
	assert.equal(warningApplies(warning.details, MODEL, NOW), true);
	assert.equal(warningApplies(warning.details, { provider: "opencode-go", id: "glm" }, NOW), true);
	assert.equal(warningApplies(warning.details, MODEL, Date.parse(FIVE_RESET)), false);
});

test("agy-quota reads every 5 minutes, so a reading goes stale after 20 minutes and Pi reads the file every minute", () => {
	assert.equal(STALE_READING_MS, 20 * 60_000);
	assert.deepEqual(LIMIT_POLLERS.antigravity!.interval({} as never), { normalMs: 60_000, hotMs: 60_000 });
});

const made: string[] = [];
after(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

function session() {
	const dir = mkdtempSync(join(tmpdir(), "agy-guard-"));
	made.push(dir);
	const configFile = join(dir, "pi-extras.json");
	saveGuardConfig({ enabled: true }, configFile);
	const store = createLimitStore();
	const [[, snapshot]] = snapshots();
	store.set("antigravity", snapshot);
	const entries: Array<{ type: string; customType: string; data: unknown }> = [];
	const sent: unknown[] = [];
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const pi = {
		on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, handler),
		sendMessage: (message: unknown) => sent.push(message),
		appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
		registerTool() {}, registerCommand() {},
	};
	const dollars = createDollarsCollector({ agentDir: dir, configFile, fetch: async () => { throw new TypeError("no network in tests"); } });
	usageGuard(pi as never, { store, configFile, now: () => NOW, dollars });
	const ctx = { model: MODEL, isIdle: () => true, sessionManager: { getEntries: () => entries }, ui: { notify() {} } };
	const request = async () => ((await handlers.get("context")!({ messages: [] }, ctx)) as { messages: Array<{ content?: string }> }).messages;
	return { handlers, ctx, entries, sent, request };
}

test("a session that ran an agy command gets the Antigravity warning once; other sessions do not", async () => {
	const quiet = session();
	await quiet.handlers.get("session_start")!({}, quiet.ctx);
	await quiet.handlers.get("tool_call")!({ toolName: "bash", input: { command: "agy-quota show" } }, quiet.ctx);
	assert.deepEqual(await quiet.request(), []);

	const agy = session();
	await agy.handlers.get("session_start")!({}, agy.ctx);
	await agy.handlers.get("tool_call")!({ toolName: "shell_job_start", input: { command: "cd /x && ~/.local/bin/agy -p 'fix it' --model gemini-4-neon" } }, agy.ctx);
	const messages = await agy.request();
	assert.equal(messages.length, 1);
	assert.match(messages[0]!.content ?? "", /Antigravity 5h-claude-gpt/);
	await agy.handlers.get("turn_end")!({ toolResults: [] }, agy.ctx);
	assert.equal(agy.sent.length, 1);
	assert.deepEqual(await agy.request(), [], "once per window and reset");

	// A resumed session remembers both the agy run and the fired key.
	const resumed = session();
	resumed.entries.push(...agy.entries);
	await resumed.handlers.get("session_start")!({}, resumed.ctx);
	assert.deepEqual(await resumed.request(), []);
	const marked = session();
	marked.entries.push(...agy.entries.filter((entry) => (entry.data as { agy?: boolean }).agy));
	await marked.handlers.get("session_start")!({}, marked.ctx);
	assert.equal((await marked.request()).length, 1);
});

test("runsAgy knows an agy command from agy-quota, a log file or another tool", async () => {
	const { runsAgy } = await import("../extensions/usage-guard.ts");
	for (const command of ["agy -p /quota", "cd /x && agy -p 'hi'", "~/.local/bin/agy --model neon", "(agy)", "FOO=1 agy"]) {
		assert.equal(runsAgy("bash", { command }), true, command);
	}
	for (const command of ["agy-quota poll", "cat agy.log", "ls ~/dev/agy-quota/", "magy -p", "echo xagy"]) {
		assert.equal(runsAgy("bash", { command }), false, command);
	}
	assert.equal(runsAgy("read", { command: "agy -p x" }), false);
	assert.equal(runsAgy("bash", {}), false);
});
