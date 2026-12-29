import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import cacheCompaction from "../extensions/cache-compaction.ts";

for (const reason of ["capture-no-system", "capture-no-model", "capture-projection", "capture-identity", "capture-payload", "capture-no-context", "capture-headers", "capture-failed"]) test(`capture miss records ${reason}, not no-request`, async () => {
	const dir = mkdtempSync(join(tmpdir(), "capture-reason-"));
	const handlers = new Map<string, Function>();
	const model = { provider: "fixture", id: "model", api: "anthropic-messages", contextWindow: 100000 };
	const messages = [{ role: "system", content: "prompt", timestamp: 0 }, { role: "user", content: "task", timestamp: 1 }];
	const ctx = { model: model as typeof model | undefined, sessionManager: { getSessionId: () => "fixture", getBranch: () => [], buildSessionProjection: () => ({ messages }) }, mode: "print" };
	cacheCompaction({ on: (name: string, handler: Function) => handlers.set(name, handler), events: { emit() {} } } as never, { configFile: join(dir, "pi-extras.json") });
	try {
		if (reason === "capture-no-model") ctx.model = undefined;
		if (reason === "capture-failed") ctx.sessionManager.buildSessionProjection = () => { throw new Error("private projection error"); };
		if (reason !== "capture-no-context") await handlers.get("context_with_system")!({ messages: reason === "capture-no-system" ? messages.slice(1) : reason === "capture-projection" ? [{ role: "system", content: "rewritten", timestamp: 9 }] : messages }, ctx);
		if (reason === "capture-headers") await handlers.get("before_provider_headers")!({ headers: Object.defineProperty({}, "routing", { enumerable: true, get() { throw new Error("private header error"); } }) }, ctx);
		ctx.model = reason === "capture-identity" ? { ...model, id: "changed" } : model;
		await handlers.get("before_provider_request")!({ payload: reason === "capture-payload" ? {} : { messages } }, ctx);
		ctx.model = model;
		await handlers.get("session_before_compact")!({ preparation: { tokensBefore: 12 }, reason: "manual", signal: new AbortController().signal }, ctx);
		assert.equal(JSON.parse(readFileSync(join(dir, "cache-compaction.log"), "utf8")).fallbackReason, reason);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a provider whose requests cannot be replayed costs no walk through the session", async () => {
	const dir = mkdtempSync(join(tmpdir(), "capture-unknown-api-"));
	const handlers = new Map<string, Function>();
	const messages = [{ role: "system", content: "prompt", timestamp: 0 }, { role: "user", content: "task", timestamp: 1 }];
	let walks = 0;
	const ctx = { model: { provider: "fixture", id: "model", api: "own-agent-api", contextWindow: 100000 }, sessionManager: { getSessionId: () => "fixture", getBranch: () => { walks++; return []; }, buildSessionProjection: () => { walks++; return { messages }; } }, mode: "print" };
	cacheCompaction({ on: (name: string, handler: Function) => handlers.set(name, handler), events: { emit() {} } } as never, { configFile: join(dir, "pi-extras.json") });
	try {
		await handlers.get("context_with_system")!({ messages }, ctx);
		await handlers.get("before_provider_request")!({ payload: { messages } }, ctx);
		assert.equal(walks, 0);
		await handlers.get("session_before_compact")!({ preparation: { tokensBefore: 12 }, reason: "manual", signal: new AbortController().signal }, ctx);
		assert.equal(JSON.parse(readFileSync(join(dir, "cache-compaction.log"), "utf8")).fallbackReason, "capture-payload");
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("capturing a request with many pruned custom messages does not rescan the request hashes for each one", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "capture-pruned-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const handlers = new Map<string, Function>();
	const model = { provider: "fixture", id: "model", api: "anthropic-messages", contextWindow: 100000 };
	const text = (value: string) => [{ type: "text", text: value }];
	const requestSystem = { role: "system", content: "prompt", timestamp: 0 };
	const projection: unknown[] = [{ role: "system", content: text("prompt"), timestamp: 0 }];
	const request: unknown[] = [requestSystem];
	for (let i = 0; i < 30; i++) {
		projection.push({ role: "custom", customType: "notice", content: `notice ${i}`, display: true, timestamp: i + 1 });
		projection.push({ role: "user", content: text(`task ${i}`), timestamp: i + 100 });
		request.push({ role: "user", content: text(`task ${i}`), timestamp: i + 100 });
		projection.push({ role: "assistant", content: text(`answer ${i}`), timestamp: i + 101, stopReason: "stop" });
		request.push({ role: "assistant", content: text(`answer ${i}`), timestamp: i + 101, stopReason: "stop" });
	}
	const ctx = { model, mode: "print", sessionManager: { getSessionId: () => "fixture", getBranch: () => [], buildSessionProjection: () => ({ messages: projection }) } };
	cacheCompaction({ on: (name: string, handler: Function) => handlers.set(name, handler), events: { emit() {} } } as never, { configFile: join(dir, "pi-extras.json") });
	const requestLength = request.length;
	const originalLast = Array.prototype.lastIndexOf;
	const originalIncludes = Array.prototype.includes;
	let comparisons = 0;
	Array.prototype.lastIndexOf = function (this: unknown[], value: unknown, ...rest: unknown[]) {
		if (this.length === requestLength && typeof value === "string" && value.length === 64) comparisons += this.length;
		return originalLast.apply(this, [value, ...rest] as Parameters<typeof originalLast>);
	};
	Array.prototype.includes = function (this: unknown[], value: unknown, ...rest: unknown[]) {
		if (this.length === requestLength && typeof value === "string" && value.length === 64) comparisons += this.length;
		return originalIncludes.apply(this, [value, ...rest] as Parameters<typeof originalIncludes>);
	};
	try {
		await handlers.get("context_with_system")!({ messages: request }, ctx);
	} finally {
		Array.prototype.lastIndexOf = originalLast;
		Array.prototype.includes = originalIncludes;
	}
	assert.ok(comparisons < requestLength * 4, `${comparisons} comparisons for ${requestLength} request messages`);
});

/** Three turns, each with the whole conversation in new objects that change after the hook, as Pi and later extensions may do. */
async function afterThreeTurns(t: TestContext, edit: (session: Array<{ content: Array<{ text: string }> }>) => void) {
	const dir = mkdtempSync(join(tmpdir(), "capture-turns-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const handlers = new Map<string, Function>();
	const model = { provider: "fixture", id: "model", api: "anthropic-messages", contextWindow: 100000, maxTokens: 9000 };
	const text = (value: string) => [{ type: "text", text: value }];
	const system = { role: "system", content: text("prompt"), timestamp: 0 };
	const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	const session: Array<{ role: string; content: Array<{ type: string; text: string }>; timestamp: number }> = [system];
	const entries = () => session.map((message, i) => ({ type: "message", id: `e${i}`, message }));
	const replayed: unknown[] = [];
	const ctx = {
		model, mode: "print",
		sessionManager: { getSessionId: () => "fixture", getBranch: entries, buildSessionProjection: () => ({ messages: [...session], entries: entries().map((entry) => ({ sourceEntry: entry, messages: [entry.message] })) }) },
		modelRegistry: { complete: async (_model: unknown, context: { messages: unknown[] }) => { replayed.push(...context.messages); return { role: "assistant", content: text("summary"), stopReason: "stop", usage }; } },
	};
	cacheCompaction({ on: (name: string, handler: Function) => handlers.set(name, handler), events: { emit() {} }, getThinkingLevel: () => "off" } as never, { configFile: join(dir, "pi-extras.json") });
	let sent: unknown[] = [];
	for (let turn = 1; turn <= 3; turn++) {
		session.push({ role: "user", content: text(`task ${turn}`), timestamp: turn * 10 });
		const messages = structuredClone(session);
		sent = structuredClone(session);
		await handlers.get("context_with_system")!({ messages }, ctx);
		await handlers.get("before_provider_request")!({ payload: { messages: messages.slice(1).map(({ role, content }) => ({ role, content })) } }, ctx);
		for (const message of messages) message.content[0]!.text = "changed after the hook";
		session.push({ role: "assistant", content: text(`answer ${turn}`), timestamp: turn * 10 + 1, stopReason: "stop", usage } as never);
	}
	edit(session);
	const preparation = { tokensBefore: 12, firstKeptEntryId: "e5", messagesToSummarize: session.slice(1, 5), turnPrefixMessages: [], isSplitTurn: false, fileOps: { read: new Set(), written: new Set(), edited: new Set() }, settings: { reserveTokens: 100 } };
	await handlers.get("session_before_compact")!({ preparation, branchEntries: entries(), reason: "manual", signal: new AbortController().signal }, ctx);
	const { path, fallbackReason } = JSON.parse(readFileSync(join(dir, "cache-compaction.log"), "utf8"));
	return { path, fallbackReason, sent, replayed };
}

test("a compaction replays the last request as it was sent, whatever changed the request's own messages later", async (t) => {
	const { path, fallbackReason, sent, replayed } = await afterThreeTurns(t, () => {});
	assert.deepEqual({ path, fallbackReason }, { path: "prefix-sharing", fallbackReason: null });
	assert.deepEqual(replayed.slice(0, sent.length), sent);
});

test("a session message edited in place since the last request, even one from the first turn, stops the replay", async (t) => {
	const { fallbackReason, replayed } = await afterThreeTurns(t, (session) => { session[1]!.content[0]!.text = "edited"; });
	assert.equal(fallbackReason, "branch-changed");
	assert.deepEqual(replayed, []);
});
