import { after, test } from "node:test";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LimitSnapshot } from "../lib/limit-store.ts";
import { createDollarsCollector } from "../lib/usage-dollars/collect.ts";
import { entryDollars } from "../lib/usage-dollars/core.ts";

// The test runner sets PI_OFFLINE=1; these tests fake fetch, and the offline test sets it again.
delete process.env.PI_OFFLINE;

const TZ = "America/Chicago";
const NOW = Date.UTC(2026, 9, 10, 17);
const HOUR = 3_600_000;
const KEY = "read-key-for-tests-0123456789";

const made: string[] = [];
after(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

function agentDir(config: unknown): string {
	const dir = mkdtempSync(join(tmpdir(), "dollars-agent-"));
	made.push(dir);
	mkdirSync(join(dir, "sessions", "--cwd--"), { recursive: true });
	writeFileSync(join(dir, "pi-extras.json"), JSON.stringify({ usageDollars: config }));
	writeFileSync(join(dir, "read-key"), `${KEY}\n`);
	const turn = (provider: string, model: string, cost: number, id: string) => JSON.stringify({
		type: "message", timestamp: new Date(NOW - HOUR).toISOString(),
		message: { role: "assistant", provider, model, responseId: id, timestamp: NOW - HOUR, usage: { totalTokens: 1, cost: { total: cost } } },
	});
	writeFileSync(join(dir, "sessions", "--cwd--", "s.jsonl"),
		[turn("anthropic", "claude-opus-5-5", 10, "a"), turn("opencode-go", "deepseek-v4.1-flash", 0.5, "b")].join("\n") + "\n");
	return dir;
}

const HA = {
	cost_today_usd: 99,
	five_hour: { pct_used: 20, spend_usd: 100, implied_limit_usd: 500, resets_at: new Date(NOW + HOUR).toISOString() },
	updated_at_epoch: NOW / 1000,
};

function context(patch: Partial<Parameters<ReturnType<typeof createDollarsCollector>["collect"]>[0]> = {}) {
	return {
		snapshots: [] as Array<[string, LimitSnapshot]>,
		model: { provider: "anthropic", id: "claude-opus-5-5" },
		scopedModels: [{ provider: "opencode-go", id: "glm-5.3" }, { provider: "anthropic", id: "claude-opus-5-5" }],
		getApiKey: async () => undefined,
		now: NOW,
		...patch,
	};
}

test("collects local spend, Tokenfold and the OpenCode Go models agents can pick", async () => {
	const dir = agentDir({ tokenfold: { url: "https://t.example", keyFile: join("~", "never-used") } });
	// The key file named in settings is used; point it at the test file.
	writeFileSync(join(dir, "pi-extras.json"), JSON.stringify({ usageDollars: { tokenfold: { url: "https://t.example", keyFile: join(dir, "read-key") } } }));
	const calls: string[] = [];
	const collector = createDollarsCollector({
		agentDir: dir, timeZone: TZ,
		fetch: async (url) => { calls.push(String(url)); return new Response(JSON.stringify(HA)); },
	});
	const { inputs, notes } = await collector.collect(context());
	assert.deepEqual(calls, ["https://t.example/api/ha"]);
	assert.equal(inputs.tokenfold?.costTodayUsd, 99);
	assert.deepEqual(inputs.today?.byProvider, { anthropic: 10, "opencode-go": 0.5 });
	assert.equal(inputs.spend?.({ provider: "anthropic", sinceMs: 0, untilMs: NOW }), 10);
	assert.deepEqual(inputs.openCodeGo, { plan: "go", caps: {}, models: ["glm-5.3", "deepseek-v4.1-flash"] });
	assert.deepEqual(notes, []);
	// A second collect within the cache time does not call Tokenfold again.
	await collector.collect(context({ now: NOW + 1000 }));
	assert.equal(calls.length, 1);
	// A forced refresh does.
	await collector.collect(context({ now: NOW + 2000, force: true }));
	assert.equal(calls.length, 2);
});

test("without Tokenfold settings the notes say the Claude figures are this machine's", async () => {
	const collector = createDollarsCollector({ agentDir: agentDir({}), timeZone: TZ, fetch: async () => { throw new Error("no network in tests"); } });
	const { inputs, notes } = await collector.collect(context());
	assert.equal(inputs.tokenfold, undefined);
	assert.ok(notes.some((note) => /Tokenfold is not set up/.test(note)));
});

test("a Tokenfold failure becomes a note, and a missing key file is named without its path", async () => {
	const dir = agentDir({ tokenfold: { url: "https://t.example", keyFile: "/nonexistent/key" } });
	const collector = createDollarsCollector({ agentDir: dir, timeZone: TZ, fetch: async () => new Response("", { status: 401 }) });
	const missing = await collector.collect(context());
	assert.ok(missing.notes.some((note) => /key file/.test(note) && !note.includes("/nonexistent")));
	writeFileSync(join(dir, "pi-extras.json"), JSON.stringify({ usageDollars: { tokenfold: { url: "https://t.example", keyFile: join(dir, "read-key") } } }));
	const refused = await collector.collect(context({ force: true }));
	assert.ok(refused.notes.some((note) => /HTTP 401/.test(note)));
});

test("OpenRouter's key endpoint is read only when there is an OpenRouter key", async () => {
	const calls: string[] = [];
	const collector = createDollarsCollector({
		agentDir: agentDir({}), timeZone: TZ,
		fetch: async (url) => { calls.push(String(url)); return new Response(JSON.stringify({ data: { usage_daily: 2 } })); },
	});
	await collector.collect(context());
	assert.equal(calls.length, 0);
	const openrouter: Array<[string, LimitSnapshot]> = [["openrouter", { atMs: NOW, source: "poll", entries: [{ label: "", kind: "credits", balanceUsd: 5 }] }]];
	const { inputs } = await collector.collect(context({ snapshots: openrouter, getApiKey: async (provider: string) => (provider === "openrouter" ? "or-key" : undefined), force: true }));
	assert.deepEqual(calls, ["https://openrouter.ai/api/v1/key"]);
	assert.equal(inputs.openRouterKey?.usageDailyUsd, 2);
});

test("PI_OFFLINE stops the Tokenfold and OpenRouter fetches, also for a usage call", async (t) => {
	process.env.PI_OFFLINE = "true";
	t.after(() => { delete process.env.PI_OFFLINE; });
	const dir = agentDir({});
	writeFileSync(join(dir, "pi-extras.json"), JSON.stringify({ usageDollars: { tokenfold: { url: "https://t.example", keyFile: join(dir, "read-key") } } }));
	const calls: string[] = [];
	const collector = createDollarsCollector({
		agentDir: dir, timeZone: TZ,
		fetch: async (url) => { calls.push(String(url)); return new Response(JSON.stringify(HA)); },
	});
	const openrouter: Array<[string, LimitSnapshot]> = [["openrouter", { atMs: NOW, source: "poll", entries: [{ label: "", kind: "credits", balanceUsd: 5 }] }]];
	const { inputs, notes } = await collector.collect(context({ snapshots: openrouter, getApiKey: async () => "or-key", force: true }));
	assert.deepEqual(calls, []);
	assert.equal(inputs.tokenfold, undefined);
	assert.equal(inputs.openRouterKey, undefined);
	assert.ok(notes.some((note) => /PI_OFFLINE/.test(note)));
	// PI_OFFLINE=0 is online, as in Pi.
	process.env.PI_OFFLINE = "0";
	await collector.collect(context({ snapshots: openrouter, getApiKey: async () => "or-key", force: true }));
	assert.deepEqual(calls.sort(), ["https://openrouter.ai/api/v1/key", "https://t.example/api/ha"]);
});

test("meter readings anchor the day in a shared file, and later readings measure today's spend", async () => {
	const dir = agentDir({});
	const meter = (usedUsd: number): Array<[string, LimitSnapshot]> =>
		[["anthropic", { atMs: NOW, source: "poll", entries: [{ label: "", kind: "budget", usedUsd, limitUsd: 2000 }] }]];
	const first = createDollarsCollector({ agentDir: dir, timeZone: TZ, fetch: async () => new Response("{}") });
	first.observe(meter(1100), NOW);
	// Another process reads the same anchor.
	const second = createDollarsCollector({ agentDir: dir, timeZone: TZ, fetch: async () => new Response("{}") });
	const { inputs } = await second.collect(context({ snapshots: meter(1130), now: NOW + HOUR }));
	assert.deepEqual(inputs.meterToday, { anthropic: { spentUsd: 30, sinceMs: NOW, atMs: NOW } });
	const stored = JSON.parse(readFileSync(join(dir, "usage-dollars", "meter-day.json"), "utf8"));
	assert.deepEqual(stored.anthropic, { date: "2026-10-10", usedUsd: 1100, atMs: NOW });
});

test("another process's older meter reading that is lower becomes the day anchor", async () => {
	const dir = agentDir({});
	const meter = (usedUsd: number, sampledMs: number): Array<[string, LimitSnapshot]> =>
		[["anthropic", { atMs: NOW, source: "poll", entries: [{ label: "", kind: "budget", usedUsd, limitUsd: 2000, sampledMs }] }]];
	const later = createDollarsCollector({ agentDir: dir, timeZone: TZ, fetch: async () => new Response("{}") });
	const earlier = createDollarsCollector({ agentDir: dir, timeZone: TZ, fetch: async () => new Response("{}") });
	// The first reading of the day: 20 USD at NOW. Then a stored snapshot sampled an hour before it shows 15.
	later.observe(meter(20, NOW), NOW);
	earlier.observe(meter(15, NOW - HOUR), NOW);
	const stored = JSON.parse(readFileSync(join(dir, "usage-dollars", "meter-day.json"), "utf8"));
	assert.deepEqual(stored.anthropic, { date: "2026-10-10", usedUsd: 15, atMs: NOW - HOUR });
	// "Spent today" counts the 5 USD from the older reading, not the whole month's total.
	const { inputs } = await later.collect(context({ snapshots: meter(20, NOW), now: NOW }));
	assert.deepEqual(inputs.meterToday, { anthropic: { spentUsd: 5, sinceMs: NOW - HOUR, atMs: NOW } });
});

test("another process's older meter reading that is higher leaves the day anchor alone", async () => {
	const dir = agentDir({});
	const meter = (usedUsd: number, sampledMs: number): Array<[string, LimitSnapshot]> =>
		[["anthropic", { atMs: NOW, source: "poll", entries: [{ label: "", kind: "budget", usedUsd, limitUsd: 2000, sampledMs }] }]];
	const later = createDollarsCollector({ agentDir: dir, timeZone: TZ, fetch: async () => new Response("{}") });
	const earlier = createDollarsCollector({ agentDir: dir, timeZone: TZ, fetch: async () => new Response("{}") });
	later.observe(meter(15, NOW), NOW);
	earlier.observe(meter(20, NOW - HOUR), NOW);
	const stored = JSON.parse(readFileSync(join(dir, "usage-dollars", "meter-day.json"), "utf8"));
	assert.deepEqual(stored.anthropic, { date: "2026-10-10", usedUsd: 15, atMs: NOW });
	const { inputs } = await later.collect(context({ snapshots: meter(15, NOW), now: NOW }));
	assert.deepEqual(inputs.meterToday, { anthropic: { spentUsd: 0, sinceMs: NOW, atMs: NOW } });
});

test("a meter that grows slower than claude-code's list-price spend reports the ratio end to end", async () => {
	const dir = agentDir({});
	// claude-code spend between the first meter reading (NOW - HOUR, fixture spend lands then too) and the latest (NOW).
	const turn = (cost: number, id: string, atMs: number) => JSON.stringify({
		type: "message", timestamp: new Date(atMs).toISOString(),
		message: { role: "assistant", provider: "claude-code", model: "claude-fable-5-2", responseId: id, timestamp: atMs, usage: { totalTokens: 1, cost: { total: cost } } },
	});
	writeFileSync(join(dir, "sessions", "--cwd--", "cc.jsonl"), [turn(30, "c1", NOW - HOUR / 2), turn(10, "c2", NOW - HOUR / 4)].join("\n") + "\n");
	const meter = (usedUsd: number, atMs: number): Array<[string, LimitSnapshot]> =>
		[["anthropic", { atMs, source: "poll", entries: [{ label: "", kind: "budget", usedUsd, limitUsd: 2000 }] }]];
	const collector = createDollarsCollector({ agentDir: dir, timeZone: TZ, fetch: async () => new Response("{}") });
	collector.observe(meter(1000, NOW - HOUR + 1), NOW - HOUR + 1);
	const snapshots = meter(1030.4, NOW);
	const { inputs } = await collector.collect(context({ snapshots, now: NOW }));
	const dollars = entryDollars("anthropic", snapshots[0]![1].entries[0]!, inputs);
	assert.equal(dollars?.basis, "meter");
	if (dollars?.basis !== "meter") return;
	// 30.40 on the meter per 40 at list price; the fixture's 10 USD at NOW - HOUR came before the first reading.
	assert.equal(dollars.meterSpentTodayUsd, 30.4);
	assert.equal(dollars.meterPerListDollar, 0.76);
	assert.match(String(dollars.note), /76% of list price/);
	assert.match(String(dollars.note), /\$10\.00 at list price \(about \$7\.60 on the meter\)/);
});

test("a meter reading taken before local midnight does not anchor today", async () => {
	const dir = agentDir({});
	const meter = (usedUsd: number, atMs: number): Array<[string, LimitSnapshot]> =>
		[["anthropic", { atMs, source: "poll", entries: [{ label: "", kind: "budget", usedUsd, limitUsd: 2000 }] }]];
	const collector = createDollarsCollector({ agentDir: dir, timeZone: TZ, fetch: async () => new Response("{}") });
	// 17:00 UTC is noon in Chicago; a snapshot from 20 hours earlier is yesterday's.
	collector.observe(meter(1000, NOW - 20 * HOUR), NOW);
	collector.observe(meter(1100, NOW - HOUR), NOW);
	const { inputs } = await collector.collect(context({ snapshots: meter(1130, NOW), now: NOW }));
	assert.deepEqual(inputs.meterToday, { anthropic: { spentUsd: 30, sinceMs: NOW - HOUR, atMs: NOW } });
});

test("OpenRouter is not asked without an OpenRouter snapshot, and Tokenfold is asked once for concurrent calls", async () => {
	const dir = agentDir({});
	writeFileSync(join(dir, "pi-extras.json"), JSON.stringify({ usageDollars: { tokenfold: { url: "https://t.example", keyFile: join(dir, "read-key") } } }));
	const calls: string[] = [];
	const collector = createDollarsCollector({
		agentDir: dir, timeZone: TZ,
		fetch: async (url) => { calls.push(String(url)); return new Response(JSON.stringify(HA)); },
	});
	const withKey = { getApiKey: async () => "or-key" };
	await Promise.all([collector.collect(context(withKey)), collector.collect(context(withKey))]);
	assert.deepEqual(calls, ["https://t.example/api/ha"]);
});

test("a window's implied size is kept for the start of the next cycle", async () => {
	const dir = agentDir({});
	const window = (usedPct: number, resetMs: number): Array<[string, LimitSnapshot]> =>
		[["anthropic", { atMs: NOW, source: "poll", entries: [{ label: "5h", key: "five_hour", usedPct, windowSeconds: 18000, resetMs }] }]];
	const collector = createDollarsCollector({ agentDir: dir, timeZone: TZ, fetch: async () => new Response("{}") });
	// $10 of local spend at 20% gives a $50 window.
	await collector.collect(context({ snapshots: window(20, NOW + HOUR) }));
	const later = createDollarsCollector({ agentDir: dir, timeZone: TZ, fetch: async () => new Response("{}") });
	const { inputs } = await later.collect(context({ snapshots: window(1, NOW + 6 * HOUR), now: NOW + 2 * HOUR }));
	assert.deepEqual(inputs.lastSizes?.["anthropic|five_hour"], { limitUsd: 50, atMs: NOW, source: "local" });
});

/** Anthropic turns at the given times, with their list-price cost. */
function agentDirWithTurns(turns: Array<[atMs: number, cost: number]>): string {
	const dir = agentDir({});
	const lines = turns.map(([atMs, cost], index) => JSON.stringify({
		type: "message", timestamp: new Date(atMs).toISOString(),
		message: { role: "assistant", provider: "anthropic", model: "claude-opus-5-5", responseId: `t${index}`, timestamp: atMs, usage: { totalTokens: 1, cost: { total: cost } } },
	}));
	writeFileSync(join(dir, "sessions", "--cwd--", "s.jsonl"), lines.join("\n") + "\n");
	return dir;
}

const weekly = (usedPct: number, atMs: number, resetMs = NOW + 3 * 24 * HOUR): Array<[string, LimitSnapshot]> =>
	[["anthropic", { atMs, source: "poll", entries: [{ label: "7d", key: "seven_day", usedPct, windowSeconds: 7 * 86400, resetMs }] }]];
const MIN = 60_000;
const noFetch = async () => new Response("{}");

test("polls record window readings, so a granted reset starts at the poll that saw it", async () => {
	// $10 before the grant, $4 after it.
	const dir = agentDirWithTurns([[NOW - 3 * HOUR, 10], [NOW - 30 * MIN, 4]]);
	const poller = createDollarsCollector({ agentDir: dir, timeZone: TZ, fetch: noFetch });
	// The poll hook only observes; no usage call happens until later.
	poller.observe(weekly(97, NOW - HOUR - 5 * MIN), NOW - HOUR - 5 * MIN);
	poller.observe(weekly(0, NOW - HOUR), NOW - HOUR);
	poller.observe(weekly(1, NOW - 55 * MIN), NOW - 55 * MIN);
	// Another process shares the readings file.
	const later = createDollarsCollector({ agentDir: dir, timeZone: TZ, fetch: noFetch });
	const { inputs, notes } = await later.collect(context({ snapshots: weekly(8, NOW), now: NOW }));
	assert.equal(inputs.resetEvidence?.["anthropic|seven_day"]?.grant?.startMs, NOW - HOUR);
	// $4 at 8% is a $50 window; from the cycle start it would read $175.
	assert.deepEqual(inputs.lastSizes?.["anthropic|seven_day"], { limitUsd: 50, atMs: NOW, source: "local" });
	assert.deepEqual(notes, ["Tokenfold is not set up (usageDollars.tokenfold in pi-extras.json), so Claude window dollars count this machine's spend only."]);
});

test("a granted reset found after a long gap in the readings keeps no size", async () => {
	const dir = agentDirWithTurns([[NOW - 3 * HOUR, 10], [NOW - 30 * MIN, 4]]);
	const collector = createDollarsCollector({ agentDir: dir, timeZone: TZ, fetch: noFetch });
	collector.observe(weekly(97, NOW - 5 * HOUR), NOW - 5 * HOUR);
	collector.observe(weekly(0, NOW - HOUR), NOW - HOUR);
	const { inputs } = await collector.collect(context({ snapshots: weekly(8, NOW), now: NOW }));
	assert.equal(inputs.resetEvidence?.["anthropic|seven_day"]?.grant?.approximate, true);
	assert.equal(inputs.lastSizes?.["anthropic|seven_day"], undefined);
});

test("sizes kept before granted resets were handled are not used", async () => {
	const dir = agentDirWithTurns([[NOW - HOUR, 1]]);
	mkdirSync(join(dir, "usage-dollars"), { recursive: true });
	writeFileSync(join(dir, "usage-dollars", "window-sizes.json"),
		JSON.stringify({ "anthropic|seven_day": { limitUsd: 52051, atMs: NOW - HOUR, source: "tokenfold" } }));
	const collector = createDollarsCollector({ agentDir: dir, timeZone: TZ, fetch: noFetch });
	const { inputs } = await collector.collect(context({ snapshots: weekly(1, NOW), now: NOW }));
	assert.equal(inputs.lastSizes?.["anthropic|seven_day"], undefined);
});

test("a state file that cannot be saved becomes a note", async () => {
	const dir = agentDirWithTurns([[NOW - HOUR, 1]]);
	// A directory in the file's place makes the rename fail.
	mkdirSync(join(dir, "usage-dollars", "window-readings.json", "blocker"), { recursive: true });
	const collector = createDollarsCollector({ agentDir: dir, timeZone: TZ, fetch: noFetch });
	const { notes } = await collector.collect(context({ snapshots: weekly(10, NOW), now: NOW }));
	assert.ok(notes.some((note) => /window-readings\.json/.test(note) && /granted resets/.test(note)), notes.join(" | "));
});

test("a failing meter observer does not stop the window readings, and the report says so", async () => {
	const dir = agentDirWithTurns([[NOW - 30 * MIN, 4]]);
	const collector = createDollarsCollector({ agentDir: dir, timeZone: TZ, fetch: noFetch });
	collector.observe(weekly(97, NOW - 10 * MIN), NOW - 10 * MIN);
	collector.observe(weekly(0, NOW - 5 * MIN), NOW - 5 * MIN);
	// The first read of the entries (the meter observer's) throws; later reads work.
	const [[provider, snapshot]] = weekly(1, NOW);
	let reads = 0;
	const flaky = { atMs: snapshot.atMs, source: snapshot.source, get entries() {
		reads += 1;
		if (reads === 1) throw new Error("synthetic meter failure");
		return snapshot.entries;
	} } as LimitSnapshot;
	const { inputs, notes } = await collector.collect(context({ snapshots: [[provider, flaky]], now: NOW }));
	assert.equal(inputs.resetEvidence?.["anthropic|seven_day"]?.grant?.startMs, NOW - 5 * MIN);
	assert.ok(notes.some((note) => /meter readings/.test(note)), notes.join(" | "));
	// The next good observation clears the note.
	const again = await collector.collect(context({ snapshots: weekly(2, NOW + MIN), now: NOW + MIN, force: true }));
	assert.ok(!again.notes.some((note) => /meter readings/.test(note)), again.notes.join(" | "));
});

function runNode(script: string, args: string[]): Promise<{ code: number | null; stderr: string }> {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, ["--input-type=module", "-e", script, ...args], { stdio: ["ignore", "ignore", "pipe"] });
		let stderr = "";
		child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
		child.on("close", (code) => resolve({ code, stderr }));
	});
}

