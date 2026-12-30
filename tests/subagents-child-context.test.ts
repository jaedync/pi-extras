import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHILD_INSTRUCTIONS_FILE, childContextFiles, projectRoot, type ContextFile } from "../lib/subagents/child-context.ts";
import { createLauncher } from "../lib/subagents/child.ts";
import { NO_USAGE } from "../lib/subagents/types.ts";

function layout() {
	const dir = mkdtempSync(join(tmpdir(), "child-context-"));
	const agentDir = join(dir, "agent");
	const dev = join(dir, "dev");
	const repo = join(dev, "repo");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(join(repo, ".git"), { recursive: true });
	mkdirSync(join(repo, "pkg"), { recursive: true });
	const files = [
		{ path: join(agentDir, "AGENTS.md"), content: "global" },
		{ path: join(dev, "AGENTS.md"), content: "workspace" },
		{ path: join(repo, "AGENTS.md"), content: "repo" },
		{ path: join(repo, "pkg", "AGENTS.md"), content: "pkg" },
	];
	return { dir, agentDir, dev, repo, files };
}

test("the project root is the nearest directory with .git, else the cwd itself", () => {
	const { dir, dev, repo } = layout();
	try {
		assert.equal(projectRoot(join(repo, "pkg")), repo);
		assert.equal(projectRoot(repo), repo);
		assert.equal(projectRoot(dev), dev);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("without a child file the context files stay as Pi loaded them", () => {
	const { dir, agentDir, repo, files } = layout();
	try {
		assert.deepEqual(childContextFiles(files, { agentDir, cwd: join(repo, "pkg"), full: false }), files);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the child file replaces the global file, and files above the project root drop out", () => {
	const { dir, agentDir, repo, files } = layout();
	try {
		writeFileSync(join(agentDir, CHILD_INSTRUCTIONS_FILE), "lean\n");
		const lean = childContextFiles(files, { agentDir, cwd: join(repo, "pkg"), full: false });
		assert.deepEqual(lean, [
			{ path: join(agentDir, CHILD_INSTRUCTIONS_FILE), content: "lean\n" },
			{ path: join(repo, "AGENTS.md"), content: "repo" },
			{ path: join(repo, "pkg", "AGENTS.md"), content: "pkg" },
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a cwd outside git keeps its own file; full keeps everything", () => {
	const { dir, agentDir, dev, files } = layout();
	try {
		writeFileSync(join(agentDir, CHILD_INSTRUCTIONS_FILE), "lean\n");
		const atDev = files.slice(0, 2);
		assert.deepEqual(childContextFiles(atDev, { agentDir, cwd: dev, full: false }).map((file) => file.content), ["lean\n", "workspace"]);
		assert.deepEqual(childContextFiles(files, { agentDir, cwd: dev, full: true }), files);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("an empty child file counts as none", () => {
	const { dir, agentDir, repo, files } = layout();
	try {
		writeFileSync(join(agentDir, CHILD_INSTRUCTIONS_FILE), "  \n");
		assert.deepEqual(childContextFiles(files, { agentDir, cwd: repo, full: false }), files);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a child file that exists but cannot be read keeps the fallback, and says why; a missing file says nothing", () => {
	const { dir, agentDir, repo, files } = layout();
	try {
		const warnings: string[] = [];
		assert.deepEqual(childContextFiles(files, { agentDir, cwd: repo, full: false, warn: (why) => warnings.push(why) }), files);
		assert.equal(warnings.length, 0, "no AGENTS.child.md is the normal case");
		mkdirSync(join(agentDir, CHILD_INSTRUCTIONS_FILE));
		assert.deepEqual(childContextFiles(files, { agentDir, cwd: repo, full: false, warn: (why) => warnings.push(why) }), files);
		assert.equal(warnings.length, 1);
		assert.match(warnings[0]!, new RegExp(`^Could not read ${join(agentDir, CHILD_INSTRUCTIONS_FILE).replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}: EISDIR`));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a launch with an unreadable AGENTS.child.md warns the user, and the next launch does not say it again", async () => {
	const { dir, agentDir, repo, files } = layout();
	try {
		mkdirSync(join(agentDir, CHILD_INSTRUCTIONS_FILE));
		const given: ContextFile[][] = [];
		const session = { sessionFile: undefined, bindExtensions: async () => {}, subscribe: () => () => {}, dispose() {} };
		const sdk = {
			SettingsManager: { create: () => ({ getDefaultProjectTrust: () => "ask", setProjectTrusted() {},
				getRetrySettings: () => ({ enabled: true, maxRetries: 3, baseDelayMs: 2_000, maxAgentDelayMs: 60_000 }),
				getCompactionSettings: () => ({ enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 }), applyOverrides() {} }) },
			hasTrustRequiringProjectResources: () => false,
			ProjectTrustStore: class { get() { return null; } },
			SessionManager: { inMemory: () => ({ getSessionId: () => "child" }) },
			DefaultResourceLoader: class {
				constructor(options: { agentsFilesOverride: (base: { agentsFiles: ContextFile[] }) => { agentsFiles: ContextFile[] } }) {
					given.push(options.agentsFilesOverride({ agentsFiles: files }).agentsFiles);
				}
				async reload() {}
			},
			resolveCliModel: () => ({ model: { provider: "test", api: "test", id: "model" } }),
			createAgentSession: async () => ({ session }),
		};
		const warnings: string[] = [];
		const launcher = createLauncher({ sdk: sdk as never, agentDir, cwd: repo, sessionDir: null, warn: (message) => warnings.push(message),
			modelRuntime: async () => ({}) as never, toolsFor: () => ({ tools: [], customTools: [] }), instructions: () => "" });
		for (const name of ["scout", "second"]) {
			const child = await launcher.launch({ name, parent: "main", depth: 1, task: "Look", model: "test/model", readOnly: false, fork: false,
				blocking: false, state: "idle", activity: null, runs: 1, createdAt: 1, toolCalls: 0, usage: NO_USAGE }, { update() {} });
			await child.dispose();
		}
		assert.deepEqual(given, [files, files], "the children keep main's files");
		assert.equal(warnings.length, 1, warnings.join("\n"));
		assert.match(warnings[0]!, /^subagents: children get main's AGENTS\.md files, because AGENTS\.child\.md could not be read\. Could not read .*: EISDIR/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
