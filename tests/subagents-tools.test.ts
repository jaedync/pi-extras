import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { Team } from "../lib/subagents/team.ts";
import { stopTool, subagentTool, userSendWords } from "../lib/subagents/tools.ts";
import type { AgentRecord, ChildHandle, SpawnRequest } from "../lib/subagents/types.ts";

/** A team whose children finish when the test says, behind the real `subagent` tool. */
function setup(maxConcurrent = 4) {
	const finishers = new Map<string, (text: string) => void>();
	const team = new Team({
		maxConcurrent, maxDepth: 1, replyTimeoutMs: 60_000, deliverToMain: () => undefined,
		launcher: {
			async launch(record: AgentRecord): Promise<ChildHandle> {
				let last: string | undefined;
				const messages: unknown[] = [];
				return {
					prompt: () => new Promise<void>((resolve) => finishers.set(record.name, (text) => { last = text; messages.push({ role: "assistant", content: [{ type: "text", text }] }); resolve(); })),
					steer: () => undefined, abort: async () => undefined, lastText: () => last, messages: () => messages,
					takeQueued: () => [], dispose: async () => undefined,
				};
			},
		},
	});
	const luna = { ref: "openai-codex/gpt-6-luna", model: { provider: "openai-codex", id: "gpt-6-luna", name: "GPT-6 Luna" } };
	const tool = subagentTool({ team, allowed: [luna as never], fallbackModel: luna.ref, thinking: {}, modelTable: "", guide: "", replyTimeoutMs: 60_000, now: Date.now }, "main");
	return { team, tool, finishers };
}

test("the subagent tool forwards isolation and states the writer rule", async (t) => {
	const { team, tool } = setup();
	t.mock.method(team, "spawn", (request: SpawnRequest) => {
		assert.equal(request.isolation, "worktree");
		return { ok: false, error: "spawn fixture" };
	});
	assert.match(tool.description, /^Start a subagent/);
	assert.match(tool.description, /The first child to edit files in a checkout \(the file's git repository; outside git, its cwd's, or yours without one\) holds it until its run ends/);
	assert.match(tool.description, /isolation: "worktree"/);
	assert.doesNotMatch(tool.description, /a child is a writer unless readOnly/);
	await assert.rejects((tool.execute as any)("id", { task: "Write a file", isolation: "worktree" }, undefined, undefined), /spawn fixture/);
	await team.close();
});

test("a subagent on the caller's own model gets the caller's thinking level when the call names none", async (t) => {
	const { team, tool } = setup();
	const seen: Array<string | undefined> = [];
	t.mock.method(team, "spawn", (request: SpawnRequest) => {
		seen.push(request.thinking);
		return { ok: false, error: "spawn fixture" };
	});
	const sameModel = { model: { provider: "openai-codex", id: "gpt-6-luna" }, thinkingLevel: "xhigh" };
	const otherModel = { model: { provider: "anthropic", id: "claude-opus-5-5" }, thinkingLevel: "xhigh" };
	await assert.rejects((tool.execute as any)("id", { task: "Check it" }, undefined, undefined, sameModel), /spawn fixture/);
	await assert.rejects((tool.execute as any)("id", { task: "Check it", thinking: "low" }, undefined, undefined, sameModel), /spawn fixture/);
	await assert.rejects((tool.execute as any)("id", { task: "Check it" }, undefined, undefined, otherModel), /spawn fixture/);
	await assert.rejects((tool.execute as any)("id", { task: "Check it" }, undefined, undefined), /spawn fixture/);
	assert.deepEqual(seen, ["xhigh", "low", undefined, undefined]);
	await team.close();
});