test("Pi processes that observe at the same time keep each other's meter anchors and window readings", async () => {
	const dir = agentDir({});
	const module = new URL("../lib/usage-dollars/collect.ts", import.meta.url).href;
	const script = `const { createDollarsCollector } = await import(${JSON.stringify(module)});
const [agentDir, id, now] = process.argv.slice(1);
const collector = createDollarsCollector({ agentDir, timeZone: ${JSON.stringify(TZ)}, fetch: async () => new Response("{}") });
const { readFileSync } = await import("node:fs");
const { join } = await import("node:path");
const files = ["meter-day.json", "window-readings.json"].map((name) => join(agentDir, "usage-dollars", name));
const keysIn = (file) => { try { return Object.keys(JSON.parse(readFileSync(file, "utf8"))); } catch { return []; } };
// A key that any process saw saved must never go missing: only a write from a stale read removes one.
const seen = files.map(() => new Set());
const check = () => files.forEach((file, index) => {
	const now = new Set(keysIn(file));
	for (const key of seen[index]) if (!now.has(key)) { console.error("lost " + key + " from " + file); process.exit(3); }
	for (const key of now) seen[index].add(key);
});
const mine = (file) => keysIn(file).filter((key) => key.startsWith(id + "-")).length;
// A poll skips a lock busy for over 100 ms and records at a later poll, so poll until this process's readings are saved.
for (let pass = 0; pass < 50 && (pass < 3 || files.some((file) => mine(file) < 30)); pass++) for (let i = 0; i < 30; i++) {
	const atMs = Number(now);
	collector.observe([[id + "-" + i, { atMs, source: "poll", entries: [
		{ label: "", kind: "budget", usedUsd: 1, limitUsd: 10 },
		{ label: "7d", key: "seven_day", usedPct: 10, resetMs: atMs + 3600000 },
	] }]], atMs);
	check();
}`;
	const results = await Promise.all(["a", "b", "c", "d"].map((id) => runNode(script, [dir, id, String(NOW)])));
	for (const result of results) assert.equal(result.code, 0, result.stderr);
	const anchors = JSON.parse(readFileSync(join(dir, "usage-dollars", "meter-day.json"), "utf8"));
	const readings = JSON.parse(readFileSync(join(dir, "usage-dollars", "window-readings.json"), "utf8"));
	assert.equal(Object.keys(anchors).length, 120, "every provider's first reading of the day is kept");
	assert.equal(Object.keys(readings).length, 120, "every window's reading is kept");
});

