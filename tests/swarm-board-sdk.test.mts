/** A swarm team in real Pi sessions: how posts reach a worker whose tool runs, and what a worker with no board has. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { agentDir, ai, parent, removeScratch, scratch, until } from "./support/reload-harness.mts";
import { readOnlyShellProblem } from "../lib/subagents/sandbox.ts";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
after(removeScratch);
// The script's own sandbox needs Node 25.3 and has its own tests.
writeFileSync(join(agentDir, "pi-extras.json"), JSON.stringify({ swarm: { models: ["faux/cheap"], defaultModel: "faux/cheap", allowReducedSandbox: true } }));

const SCRIPT = `export const meta = { name: "team", web: false }
await parallel([
	() => agent("task-reader", { label: "reader", board: "team", shell: true }),
	() => agent("task-writer", { label: "writer", board: "team" }),
	() => agent("task-alone"),
]);
return posts("team");`;
const POSTS = ["one", "two https://posted.example.net", "three"];
const textOf = (message: any): string => (typeof message.content === "string" ? message.content : message.content.map((part: any) => part.text ?? "").join(""));

test("posts that come while a tool runs reach the model together, in order, right after the tool's result; no board, no tool", { timeout: 90_000, skip: readOnlyShellProblem() }, async () => {
	const seen = new Map<string, any>();
	const flag = join(scratch, "posted");
	const p = await parent(packageRoot, { answer: async ({ context }) => {
		const task = /task-(\w+)/.exec(textOf(context.messages.find((message: any) => message.role === "user")))?.[1] ?? "";
		const results = context.messages.filter((message: any) => message.role === "toolResult").length;
		if (task === "writer") {
			await until("the reader's bash runs", () => seen.has("reader"));
			const text = POSTS[results];
			if (text !== undefined) return ai.fauxAssistantMessage(ai.fauxToolCall("post", { text }));
			writeFileSync(flag, "");
			return ai.fauxAssistantMessage("Posted all.");
		}
		// Pi goes on with the same list, so each request is kept as it was sent.
		seen.set(task, structuredClone(context.messages));
		if (task === "reader" && results === 0) return ai.fauxAssistantMessage(ai.fauxToolCall("bash", { command: `until [ -f ${flag} ]; do sleep 0.05; done; echo waited` }));
		return ai.fauxAssistantMessage("Done.");
	} });
	try {
		const swarm = p.session.agent.state.tools.find((each: any) => each.name === "swarm");
		const { details: { id } } = await swarm.execute("swarm-1", { script: SCRIPT }, undefined);
		const file = join(scratch, "parents", `${p.session.sessionFile.split("/").at(-1).replace(/\.jsonl$/, "")}.swarm-${id}.json`);
		const journal = () => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined);
		await until("the run ends", () => journal()?.report !== undefined, 60_000);
		assert.equal(journal().state, "done", journal().report);
		assert.deepEqual(journal().result, POSTS.map((text) => ({ from: "writer", to: null, text })));
		const messages = seen.get("reader");
		const at = messages.findIndex((message: any) => message.role === "toolResult");
		assert.match(textOf(messages[at]), /waited/);
		const mail = messages.slice(at + 1);
		assert.deepEqual(mail.map((message: any) => message.role), ["user", "user", "user"], "no reply between them");
		assert.deepEqual(mail.map(textOf).join("\n").split("Post from ").slice(1).map((post: string) => post.split("\n")[1]), POSTS);
		const said = JSON.stringify(messages);
		assert.match(said, /You are \\"reader\\" on the message board \\"team\\"/);
		assert.match(said, /\\"writer\\": \\"task-writer\\"/);
		assert.ok(!JSON.stringify(seen.get("alone")).includes("message board"));
		const toolsOf = (task: string): string[] => seen.get(task)[0].toolsAdded.map((tool: any) => tool.name);
		assert.deepEqual([toolsOf("reader").includes("post"), toolsOf("alone").includes("read"), toolsOf("alone").includes("post")], [true, true, false]);
	} finally { await p.close(); }
});
