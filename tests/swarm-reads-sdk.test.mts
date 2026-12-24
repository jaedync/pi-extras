/** What the workers of a swarm with the web can read in a real session: Pi's tools, the launcher, the sandbox and the run's report. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { agentDir, ai, parent, removeScratch, scratch, until } from "./support/reload-harness.mts";
import { readOnlyShellProblem } from "../lib/subagents/sandbox.ts";

const PRIVATE = "private-7c2f", IN_REPO = "repo-41aa", NAMED = "named-90be", SKILL = "skill-c3d8";
const packageRoot = fileURLToPath(new URL("..", import.meta.url));
after(removeScratch);

const put = (path: string, text: string): string => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); return path; };
const repo = join(scratch, "dev", "repo");
put(join(repo, "src", "a.txt"), IN_REPO);
execFileSync("git", ["init", "-q", repo]);
const notes = put(join(scratch, "notes", "private.md"), PRIVATE);
put(join(scratch, "extra", "named.txt"), NAMED);
const guide = put(join(agentDir, "skills", "looking", "guide.md"), SKILL);
put(join(agentDir, "skills", "looking", "SKILL.md"), "---\nname: looking\ndescription: How to look at things\n---\nRead guide.md.");
// These tests look at what workers read, not at the script's own sandbox, which needs Node 25.3 and has its own tests.
put(join(agentDir, "pi-extras.json"), JSON.stringify({ swarm: { models: ["faux/cheap"], defaultModel: "faux/cheap", allowReducedSandbox: true } }));

/** Runs `script` in a session in the repository; each worker makes the calls `looks` in turn. Gives the run's journal and all that the worker read. */
async function swarm(script: string, looks: ReadonlyArray<readonly [string, Record<string, unknown>]>) {
	let read = "", told = "";
	const p = await parent(packageRoot, { cwd: repo, answer: ({ context, said }) => {
		told = said;
		const results = context.messages.filter((message: any) => message.role === "toolResult");
		const next = looks[results.length];
		if (next) return ai.fauxAssistantMessage(ai.fauxToolCall(next[0], next[1]));
		read = results.map((message: any) => JSON.stringify(message.content)).join("\n");
		return ai.fauxAssistantMessage("Looked.");
	} });
	try {
		const tool = p.session.agent.state.tools.find((each: any) => each.name === "swarm");
		const started = await tool.execute("swarm-1", { script }, undefined);
		const { id, plan } = started.details;
		const file = join(scratch, "parents", `${p.session.sessionFile.split("/").at(-1).replace(/\.jsonl$/, "")}.swarm-${id}.json`);
		const journal = () => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined);
		await until("the run ends", () => journal()?.report !== undefined, 40_000);
		return { plan, journal: journal(), read, told };
	} finally { await p.close(); }
}

const LOOKS = [
	["read", { path: "src/a.txt" }], ["read", { path: notes }], ["read", { path: "~/extra/named.txt" }], ["read", { path: guide }],
	["bash", { command: "cat src/a.txt ~/extra/named.txt; cat ~/notes/private.md; ls -A ~" }],
] as const;

test("workers with the web read the repository, what the script names and their skills; the report says what else they asked for", { timeout: 90_000, skip: readOnlyShellProblem() }, async () => {
	const { plan, journal, read, told } = await swarm('export const meta = { name: "look", read: [".", "~/extra"] }\nreturn agent("Look around", { shell: true })', LOOKS);
	assert.equal(journal.state, "done", journal.report);
	assert.ok(!read.includes(PRIVATE), "a worker read a private note");
	assert.equal(read.split(IN_REPO).length - 1, 2, "both its tools read the repository");
	assert.equal(read.split(NAMED).length - 1, 2);
	assert.ok(read.includes(SKILL), "its instructions list the skill, so it can read it");
	assert.match(read, /outside the folders that this swarm's workers read/);
	assert.match(read, /~\/notes\/private\.md is there, but outside/, "bash alone would call it missing");
	assert.match(plan.files, /workers read ~\/dev\/repo, ~\/extra, the system/);
	assert.match(told, /you can read only ~\/dev\/repo, ~\/extra/i);
	assert.match(journal.report, /asked for places outside what workers read[^\n]*"~\/notes\/private\.md"/);
});

test("without the web they read what you can", { timeout: 90_000, skip: readOnlyShellProblem() }, async () => {
	const { plan, journal, read } = await swarm('export const meta = { name: "look", web: false }\nreturn agent("Look around", { shell: true })', LOOKS);
	assert.equal(journal.state, "done", journal.report);
	assert.equal(read.split(PRIVATE).length - 1, 2);
	assert.match(plan.files, /workers can read what you can/);
	assert.doesNotMatch(journal.report, /outside/);
});