test("a state file whose lock another live process keeps becomes a note", async () => {
	const dir = agentDirWithTurns([[NOW - HOUR, 1]]);
	mkdirSync(join(dir, "usage-dollars"), { recursive: true });
	writeFileSync(join(dir, "usage-dollars", "window-readings.json.lock"), String(process.pid));
	const collector = createDollarsCollector({ agentDir: dir, timeZone: TZ, fetch: noFetch });
	const { notes } = await collector.collect(context({ snapshots: weekly(10, NOW), now: NOW }));
	assert.ok(notes.some((note) => /window-readings\.json/.test(note)), notes.join(" | "));
	assert.equal(readFileSync(join(dir, "usage-dollars", "window-readings.json.lock"), "utf8"), String(process.pid), "the holder's lock is left alone");
});

const meterAndWeekly = (usedUsd: number, usedPct: number, atMs: number): Array<[string, LimitSnapshot]> =>
	[["anthropic", { atMs, source: "poll", entries: [
		{ label: "", kind: "budget", usedUsd, limitUsd: 2000 },
		{ label: "7d", key: "seven_day", usedPct, windowSeconds: 7 * 86400, resetMs: NOW + 3 * 24 * HOUR },
	] }]];

function holdLocks(dir: string, ...names: string[]): void {
	mkdirSync(join(dir, "usage-dollars"), { recursive: true });
	for (const name of names) writeFileSync(join(dir, "usage-dollars", `${name}.lock`), String(process.pid));
}

