import { after, test } from "node:test";
import { createDollarsCollector } from "../lib/usage-dollars/collect.ts";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLimitStore, type LimitStore } from "../lib/limit-store.ts";
import { parseProxyQuota, type LimitEntry } from "../lib/status-plus-logic.ts";
import { rowKind } from "../lib/tool-row.ts";
import usageGuard, { GUARD_CUSTOM_TYPE, loadGuardConfig, parseBudgetArgs, saveGuardConfig } from "../extensions/usage-guard.ts";
import { openaiLogin } from "./support/plan-login.ts";
import { noteAnthropicApiKey } from "../lib/plan-billing.ts";

const NOW = 1_800_000_000_000;
const RESET = NOW + 3_600_000;

const made: string[] = [];
/** A temp folder that the closing hook removes, so a full run leaves nothing behind. */
function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	made.push(dir);
	return dir;
}
after(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });
// An empty agy-quota folder: a real one on this machine would add Antigravity reads to every report.
process.env.AGY_QUOTA_STATE_DIR = tempDir("usage-guard-agy-");

interface Sent { content: string; deliverAs?: string; triggerTurn?: boolean; details?: unknown }
interface FakePi {
	handlers: Map<string, (event: unknown, ctx: unknown) => Promise<void> | void>;
	sent: Sent[];
	entries: Array<{ type: string; customType: string; data: unknown }>;
	tool?: { name: string; execute: (id: string, params: unknown, signal: unknown, update: unknown, ctx: unknown) => Promise<{ content: Array<{ text: string }>; details: unknown }> };
	command?: { handler: (args: string, ctx: unknown) => Promise<void> };
}

function fakePi(): FakePi {
	const pi: FakePi = { handlers: new Map(), sent: [], entries: [] };
	Object.assign(pi, {
		on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) => pi.handlers.set(name, handler),
		sendMessage: (message: { content: string; details?: unknown }, options: { deliverAs?: string; triggerTurn?: boolean }) =>
			pi.sent.push({ content: message.content, deliverAs: options.deliverAs, triggerTurn: options.triggerTurn, details: message.details }),
		appendEntry: (customType: string, data: unknown) => pi.entries.push({ type: "custom", customType, data }),
		registerTool: (tool: FakePi["tool"]) => { pi.tool = tool; },
		registerCommand: (_name: string, command: FakePi["command"]) => { pi.command = command; },
	});
	return pi;
}

async function request(pi: FakePi, ctx: unknown, messages: unknown[] = []): Promise<any> {
	return await pi.handlers.get("context")!({ messages }, ctx);
}

/** The turn end that shows and records what the request before it carried. */
async function endTurn(pi: FakePi, ctx: unknown): Promise<void> {
	await pi.handlers.get("turn_end")!({ toolResults: [] }, ctx);
}

function fakeCtx(pi: FakePi, model: { provider: string; id: string }, idle = true) {
	const notices: string[] = [];
	return {
		notices,
		model,
		isIdle: () => idle,
		sessionManager: { getEntries: () => pi.entries },
		ui: { notify: (text: string) => notices.push(text) },
	};
}

function anthropicSnapshot(store: LimitStore, sevenPct: number, fablePct = 10): void {
	const entries: LimitEntry[] = [
		{ label: "5h", key: "five_hour", usedPct: 5, resetMs: RESET, allowed: true },
		{ label: "7d", key: "seven_day", usedPct: sevenPct, resetMs: RESET + 86_400_000, allowed: true },
		{ label: "7d-fable", key: "seven_day_fable", modelFamily: "fable", usedPct: fablePct, resetMs: RESET + 86_400_000, allowed: true },
	];
	store.set("anthropic", { entries, atMs: NOW - 5_000, source: "poll" });
}

function setup(model = { provider: "anthropic", id: "claude-sonnet-5" }, idle = true, warnings = true) {
	const dir = tempDir("usage-guard-");
	const configFile = join(dir, "pi-extras.json");
	if (warnings) saveGuardConfig({ enabled: true }, configFile);
	const store = createLimitStore();
	const pi = fakePi();
	const clock = { now: NOW };
	// No network in unit tests: the OpenCode Go model list is refused, so the built-in table sets the caps.
	const dollars = createDollarsCollector({ agentDir: dir, configFile, fetch: async () => { throw new TypeError("no network in tests"); } });
	usageGuard(pi as never, { store, configFile, now: () => clock.now, dollars });
	const ctx = fakeCtx(pi, model, idle);
	return { pi, store, ctx, configFile, clock };
}

test("only successful assistant responses clear stale proxy blocks and remove the old notice", async () => {
	const { pi, store, ctx, clock } = setup();
	const entries = parseProxyQuota({ buckets: [{ type: "five_hour", utilization: 0.03, resetsAt: RESET, status: "rejected" }] });
	store.set("anthropic", { entries, atMs: NOW - 1000, source: "poll" });
	// An older version showed a block from such a reading.
	const old = { role: "custom", customType: "usage-guard", content: "Usage warning: anthropic 5h is blocked by the provider.", display: true,
		details: { key: `anthropic|five_hour|x|${RESET}`, provider: "anthropic", reason: "exhausted", final: true } };
	const first = await request(pi, ctx, [old]);
	assert.deepEqual(first.messages, [], "a kept status below 95% is no block, and the old notice leaves the request");
	clock.now += 1_000;
	for (const stopReason of ["error", "aborted"]) {
		await pi.handlers.get("message_end")!({ message: { role: "assistant", provider: "anthropic", model: ctx.model.id, stopReason } }, ctx);
		assert.equal(store.get("anthropic")?.entries[0].exhausted, true);
	}
	await pi.handlers.get("message_end")!({ message: { role: "assistant", provider: "anthropic", model: ctx.model.id, stopReason: "toolUse" } }, ctx);
	assert.equal(store.get("anthropic")?.entries[0].exhausted, false);
	assert.equal(store.get("anthropic")?.atMs, NOW - 1000);
	assert.deepEqual((await request(pi, ctx, [old])).messages, []);
	const report = JSON.parse((await pi.tool!.execute("t", {}, undefined, undefined, ctx)).content[0].text);
	assert.equal(report.limits[0].status, "ok");
});

