/** A worker reads its skills whole, and not what is private in their folders. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { childView } from "../lib/subagents/child-view.ts";
import { covered, hiddenReason } from "../lib/subagents/hidden.ts";
import { placeOf } from "../lib/subagents/reach.ts";
import { confine, readOnlyShellFor, readOnlyShellProblem } from "../lib/subagents/sandbox.ts";
import type { AgentRecord } from "../lib/subagents/types.ts";

const skip = readOnlyShellProblem() ?? false;
const top = realpathSync(mkdtempSync(join(tmpdir(), "skill-files-")));
after(() => rmSync(top, { recursive: true, force: true }));
const put = (path: string, text = "text"): string => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); return path; };
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "ignore" });

const repo = join(top, "repo"), project = join(top, "project"), plain = join(top, "skills", "plain");
put(join(repo, "a.txt"));
put(join(repo, ".env"), "the session's own");
git(repo, "init", "-q");
// A project that is a skill as well: SKILL.md at its top.
put(join(project, "SKILL.md"), "the skill");
put(join(project, "scripts", "token-counter.py"), "a script");
put(join(project, ".gitignore"), ".env\nnotes/\nnode_modules/\ndist/\n");
git(project, "init", "-q");
git(project, "add", ".");
git(project, "commit", "-qm", "first");
for (const path of [".env", "notes/clients.md", "node_modules/dep/index.js", "dist/run.js"]) put(join(project, path), "PRIVATE");
// A skill in a folder of its own, in no repository.
for (const path of ["SKILL.md", "reference/api-key-guide.md", ".env.example", "certs/ca.md"]) put(join(plain, path));
for (const path of [".env", ".env.local", "keys/server.pem", "keys/id_ed25519", "credentials.json", "sub/deep/.npmrc"]) put(join(plain, path), "PRIVATE");

function worker(cwd: string, skills: readonly string[]) {
	const view = childView({ cwd, logins: () => ({ dirs: [], files: [] }), get: () => undefined });
	const record = { name: "w", parent: "main", readOnly: true, readOnlyShell: true, swarm: "s", swarmWeb: true } as unknown as AgentRecord;
	const hidden = view.hidden(record, { skills: () => skills.map(placeOf), outside: () => undefined });
	assert.ok(hidden);
	const shell = (command: string): string => {
		const prefix = readOnlyShellFor(() => covered(hidden), (why) => assert.fail(why), cwd);
		assert.ok(prefix);
		const run = confine(prefix)({ command: `{ ${command}; } 2>&1 || true`, cwd, env: { PATH: process.env.PATH, HOME: top } });
		return execFileSync("/bin/bash", ["-c", run.command], { cwd, env: run.env, encoding: "utf8" }).trim();
	};
	return { sees: (path: string) => hiddenReason(hidden, "read", { path }, cwd) === undefined, shell };
}

test("of a skill that is a project's top, git's ignored files and its git data stay hidden, but not what its scripts need", { skip }, () => {
	const { sees, shell } = worker(repo, [project]);
	for (const path of ["SKILL.md", "scripts/token-counter.py", "node_modules/dep/index.js", "dist/run.js"]) assert.ok(sees(join(project, path)), path);
	for (const path of [".env", "notes/clients.md", ".git/config"]) assert.ok(!sees(join(project, path)), path);
	assert.doesNotMatch(shell(`cat ${project}/.env ${project}/notes/clients.md`), /PRIVATE/);
	assert.match(shell(`cat ${project}/scripts/token-counter.py`), /a script/);
});

test("of a skill in no repository, files that hold logins by their names stay hidden", { skip }, () => {
	const { sees, shell } = worker(repo, [plain]);
	for (const path of ["SKILL.md", "reference/api-key-guide.md", ".env.example", "certs/ca.md"]) assert.ok(sees(join(plain, path)), path);
	for (const path of [".env", ".env.local", "keys/server.pem", "keys/id_ed25519", "credentials.json", "sub/deep/.npmrc"]) assert.ok(!sees(join(plain, path)), path);
	assert.doesNotMatch(shell(`cat ${plain}/.env ${plain}/keys/* ${plain}/credentials.json`), /PRIVATE/);
	assert.ok(sees(join(repo, ".env")), "the session's own repository is what the worker is for");
});

test("the session's repository stays whole when it is a skill as well, by either name", { skip }, () => {
	const link = join(top, "skills", "linked");
	symlinkSync(project, link);
	for (const skill of [project, link]) assert.ok(worker(project, [skill]).sees(join(project, ".env")), skill);
	const inside = join(project, "notes", "app");
	put(join(inside, "b.txt"));
	git(inside, "init", "-q");
	const within = worker(inside, [project]);
	assert.ok(within.sees(join(inside, "b.txt")), "a repository in a folder that the skill's project ignores");
	assert.ok(!worker(repo, [link]).sees(join(link, ".env")), "and a link to another project shows no more than its folder");
});
