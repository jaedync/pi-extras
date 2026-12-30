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

for (const stopReason of ["stop", "length"]) test(`a post that comes with a worker's final reply (${stopReason}) lets it reply again, and its message tool then refuses`, { timeout: 90_000 }, async () => {
	const requests = { early: 0, late: 0 };
	const refusals: string[] = [];
	const p = await parent(packageRoot, { answer: async ({ context }) => {
		const task = textOf(context.messages.find((message: any) => message.role === "user")).includes("task-early") ? "early" : "late";
		const at = ++requests[task];
		if (task === "late") {
			// Its post is steered in while the other one's first reply is under way; it ends only once that one is done.
			if (at === 1) { await until("the other's reply is under way", () => requests.early === 1); return ai.fauxAssistantMessage(ai.fauxToolCall("message", { text: "news" })); }
			await until("the other's last reply", () => requests.early === 3);
			return ai.fauxAssistantMessage("Done.");
		}
		if (at === 1) { await until("the post is out", () => requests.late === 2); return ai.fauxAssistantMessage("First result.", { stopReason }); }
		if (at === 2) return ai.fauxAssistantMessage(ai.fauxToolCall("message", { text: "thanks" }));
		refusals.push(textOf(context.messages.at(-1)));
		return ai.fauxAssistantMessage("Second result, with the news.");
	} });
	try {
		const swarm = p.session.agent.state.tools.find((each: any) => each.name === "swarm");
		const script = 'export const meta = { name: "pair", web: false }\nreturn { replies: await parallel(["early", "late"].map((label) => () => agent("task-" + label, { label, board: "pair" }))), posts: posts("pair") }';
		const { details: { id } } = await swarm.execute("swarm-2", { script }, undefined);
		const file = join(scratch, "parents", `${p.session.sessionFile.split("/").at(-1).replace(/\.jsonl$/, "")}.swarm-${id}.json`);
		const journal = () => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined);
		await until("the run ends", () => journal()?.report !== undefined, 60_000);
		assert.match(refusals.join(), /gave your final reply, and after it a worker posts no more/);
		assert.deepEqual(journal().result.posts, [{ from: "late", to: null, text: "news" }]);
		assert.match(journal().result.replies[0], /Second result, with the news\./);
	} finally { await p.close(); }
});

test("posts that come while a tool runs reach the model together, in order, right after the tool's result; no board, no tool", { timeout: 90_000, skip: readOnlyShellProblem() }, async () => {
	const seen = new Map<string, any>();
	const flag = join(scratch, "posted");
	const p = await parent(packageRoot, { answer: async ({ context }) => {
		const task = /task-(\w+)/.exec(textOf(context.messages.find((message: any) => message.role === "user")))?.[1] ?? "";
		const results = context.messages.filter((message: any) => message.role === "toolResult").length;
		if (task === "writer") {
			await until("the reader's bash runs", () => seen.has("reader"));
			const text = POSTS[results];
			if (text !== undefined) return ai.fauxAssistantMessage(ai.fauxToolCall("message", { text }));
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
		assert.deepEqual([toolsOf("reader").includes("message"), toolsOf("alone").includes("read"), toolsOf("alone").includes("message")], [true, true, false]);
	} finally { await p.close(); }
});