test("the subagent tool passes cwd on, and its schema and description explain cwd and isolation", async (t) => {
	const { team, tool } = setup();
	const properties = (tool.parameters as { properties: Record<string, { description?: string }> }).properties;
	assert.match(properties.cwd?.description ?? "", /absolute or ~\//);
	assert.match(properties.isolation?.description ?? "", /repository at cwd/);
	assert.match(tool.description, /cwd/);
	assert.match(tool.description, /\{ task, cwd: "~\/dev\/app", isolation: "worktree" \}/, "one short example");
	t.mock.method(team, "spawn", (request: SpawnRequest) => {
		assert.equal(request.cwd, "~/dev/app", "the team resolves it");
		return { ok: false, error: "spawn fixture" };
	});
	await assert.rejects((tool.execute as any)("id", { task: "Write a file", cwd: "~/dev/app" }, undefined, undefined), /spawn fixture/);
	await team.close();
});

test("a waited-on child that asks main a question ends the wait instead of deadlocking", async () => {
	const { team, tool, finishers } = setup();
	const call = (tool.execute as any)("id", { task: "check the lockfile", name: "checker", wait: true }, undefined, undefined);
	await tick();
	await tick();
	void team.send("checker", "main", "npm or pnpm?", { expectReply: true });
	const result = await call;
	assert.match(result.content[0].text, /checker asked you something/);
	assert.equal(result.details.detached, true);
	finishers.get("checker")?.("done");
	await team.close();
});

test("a waited-on child's report is the tool result, with the report in details", async () => {
	const { tool, finishers, team } = setup();
	const call = (tool.execute as any)("id", { task: "count files", name: "counter", wait: true }, undefined, undefined);
	await tick();
	await tick();
	finishers.get("counter")!("**3** files");
	const result = await call;
	assert.equal(result.details.report, "**3** files");
	assert.match(result.content[0].text, /counter \(openai-codex\/gpt-6-luna\) finished after/);
	await team.close();
});

test("stop_subagent stops one of yours and returns how it ended, and refuses agents that aren't yours", async () => {
	const { team, tool, finishers } = setup();
	const stop = stopTool({ team } as never, "main");
	await (tool.execute as any)("id", { task: "survey the repo", name: "surveyor" }, undefined, undefined);
	await tick();
	await tick();
	const stopped = await (stop.execute as any)("id", { name: "surveyor" }, undefined, undefined);
	assert.match(stopped.content[0].text, /^Stopped surveyor\. surveyor \(openai-codex\/gpt-6-luna\) was stopped after/);
	assert.equal(stopped.details.state, "stopped");
	assert.equal(team.get("surveyor")?.state, "stopped");
	const again = await (stop.execute as any)("id", { name: "surveyor" }, undefined, undefined);
	assert.match(again.content[0].text, /surveyor had already stopped; nothing to stop\./);
	await assert.rejects((stop.execute as any)("id", { name: "ghost" }, undefined, undefined), /No agent named ghost/);
	// A child can stop only agents under it.
	const childStop = stopTool({ team } as never, "surveyor");
	await (tool.execute as any)("id", { task: "another job", name: "other" }, undefined, undefined);
	await assert.rejects((childStop.execute as any)("id", { name: "other" }, undefined, undefined), /other is not one of your subagents/);
	finishers.get("other")?.("done");
	await team.close();
});

test("stop_subagent with all stops every live agent you started, and says when there are none", async () => {
	const { team, tool } = setup();
	const stop = stopTool({ team } as never, "main");
	assert.match((await (stop.execute as any)("id", { name: "all" }, undefined, undefined)).content[0].text, /No subagents of yours are running\./);
	await (tool.execute as any)("id", { task: "one", name: "one" }, undefined, undefined);
	await (tool.execute as any)("id", { task: "two", name: "two" }, undefined, undefined);
	await tick();
	await tick();
	const result = await (stop.execute as any)("id", { name: "all" }, undefined, undefined);
	assert.match(result.content[0].text, /^Stopped 2 subagents: one, two\./);
	assert.deepEqual([team.get("one")?.state, team.get("two")?.state], ["stopped", "stopped"]);
	await team.close();
});

test("the inspector says what became of the user's message, for a paused or queued child too", () => {
	assert.equal(userSendWords({ ok: true, delivered: "steered" }), "Delivered after its current step.");
	assert.equal(userSendWords({ ok: true, delivered: "resumed" }), "It resumed to handle your message.");
	assert.equal(userSendWords({ ok: true, delivered: "replied" }), "Answered its question.");
	assert.equal(userSendWords({ ok: true, delivered: "queued" }), "It waits in line to run; it reads this when its run starts.");
	assert.equal(userSendWords({ ok: true, delivered: "inbox", notice: "It is paused." }), "It waits in its inbox for its next run. It is paused.");
});

test("a stop of an agent that never started says it was cancelled while queued, not how long it ran", async () => {
	const { team, tool, finishers } = setup(1);
	const stop = stopTool({ team } as never, "main");
	await (tool.execute as any)("id", { task: "first job", name: "first" }, undefined, undefined);
	await (tool.execute as any)("id", { task: "second job", name: "second" }, undefined, undefined);
	await tick();
	assert.equal(team.get("second")?.state, "queued");
	const stopped = await (stop.execute as any)("id", { name: "second" }, undefined, undefined);
	assert.match(stopped.content[0].text, /^Stopped second\. second \(openai-codex\/gpt-6-luna\) was cancelled while queued; it never started \(\$0\)\./);
	assert.doesNotMatch(stopped.content[0].text, /stopped after|Session:/);
	finishers.get("first")?.("done");
	await team.close();
});

test("a new start takes the name of an agent that never started, and a rename says which name was taken", async () => {
	const { team, tool, finishers } = setup(1);
	const stop = stopTool({ team } as never, "main");
	await (tool.execute as any)("id", { task: "first job", name: "first" }, undefined, undefined);
	await (tool.execute as any)("id", { task: "oracle job", name: "oracle" }, undefined, undefined);
	await tick();
	await (stop.execute as any)("id", { name: "oracle" }, undefined, undefined);
	const again = await (tool.execute as any)("id", { task: "oracle job, take two", name: "oracle" }, undefined, undefined);
	assert.match(again.content[0].text, /^Started oracle on /);
	assert.doesNotMatch(again.content[0].text, /was taken/);
	assert.equal(team.get("oracle")?.task, "oracle job, take two");
	assert.equal(team.get("oracle")?.state, "queued");
	// A name held by an agent that ran stays its own: the new one gets -2, and the result says so.
	const renamed = await (tool.execute as any)("id", { task: "another first job", name: "first" }, undefined, undefined);
	assert.match(renamed.content[0].text, /The name first was taken; this agent is first-2\./);
	finishers.get("first")?.("done");
	await team.close();
});

test("a name that an after list names stays taken, even when that agent never started", async () => {
	const { team, tool, finishers } = setup(1);
	const stop = stopTool({ team } as never, "main");
	await (tool.execute as any)("id", { task: "first job", name: "first" }, undefined, undefined);
	await (tool.execute as any)("id", { task: "build", name: "build" }, undefined, undefined);
	await (tool.execute as any)("id", { task: "check the build", name: "checker", after: ["build"] }, undefined, undefined);
	await tick();
	await (stop.execute as any)("id", { name: "build" }, undefined, undefined);
	await (stop.execute as any)("id", { name: "checker" }, undefined, undefined);
	const again = await (tool.execute as any)("id", { task: "build again", name: "build" }, undefined, undefined);
	assert.match(again.content[0].text, /The name build was taken; this agent is build-2\./);
	finishers.get("first")?.("done");
	await team.close();
});
