import { test } from "node:test";
import assert from "node:assert/strict";
import { allowanceIn, allowanceMeter } from "../lib/subagents/allowance-meter.ts";
import { childToolNames, CHILD_TOOL_EXCLUDE, scopeError, swarmToolNames } from "../lib/subagents/child.ts";
import { teamToolsFor } from "../lib/subagents/serve.ts";
import type { ToolContext } from "../lib/subagents/tools.ts";
import type { AgentRecord } from "../lib/subagents/types.ts";
import { swarmWorkerInstructions } from "../lib/swarm/preamble.ts";

test("no child ever gets the swarm tool", () => {
	assert.ok(CHILD_TOOL_EXCLUDE.includes("swarm"));
	assert.deepEqual(childToolNames(["read", "bash", "swarm", "subagent"], false), ["read", "bash"]);
});

test("the Go allowance comes from the usage OpenCode adds to a stream's last chunk", () => {
	assert.equal(allowanceIn({ id: "r1", usage: { prompt_tokens: 10, opencode: { allowance: 0.0031, list_cost: 0.005 } } }), 0.0031);
	assert.equal(allowanceIn({ type: "response.completed", response: { usage: { opencode: { allowance: 0.2 } } } }), 0.2);
	assert.equal(allowanceIn({ type: "message_delta", usage: { opencode: { allowance: 0.1 } } }), 0.1);
	for (const data of [undefined, null, "x", { usage: {} }, { usage: { opencode: { allowance: "1" } } }, { usage: { opencode: { allowance: -1 } } }]) assert.equal(allowanceIn(data), undefined);
});

test("the meter sums each response once, from the units its record had", () => {
	const handlers = new Map<string, (event: unknown) => void>();
	const seen: number[] = [];
	const extension = allowanceMeter((units) => seen.push(units), 0.5);
	(extension as unknown as { factory(pi: unknown): void }).factory({ on: (name: string, handler: (event: unknown) => void) => { handlers.set(name, handler); } });
	const emit = (data: unknown) => handlers.get("provider_stream_event")?.({ type: "provider_stream_event", provider: "opencode-go", data });
	emit({ id: "a", choices: [] });
	emit({ id: "a", usage: { opencode: { allowance: 0.25 } } });
	emit({ id: "a", usage: { opencode: { allowance: 0.25 } } });
	emit({ id: "b", usage: { opencode: { allowance: 0.125 } } });
	assert.deepEqual(seen, [0.75, 0.875]);
});

const tc = { replyTimeoutMs: 60_000, now: Date.now, modelTable: "", guide: "", fallbackModel: null, allowed: [], thinking: {}, team: { get: () => undefined, list: () => [] } } as unknown as ToolContext;
const child = (extra: Partial<AgentRecord>) => ({ name: "w", parent: "main", depth: 1, readOnly: true, ...extra }) as AgentRecord;

test("a swarm worker gets only the clock; another child messages and may spawn", () => {
	assert.deepEqual(teamToolsFor(child({ swarm: "swarm-1" }), tc, 2, ["read"]).map((tool) => tool.name), ["clock"]);
	assert.deepEqual(teamToolsFor(child({}), tc, 2, ["read"]).map((tool) => tool.name), ["message", "clock", "subagent", "stop_subagent"]);
	assert.deepEqual(teamToolsFor(child({}), tc, 1, ["read"]).map((tool) => tool.name), ["message", "clock"]);
});

test("the worker preamble is short and says reply-only, read-only and the turn limit", () => {
	const text = swarmWorkerInstructions({ readOnly: true, readOnlyShell: true, maxTurns: 12 });
	assert.match(text, /one narrow task/);
	assert.match(text, /do all of it/);
	assert.doesNotMatch(text, /as few/, "nothing tells a worker to do less than the task takes");
	assert.match(text, /can't message anyone/);
	assert.match(text, /at most 12 replies/);
	assert.match(text, /read-only files/);
	assert.ok(text.length < 1_000, `${text.length} characters`);
	assert.match(swarmWorkerInstructions({ readOnly: false, worktree: { path: "/w/t" } }), /only inside your worktree, \/w\/t/);
});

test("a swarm worker's model is checked against swarm.models, not main's scoped models", () => {
	const inScope = (model: string) => model === "openai-codex/gpt-6-luna";
	assert.equal(scopeError({ model: "opencode-go/deepseek-v4.1-flash", swarm: "audit-1a2b" }, inScope), undefined);
	assert.match(scopeError({ model: "opencode-go/deepseek-v4.1-flash" }, inScope) ?? "", /is out of scope/);
	assert.equal(scopeError({ model: "openai-codex/gpt-6-luna" }, inScope), undefined);
	assert.equal(scopeError({ model: "x/y" }, undefined), undefined);
});

test("a swarm worker never publishes or reaches other sessions, and a writer has no shell (review round 2, H-C; round 3, medium)", () => {
	const names = ["read", "artifact_publish", "artifact_ask", "postbox_send", "postbox_publish", "intercom", "bash", "powershell", "edit", "write", "web_search",
		"github_push_files", "mcp", "pull_link", "fetch_content", "tool_feedback", "shell_job_start"];
	// An allowlist, not a list of tools that publish: an MCP or extension tool main has loaded could push or post.
	assert.deepEqual(swarmToolNames(names, true, true), ["read", "bash", "web_search", "pull_link", "fetch_content", "tool_feedback"]);
	assert.deepEqual(swarmToolNames(names, false, true), ["read", "edit", "write", "web_search", "pull_link", "fetch_content", "tool_feedback"]);
	assert.deepEqual(swarmToolNames(names, false, false, true), ["read", "bash", "edit", "write", "tool_feedback"], "a shell only when its script asks for one");
	const writer = swarmWorkerInstructions({ readOnly: false, worktree: { path: "/w/t" } });
	assert.match(writer, /You have no shell/);
});

test("a swarm worker gets no web tools when its script's meta sets web: false (M2, M1 Found 3)", () => {
	const web = ["pull_link", "fetch_content", "get_search_content", "web_search", "kagi_search", "web_fetch"];
	const names = ["read", "grep", "bash", "edit", "write", ...web, "tool_feedback"];
	assert.deepEqual(swarmToolNames(names, true), ["read", "grep", "bash", "tool_feedback"], "a GET URL can carry data out");
	assert.deepEqual(swarmToolNames(names, false), ["read", "grep", "edit", "write", "tool_feedback"]);
	assert.deepEqual(swarmToolNames(names, true, true), ["read", "grep", "bash", ...web, "tool_feedback"]);
	assert.match(swarmWorkerInstructions({ readOnly: true, maxTurns: 4 }), /no web tools/);
	assert.doesNotMatch(swarmWorkerInstructions({ readOnly: true, maxTurns: 4, swarmWeb: true }), /no web tools/);
});
