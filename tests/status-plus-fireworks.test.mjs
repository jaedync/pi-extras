import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";

const home = mkdtempSync(join(tmpdir(), "nexus-footer-"));
process.env.PI_CODING_AGENT_DIR = home;
process.env.AGY_QUOTA_STATE_DIR = home;
delete process.env.PI_OFFLINE;
delete process.env.STATUS_PLUS_POLL_LIMITS;
const { default: statusPlus } = await import("../extensions/status-plus.ts");
const { default: usageGuard, saveGuardConfig } = await import("../extensions/usage-guard.ts");
const { sharedLimitStore } = await import("../lib/limit-store.ts");
const { limitHistoryFile, readLimitHistory } = await import("../lib/limit-history.ts");
const { stripAnsi } = await import("../lib/ansi.ts");
const { resetLabel } = await import("../lib/status-plus-render.ts");
const shared = join(home, "status-plus-limits");
const file = join(shared, "fireworks.json");
const now = Date.parse("2030-01-02T12:00:00Z");
const reset = now + 3_600_000;
const month = now + 29 * 86_400_000;
const model = { provider: "fireworks", id: "fixture", baseUrl: "https://api.fireworks.ai/inference/v1", cost: { input: 1, output: 2 } };
const configFile = join(home, "pi-extras.json");
saveGuardConfig({ enabled: true }, configFile);
const snapshot = () => JSON.parse(readFileSync(file, "utf8"));
const usage = (usedPercent) => Response.json({
	name: "private-marker",
	rollingWindow: { usedPercent, startTime: new Date(reset - 18_000_000), endTime: new Date(reset) },
	monthly: { usedPercent: 12, startTime: new Date(month - 31 * 86_400_000), endTime: new Date(month) },
});

after(() => rmSync(home, { recursive: true, force: true }));
beforeEach(t => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
	rmSync(shared, { recursive: true, force: true });
});

function meter(t, response) {
	let polls = 0;
	t.mock.method(globalThis, "fetch", async url => {
		if (url.endsWith("/verifyApiKey")) return new Response(null, { headers: {
			"x-fireworks-account-id": "private-account", "x-fireworks-user-id": "private-user",
		} });
		assert.equal(url, "https://api.fireworks.ai/v1/accounts/private-account/users/private-user/nexusPlanUsage");
		return response(++polls);
	});
	return () => polls;
}

/** Both extensions use the same in-process store. Only the poll file survives a fresh session. */
async function open(t, { reload, reason } = {}) {
	if (!reload) delete globalThis[Symbol.for("pi-extras.limit-store")];
	const branch = [], sent = [], handlers = new Map();
	let footer, tool, command;
	const ctx = {
		mode: "tui", model, isIdle: () => true, getContextUsage: () => undefined,
		modelRegistry: { getAll: () => [model], getProvider: () => model, find: () => model,
			getApiKeyForProvider: async id => id === "fireworks" ? "private-fixture" : undefined },
		sessionManager: {
			getBranch: () => [...branch], getEntries: () => [...branch], getLeafId: () => branch.at(-1)?.id ?? null,
			getSessionDir: () => home, getSessionFile: () => undefined, getCwd: () => home, getSessionName: () => undefined,
		},
		ui: { notify() {}, setWidget() {}, setStatus() {}, setFooter(factory) {
			footer = factory({ requestRender() {} }, { fg: (_tone, text) => text }, {
				getGitBranch: () => null, getExtensionStatuses: () => new Map(), onBranchChange: () => () => {},
			});
		} },
	};
	const pi = {
		on: (name, fn) => handlers.set(name, [...handlers.get(name) ?? [], fn]),
		events: { on() {}, emit() {} }, appendEntry() {}, sendMessage: message => sent.push(message),
		registerTool: value => { tool = value; }, registerCommand: (_name, value) => { command = value; },
	};
	if (reason === "custom host") ctx.model = { ...model, baseUrl: "https://other.invalid" };
	else if (reason) ctx.modelRegistry.getApiKeyForProvider = async () => reason === "key removed" ? undefined : "replacement";
	statusPlus(pi);
	usageGuard(pi, { configFile });
	const emit = async (name, event = {}) => {
		for (const fn of handlers.get(name) ?? []) await fn(event, ctx);
		await setImmediate();
	};
	t.after(() => emit("session_shutdown"));
	await emit("session_start");
	return { emit, branch, sent, ctx, store: sharedLimitStore(),
		row: () => footer.render(240).map(stripAnsi).find(line => line.startsWith("Fw ")) ?? "",
		tool: async (params = {}) => JSON.parse((await tool.execute("t", params, undefined, undefined, ctx)).content[0].text),
		command: () => command.handler("", ctx),
		context: async messages => (await handlers.get("context")[0]({ messages }, ctx)).messages,
	};
}