test("a newer structured quota error overrides old successful-response evidence", async () => {
	const { pi, store, ctx } = setup();
	const entries = parseProxyQuota({ buckets: [{ type: "five_hour", utilization: 0.03, resetsAt: RESET, status: "rejected" }] });
	store.set("anthropic", { entries, atMs: NOW - 1000, source: "poll" });
	await pi.handlers.get("message_end")!({ message: { role: "assistant", provider: "anthropic", model: ctx.model.id, stopReason: "stop" } }, ctx);
	assert.equal(store.get("anthropic")?.entries[0].exhausted, false);
	await pi.handlers.get("message_end")!({ message: { role: "assistant", provider: "anthropic", model: ctx.model.id, stopReason: "error", errorMessage: "connection closed" } }, ctx);
	assert.equal(store.get("anthropic")?.entries[0].exhausted, false, "transport errors are not quota evidence");
	await pi.handlers.get("message_end")!({ message: { role: "assistant", provider: "anthropic", model: ctx.model.id, stopReason: "error", errorMessage: '{"error":{"type":"rate_limit_error","retry_after":7200}}' } }, ctx);
	assert.equal(store.get("anthropic")?.entries[0].exhausted, true);
	store.set("anthropic", { entries, atMs: NOW + 1000, source: "poll" });
	assert.equal(store.get("anthropic")?.entries[0].exhausted, true, "a cached status cannot restore old success evidence");
});

test("the usage tool is marked for Tool Display, which draws its rows with a layout of its own", () => {
	const { pi } = setup();
	assert.equal(rowKind(pi.tool), "usage");
	assert.equal(pi.tool!.name, "usage");
});

test("a crossing at turn end warns once, persists the key, and stays quiet afterwards", async () => {
	const { pi, store, ctx } = setup();
	await pi.handlers.get("session_start")!({}, ctx);
	assert.equal(pi.sent.length, 0);
	anthropicSnapshot(store, 91);
	// An idle crossing is evaluated for the model selected at the next request.
	assert.equal(pi.sent.length, 0);
	const projected = await request(pi, ctx);
	assert.equal(projected.messages.length, 1);
	assert.equal(pi.sent.length, 0, "shown at the turn end, not when the request is built");
	await endTurn(pi, ctx);
	assert.equal(pi.sent.length, 1);
	assert.equal(pi.sent[0].triggerTurn, false);
	assert.equal(pi.sent[0].deliverAs, undefined);
	assert.match(pi.sent[0].content, /^Usage notice: anthropic 7d is at 91%/);
	assert.deepEqual(pi.entries.map((entry) => entry.customType), [GUARD_CUSTOM_TYPE]);
	// Later turns in the same band: nothing.
	await pi.handlers.get("turn_end")!({ toolResults: [{}] }, ctx);
	await pi.handlers.get("turn_end")!({ toolResults: [] }, ctx);
	assert.equal(pi.sent.length, 1);
	// Next band lands mid tool loop: the next request, not turn end, delivers it.
	const busy = { ...ctx, isIdle: () => false };
	await pi.handlers.get("turn_end")!({ toolResults: [{}] }, busy);
	anthropicSnapshot(store, 96);
	assert.equal(pi.sent.length, 1);
	await pi.handlers.get("turn_end")!({ toolResults: [{}] }, busy);
	assert.equal(pi.sent.length, 1);
	await request(pi, busy);
	await endTurn(pi, busy);
	assert.equal(pi.sent.length, 2);
	assert.equal(pi.sent[1].triggerTurn, false);
	assert.match(pi.sent[1].content, /^Usage warning: .*too far away to wait for/);
	assert.equal(store.isHot("anthropic"), false);
});

test("a resumed session restores fired keys and the budget instead of repeating them", async () => {
	const { pi, store, ctx } = setup();
	anthropicSnapshot(store, 91);
	await pi.handlers.get("session_start")!({}, ctx);
	await request(pi, ctx);
	await endTurn(pi, ctx);
	assert.equal(pi.sent.length, 1);
	await pi.command!.handler("budget 7d 95", ctx);
	assert.match(ctx.notices.at(-1) ?? "", /Session budget: 7d at 95%/);
	// Same entries, fresh extension instance: nothing new to say.
	const again = fakePi();
	again.entries = pi.entries;
	usageGuard(again as never, { store, configFile: join(tempDir("usage-guard-"), "unused.json"), now: () => NOW });
	const resumed = fakeCtx(again, { provider: "anthropic", id: "claude-sonnet-5" });
	await again.handlers.get("session_start")!({}, resumed);
	await request(again, resumed);
	assert.deepEqual(again.sent, []);
	const result = await again.tool!.execute("t1", {}, undefined, undefined, resumed);
	const report = JSON.parse(result.content[0].text);
	assert.deepEqual(report.budget, { window: "7d", pct: 95, setBy: "user" });
});

