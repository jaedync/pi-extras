/**
 * Children on Antigravity in a real session (support/reload-harness.mts):
 * Pi's faux provider stands in for pi-antigravity-thin-client under its provider name,
 * and at each request it runs a script as the client runs agy.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ai, extrasConfig, parent, removeScratch, scratch, until } from "./support/reload-harness.mts";
import { AGY_REGISTRY } from "../lib/subagents/antigravity.ts";
import { readOnlyProgramProblem } from "../lib/subagents/sandbox.ts";

const CANARY = "canary-2be8";
const repo = fileURLToPath(new URL("..", import.meta.url));
const shared = globalThis as any;
after(removeScratch);

test("a read-only child's agy runs read-only from its first request to its end; a writer's works in the writer's folder", { timeout: 60_000, skip: readOnlyProgramProblem() }, async () => {
	mkdirSync(join(scratch, ".ssh"), { recursive: true });
	writeFileSync(join(scratch, ".ssh", "id_test"), CANARY);
	const released: string[] = [], served = new Map<string, any>();
	shared[AGY_REGISTRY] = { clients: new Set([{ release: async (id: string) => { released.push(id); } }]), sessions: new Map() };
	const p = await parent(repo, { cwd: scratch, provider: "antigravity", answer: ({ name, sessionId }) => {
		const confinement = shared[AGY_REGISTRY].sessions.get(sessionId);
		served.set(name, confinement);
		const script = `cat ~/.ssh/id_test; echo x 2>/dev/null > ${JSON.stringify(join(scratch, `by-${name}`))} && echo wrote; echo ran`;
		const command = [...(confinement?.wrap({ read: [], scratch: [], kept: [], logins: [] }, process.env).prefix ?? []), "/bin/sh", "-c", script];
		return ai.fauxAssistantMessage(spawnSync(command[0], command.slice(1), { encoding: "utf8" }).stdout);
	} });
	const spawn = (name: string, more: object) => p.session.agent.state.tools.find((tool: any) => tool.name === "subagent").execute(`spawn-${name}`, { name, task: "Look around", model: "antigravity/cheap", ...more }, undefined);
	try {
		await spawn("reader", { readOnly: true });
		await spawn("shell", { readOnlyShell: true });
		await spawn("writer", {});
		await until("all finish", () => ["reader", "shell", "writer"].every((name) => p.record(name)?.state === "idle"), 20_000);
		for (const name of ["reader", "shell"]) {
			assert.deepEqual([served.get(name)?.cwd, served.get(name)?.readOnly], [scratch, true]);
			assert.match(p.transcript(name), /ran/);
			assert.ok(!p.transcript(name).includes(CANARY) && !p.transcript(name).includes("wrote"), `${name}: ${p.transcript(name)}`);
			assert.equal(existsSync(join(scratch, `by-${name}`)), false);
		}
		assert.deepEqual([served.get("writer")?.cwd, served.get("writer")?.readOnly], [scratch, false]);
		assert.equal(existsSync(join(scratch, "by-writer")), true);
	} finally { await p.close(); }
	assert.deepEqual(new Set(released), new Set(["reader", "shell", "writer"].map((name) => served.get(name).id)), "their processes end with them");
	assert.throws(() => served.get("reader").wrap({ read: [], scratch: [], kept: [], logins: [] }, {}), /has ended/);
});

test("writers in worktrees run agy each in its own, and can't write main's checkout", { timeout: 60_000, skip: readOnlyProgramProblem() }, async () => {
	const project = join(scratch, "project"), names = ["one", "two"], served = new Map<string, any>();
	mkdirSync(project);
	writeFileSync(join(project, "a.txt"), "project text");
	for (const args of [["init", "-q"], ["config", "user.name", "Test"], ["config", "user.email", "test@example.invalid"], ["add", "-A"], ["commit", "-qm", "initial"]]) assert.equal(spawnSync("git", args, { cwd: project }).status, 0);
	shared[AGY_REGISTRY] = { clients: new Set([{ release: async () => {} }]), sessions: new Map() };
	const p = await parent(repo, { cwd: project, provider: "antigravity", answer: ({ name, sessionId }) => {
		const confinement = shared[AGY_REGISTRY].sessions.get(sessionId);
		served.set(name, confinement);
		const { prefix, env } = confinement.wrap({ read: [], scratch: [], kept: [], logins: [] }, process.env);
		const command = [...prefix, "/bin/sh", "-c", `echo ${name} > by.txt && echo wrote; { echo x > ${JSON.stringify(join(project, "a.txt"))}; } 2>/dev/null && echo ESCAPED; echo ran`];
		return ai.fauxAssistantMessage(spawnSync(command[0], command.slice(1), { encoding: "utf8", cwd: confinement.cwd, env }).stdout);
	} });
	try {
		for (const name of names) await p.session.agent.state.tools.find((tool: any) => tool.name === "subagent").execute(`spawn-${name}`, { name, task: "Write", model: "antigravity/cheap", isolation: "worktree" }, undefined);
		await until("both finish", () => names.every((name) => p.record(name)?.state === "idle"), 20_000);
		for (const name of names) {
			assert.match(p.transcript(name), /wrote/);
			assert.ok(!p.transcript(name).includes("ESCAPED"), p.transcript(name));
			assert.equal(served.get(name).cwd, p.record(name).worktree.path);
			assert.equal(readFileSync(join(p.record(name).worktree.path, "by.txt"), "utf8"), `${name}\n`);
		}
		assert.notEqual(served.get("one").id, served.get("two").id);
		assert.equal(existsSync(join(project, "by.txt")), false);
		assert.equal(readFileSync(join(project, "a.txt"), "utf8"), "project text");
	} finally { delete shared[AGY_REGISTRY]; await p.close(); }
});

// The client sets `cutOff` on the launch that it cut off (its src/acp/confinement.ts); the text alone can come from any provider.
for (const [what, cuts, texts, state] of [
	["goes on by itself, in the same run", 1, 1, "idle"],
	["goes on once for each reload", 3, 3, "idle"],
	["fails at the same text without a reload", 1, 2, "failed"],
	["fails at the text of another provider", 0, 1, "failed"],
] as const) {
	test(`a child whose agy a reload stopped ${what}`, { timeout: 60_000 }, async () => {
		shared[AGY_REGISTRY] = { clients: new Set([{ release: async () => {} }]), sessions: new Map() };
		const sessions: string[] = [];
		const p = await parent(repo, { cwd: scratch, provider: cuts === 0 ? "faux" : "antigravity", answer: ({ said, sessionId }) => {
			sessions.push(sessionId!);
			if (sessions.length <= cuts) shared[AGY_REGISTRY].sessions.get(sessionId).cutOff = true;
			if (sessions.length <= texts) return ai.fauxAssistantMessage([], { stopReason: "error", errorMessage: "Antigravity stopped in the middle of its work, because Pi reloaded. Its conversation is kept: a new message goes on with it." });
			return ai.fauxAssistantMessage(said.includes("Continue where you stopped") ? "went on" : "lost its place");
		} });
		try {
			await p.session.agent.state.tools.find((tool: any) => tool.name === "subagent").execute("spawn-cut", { name: "cut", task: "Work", model: `${cuts === 0 ? "faux" : "antigravity"}/cheap` }, undefined);
			await until("it ends", () => ["idle", "failed"].includes(p.record("cut")?.state), 20_000);
			assert.deepEqual([p.record("cut").state, p.record("cut").runs, sessions.length], [state, 1, state === "idle" ? texts + 1 : texts]);
			if (state === "idle") assert.equal(p.record("cut").report, "went on");
			assert.equal(new Set(sessions).size, 1, "the client finds the conversation by the Pi session");
		} finally { delete shared[AGY_REGISTRY]; await p.close(); }
	});
}

test("an older client's writer is refused at its launch when it works in another folder than main", { timeout: 60_000 }, async () => {
	extrasConfig({ maxDepth: 2 });
	const elsewhere = join(scratch, "elsewhere");
	mkdirSync(elsewhere);
	const clients = new Set([{ release: async () => {} }]);
	shared[AGY_REGISTRY] = { clients, sessions: new Map() };
	const p = await parent(repo, { cwd: scratch, provider: "antigravity", answer: ({ name, context }) => {
		if (name !== "outer") return ai.fauxAssistantMessage("ran");
		if (context.messages.at(-1)?.role === "toolResult") return ai.fauxAssistantMessage("asked");
		clients.clear();
		return ai.fauxAssistantMessage(ai.fauxToolCall("subagent", { name: "inner", task: "Write", model: "antigravity/cheap" }));
	} });
	const spawn = (name: string, more: object) => p.session.agent.state.tools.find((tool: any) => tool.name === "subagent").execute(`spawn-${name}`, { name, task: "Write", model: "antigravity/cheap", ...more }, undefined);
	try {
		await spawn("outer", { cwd: elsewhere });
		await until("the outer child ends", () => p.record("outer")?.state === "idle", 20_000);
		assert.match(p.transcript("outer"), /works in the main session's folder/, "it inherits the folder, so its spawn is refused");
		assert.equal(p.record("inner"), undefined);
		await spawn("here", {});
		await until("a writer in main's folder works as before", () => p.record("here")?.state === "idle", 20_000);
	} finally { delete shared[AGY_REGISTRY]; await p.close(); }
});

test("a launch tries the worktree sandbox once", { timeout: 60_000, skip: readOnlyProgramProblem() }, async () => {
	const project = join(scratch, "tried"), bin = join(scratch, "bin"), log = join(scratch, "bwrap.log"), saved = process.env.PATH;
	mkdirSync(project);
	mkdirSync(bin);
	const real = spawnSync("/bin/sh", ["-c", "command -v bwrap"], { encoding: "utf8" }).stdout.trim();
	writeFileSync(join(bin, "bwrap"), `#!/bin/sh\necho run >> '${log}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
	for (const args of [["init", "-q"], ["config", "user.name", "Test"], ["config", "user.email", "test@example.invalid"], ["commit", "-q", "--allow-empty", "-m", "initial"]]) assert.equal(spawnSync("git", args, { cwd: project }).status, 0);
	const p = await parent(repo, { cwd: project, answer: () => ai.fauxAssistantMessage("done") });
	try {
		process.env.PATH = `${bin}:${saved}`;
		await p.session.agent.state.tools.find((tool: any) => tool.name === "subagent").execute("spawn-once", { name: "once", task: "Write", model: "faux/cheap", isolation: "worktree" }, undefined);
		await until("it finishes", () => p.record("once")?.state === "idle", 20_000);
		assert.equal(readFileSync(log, "utf8"), "run\n");
	} finally { process.env.PATH = saved; await p.close(); }
});

test("a child that is read-only through its parent is refused at its launch, when the client can't confine agy", { timeout: 60_000, skip: readOnlyProgramProblem() }, async () => {
	extrasConfig({ maxDepth: 2 });
	const clients = new Set([{ release: async () => {} }]);
	shared[AGY_REGISTRY] = { clients, sessions: new Map() };
	const p = await parent(repo, { cwd: scratch, provider: "antigravity", answer: ({ name, context }) => {
		if (name !== "reader") return ai.fauxAssistantMessage("must not run");
		if (context.messages.at(-1)?.role === "toolResult") return ai.fauxAssistantMessage("asked");
		// An older client takes the place of the loaded one while the parent works.
		clients.clear();
		return ai.fauxAssistantMessage(ai.fauxToolCall("subagent", { name: "inner", task: "Look around", model: "antigravity/cheap" }));
	} });
	try {
		await p.session.agent.state.tools.find((tool: any) => tool.name === "subagent").execute("spawn-reader", { name: "reader", task: "Look around", model: "antigravity/cheap", readOnly: true }, undefined);
		await until("the inner child fails", () => p.record("inner")?.state === "failed", 20_000);
		assert.equal(p.record("inner").readOnly, true);
		assert.match(JSON.stringify(p.record("inner")), /can't keep them read-only.*Choose another model/);
		assert.ok(!p.transcript("inner").includes("must not run"));
	} finally { delete shared[AGY_REGISTRY]; await p.close(); }
});
