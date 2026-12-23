import { test } from "node:test";
import assert from "node:assert/strict";
import { activityWatch, childExtensionPaths, childToolNames, compactionDone, countReply, streamingActivity } from "../lib/subagents/child.ts";

const info = (name: string, path: string) => ({ name, sourceInfo: { path } });

test("a child loads only the extension files that own its tools, each once", () => {
	const all = [
		info("read", "builtin:read"),
		info("fetch_content", "/pkgs/web-access/index.ts"),
		info("web_search", "/pkgs/web-access/index.ts"),
		info("agent_send", "/pkgs/remote-pi/dist/index.js"),
		info("message", "<sdk:message>"),
		info("lint", "/home/u/.pi/agent/extensions/lint.ts"),
	];
	assert.deepEqual(childExtensionPaths(all, ["read", "fetch_content", "web_search", "lint", "message"]), [
		"/pkgs/web-access/index.ts",
		"/home/u/.pi/agent/extensions/lint.ts",
	]);
});

test("a child never gets the tools that reach other sessions, so their extensions do not load in it", () => {
	const parent = ["read", "bash", "agent_send", "list_peers", "intercom", "contact_supervisor", "web_search"];
	assert.deepEqual(childToolNames(parent, false), ["read", "bash", "web_search"]);
	const all = [info("read", "builtin:read"), info("intercom", "/pkgs/pi-intercom/index.ts"), info("contact_supervisor", "/pkgs/pi-intercom/index.ts"), info("web_search", "/pkgs/web-access/index.ts")];
	assert.deepEqual(childExtensionPaths(all, childToolNames(parent, false)), ["/pkgs/web-access/index.ts"]);
});

test("built-in, SDK and inline owners are never loaded as files", () => {
	const all = [info("read", "builtin:read"), info("mcp_tool", "builtin:mcp"), info("x", "<inline:x>"), info("y", "<sdk:y>")];
	assert.deepEqual(childExtensionPaths(all, ["read", "mcp_tool", "x", "y"]), []);
});

test("a tool the parent does not have loads nothing", () => {
	assert.deepEqual(childExtensionPaths([info("lint", "/e/lint.ts")], ["missing"]), []);
});

test("what a streaming reply says an agent is doing reads as main's phase line does", () => {
	const message = { content: [{ type: "text", text: "x" }, { type: "toolCall", name: "write", arguments: { path: "docs/main.md" } }, { type: "toolCall", name: "bash" }] };
	assert.deepEqual(streamingActivity({ type: "thinking_delta" }, message), { activity: "thinking", work: "thinking" });
	assert.equal(streamingActivity({ type: "thinking_start" }, message), undefined, "an empty thinking block is no thinking yet");
	assert.deepEqual(streamingActivity({ type: "text_delta", contentIndex: 0 }, message), { activity: "writing", work: "writing" });
	assert.equal(streamingActivity({ type: "text_start", contentIndex: 0 }, message), undefined);
	assert.deepEqual(streamingActivity({ type: "toolcall_delta", contentIndex: 1 }, message), { activity: "writing main.md", work: "call" });
	assert.deepEqual(streamingActivity({ type: "toolcall_delta", contentIndex: 2 }, message), { activity: "writing a command", work: "call" });
	assert.equal(streamingActivity({ type: "toolcall_start" }, message)?.activity, "writing a tool call");
	assert.equal(streamingActivity({ type: "toolcall_start", contentIndex: 0 }, message)?.activity, "writing a tool call");
	assert.equal(streamingActivity({ type: "start" }, message), undefined);
});

test("an agent's session events give its spinner every state main's phase spinner has", () => {
	const watch = activityWatch();
	const waiting = { activity: "waiting for the model", work: "model" };
	assert.deepEqual(watch({ type: "tool_execution_start", toolCallId: "a", toolName: "bash", args: { command: "npm test" } }), { activity: "bash npm test", work: "tool" });
	assert.deepEqual(watch({ type: "tool_execution_start", toolCallId: "b", toolName: "subagent", args: { task: "x", name: "helper", wait: true } }), { activity: "subagent helper", work: "tool" }, "its own call still runs beside the wait");
	assert.deepEqual(watch({ type: "tool_execution_end", toolCallId: "a" }), { activity: "subagent helper", work: "peer" }, "only a wait on another agent is left");
	assert.deepEqual(watch({ type: "tool_execution_end", toolCallId: "b" }), waiting, "every call is done: its model is asked next");
	assert.deepEqual(watch({ type: "auto_retry_start", attempt: 2, maxAttempts: 3 }), { activity: "retrying, attempt 2 of 3", work: "retrying" });
	assert.deepEqual(watch({ type: "auto_retry_end" }), waiting);
	assert.deepEqual(watch({ type: "compaction_start" }), { activity: "compacting context", work: "compacting" });
	assert.deepEqual(watch({ type: "compaction_end" }), waiting);
	assert.deepEqual(watch({ type: "message_update", assistantMessageEvent: { type: "thinking_delta" } }), { activity: "thinking", work: "thinking" });
	assert.equal(watch({ type: "message_start" }), undefined);
});

test("only a compaction that finished counts; an aborted or failed one does not", () => {
	const result = { summary: "s", firstKeptEntryId: "e", tokensBefore: 1 };
	assert.equal(compactionDone({ type: "compaction_end", result, aborted: false }), true);
	assert.equal(compactionDone({ type: "compaction_end", result: undefined, aborted: false }), false, "a failed compaction has no result");
	assert.equal(compactionDone({ type: "compaction_end", result, aborted: true }), false);
	assert.equal(compactionDone({ type: "compaction_start" }), false);
});

test("each reply adds its usage, one turn and the time the model took", () => {
	const none = { usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, turns: 0, airtimeMs: 0, shares: [] };
	const flash = { provider: "opencode-go", model: "deepseek-v4.1-flash" };
	const one = countReply(none, { role: "assistant", ...flash, timestamp: 1_000, usage: { input: 5, output: 2, cost: { total: 0.1 } } }, 3_500);
	const spent = { usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0.1 }, turns: 1, airtimeMs: 2_500 };
	assert.deepEqual(one, { ...spent, shares: [{ ...flash, ...spent }] });
	const two = countReply(one, { role: "assistant", ...flash, usage: { input: 1, output: 1 } }, 9_000);
	assert.deepEqual([two.turns, two.airtimeMs, two.usage.input], [2, 2_500, 6], "a reply that does not say when it began adds no time");
	const refused = countReply(two, { role: "assistant", ...flash, stopReason: "error", timestamp: 8_500, usage: { input: 0, output: 1 } }, 9_000);
	assert.deepEqual([refused.turns, refused.shares[0]?.turns, refused.usage.output, refused.airtimeMs], [2, 2, two.usage.output + 1, 3_000], "a request that failed used time, and is no reply");
	const three = countReply(two, { role: "assistant", provider: "anthropic", model: "claude-haiku-4-5", timestamp: 9_000, usage: { input: 7, cost: { total: 1 } } }, 9_400);
	assert.deepEqual(three.shares.map((share) => [share.provider, share.turns, share.usage.input, share.airtimeMs]), [["opencode-go", 2, 6, 2_500], ["anthropic", 1, 7, 400]], "each model that answered has its own share");
	assert.equal(three.usage.input, 13);
	assert.equal(countReply(one, { role: "assistant", timestamp: 9_000 }, 8_000).airtimeMs, 2_500, "a clock that was set back takes nothing away");
});