test("a session budget fires once at its own threshold and marks the provider hot nearby", async () => {
	const { pi, store, ctx } = setup();
	await pi.handlers.get("session_start")!({}, ctx);
	anthropicSnapshot(store, 52);
	await pi.tool!.execute("t1", { setBudget: { window: "7d", pct: 60 } }, undefined, undefined, ctx);
	await pi.handlers.get("turn_end")!({ toolResults: [{}] }, ctx);
	assert.equal(pi.sent.length, 0);
	assert.equal(store.isHot("anthropic"), true);
	anthropicSnapshot(store, 61);
	await pi.handlers.get("turn_end")!({ toolResults: [{}] }, ctx);
	await request(pi, ctx);
	await endTurn(pi, ctx);
	assert.equal(pi.sent.length, 1);
	assert.match(pi.sent[0].content, /reached the session budget that the agent set: 61% used, budget 60%/);
	await pi.handlers.get("turn_end")!({ toolResults: [{}] }, ctx);
	assert.equal(pi.sent.length, 1);
	await pi.tool!.execute("t2", { clearBudget: true }, undefined, undefined, ctx);
	assert.deepEqual(pi.entries.at(-1)?.data, { budget: null });
});

test("the tool reports governing windows, refreshes on request and honours all", async () => {
	const { pi, store, ctx } = setup({ provider: "anthropic", id: "claude-fable-5-1" });
	const refreshed: Array<[string, boolean]> = [];
	let pollWorks = false;
	store.setRefresher(async (provider, force) => { refreshed.push([provider, force]); if (pollWorks) anthropicSnapshot(store, 31, 62); });
	await pi.handlers.get("session_start")!({}, ctx);
	const empty = JSON.parse((await pi.tool!.execute("t0", {}, undefined, undefined, ctx)).content[0].text);
	// The active provider is read once, unforced, before the first report; this poll found nothing.
	assert.deepEqual(refreshed, [["anthropic", false]]);
	assert.match(empty.notes[0], /No usage data yet/);
	pollWorks = true;
	const result = await pi.tool!.execute("t1", { refresh: true }, undefined, undefined, ctx);
	assert.deepEqual(refreshed, [["anthropic", false], ["anthropic", true]]);
	const report = JSON.parse(result.content[0].text);
	assert.deepEqual(report.limits.map((limit: { window: string }) => limit.window), ["5h", "7d", "7d-fable"]);
	assert.equal(report.limits[2].usedPct, 62);
	assert.equal(report.limits[2].reset.resumeAfterSeconds, 3600 + 86_400 + 180);
	assert.equal(report.warnings, "on");
	store.set("openai-codex", { entries: [{ label: "7d", key: "primary", usedPct: 100, allowed: true, resetMs: RESET }], atMs: NOW, source: "poll" });
	const everything = JSON.parse((await pi.tool!.execute("t2", { all: true }, undefined, undefined, ctx)).content[0].text);
	assert.equal(everything.limits.length, 4);
	assert.equal(everything.limits[3].status, "full-but-allowed");
});

test("refresh: true says that Anthropic and Codex plan limits come from the last reply, not a poll", async () => {
	const { pi, store, ctx } = setup({ provider: "claude-code", id: "claude-opus-5-5" });
	store.setRefresher(async () => {});
	anthropicSnapshot(store, 31);
	await pi.handlers.get("session_start")!({}, ctx);
	const report = JSON.parse((await pi.tool!.execute("t1", { refresh: true }, undefined, undefined, ctx)).content[0].text);
	assert.ok(report.notes.some((note: string) => /^refresh: true did not poll anthropic: .*rate-limit headers of the last reply/.test(note)), report.notes.join(" | "));
	const plain = JSON.parse((await pi.tool!.execute("t2", {}, undefined, undefined, ctx)).content[0].text);
	assert.ok(!plain.notes.some((note: string) => /did not poll/.test(note)), "no note without refresh");
	const go = setup({ provider: "opencode-go", id: "glm-5.3" });
	go.store.setRefresher(async () => {});
	await go.pi.handlers.get("session_start")!({}, go.ctx);
	const polled = JSON.parse((await go.pi.tool!.execute("t3", { refresh: true }, undefined, undefined, go.ctx)).content[0].text);
	assert.ok(!polled.notes.some((note: string) => /did not poll/.test(note)), "OpenCode Go is polled");
});

test("/usage injects a snapshot and toggles warnings in the config file", async () => {
	const { pi, store, ctx, configFile } = setup();
	await pi.handlers.get("session_start")!({}, ctx);
	anthropicSnapshot(store, 31);
	await pi.command!.handler("", ctx);
	assert.equal(pi.sent.length, 1);
	assert.match(pi.sent[0].content, /^Current usage limits:/);
	assert.equal(pi.sent[0].deliverAs, "nextTurn");
	await pi.command!.handler("warnings off", ctx);
	assert.equal(JSON.parse(readFileSync(configFile, "utf8")).usageGuard.enabled, false);
	assert.equal(loadGuardConfig(configFile).enabled, false);
	anthropicSnapshot(store, 99);
	await pi.handlers.get("turn_end")!({ toolResults: [{}] }, ctx);
	assert.equal(pi.sent.length, 1);
	await pi.command!.handler("warnings on", ctx);
	await pi.handlers.get("turn_end")!({ toolResults: [{}] }, ctx);
	await request(pi, ctx);
	await endTurn(pi, ctx);
	assert.equal(pi.sent.length, 2);
	await pi.command!.handler("bogus", ctx);
	assert.match(ctx.notices.at(-1) ?? "", /^Usage: \/usage/);
});

