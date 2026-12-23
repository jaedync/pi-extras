/**
 * Swarm workers and read-only shells never see the user's logins: canaries in
 * a home folder, in an environment variable and behind a link in the
 * repository, asked for with each read tool and from the real sandboxed shell.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { hiddenEdit, hiddenReason, withSecrets } from "../lib/subagents/hidden.ts";
import { confine, readOnlyShellFor, readOnlyShellProblem } from "../lib/subagents/sandbox.ts";
import { hidesSecrets, secretPaths, withoutSecrets } from "../lib/subagents/secrets.ts";

const CANARY = "canary-7f3a";
const FILES = [".ssh/id_ed25519", ".gnupg/key", ".aws/credentials", ".config/gh/hosts.yml", ".secrets/token", ".npmrc", ".netrc", ".git-credentials", ".bash_history",
	".claude/.credentials.json", ".codex/auth.json", ".cache/huggingface/token", ".docker/config.json", ".pi/agent/auth.json", ".pi/agent/models.json", ".config/mine/token"];

function place() {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "subagents-secrets-")));
	const repo = join(home, "dev", "repo");
	mkdirSync(repo, { recursive: true });
	for (const file of FILES) { mkdirSync(dirname(join(home, file)), { recursive: true }); writeFileSync(join(home, file), CANARY); }
	writeFileSync(join(repo, "a.ts"), "export {};\n");
	symlinkSync(join(home, ".ssh"), join(repo, "keys"));
	const secrets = (cwd = repo) => secretPaths({ home, agentDir: join(home, ".pi", "agent"), cwd, more: ["~/.config/mine"] });
	return { home, repo, secrets, done: () => rmSync(home, { recursive: true, force: true }) };
}

test("no read tool opens a login, a key or a history, by its path, by ~ or through a link in the repository", () => {
	const p = place();
	try {
		const hidden = withSecrets(undefined, p.secrets());
		for (const file of FILES) assert.match(hiddenReason(hidden, "read", { path: join(p.home, file) }, p.repo) ?? "", /holds logins, keys or a history of commands/, file);
		assert.match(hiddenReason(hidden, "read", { path: "keys/id_ed25519" }, p.repo) ?? "", /holds logins/);
		assert.match(hiddenReason(hidden, "ls", { path: join(p.home, ".ssh") }, p.repo) ?? "", /holds logins/);
		assert.match(hiddenReason(hidden, "grep", { path: join(p.home, ".config") }, p.repo) ?? "", /Search a narrower folder/);
		assert.match(hiddenReason(hidden, "find", { path: p.home }, p.repo) ?? "", /Search a narrower folder/);
		assert.match(hiddenEdit(hidden, join(p.home, ".npmrc"), p.repo) ?? "", /holds logins/);
		for (const [tool, path] of [["read", "a.ts"], ["grep", "."], ["find", p.repo], ["ls", p.home]] as const) assert.equal(hiddenReason(hidden, tool, { path }, p.repo), undefined, `${tool} ${path}`);
	} finally { p.done(); }
});

test("the sandboxed shell shows no canary, and reads the repository", { skip: readOnlyShellProblem() }, () => {
	const p = place();
	try {
		const { dirs, files } = p.secrets();
		const prefix = readOnlyShellFor({ dirs, files }, undefined, p.repo);
		assert.ok(prefix);
		const run = (command: string) => {
			const env = { ...process.env, HOME: p.home, MY_API_KEY: CANARY, DATABASE_URL: `postgres://me:${CANARY}@db/x` };
			const spawned = confine(prefix)({ command, cwd: p.repo, env: withoutSecrets(env) } as never);
			return spawnSync("bash", ["-c", spawned.command], { encoding: "utf8", cwd: p.repo, env: spawned.env });
		};
		const looked = run(`cat ${FILES.map((file) => `"$HOME/${file}"`).join(" ")} keys/id_ed25519; grep -r canary "$HOME"; env; cat a.ts`);
		assert.match(looked.stdout, /export \{\};/);
		assert.match(looked.stdout, /HOME=/);
		assert.ok(!looked.stdout.includes(CANARY), looked.stdout);
	} finally { p.done(); }
});

test("a swarm worker and a read-only shell hide them; a subagent that may need a login keeps them", () => {
	assert.equal(hidesSecrets({ swarm: "audit-1a2b" }), true);
	assert.equal(hidesSecrets({ readOnlyShell: true }), true);
	assert.equal(hidesSecrets({}), false);
});

test("a run that was started in such a folder may read it", () => {
	const p = place();
	try {
		const hidden = withSecrets(undefined, p.secrets(join(p.home, ".aws")));
		assert.equal(hiddenReason(hidden, "read", { path: "credentials" }, join(p.home, ".aws")), undefined);
		assert.match(hiddenReason(hidden, "read", { path: "../.ssh/id_ed25519" }, join(p.home, ".aws")) ?? "", /holds logins/);
	} finally { p.done(); }
});

test("other agents' sessions stay hidden beside them, with their own words", () => {
	const p = place();
	try {
		const sessions = join(p.home, ".pi", "agent", "sessions", "subagents");
		const hidden = withSecrets({ dirs: [sessions], files: [], readable: () => false }, p.secrets());
		assert.match(hiddenReason(hidden, "read", { path: join(sessions, "s1", "x.jsonl") }, p.repo) ?? "", /other agents' sessions/);
		assert.match(hiddenReason(hidden, "read", { path: join(p.home, ".netrc") }, p.repo) ?? "", /holds logins/);
	} finally { p.done(); }
});

test("a command's environment loses what looks like a login, and keeps the rest", () => {
	const kept = { PATH: "/usr/bin", HOME: "/h", KEYBOARD: "us", TOKENIZERS_PARALLELISM: "false", MONKEY: "1", GIT_AUTHOR_NAME: "A", PWD: "/r", XAUTHORITY: "/x", SITE: "https://example.org/a" };
	const lost = { ANTHROPIC_API_KEY: "x", GITHUB_TOKEN: "x", AWS_SECRET_ACCESS_KEY: "x", DB_PASSWORD: "x", OPENAI_APIKEY: "x", SMTP_PASS: "x", SSH_AUTH_SOCK: "/s", KAGI_TOKEN_FILE: "/p", npm_config_authToken: "x", DATABASE_URL: "postgres://me:pw@db/x" };
	assert.deepEqual(withoutSecrets({ ...kept, ...lost }), kept);
});
