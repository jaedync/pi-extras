/** A swarm writer with a shell and a check in a real Pi session: its tools, its real check in its worktree, and what the script gets. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { agentDir, ai, parent, removeScratch, scratch, until } from "./support/reload-harness.mts";
import { readOnlyShellProblem } from "../lib/subagents/sandbox.ts";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
after(removeScratch);
// The script's own sandbox needs Node 25.3 and has its own tests.
writeFileSync(join(agentDir, "pi-extras.json"), JSON.stringify({ swarm: { models: ["faux/cheap"], defaultModel: "faux/cheap", allowReducedSandbox: true } }));

const SCRIPT = `export const meta = { name: "fix", web: false }
return await agent("task-writer", { label: "writer", readOnly: false, isolation: "worktree", shell: true, details: true, check: "grep -qx three a.txt || { cat a.txt; exit 3; }", fixUntilPass: 1 });`;
const textOf = (message: any): string => (typeof message.content === "string" ? message.content : message.content.map((part: any) => part.text ?? "").join(""));

test("a writer runs its tests, its check fails and goes back to it, and the script gets the checked reply", { timeout: 90_000, skip: readOnlyShellProblem() }, async () => {
	const repo = join(scratch, "repo");
	mkdirSync(repo);
	writeFileSync(join(repo, "a.txt"), "one\n");
	const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
	// In the repository: making a worktree commits too.
	git("init", "-q"); git("config", "user.name", "t"); git("config", "user.email", "t@example.com"); git("add", "."); git("commit", "-qm", "first");
	let last: any[] = [], tools: string[] = [];
	const p = await parent(packageRoot, { cwd: repo, answer: ({ context }) => {
		last = structuredClone(context.messages);
		tools = last.flatMap((message) => message.toolsAdded ?? []).map((tool: any) => tool.name);
		const replies = last.filter((message) => message.role === "assistant").length;
		// The read comes in the same reply as the command: it must see what the command did.
		if (replies === 0) return ai.fauxAssistantMessage([ai.fauxToolCall("bash", { command: "sleep 0.4; echo two > a.txt; echo x > /etc/writer 2>&1; pwd" }), ai.fauxToolCall("read", { path: "a.txt" })]);
		if (replies === 1) return ai.fauxAssistantMessage("Two is right.");
		if (replies === 2) return ai.fauxAssistantMessage(ai.fauxToolCall("write", { path: "a.txt", content: "three\n" }));
		return ai.fauxAssistantMessage("Three it is.");
	} });
	try {
		const swarm = p.session.agent.state.tools.find((each: any) => each.name === "swarm");
		const { details: { id } } = await swarm.execute("swarm-1", { script: SCRIPT }, undefined);
		const file = join(scratch, "parents", `${p.session.sessionFile.split("/").at(-1).replace(/\.jsonl$/, "")}.swarm-${id}.json`);
		const journal = () => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined);
		await until("the run ends", () => journal()?.report !== undefined, 60_000);
		const { state, result, agents, report } = journal();
		assert.deepEqual([state, agents[0].state], ["done", "done"], report);
		assert.deepEqual([["bash", "edit", "write", "read"].every((name) => tools.includes(name)), tools.includes("subagent"), tools.includes("message")], [true, false, false]);
		const [bash, read] = last.filter((message) => message.role === "toolResult").map(textOf);
		assert.match(bash ?? "", /Read-only file system[\s\S]*repo\.worktrees[\s\S]*Writes outside your worktree are blocked/);
		assert.match(read ?? "", /^two/, "tools go one at a time, so no command changes a path that another tool just checked");
		const fix = last.filter((message) => message.role === "user").map(textOf).find((text) => text.includes("fix round 1 of 1")) ?? "";
		assert.match(fix, /failed \(exit 3\)[\s\S]*two/);
		assert.match(result.reply, /Three it is\.$/);
		assert.deepEqual(result.check, { passed: true, exitCode: 0, output: "(no output)" });
		assert.deepEqual([agents[0].check.rounds, readFileSync(join(agents[0].worktree, "a.txt"), "utf8"), readFileSync(join(repo, "a.txt"), "utf8")], [1, "three\n", "one\n"]);
	} finally { await p.close(); }
});
