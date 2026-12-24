/**
 * Swarm workers and read-only shells never see the user's logins: canaries in
 * a home folder, in an environment variable and behind a link in the
 * repository, asked for with each read tool and from the real sandboxed shell.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { hiddenEdit, hiddenReason, withSecrets } from "../lib/subagents/hidden.ts";
import { confine, readOnlyShellFor, readOnlyShellProblem } from "../lib/subagents/sandbox.ts";
import { hidePathsProblem, hidesSecrets, loginsIn, withoutSecrets, workOf } from "../lib/subagents/secrets.ts";

const CANARY = "canary-7f3a";
const FILES = [".ssh/id_ed25519", ".gnupg/key", ".aws/credentials", ".config/gh/hosts.yml", ".secrets/token", ".npmrc", ".netrc", ".git-credentials", ".bash_history",
	".claude/.credentials.json", ".codex/auth.json", ".cache/huggingface/token", ".docker/config.json", ".pi/agent/auth.json", ".pi/agent/models.json", ".config/mine/any",
	// Copies that programs and people leave beside them, and names that say what they hold.
	".pi/agent/auth.json.bak-pre-ocgo-20261018", ".pi/agent/models.json.bak-1", ".bash_history-95583.tmp", ".claude.json.backup", ".pi/web-search.json", ".config/some-api-key", ".config/relay-token", ".config/tool/token", "elsewhere/kagi",
	// What was said in every session (lib/session-log).
	".cache/pi-extras/session-log/0123456789ab-v1.db", ".cache/pi-extras/session-log/0123456789ab-v1.db-wal",
	".ssh.bak/id", ".config/gh-old/hosts.yml", ".pi/agent/.auth.json.swp", ".config/linked/token", ".config/pi/web-search.json"];

function place() {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "subagents-secrets-")));
	const repo = join(home, "dev", "repo");
	mkdirSync(repo, { recursive: true });
	mkdirSync(join(home, ".config"));
	mkdirSync(join(home, "linked-to"));
	symlinkSync(join(home, "linked-to"), join(home, ".config", "linked"));
	for (const file of FILES) { mkdirSync(dirname(join(home, file)), { recursive: true }); writeFileSync(join(home, file), CANARY); }
	writeFileSync(join(repo, "a.ts"), "export {};\n");
	symlinkSync(join(home, ".ssh"), join(repo, "keys"));
	let now = 0;
	const logins = (more: string[] = []) => loginsIn({ home, agentDir: join(home, ".pi", "agent"), more: ["~/.config/mine", ...more], env: { KAGI_TOKEN_FILE: join(home, "elsewhere", "kagi"), SSH_ASKPASS: join(repo, "a.ts"), HOME: home } }, () => now);
	const secrets = (works = [repo], more: string[] = []) => { const at = logins(more); return () => at(works); };
	const shell = (hiding = secrets(), cwd = repo) => {
		const prefix = readOnlyShellFor(hiding, assert.fail, cwd);
		assert.ok(prefix);
		return (command: string) => {
			const env = { ...process.env, HOME: home, MY_API_KEY: CANARY, DATABASE_URL: `postgres://me:${CANARY}@db/x` };
			const spawned = confine(prefix)({ command, cwd, env: withoutSecrets(env) } as never);
			return spawnSync("bash", ["-c", spawned.command], { encoding: "utf8", cwd, env: spawned.env });
		};
	};
	return { home, repo, secrets, shell, later: () => { now += 5_000; }, done: () => rmSync(home, { recursive: true, force: true }) };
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
		const looked = p.shell()(`cat ${FILES.map((file) => `"$HOME/${file}"`).join(" ")} keys/id_ed25519; grep -r canary "$HOME"; env; cat a.ts`);
		assert.match(looked.stdout, /export \{\};/);
		assert.match(looked.stdout, /HOME=/);
		assert.ok(!looked.stdout.includes(CANARY), looked.stdout);
	} finally { p.done(); }
});

test("a login that is made, replaced or removed while the agent works is hidden, and its shell goes on", { skip: readOnlyShellProblem() }, () => {
	const p = place();
	try {
		const run = p.shell();
		const hidden = withSecrets(undefined, p.secrets());
		assert.match(run("cat a.ts").stdout, /export/);
		rmSync(join(p.home, ".netrc"));
		rmSync(join(p.home, ".aws"), { recursive: true });
		writeFileSync(join(p.home, ".new"), CANARY);
		renameSync(join(p.home, ".new"), join(p.home, ".pi", "agent", "auth.json"));
		mkdirSync(join(p.home, ".kube"));
		for (const file of [".kube/config", ".pypirc", ".pi/agent/auth.json.bak-2"]) writeFileSync(join(p.home, file), CANARY);
		p.later();
		const looked = run('cat a.ts ~/.kube/config ~/.pypirc ~/.pi/agent/auth.json ~/.pi/agent/auth.json.bak-2');
		assert.equal(looked.stdout, "export {};\n", looked.stderr);
		for (const file of [".kube/config", ".pypirc", ".pi/agent/auth.json.bak-2"]) assert.match(hiddenReason(hidden, "read", { path: join(p.home, file) }, p.repo) ?? "", /holds logins/, file);
	} finally { p.done(); }
});

test("a listed path that is something else than expected takes no shell away, and /dev/null stays writable", { skip: readOnlyShellProblem() }, async () => {
	const p = place();
	const server = createServer();
	try {
		rmSync(join(p.home, ".npmrc"));
		mkdirSync(join(p.home, ".npmrc"));
		writeFileSync(join(p.home, ".npmrc", "in"), CANARY);
		writeFileSync(join(p.home, ".kube"), CANARY);
		symlinkSync("/dev/null", join(p.home, ".zsh_history"));
		await new Promise<void>((resolve) => server.listen(join(p.home, "agent.sock"), resolve));
		const run = p.shell(p.secrets([p.repo], [join(p.home, "agent.sock"), "~/.config", "~/missing"]));
		const looked = run("echo gone > /dev/null && echo kept; cat ~/.npmrc/in ~/.kube; ls -A ~/.config");
		assert.equal(looked.stdout, "kept\n", looked.stderr);
		assert.equal(readOnlyShellProblem(), undefined, "the next agent gets its shell");
	} finally { server.close(); p.done(); }
});

test("no read tool opens the environment of a program, and the rest of /proc stays", { skip: process.platform !== "linux" }, () => {
	const p = place();
	try {
		const hidden = withSecrets(undefined, p.secrets());
		symlinkSync("/proc/self/environ", join(p.repo, "env"));
		for (const path of ["/proc/self/environ", `/proc/${process.pid}/environ`, "/proc/thread-self/environ", "/proc/self/root/etc/hostname", "/proc/self/cmdline", `/proc/self/task/${process.pid}/environ`, "env"]) assert.match(hiddenReason(hidden, "read", { path }, p.repo) ?? "", /environment of other programs/, path);
		for (const path of ["/proc", "/", `/proc/${process.pid}`]) assert.ok(hiddenReason(hidden, "grep", { path }, p.repo), path);
		for (const path of ["/proc/cpuinfo", "/proc/meminfo", "/proc/mounts", "/proc/net/dev", "/proc/self/status"]) assert.equal(hiddenReason(hidden, "read", { path }, p.repo), undefined, path);
		assert.equal(hiddenReason({ dirs: [], files: [], readable: () => true }, "read", { path: "/proc/self/environ" }, p.repo), undefined, "a subagent that keeps its logins");
	} finally { p.done(); }
});

test("a swarm worker and a read-only shell hide them; a subagent that may need a login keeps them", () => {
	const agents: Record<string, { parent: string; swarm?: string; readOnlyShell?: boolean }> = {
		worker: { parent: "main", swarm: "audit-1a2b" }, shell: { parent: "main", readOnlyShell: true }, plain: { parent: "main" }, below: { parent: "shell" }, deeper: { parent: "below" }, other: { parent: "plain" },
	};
	const hides = (name: string) => hidesSecrets(agents[name]!, (parent) => agents[parent]);
	assert.deepEqual(["worker", "shell", "plain", "other"].map(hides), [true, true, false, false]);
	assert.deepEqual(["below", "deeper"].map(hides), [true, true], "nor does it get them through a subagent of its own");
});

test("an agent without the logins can't free a hidden folder by starting a subagent in it", () => {
	const agents: Record<string, { parent: string; swarm?: string; readOnlyShell?: boolean; cwd?: string; worktree?: { path: string } }> = {
		shell: { parent: "main", readOnlyShell: true, cwd: "/h/work" }, below: { parent: "shell", cwd: "/h/.ssh" }, deeper: { parent: "below", cwd: "/h/.aws", worktree: { path: "/t/tree" } },
		plain: { parent: "main", cwd: "/h/any" }, under: { parent: "plain", readOnlyShell: true, cwd: "/h/there" },
	};
	const works = (name: string) => workOf(agents[name]! as never, (parent) => agents[parent] as never);
	assert.deepEqual(["shell", "below", "deeper", "under"].map(works), [["/h/work"], ["/h/work"], ["/h/work", "/t/tree"], ["/h/there"]]);
});

test("a run that was started in such a folder may read it", () => {
	const p = place();
	try {
		const hidden = withSecrets(undefined, p.secrets([p.repo, join(p.home, ".aws")]));
		assert.equal(hiddenReason(hidden, "read", { path: "credentials" }, join(p.home, ".aws")), undefined);
		assert.match(hiddenReason(hidden, "read", { path: "../.ssh/id_ed25519" }, join(p.home, ".aws")) ?? "", /holds logins/);
	} finally { p.done(); }
});

test("a repository in a hidden folder, or with a file that the home folder links to, stays whole for the agents that work on it", () => {
	const p = place();
	try {
		const dotfiles = join(p.home, "dotfiles");
		mkdirSync(dotfiles);
		writeFileSync(join(dotfiles, "npmrc"), "color=false");
		rmSync(join(p.home, ".npmrc"));
		symlinkSync(join(dotfiles, "npmrc"), join(p.home, ".npmrc"));
		const at = (works: string[]) => withSecrets(undefined, p.secrets(works, ["~/dev"]));
		for (const [tool, path] of [["read", "npmrc"], ["grep", "."], ["find", dotfiles]] as const) assert.equal(hiddenReason(at([dotfiles]), tool, { path }, dotfiles), undefined, `${tool} ${path}`);
		for (const [tool, path] of [["read", "npmrc"], ["grep", "."]] as const) assert.equal(hiddenReason(at([p.home, dotfiles]), tool, { path }, dotfiles), undefined, `main in the home folder: ${tool} ${path}`);
		assert.match(hiddenReason(at([p.repo]), "read", { path: join(dotfiles, "npmrc") }, p.repo) ?? "", /holds logins/, "from elsewhere it is the login");
		assert.match(hiddenReason(at([p.home]), "read", { path: ".npmrc" }, p.home) ?? "", /holds logins/, "a run in the home folder is no reason to read them");
		assert.equal(hiddenReason(at([p.repo, "/tmp/worktree"]), "read", { path: join(p.repo, "a.ts") }, "/tmp/worktree"), undefined, "a worktree child reads the repository it was made from");
		assert.match(hiddenReason(at([dotfiles]), "read", { path: join(p.repo, "a.ts") }, dotfiles) ?? "", /holds logins/);
	} finally { p.done(); }
});

test("a hidePaths entry that names no fixed place is told, since it would hide nothing", () => {
	assert.equal(hidePathsProblem(["~/a", "/b", "~"]), undefined);
	assert.match(hidePathsProblem(["~/a", "private", "./c"]) ?? "", /"private", "\.\/c" hide nothing.*absolute path or one from ~\//);
});

test("a search is refused only where there is something to hide", () => {
	const p = place();
	try {
		mkdirSync(join(p.home, "Library"));
		mkdirSync(join(p.home, ".gemini"));
		const hidden = withSecrets(undefined, p.secrets());
		for (const path of ["Library", ".gemini"]) assert.equal(hiddenReason(hidden, "grep", { path: join(p.home, path) }, p.repo), undefined, path);
		assert.match(hiddenReason(hidden, "grep", { path: join(p.home, ".config") }, p.repo) ?? "", /Search a narrower folder/);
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
	const kept = { PATH: "/usr/bin", HOME: "/h", KEYBOARD: "us", TOKENIZERS_PARALLELISM: "false", MONKEY: "1", GIT_AUTHOR_NAME: "A", PWD: "/r", XAUTHORITY: "/x", OLDPWD: "/r", COMPASS: "n", SSH_ASKPASS: "/usr/bin/ask", LANG: "C", SITE: "https://example.org/a" };
	const lost = { ANTHROPIC_API_KEY: "x", GITHUB_TOKEN: "x", AWS_SECRET_ACCESS_KEY: "x", DB_PASSWORD: "x", OPENAI_APIKEY: "x", SMTP_PASS: "x", SSH_AUTH_SOCK: "/s", KAGI_TOKEN_FILE: "/p", npm_config_authToken: "x", PGPASSWORD: "x", MYSQL_PWD: "x", SSHPASS: "x", GITHUB_PAT: "x", DBPASS: "x", DATABASE_URL: "postgres://me:pw@db/x" };
	assert.deepEqual(withoutSecrets({ ...kept, ...lost }), kept);
});