test("the selected Fireworks row, usage command, warnings and history share a sanitized reading before the first reply", async t => {
	const polls = meter(t, () => usage(91));
	const app = await open(t);
	assert.match(app.row(), /^Fw +\$0\.00.*5h 91%.*mo 12%/);
	for (const time of [reset, month]) assert.ok(app.row().includes(resetLabel(time, now)));
	const report = await app.tool();
	assert.equal(report.action, "near-limit");
	assert.deepEqual(report.limits.map(x => [x.provider, x.window, x.usedPct, x.reset.resetsAt]), [
		["fireworks", "5h", 91, new Date(reset).toISOString()], ["fireworks", "mo", 12, new Date(month).toISOString()],
	]);
	await app.command();
	assert.match(app.sent.at(-1).content, /"window": "mo"/);
	await app.emit("context", { messages: [] });
	await app.emit("turn_end", { toolResults: [] });
	assert.match(app.sent.at(-1).content, /fireworks 5h is at 91%/);
	assert.doesNotMatch(readFileSync(file, "utf8"), /private|accounts|Bearer/);
	assert.deepEqual(snapshot().entries, app.store.get("fireworks").entries);
	const history = readLimitHistory(limitHistoryFile(shared), { now });
	assert.deepEqual(history.map(r => [r.provider, r.key, r.usedPct]).sort(), [["fireworks", "monthly", 12], ["fireworks", "rolling", 91]]);
	const other = await open(t);
	assert.equal(other.row(), app.row());
	assert.equal(polls(), 1);
});

test("a Fireworks HTTP 402 refreshes the meter; the reading, not the HTTP status, determines the block", async t => {
	const polls = meter(t, n => usage(n === 1 ? 19 : 100));
	const app = await open(t);
	t.mock.timers.tick(6000);
	await app.emit("after_provider_response", { status: 402, headers: {} });
	assert.equal(polls(), 2);
	assert.equal((await app.tool()).action, "exhausted");
	assert.match(app.row(), /5h 100%.*mo 12%/);
});

test("a non-Nexus seat clears old windows, keeps spend, and shares a quiet negative result", async t => {
	const polls = meter(t, n => n === 1 ? usage(100) : new Response("private", { status: 404 }));
	const app = await open(t);
	t.mock.timers.tick(6000);
	await app.store.refresh("fireworks", true);
	assert.deepEqual(snapshot().entries, []);
	assert.equal(snapshot().failures, 0);
	assert.equal((await app.tool()).action, "none");
	assert.ok(!existsSync(join(home, "status-plus.log")) || !readFileSync(join(home, "status-plus.log"), "utf8").includes("HTTP 404"));
	t.mock.timers.tick(120_000);
	assert.equal(polls(), 3, "the cached seat 404 prompted one identity check and retry");
	const other = await open(t);
	assert.equal(polls(), 3, "the next session uses the confirmed absence");
	assert.deepEqual(other.store.get("fireworks").entries, []);
	other.branch.push({ type: "message", id: "r1", timestamp: new Date(Date.now()).toISOString(), message: {
		role: "assistant", provider: "fireworks", model: model.id, timestamp: Date.now() - 3000, content: [],
		usage: { input: 123, output: 45, cacheRead: 0, cacheWrite: 0, cost: { total: 0.75 } },
	} });
	await other.emit("session_tree");
	assert.match(other.row(), /^Fw +\$0\.75.*3\.0s.*123 in.*45 out/);
});