test("an observation with nothing new takes no lock, and a busy lock never stalls a poll", async () => {
	const dir = agentDirWithTurns([[NOW - HOUR, 1]]);
	const collector = createDollarsCollector({ agentDir: dir, timeZone: TZ, fetch: noFetch });
	collector.observe(meterAndWeekly(1100, 10, NOW - MIN), NOW - MIN);
	// Another live session holds both locks, as a suspended Pi would.
	holdLocks(dir, "meter-day.json", "window-readings.json");
	const same = Date.now();
	collector.observe(meterAndWeekly(1100, 10, NOW - MIN), NOW);
	// Well under the 100 ms skip and the old 3 s wait, with room for a loaded machine.
	assert.ok(Date.now() - same < 500, "nothing new: no lock and no wait");
	const quiet = await collector.collect(context({ snapshots: meterAndWeekly(1100, 10, NOW - MIN), now: NOW }));
	assert.ok(!quiet.notes.some((note) => /meter-day|window-readings/.test(note)), quiet.notes.join(" | "));
	const changed = Date.now();
	collector.observe(meterAndWeekly(1150, 12, NOW), NOW);
	assert.ok(Date.now() - changed < 1_000, `a busy lock is skipped quickly, not waited for (${Date.now() - changed} ms)`);
	const { notes } = await collector.collect(context({ snapshots: meterAndWeekly(1150, 12, NOW), now: NOW }));
	assert.ok(notes.some((note) => /window-readings\.json/.test(note)), notes.join(" | "));
});