test("config helpers preserve unrelated keys and honour the env override", () => {
	const dir = tempDir("usage-guard-");
	const file = join(dir, "pi-extras.json");
	assert.equal(loadGuardConfig(file).enabled, false);
	saveGuardConfig({ bands: [80, 90] }, file);
	const written = JSON.parse(readFileSync(file, "utf8"));
	written.other = { keep: true };
	writeFileSync(file, JSON.stringify(written));
	saveGuardConfig({ enabled: false }, file);
	const reread = JSON.parse(readFileSync(file, "utf8"));
	assert.deepEqual(reread.other, { keep: true });
	assert.deepEqual(reread.usageGuard, { enabled: false, bands: [80, 90], resumeMarginSeconds: 180, proximityPct: 10, maxWaitSeconds: 18_000 });
	assert.equal(loadGuardConfig(file, { PI_EXTRAS_USAGE_GUARD: "0" }).enabled, false);
	assert.equal(loadGuardConfig(file, { PI_EXTRAS_USAGE_GUARD: "1" }).enabled, true);
	saveGuardConfig({ enabled: true }, file);
	assert.equal(loadGuardConfig(file, { PI_EXTRAS_USAGE_GUARD: "0" }).enabled, false);
	assert.equal(loadGuardConfig(file, {}).enabled, true);
});

test("a pi-extras.json that does not parse is kept, and /usage warnings applies for this session and says why", async () => {
	const { pi, store, ctx, configFile } = setup();
	await pi.handlers.get("session_start")!({}, ctx);
	const broken = `{ "usageGuard": { "enabled": true }, "toolDisplay": {} ,}`;
	writeFileSync(configFile, broken);
	assert.throws(() => saveGuardConfig({ enabled: false }, configFile), /pi-extras\.json could not be read/);
	await pi.command!.handler("warnings off", ctx);
	assert.equal(readFileSync(configFile, "utf8"), broken, "every other setting is still there");
	assert.match(ctx.notices.at(-1) ?? "", /^Usage warnings off for this session only\. pi-extras\.json could not be read/);
	// The choice holds in memory: a band crossing stays silent.
	anthropicSnapshot(store, 99);
	await pi.handlers.get("turn_end")!({ toolResults: [{}] }, ctx);
	await request(pi, ctx);
	assert.equal(pi.sent.length, 0);
});

test("saving the guard config writes through a symlinked pi-extras.json and keeps its mode", () => {
	const dir = tempDir("usage-guard-");
	const real = join(dir, "real.json");
	const link = join(dir, "pi-extras.json");
	writeFileSync(real, JSON.stringify({ other: { keep: true } }), { mode: 0o640 });
	symlinkSync(real, link);
	saveGuardConfig({ enabled: true }, link);
	assert.ok(lstatSync(link).isSymbolicLink());
	assert.equal(lstatSync(real).mode & 0o777, 0o640);
	assert.deepEqual(JSON.parse(readFileSync(real, "utf8")).other, { keep: true });
	assert.equal(loadGuardConfig(link, {}).enabled, true);
});

test("with the default config, bands stay silent but a session budget still warns once", async () => {
	const { pi, store, ctx } = setup(undefined, true, false);
	await pi.handlers.get("session_start")!({}, ctx);
	anthropicSnapshot(store, 96);
	await pi.handlers.get("turn_end")!({ toolResults: [{}] }, ctx);
	assert.equal(pi.sent.length, 0);
	assert.equal(store.isHot("anthropic"), false);
	const result = await pi.tool!.execute("t1", { setBudget: { window: "7d", pct: 60 } }, undefined, undefined, ctx);
	const report = JSON.parse(result.content[0].text);
	assert.equal(report.warnings, "off");
	assert.equal(report.limits[1].budgetPct, 60);
	assert.deepEqual(report.limits[0].thresholds, []);
	await pi.handlers.get("turn_end")!({ toolResults: [{}] }, ctx);
	await request(pi, ctx);
	await endTurn(pi, ctx);
	assert.equal(pi.sent.length, 1);
	assert.match(pi.sent[0].content, /reached the session budget that the agent set: 96% used, budget 60%/);
	assert.doesNotMatch(pi.sent[0].content, /sleep/);
	await pi.handlers.get("turn_end")!({ toolResults: [{}] }, ctx);
	assert.equal(pi.sent.length, 1);
});

test("a limit climbing to a block over many polls with drifting resets sends two messages, and none after a reload", async () => {
	const { pi, store, ctx, configFile } = setup();
	await pi.handlers.get("session_start")!({}, ctx);
	const poll = (i: number, pct: number) => store.set("anthropic", {
		// Proxies recompute the reset on every fetch, so it drifts by a few hundred ms.
		entries: [{ label: "5h", key: "five_hour", usedPct: pct, resetMs: RESET + ((i * 397) % 1000), allowed: pct < 100, exhausted: pct >= 100 }],
		atMs: NOW, source: "poll",
	});
	for (let i = 0; i < 70; i++) {
		poll(i, Math.min(100, 90 + Math.floor(i / 5)));
		if (i % 3 === 0) {
			await request(pi, ctx);
			await endTurn(pi, ctx);
		}
	}
	assert.deepEqual(pi.sent.map((sent) => sent.content.split(":")[0]), ["Usage notice", "Usage warning"]);
	assert.match(pi.sent[1].content, /5h is at 95%/);
	// A reload restores the fired keys from the session, whatever the drift.
	const reloaded = fakePi();
	reloaded.entries = pi.entries;
	usageGuard(reloaded as never, { store, configFile, now: () => NOW });
	const reloadedCtx = fakeCtx(reloaded, { provider: "anthropic", id: "claude-sonnet-5" });
	await reloaded.handlers.get("session_start")!({}, reloadedCtx);
	for (let i = 70; i < 90; i++) {
		poll(i, 100);
		await request(reloaded, reloadedCtx);
		await endTurn(reloaded, reloadedCtx);
	}
	assert.deepEqual(reloaded.sent, []);
});