test("a near-full decimal reading cannot round up to a false refusal", async t => {
	meter(t, () => usage(99.99));
	const app = await open(t);
	const report = await app.tool();
	assert.equal(report.action, "near-limit");
	assert.equal(report.limits[0].usedPct, 99.9);
	assert.match(report.says, /99\.9%/);
	assert.match(app.row(), /5h 99\.9%/);
});

test("full Nexus windows with active overage disclose the charge rather than promise that requests will pass", async t => {
	meter(t, () => Response.json({
		monthly: { usedPercent: 100, endTime: new Date(month), startTime: new Date(month - 31 * 86_400_000) },
		overageStatus: "OVERAGE_STATUS_ACTIVE",
	}));
	const app = await open(t);
	const report = await app.tool();
	assert.equal(report.action, "near-limit");
	assert.match(report.notes.join(" "), /paid overage/i);
	await app.emit("context", { messages: [] });
	await app.emit("turn_end", { toolResults: [] });
	assert.match(app.sent.at(-1).content, /paid overage/i);
	assert.doesNotMatch(app.sent.at(-1).content, /still accepts requests/);
});

test("pay-as-you-go rate headers do not restart minute-by-minute Nexus checks", async t => {
	const polls = meter(t, () => new Response(null, { status: 404 }));
	const app = await open(t);
	await app.emit("after_provider_response", { status: 200, headers: { "x-ratelimit-limit": "40", "x-ratelimit-remaining": "30" } });
	assert.match(app.row(), /req 25%/);
	t.mock.timers.tick(120_000);
	await app.store.refresh("fireworks", false);
	assert.equal(polls(), 1);
	t.mock.timers.tick(3_600_000);
	await app.store.refresh("fireworks", false);
	assert.equal(polls(), 2);
});

test("the shared Retry-After holds even forced polls in another Fireworks session", async t => {
	const polls = meter(t, () => new Response("private", { status: 429, headers: { "retry-after": "180" } }));
	await open(t);
	assert.equal(snapshot().retryAtMs, now + 180_000);
	t.mock.timers.tick(130_000);
	const other = await open(t);
	await other.store.refresh("fireworks", true);
	assert.equal(polls(), 1);
	assert.doesNotMatch(readFileSync(join(home, "status-plus.log"), "utf8"), /private/);
});

for (const reason of ["forbidden", "no identity", "key removed", "custom host"]) {
	test("a changed Fireworks login retires the previous stop: " + reason, async t => {
		let changed = false;
		t.mock.method(globalThis, "fetch", async url => {
			if (url.endsWith("/verifyApiKey")) {
				if (changed && reason === "no identity") return new Response(null);
				return new Response(null, { headers: { "x-fireworks-account-id": "example", "x-fireworks-developer-email": "fixture" } });
			}
			if (url.includes("/users?")) return changed ? new Response(null, { status: 403 })
				: Response.json({ users: [{ name: "accounts/example/users/seat", email: "fixture" }] });
			return usage(100);
		});
		const app = await open(t);
		assert.equal((await app.tool()).action, "exhausted");
		t.mock.timers.tick(6000);
		changed = true;
		if (reason === "custom host") app.ctx.model = { ...model, baseUrl: "https://other.invalid" };
		else app.ctx.modelRegistry.getApiKeyForProvider = async () => reason === "key removed" ? undefined : "replacement";
		await app.store.refresh("fireworks", true);
		assert.equal((await app.tool()).action, "none");
		assert.ok(!snapshot().entries?.length);
		assert.doesNotMatch(app.row(), /100%/);
	});
}

