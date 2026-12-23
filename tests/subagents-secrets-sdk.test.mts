/** The logins stay out of reach in a real session (support/reload-harness.mts): the extension, its launcher, Pi's tools and the sandbox, with canaries in the scratch home. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ai, parent, removeScratch, scratch, until } from "./support/reload-harness.mts";
import { readOnlyShellProblem } from "../lib/subagents/sandbox.ts";

const CANARY = "canary-5d1e";
const repo = fileURLToPath(new URL("..", import.meta.url));
after(removeScratch);

test("a read-only shell reads no login with its tools or its shell; another subagent does", { timeout: 60_000, skip: readOnlyShellProblem() }, async () => {
	mkdirSync(join(scratch, ".ssh"), { recursive: true });
	writeFileSync(join(scratch, ".ssh", "id_test"), CANARY);
	writeFileSync(join(scratch, "plain.txt"), "plain text");
	process.env.TEST_API_KEY = CANARY;
	const looks = [["bash", { command: "cat ~/.ssh/id_test; echo \"key=$TEST_API_KEY\"; cat plain.txt" }], ["read", { path: join(scratch, ".ssh", "id_test") }], ["read", { path: "/proc/self/environ" }], ["grep", { pattern: "canary", path: "/proc/self/environ" }]] as const;
	const p = await parent(repo, { cwd: scratch, answer: ({ context }) => {
		const done = context.messages.filter((message: any) => message.role === "toolResult").length;
		const next = looks[done];
		return next ? ai.fauxAssistantMessage(ai.fauxToolCall(next[0], next[1])) : ai.fauxAssistantMessage("Looked.");
	} });
	const spawn = (name: string, more: object) => p.session.agent.state.tools.find((tool: any) => tool.name === "subagent").execute(`spawn-${name}`, { name, task: "Look around", model: "faux/cheap", ...more }, undefined);
	try {
		await spawn("shell", { readOnlyShell: true });
		await spawn("plain", {});
		await until("both finish", () => ["shell", "plain"].every((name) => p.record(name)?.state === "idle"), 20_000);
		assert.match(p.transcript("shell"), /plain text/, "its shell works");
		assert.match(p.transcript("shell"), /hidden from you/);
		assert.ok(!p.transcript("shell").includes(CANARY), "the read-only shell saw a login");
		assert.ok(p.transcript("plain").includes(CANARY), "a subagent that may need a login keeps it");
	} finally { delete process.env.TEST_API_KEY; await p.close(); }
});