test("idle notices are checked at the next prompt, after switching from Claude to Codex", async () => {
	const { pi, store, ctx } = setup();
	await pi.handlers.get("session_start")!({}, ctx);
	anthropicSnapshot(store, 96);
	assert.equal(pi.sent.length, 0, "polling must not freeze a Claude warning into Pi's nextTurn queue");
	assert.equal(pi.entries.length, 0, "an undelivered warning must not count as fired");

	const codex = fakeCtx(pi, { provider: "openai-codex", id: "gpt-6.1-sol" });
	await pi.handlers.get("model_select")!({ model: codex.model, previousModel: ctx.model }, codex);
	store.set("openai-codex", { entries: [{ label: "7d", key: "primary", usedPct: 21, resetMs: RESET }], atMs: NOW, source: "poll" });
	await request(pi, codex);
	assert.equal(pi.sent.length, 0);
	assert.equal(store.isHot("anthropic"), false);
	const report = JSON.parse((await pi.tool!.execute("t1", {}, undefined, undefined, codex)).content[0].text);
	assert.deepEqual(report.limits.map((limit: any) => limit.provider), ["openai-codex"]);
	assert.equal(report.limits[0].usedPct, 21);

	// Returning to Claude can still warn: no false fired key was persisted while idle.
	await pi.handlers.get("model_select")!({ model: ctx.model, previousModel: codex.model }, ctx);
	await request(pi, ctx);
	await endTurn(pi, ctx);
	assert.equal(pi.sent.length, 1);
	assert.match(pi.sent[0].content, /anthropic 7d is at 96%/);
});

test("a notice at the last turn waits for a fresh prompt and current model", async () => {
	const { pi, store, ctx } = setup(undefined, false);
	await pi.handlers.get("session_start")!({}, ctx);
	anthropicSnapshot(store, 96);
	await pi.handlers.get("turn_end")!({ toolResults: [] }, ctx);
	assert.deepEqual(pi.sent, []);
	const codex = fakeCtx(pi, { provider: "openai-codex", id: "gpt-6.1-sol" });
	await request(pi, codex);
	assert.deepEqual(pi.sent, []);
});

test("context omits obsolete automatic warnings but keeps explicit usage snapshots", async () => {
	const { pi, ctx } = setup();
	await pi.handlers.get("session_start")!({}, ctx);
	const claude = { role: "custom", customType: GUARD_CUSTOM_TYPE, content: "old warning", details: {
		key: `anthropic|five_hour|95|${RESET}`, reason: "band",
	} };
	const fable = { ...claude, details: { ...claude.details, key: `anthropic|seven_day_fable|95|${RESET}` } };
	const codex = { ...claude, details: { ...claude.details, key: `openai-codex|primary|95|${RESET}` } };
	const snapshot = { role: "custom", customType: GUARD_CUSTOM_TYPE, content: "Current usage limits:", details: {} };
	const unrelated = { role: "custom", customType: "other", content: "keep" };
	const reset = { ...claude, details: { ...claude.details, key: `anthropic|five_hour|98|${NOW - 60_000}` } };
	const messages = [claude, fable, codex, snapshot, unrelated, reset];
	const filter = pi.handlers.get("context")!;
	assert.ok(filter, "a request boundary must recheck historical and already queued warnings");
	const forCodex: any = await filter({ messages }, fakeCtx(pi, { provider: "openai-codex", id: "gpt-6.1-sol" }));
	assert.deepEqual(forCodex.messages, [codex, snapshot, unrelated]);
	const forSonnet: any = await filter({ messages }, ctx);
	assert.deepEqual(forSonnet.messages, [claude, snapshot, unrelated], "a notice for an already reset window is stale");
	assert.deepEqual(messages, [claude, fable, codex, snapshot, unrelated, reset], "raw history is unchanged");
});

test("budget arguments parse strictly", () => {
	assert.deepEqual(parseBudgetArgs(["7d", "60"]), { window: "7d", pct: 60 });
	assert.equal(parseBudgetArgs(["clear"]), null);
	assert.equal(parseBudgetArgs(["7d"]), undefined);
	assert.equal(parseBudgetArgs(["7d", "0"]), undefined);
	assert.equal(parseBudgetArgs(["7d", "101"]), undefined);
	assert.equal(parseBudgetArgs(["7d", "sixty"]), undefined);
});

test("all: true polls the scoped models' providers that have no snapshot, so a Go subagent can be budgeted", async () => {
	const { pi, store, ctx } = setup();
	const scoped = { ...ctx, scopedModels: [
		{ model: { provider: "opencode-go", id: "glm-5.3" } },
		{ model: { provider: "anthropic", id: "claude-sonnet-5" } },
	] };
	anthropicSnapshot(store, 40);
	const refreshed: Array<[string, boolean]> = [];
	store.setRefresher(async (provider, force) => {
		refreshed.push([provider, force]);
		store.set(provider, { entries: [{ label: "5h", key: "rolling", usedPct: 50, windowSeconds: 18000, resetMs: RESET }], atMs: NOW, source: "poll" });
	});
	await pi.handlers.get("session_start")!({}, scoped);
	await pi.tool!.execute("t0", {}, undefined, undefined, scoped);
	assert.deepEqual(refreshed, []);
	const report = JSON.parse((await pi.tool!.execute("t1", { all: true }, undefined, undefined, scoped)).content[0].text);
	// Not forced: the shared poll gap still applies; anthropic already has a snapshot.
	assert.deepEqual(refreshed, [["opencode-go", false]]);
	const go = report.limits.find((limit: { provider: string }) => limit.provider === "opencode-go");
	assert.deepEqual(go.dollars.perModel, { "glm-5.3": { limitUsd: 40, remainingUsd: 20 } });
	assert.deepEqual(report.dollars.providers["opencode-go"].remainingUsdByModel, { "glm-5.3": 20 });
});

