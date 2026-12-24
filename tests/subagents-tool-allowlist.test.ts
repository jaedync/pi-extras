import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { allowedTools, checkAllowlist } from "../lib/subagents/allowlist.ts";
import { childToolNames, swarmToolNames } from "../lib/subagents/child.ts";
import { ChildIndex } from "../lib/subagents/restore.ts";
import { subagentTool, type ToolContext } from "../lib/subagents/tools.ts";
import { teamHarness } from "./support/team-harness.ts";

const ACTIVE = ["read", "bash", "edit", "write", "grep", "web_search", "subagent", "message", "stop_subagent", "computer_use"];
const warn = (message: string) => assert.fail(message);

function setup() {
	const h = teamHarness();
	const luna = { ref: "openai-codex/gpt-6-luna", model: { provider: "openai-codex", id: "gpt-6-luna" } };
	const context: ToolContext = { team: h.team, allowed: [luna], fallbackModel: luna.ref, thinking: {}, modelTable: "", guide: "", replyTimeoutMs: 60_000,
		now: Date.now, childTools: (readOnly) => childToolNames(ACTIVE, readOnly) };
	const call = (parent: string, args: Record<string, unknown>) => (subagentTool(context, parent).execute as any)("id", args, undefined, undefined);
	return { h, call, description: subagentTool(context, "main").description };
}

test("a child with an allowlist gets only those tools, out of the ones it could have", () => {
	const available = childToolNames(ACTIVE, false);
	assert.deepEqual(allowedTools(available, ["read", "grep"]), ["read", "grep"]);
	assert.deepEqual(allowedTools(available, undefined), available, "no allowlist: everything it could have");
	assert.deepEqual(allowedTools(childToolNames(ACTIVE, true), ["read", "find"]), ["read", "find"], "readOnly adds the read tools it can then name");
});

test("an allowlist may name the team tools, which every child keeps anyway, and repeats count once", () => {
	assert.deepEqual(checkAllowlist(["read", "message", "read", "subagent"], childToolNames(ACTIVE, false), false), { ok: true, tools: ["read"] });
});