for (const virtual of [false, true]) {
	test("a 402 refresh survives message_end during credential lookup: " + (virtual ? "virtual" : "direct"), async t => {
		const polls = meter(t, n => usage(n === 1 ? 40 : 100));
		const app = await open(t);
		const reply = { role: "assistant", provider: "fireworks", model: model.id, timestamp: now, content: [],
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0.1 } } };
		if (virtual) {
			app.ctx.model = { id: "auto", provider: "router", api: "pi-virtual" };
			app.branch.push({ type: "message", id: "prev", timestamp: new Date(now).toISOString(), message: { ...reply, stopReason: "stop" } });
		}
		t.mock.timers.tick(6000);
		const gate = Promise.withResolvers();
		app.ctx.modelRegistry.getApiKeyForProvider = async () => gate.promise;
		await app.emit("after_provider_response", { status: 402, headers: {} });
		await app.emit("message_end", { message: { ...reply, stopReason: "error" } });
		gate.resolve("private-fixture");
		await setImmediate();
		assert.equal(polls(), 2);
		assert.match(app.row(), /5h 100%/);
		t.mock.timers.tick(6000);
		await app.store.refresh("fireworks", false);
		assert.equal(polls(), 2, "a subsequent routine poll keeps its normal gap");
	});
}

test("the usage tool waits for a forced refresh when model_select starts a later lookup", async t => {
	const polls = meter(t, n => usage(n === 1 ? 40 : 100));
	const app = await open(t);
	t.mock.timers.tick(6000);
	const first = Promise.withResolvers();
	const second = Promise.withResolvers();
	let calls = 0;
	app.ctx.modelRegistry.getApiKeyForProvider = async () => ++calls === 1 ? first.promise : second.promise;
	const report = app.tool({ refresh: true });
	await app.emit("model_select", { model });
	first.resolve("private-fixture");
	await setImmediate();
	second.resolve("private-fixture");
	assert.equal((await report).action, "exhausted");
	assert.equal(polls(), 2);
});

test("changing credentials cancels the old delayed payment refresh", async t => {
	const polls = meter(t, () => usage(10));
	const app = await open(t);
	t.mock.timers.tick(2000);
	await app.emit("after_provider_response", { status: 402, headers: {} });
	let checks = 0;
	app.ctx.modelRegistry.getApiKeyForProvider = async () => { checks++; return "replacement"; };
	await app.store.refresh("fireworks", false);
	assert.equal(polls(), 2);
	t.mock.timers.tick(3000);
	await setImmediate();
	assert.equal(checks, 1);
});

test("a new key bypasses the prior no-plan gap, but a transient error on that key keeps its reading", async t => {
	const polls = meter(t, n => n === 1 ? new Response(null, { status: 404 }) : n === 2 ? usage(95) : new Response(null, { status: 503 }));
	const app = await open(t);
	t.mock.timers.tick(120_000);
	app.ctx.modelRegistry.getApiKeyForProvider = async () => "replacement";
	await app.store.refresh("fireworks", false);
	assert.equal(polls(), 2);
	assert.match(app.row(), /5h 95%/);
	t.mock.timers.tick(65_000);
	await app.store.refresh("fireworks", false);
	assert.equal(polls(), 3);
	assert.match(app.row(), /5h 95%/);
});

test("a late poll cannot restore a full window after a key change", async t => {
	const late = Promise.withResolvers();
	const polls = meter(t, n => n === 1 ? late.promise : usage(10));
	const app = await open(t);
	t.mock.timers.tick(6000);
	app.ctx.modelRegistry.getApiKeyForProvider = async () => "replacement";
	await app.store.refresh("fireworks", true);
	t.mock.timers.tick(1000);
	late.resolve(usage(100));
	await setImmediate();
	assert.equal(polls(), 2);
	assert.match(app.row(), /5h 10%/);
	assert.equal(snapshot().entries[0].usedPct, 10);
});

test("an old credential lookup cannot invalidate a newer poll", async t => {
	const polls = meter(t, n => usage(n === 1 ? 30 : n === 2 ? 10 : 100));
	const app = await open(t);
	t.mock.timers.tick(6000);
	const late = Promise.withResolvers();
	app.ctx.modelRegistry.getApiKeyForProvider = () => late.promise;
	const previous = app.store.refresh("fireworks", true);
	app.ctx.modelRegistry.getApiKeyForProvider = async () => "replacement";
	await app.store.refresh("fireworks", true);
	late.resolve("private-fixture");
	await previous;
	assert.equal(polls(), 2);
	assert.match(app.row(), /5h 10%/);
});