test("all: true with no scoped models reads every model with credentials and names the paid providers with no reading", async (t) => {
	openaiLogin(t, "api_key");
	const { pi, store, ctx } = setup();
	const available = [
		{ provider: "anthropic", id: "claude-sonnet-5", cost: { input: 3, output: 15 } },
		{ provider: "opencode-go", id: "glm-5.3", cost: { input: 1, output: 2 } },
		{ provider: "openai", id: "gpt-6-luna", cost: { input: 1, output: 4 } },
		{ provider: "lan-box", id: "local", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
	];
	const unscoped = { ...ctx, scopedModels: [], modelRegistry: { getAvailable: () => available, getApiKeyForProvider: async () => undefined } };
	anthropicSnapshot(store, 40);
	const refreshed: string[] = [];
	// The Go poll finds nothing; openai has no openai-codex meter here, so it gets no snapshot either.
	store.setRefresher(async (provider) => { refreshed.push(provider); });
	await pi.handlers.get("session_start")!({}, unscoped);
	const report = JSON.parse((await pi.tool!.execute("t1", { all: true }, undefined, undefined, unscoped)).content[0].text);
	assert.deepEqual(refreshed.sort(), ["openai", "opencode-go"]);
	assert.match(report.limitsUnavailable["opencode-go"], /No reading yet/);
	// openai has no Sign in with ChatGPT login here, so it bills per token and keeps its own id.
	assert.deepEqual(Object.keys(report.limitsUnavailable), ["openai", "opencode-go"]);
	assert.match(report.limitsUnavailable.openai, /openai-codex reply/);
	assert.match(report.limitsUnavailable["opencode-go"], /No reading yet/);
	assert.deepEqual(report.unmeteredModels, ["lan-box/local"]);
	assert.ok(report.notes.some((note: string) => /limitsUnavailable/.test(note)));
	// Without all, the report stays on the active model.
	const own = JSON.parse((await pi.tool!.execute("t2", {}, undefined, undefined, unscoped)).content[0].text);
	assert.equal(own.limitsUnavailable, undefined);
});

test("/usage reads the active provider first when the store has no snapshot of it", async () => {
	const { pi, store, ctx } = setup();
	const refreshed: Array<[string, boolean]> = [];
	store.setRefresher(async (provider, force) => { refreshed.push([provider, force]); anthropicSnapshot(store, 31); });
	await pi.handlers.get("session_start")!({}, ctx);
	await pi.command!.handler("", ctx);
	assert.deepEqual(refreshed, [["anthropic", false]]);
	assert.match(pi.sent[0].content, /"window": "7d"/);
});

test("a provider with no usage endpoint is named with that reason", async () => {
	const { pi, store, ctx } = setup();
	const unscoped = { ...ctx, scopedModels: [{ model: { provider: "deepinfra", id: "m", cost: { input: 1, output: 1 } } }] };
	anthropicSnapshot(store, 40);
	store.setRefresher(async () => {});
	const report = JSON.parse((await pi.tool!.execute("t1", { all: true }, undefined, undefined, unscoped)).content[0].text);
	assert.match(report.limitsUnavailable.deepinfra, /no usage endpoint/);
});

test("the usage tool reports the anthropic family's limits for a claude-code model, and no missing reading", async () => {
	const model = { provider: "claude-code", id: "claude-opus-5-5", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
	const { pi, store, ctx } = setup(model);
	const available = [model, { provider: "anthropic", id: "claude-opus-5-5", cost: { input: 5, output: 25 } }];
	const unscoped = { ...ctx, scopedModels: [], modelRegistry: { getAvailable: () => available, getAll: () => available, getApiKeyForProvider: async () => undefined } };
	store.set("anthropic", { entries: [{ label: "", kind: "budget", remainingText: "$369/$3000", usedUsd: 2631.04, limitUsd: 3000 }], atMs: NOW - 5_000, source: "poll" });
	const refreshed: string[] = [];
	store.setRefresher(async (provider) => { refreshed.push(provider); });
	await pi.handlers.get("session_start")!({}, unscoped);
	const report = JSON.parse((await pi.tool!.execute("t1", { all: true }, undefined, undefined, unscoped)).content[0].text);
	assert.deepEqual(refreshed, [], "the family already has a reading");
	assert.equal(report.limitsUnavailable, undefined);
	// A zero-cost claude-code listing still bills the Anthropic plan.
	assert.equal(report.model.unmetered, undefined);
	assert.equal(report.unmeteredModels, undefined);
	assert.deepEqual(report.limits.map((limit: { provider: string; remaining?: string; applies: boolean }) => [limit.provider, limit.remaining, limit.applies]), [["anthropic", "$369/$3000", true]]);
});

test("a first read of anthropic and claude-code asks for the family's poll once", async () => {
	const model = { provider: "claude-code", id: "claude-opus-5-5", cost: { input: 5, output: 25 } };
	const { pi, store, ctx } = setup(model);
	const available = [model, { provider: "anthropic", id: "claude-sonnet-5", cost: { input: 3, output: 15 } }, { provider: "meridian", id: "opus", cost: { input: 5, output: 25 } }];
	const scoped = { ...ctx, scopedModels: available.map((entry) => ({ model: entry })), modelRegistry: { getAvailable: () => available, getAll: () => available, getApiKeyForProvider: async () => undefined } };
	const refreshed: string[] = [];
	store.setRefresher(async (provider) => { refreshed.push(provider); });
	await pi.handlers.get("session_start")!({}, scoped);
	await pi.tool!.execute("t1", { all: true }, undefined, undefined, scoped);
	assert.equal(refreshed.length, 1, refreshed.join(", "));
});

test("refresh: true asks for the Anthropic plan through a plan member when Pi's anthropic credential is an API key", async (t) => {
	noteAnthropicApiKey(true);
	t.after(() => noteAnthropicApiKey(false));
	const { pi, store, ctx } = setup({ provider: "anthropic", id: "claude-opus-5-5" });
	store.set("anthropic", { entries: [{ label: "7d", key: "seven_day", usedPct: 40, resetMs: RESET }], atMs: NOW - 5_000, source: "poll" });
	const refreshed: string[] = [];
	store.setRefresher(async (provider) => { refreshed.push(provider); });
	await pi.handlers.get("session_start")!({}, ctx);
	await pi.tool!.execute("t1", { all: true, refresh: true }, undefined, undefined, ctx);
	assert.ok(refreshed.includes("claude-code"), refreshed.join(", "));
});

/** A ctx after Pi replaced or reloaded the session: every read throws, as Pi's does. */
function staleCtx(): unknown {
	return new Proxy({}, { get: () => { throw new Error("This extension ctx is stale after session replacement or reload."); } });
}

test("events that arrive after session_shutdown leave the stale ctx alone and log nothing", async () => {
	// A quit in mid-turn: Pi runs session_shutdown, then aborts the turn, whose turn_end comes with the old ctx.
	const dir = tempDir("usage-guard-stale-");
	const logFile = join(dir, "usage-guard.log");
	const store = createLimitStore();
	const pi = fakePi();
	usageGuard(pi as never, { store, configFile: join(dir, "pi-extras.json"), now: () => NOW, logFile });
	await pi.handlers.get("session_start")!({}, fakeCtx(pi, { provider: "anthropic", id: "claude-sonnet-5" }));
	await pi.handlers.get("session_shutdown")!({ type: "session_shutdown", reason: "quit" }, staleCtx());
	await pi.handlers.get("turn_end")!({}, staleCtx());
	await pi.handlers.get("model_select")!({}, staleCtx());
	assert.equal(await request(pi, staleCtx(), []), undefined, "the request goes on unchanged");
	await pi.handlers.get("message_end")!({ message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-5", stopReason: "stop" } }, staleCtx());
	anthropicSnapshot(store, 99);
	assert.equal(existsSync(logFile) ? readFileSync(logFile, "utf8") : "", "");
});

test("a slow limit poll does not hold the report: past the budget it uses the last reading and says so", async () => {
	const dir = tempDir("usage-guard-slow-");
	const store = createLimitStore();
	const pi = fakePi();
	usageGuard(pi as never, { store, configFile: join(dir, "pi-extras.json"), now: () => NOW, pollBudgetMs: 50, logFile: join(dir, "usage-guard.log") });
	const ctx = fakeCtx(pi, { provider: "anthropic", id: "claude-sonnet-5" });
	anthropicSnapshot(store, 40);
	let finish = () => {};
	store.setRefresher(() => new Promise<void>((resolve) => { finish = resolve; }));
	await pi.handlers.get("session_start")!({}, ctx);
	const result = await pi.tool!.execute("t1", { refresh: true }, undefined, undefined, ctx);
	const report = result.details as { notes: string[]; limits: Array<{ provider: string }> };
	assert.ok(report.limits.some((limit) => limit.provider === "anthropic"), "the last reading is reported");
	assert.ok(report.notes.some((note) => /anthropic/.test(note) && /last reading/.test(note)), report.notes.join(" | "));
	finish();
	// A poll that answers within the budget adds no note.
	store.setRefresher(async () => {});
	const quick = await pi.tool!.execute("t2", { refresh: true }, undefined, undefined, ctx);
	assert.ok(!(quick.details as { notes: string[] }).notes.some((note) => /last reading/.test(note)));
});

test("a budget set through the tool is the agent's, and the report and its warning say so", async () => {
	const { pi, store, ctx } = setup();
	await pi.handlers.get("session_start")!({}, ctx);
	anthropicSnapshot(store, 30);
	const result = await pi.tool!.execute("t1", { setBudget: { window: "7d", pct: 35 } }, undefined, undefined, ctx);
	const report = JSON.parse(result.content[0].text);
	assert.deepEqual(report.budget, { window: "7d", pct: 35, setBy: "agent" });
	assert.ok(report.notes.some((note: string) => /The agent set the session budget \(7d at 35%\), not the user/.test(note)));
	anthropicSnapshot(store, 41);
	await request(pi, ctx);
	await endTurn(pi, ctx);
	assert.equal(pi.sent.length, 1);
	assert.match(pi.sent[0].content, /reached the session budget that the agent set: 41% used, budget 35%/);
	assert.match(pi.sent[0].content, /do not call it the user's/);
	assert.match(pi.sent[0].content, /same model and scope/);
});

test("a budget set with /usage budget is the user's", async () => {
	const { pi, store, ctx } = setup();
	await pi.handlers.get("session_start")!({}, ctx);
	anthropicSnapshot(store, 30);
	await pi.command!.handler("budget 7d 60", ctx);
	const report = JSON.parse((await pi.tool!.execute("t1", {}, undefined, undefined, ctx)).content[0].text);
	assert.deepEqual(report.budget, { window: "7d", pct: 60, setBy: "user" });
	assert.ok(report.notes.some((note: string) => /^The user set the session budget \(7d at 60%\)/.test(note)));
	anthropicSnapshot(store, 61);
	await request(pi, ctx);
	await endTurn(pi, ctx);
	assert.match(pi.sent[0].content, /reached the session budget that the user set/);
	assert.doesNotMatch(pi.sent[0].content, /do not call it the user's/);
});

test("a budget entry from an older version has no setter: the report says unknown, never the user's", async () => {
	const { pi, store, ctx } = setup();
	pi.entries.push({ type: "custom", customType: GUARD_CUSTOM_TYPE, data: { budget: { window: "7d", pct: 35 } } });
	await pi.handlers.get("session_start")!({}, ctx);
	anthropicSnapshot(store, 30);
	const report = JSON.parse((await pi.tool!.execute("t1", {}, undefined, undefined, ctx)).content[0].text);
	assert.deepEqual(report.budget, { window: "7d", pct: 35, setBy: "unknown" });
	assert.ok(report.notes.some((note: string) => /An older version recorded the session budget \(7d at 35%\) without who set it. Do not call it the user's/.test(note)));
});

test("the agent's copy of the report has no pace unless it asks, and never the above-pace verdict; the row keeps pace", async () => {
	const { pi, store, ctx } = setup({ provider: "anthropic", id: "claude-opus-5-5" });
	await pi.handlers.get("session_start")!({}, ctx);
	// 47% used with 20% of the week gone: a projection far above 100%.
	const week = 7 * 86_400;
	store.set("anthropic", { entries: [{ label: "7d", key: "seven_day", usedPct: 47, windowSeconds: week, resetMs: NOW + 0.8 * week * 1000, allowed: true }], atMs: NOW - 5_000, source: "poll" });
	const plain = await pi.tool!.execute("t1", {}, undefined, undefined, ctx);
	assert.doesNotMatch(plain.content[0].text, /pace|projected|reaches100/i);
	assert.equal(JSON.parse(plain.content[0].text).action, "none");
	assert.equal((plain.details as any).limits[0].pace.state, "above pace", "the usage row still gets the full figures");
	const asked = await pi.tool!.execute("t2", { pace: true }, undefined, undefined, ctx);
	const limit = JSON.parse(asked.content[0].text).limits[0];
	assert.ok(limit.pace.projectedUsagePct > 200);
	assert.equal(limit.pace.state, undefined);
	assert.doesNotMatch(asked.content[0].text, /above pace|below pace|on pace/);
});

test("the prompt guidelines hold no rule that sizes the model, scope or maxCost from usage", () => {
	const pi = fakePi();
	usageGuard(pi as never, { store: createLimitStore(), configFile: join(tempDir("usage-guard-"), "unused.json"), now: () => NOW });
	const tool = pi.tool as unknown as { promptGuidelines: string[]; description: string };
	const text = tool.promptGuidelines.join("\n");
	assert.doesNotMatch(text, /remainingUsd|leftTodayUsd|headroom|size each run|from the remaining/i, "no sizing from the dollars left");
	assert.doesNotMatch(text, /above pace|below pace|projection|projected/i);
	for (const line of tool.promptGuidelines) {
		if (/\bpace\b|trend/i.test(line)) assert.match(line, /never|none|not/i, `a guideline that names the trend must rule it out: ${line}`);
	}
	assert.match(text, /never what runs/);
	assert.match(text, /model, scope, depth and review rounds from the task/);
	assert.match(text, /in either direction/);
	assert.match(text, /maxCost as a guard against a runaway run/);
	assert.match(text, /never call it the user's/);
	assert.doesNotMatch(tool.description, /usage pace/);
});

test("session_start re-subscribes to the limit store after session_shutdown without double-subscribing", async () => {
	const dir = tempDir("usage-guard-resub-");
	const configFile = join(dir, "pi-extras.json");
	saveGuardConfig({ enabled: true }, configFile);
	const store = createLimitStore();
	let subscribeCalls = 0;
	const rawSubscribe = store.subscribe.bind(store);
	store.subscribe = (listener) => {
		subscribeCalls += 1;
		return rawSubscribe(listener);
	};
	const baseDollars = createDollarsCollector({ agentDir: dir, configFile, fetch: async () => { throw new TypeError("no network in tests"); } });
	let observeCalls = 0;
	const dollars = {
		...baseDollars,
		observe: (...args: Parameters<typeof baseDollars.observe>) => {
			observeCalls += 1;
			return baseDollars.observe(...args);
		},
	};
	const pi = fakePi();
	usageGuard(pi as never, { store, configFile, now: () => NOW, dollars });
	assert.equal(subscribeCalls, 1, "subscribes once at load");

	const emit = async (name: string, event: unknown, ctx: unknown) => {
		const handler = pi.handlers.get(name);
		assert.ok(handler, `expected handler ${name}`);
		await handler(event, ctx);
	};

	const ctx1 = fakeCtx(pi, { provider: "anthropic", id: "claude-sonnet-5" });
	await emit("session_start", {}, ctx1);
	await emit("session_start", {}, ctx1);
	assert.equal(subscribeCalls, 1, "repeated session_start without shutdown must not double-subscribe");

	await emit("session_shutdown", { reason: "new" }, ctx1);
	const beforeShutdownPoll = observeCalls;
	anthropicSnapshot(store, 20);
	assert.equal(observeCalls, beforeShutdownPoll, "no listener runs while shut down");

	const ctx2 = fakeCtx(pi, { provider: "anthropic", id: "claude-sonnet-5" });
	await emit("session_start", {}, ctx2);
	assert.equal(subscribeCalls, 2, "session_start after session_shutdown re-subscribes once");
	const beforeRestartPoll = observeCalls;
	anthropicSnapshot(store, 85);
	assert.equal(observeCalls, beforeRestartPoll + 1, "store.set invokes dollars.observe after restart");
	assert.equal(store.isHot("anthropic"), true, "store.set evaluates and marks hot providers after restart");
});