test("an allowlist that can't be met says what the child can have", () => {
	const available = childToolNames(ACTIVE, false);
	const empty = checkAllowlist([], available, false);
	assert.ok(!empty.ok && /tools is empty/.test(empty.error) && /It can have: read, bash, edit, write, grep, web_search\./.test(empty.error));
	const unknown = checkAllowlist(["read", "computer_use", "lint"], available, false);
	assert.ok(!unknown.ok && /computer_use, lint are not available to this subagent\. It can have: read, bash/.test(unknown.error));
	const writes = checkAllowlist(["read", "bash", "edit"], childToolNames(ACTIVE, true), true);
	assert.ok(!writes.ok && /readOnly: true gives only tools that can't change your files or run commands that the model chooses, so tools cannot list bash, edit\. Remove them from tools, or leave out readOnly\./.test(writes.error), !writes.ok ? writes.error : "");
});

test("readOnly keeps only tools known not to write files or run commands; unknown extension and MCP tools are dropped", () => {
	const parent = ["read", "powershell", "bash", "edit", "write", "grep", "find", "ls", "web_search", "kagi_search", "fetch_content", "get_search_content",
		"pull_link", "web_fetch", "mcp__db__query", "deploy", "subagent", "message"];
	assert.deepEqual(childToolNames(parent, true), ["read", "grep", "find", "ls", "web_search", "kagi_search", "fetch_content", "get_search_content", "pull_link", "web_fetch"]);
	assert.deepEqual(childToolNames(["bash"], true), ["read", "grep", "find", "ls"], "the read tools come even when the parent lacks them");
	for (const name of ["powershell", "mcp__db__query", "deploy"]) {
		const refused = checkAllowlist(["read", name], childToolNames(parent, true), true);
		assert.ok(!refused.ok && refused.error.startsWith(`readOnly: true gives only tools that can't change your files or run commands that the model chooses, so tools cannot list ${name}. Remove it from tools`), name);
	}
	assert.deepEqual(checkAllowlist(["read", "web_search"], childToolNames(parent, true), true), { ok: true, tools: ["read", "web_search"] });
});

test("the subagent tool puts the allowlist on the record, and refuses one it can't meet at spawn", async () => {
	const { h, call, description } = setup();
	assert.match(description, /Pass tools to give it only the named tools; its message and clock tools always stay\./);
	await call("main", { task: "look around", name: "looker", tools: ["read", "grep"] });
	assert.deepEqual(h.team.get("looker")?.tools, ["read", "grep"]);
	await call("main", { task: "do anything", name: "anything" });
	assert.equal(h.team.get("anything")?.tools, undefined, "no allowlist: every tool it could have");
	await assert.rejects(call("main", { task: "x", tools: [] }), /tools is empty/);
	await assert.rejects(call("main", { task: "x", tools: ["bash"], readOnly: true }), /readOnly: true gives only tools that can't change your files or run commands that the model chooses/);
	await assert.rejects(call("main", { task: "x", tools: ["lint"] }), /lint is not available to this subagent\. It can have: read, bash/);
	await h.team.close();
});

test("a child with an allowlist can't give its own subagents more than it has", async () => {
	const { h, call } = setup();
	await call("main", { task: "lead the work", name: "lead", tools: ["read", "bash"] });
	await tick();
	await call("lead", { task: "help out", name: "helper" });
	assert.deepEqual(h.team.get("helper")?.tools, ["read", "bash"], "inherits its parent's allowlist");
	await assert.rejects(call("lead", { task: "edit", tools: ["edit"] }), /edit is not available to this subagent\. It can have: read, bash\./);
	await h.team.close();
});

test("the allowlist survives the index, so a resume or a restore keeps the same tools", () => {
	const dir = mkdtempSync(join(tmpdir(), "allowlist-index-"));
	try {
		const record = { name: "looker", parent: "main", depth: 1, model: "faux/cheap", task: "t", readOnly: false, fork: false, blocking: false,
			state: "idle" as const, createdAt: 1, activity: null, runs: 1, toolCalls: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } };
		new ChildIndex(dir, "p", dir).save([{ ...record, tools: ["read", "grep"] }]);
		assert.deepEqual(new ChildIndex(dir, "p", dir).load(warn)[0]?.tools, ["read", "grep"]);
		new ChildIndex(dir, "p", dir).save([{ ...record, tools: "read" as never }]);
		assert.throws(() => new ChildIndex(dir, "p", dir).load(warn), /invalid/i);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a read-only child's own subagents are read-only too, whatever its spawn asks", async () => {
	const h = teamHarness();
	const reviewer = h.spawn("Review the plan", { name: "reviewer", readOnly: true });
	await tick();
	const helper = h.spawn("Fix what you find", { name: "helper", parent: reviewer, readOnly: false });
	assert.equal(h.team.get(helper)?.readOnly, true, "readOnly can't be shed by starting a subagent");
	const free = h.spawn("Unrelated work", { name: "free", readOnly: false });
	assert.equal(h.team.get(free)?.readOnly, false);
	await h.team.close();
});

test("no child gets session_log, which reads the sessions that the read guard hides from it", () => {
	const parent = [...ACTIVE, "session_log"];
	for (const [readOnly, shell] of [[false, false], [true, false], [true, true]] as const) {
		const names = childToolNames(parent, readOnly, [], shell);
		assert.ok(!names.includes("session_log"));
		for (const web of [false, true]) assert.ok(!swarmToolNames([...names, "session_log"], readOnly, web).includes("session_log"));
		assert.equal(checkAllowlist(["session_log"], names, readOnly, shell).ok, false);
	}
});

test("tool_feedback stays with every child whose parent has it: with an allowlist and when read-only", () => {
	const parent = [...ACTIVE, "tool_feedback"];
	assert.deepEqual(allowedTools(childToolNames(parent, false), ["read", "grep"]), ["read", "grep", "tool_feedback"]);
	assert.ok(childToolNames(parent, true).includes("tool_feedback"), "it writes only its own state file, so a read-only child keeps it");
	assert.deepEqual(allowedTools(childToolNames(parent, true), ["read"]), ["read", "tool_feedback"]);
	assert.deepEqual(checkAllowlist(["read", "tool_feedback"], childToolNames(parent, true), true), { ok: true, tools: ["read", "tool_feedback"] });
	assert.deepEqual(allowedTools(childToolNames(ACTIVE, false), ["read"]), ["read"], "a parent without it gives none");
});