test("the note for a busy lock clears when the file already holds the reading", async () => {
	const dir = agentDirWithTurns([[NOW - HOUR, 1]]);
	const first = createDollarsCollector({ agentDir: dir, timeZone: TZ, fetch: noFetch });
	holdLocks(dir, "window-readings.json");
	first.observe(weekly(10, NOW - MIN), NOW - MIN);
	rmSync(join(dir, "usage-dollars", "window-readings.json.lock"));
	// Another session records the same reading.
	createDollarsCollector({ agentDir: dir, timeZone: TZ, fetch: noFetch }).observe(weekly(10, NOW - MIN), NOW - MIN);
	const { notes } = await first.collect(context({ snapshots: weekly(10, NOW - MIN), now: NOW }));
	assert.ok(!notes.some((note) => /window-readings\.json/.test(note)), notes.join(" | "));
});

test("a lock that frees soon gets the write on a later try, and the thread never blocks meanwhile", async () => {
	const dir = agentDirWithTurns([[NOW - HOUR, 1]]);
	const collector = createDollarsCollector({ agentDir: dir, timeZone: TZ, fetch: noFetch });
	holdLocks(dir, "window-readings.json");
	let ticks = 0;
	const timer = setInterval(() => { ticks++; }, 5);
	const started = Date.now();
	collector.observe(weekly(10, NOW - MIN), NOW - MIN);
	assert.ok(Date.now() - started < 500, "observe returns at once");
	setTimeout(() => rmSync(join(dir, "usage-dollars", "window-readings.json.lock")), 60);
	const { notes } = await collector.collect(context({ snapshots: weekly(10, NOW - MIN), now: NOW }));
	clearInterval(timer);
	assert.ok(ticks >= 3, `timers ran while the lock was busy (${ticks})`);
	assert.ok(!notes.some((note) => /window-readings\.json/.test(note)), notes.join(" | "));
	const saved = JSON.parse(readFileSync(join(dir, "usage-dollars", "window-readings.json"), "utf8"));
	assert.ok(saved["anthropic|seven_day"], JSON.stringify(saved));
});

test("non-ENOENT state read errors preserve the existing file instead of wiping it", async () => {
	const dir = agentDirWithTurns([[NOW - HOUR, 1]]);
	mkdirSync(join(dir, "usage-dollars"), { recursive: true });
	const readingsFile = join(dir, "usage-dollars", "window-readings.json");
	const broken = '{"anthropic|seven_day": {corrupted';
	writeFileSync(readingsFile, broken);
	const collector = createDollarsCollector({ agentDir: dir, timeZone: TZ, fetch: noFetch });
	const { notes } = await collector.collect(context({ snapshots: weekly(10, NOW), now: NOW }));
	assert.equal(readFileSync(readingsFile, "utf8"), broken, "corrupted state file must not be overwritten");
	assert.ok(notes.some((note) => /window-readings\.json/.test(note)), notes.join(" | "));
});