test("two early payment refusals share one delayed read after the forced poll floor", async t => {
	const polls = meter(t, n => usage(n === 1 ? 98 : 100));
	const app = await open(t);
	t.mock.timers.tick(3000);
	for (let n = 0; n < 2; n++) await app.emit("after_provider_response", { status: 402, headers: {} });
	assert.equal(polls(), 1);
	t.mock.timers.tick(2000);
	await setImmediate();
	assert.equal(polls(), 2);
	assert.equal((await app.tool()).action, "exhausted");
});

for (const reason of ["forbidden", "no identity", "key removed", "custom host"]) {
	test("a reload retains the key check, not the prior stop: " + reason, async t => {
		let changed = false;
		t.mock.method(globalThis, "fetch", async url => {
			if (!url.endsWith("/verifyApiKey")) return usage(100);
			if (changed) return new Response(null, { status: reason === "forbidden" ? 403 : 200 });
			return new Response(null, { headers: { "x-fireworks-account-id": "example", "x-fireworks-user-id": "seat" } });
		});
		const app = await open(t);
		assert.equal((await app.tool()).action, "exhausted");
		await app.emit("session_shutdown");
		t.mock.timers.tick(6000);
		changed = true;
		const next = await open(t, { reload: true, reason });
		await next.store.refresh("fireworks", true);
		assert.equal((await next.tool()).action, "none");
		assert.doesNotMatch(next.row(), /100%/);
	});
}

for (const status of [200, 401, 403, 429, 503]) {
	test("a new process rechecks a shared stop: verification status " + status, async t => {
		let changed = false;
		t.mock.method(globalThis, "fetch", async url => {
			if (!url.endsWith("/verifyApiKey")) return usage(100);
			if (changed) return new Response(null, { status });
			return new Response(null, { headers: { "x-fireworks-account-id": "example", "x-fireworks-user-id": "seat" } });
		});
		const original = await open(t);
		assert.equal((await original.tool()).action, "exhausted");
		await original.emit("session_shutdown");
		t.mock.timers.tick(65_000);
		changed = true;
		const app = await open(t, { reason: "replacement" });
		const temporary = status === 429 || status === 503;
		assert.equal((await app.tool()).action, temporary ? "exhausted" : "none");
		assert.equal(snapshot().failures, 1);
		assert.equal(snapshot().entries.length, temporary ? 2 : 0);
		assert.equal(app.row().includes("100%"), temporary);
	});
}

test("a retired window also retires its sleep instruction from the next request and the pending turn", async t => {
	meter(t, () => usage(100));
	const app = await open(t);
	const previous = await app.context([]);
	assert.match(previous[0].content, /sleep /);
	app.ctx.modelRegistry.getApiKeyForProvider = async () => undefined;
	t.mock.timers.tick(6000);
	await app.store.refresh("fireworks", true);
	const next = await app.context(previous);
	assert.deepEqual(next, []);
	await app.emit("turn_end", { toolResults: [] });
	assert.equal(app.sent.length, 0);
});

for (const acrossSessions of [false, true]) {
	test("a late 404 cannot replace the newer 402 refresh" + (acrossSessions ? " in another session" : ""), async t => {
		const late = Promise.withResolvers();
		const polls = meter(t, n => n === 1 ? late.promise : usage(100));
		const first = await open(t);
		const latest = acrossSessions ? await open(t) : first;
		t.mock.timers.tick(3000);
		await latest.emit("after_provider_response", { status: 402, headers: {} });
		t.mock.timers.tick(2000);
		await setImmediate();
		assert.equal(polls(), 2);
		assert.equal((await latest.tool()).action, "exhausted");
		t.mock.timers.tick(1000);
		late.resolve(new Response(null, { status: 404 }));
		await setImmediate();
		assert.equal((await first.tool()).action, "exhausted");
		assert.equal(snapshot().entries[0].usedPct, 100);
	});
}
