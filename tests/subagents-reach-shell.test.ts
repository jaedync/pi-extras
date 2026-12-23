/** The narrow shell against the read tools: what one refuses, the other must not show, by whichever name the place is asked for. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { covered, hiddenReason, withReach, withSecrets } from "../lib/subagents/hidden.ts";
import { reachOf } from "../lib/subagents/reach.ts";
import { confine, readOnlyShellFor, readOnlyShellProblem } from "../lib/subagents/sandbox.ts";
import { loginsIn } from "../lib/subagents/secrets.ts";

const skip = readOnlyShellProblem() ?? false;
const top = realpathSync(mkdtempSync(join(tmpdir(), "reach-shell-")));
after(() => rmSync(top, { recursive: true, force: true }));
let made = 0;

const put = (path: string, text: string): string => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); return path; };
const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

function place() {
	const home = join(top, `home-${made++}`), repo = join(home, "dev", "repo");
	put(join(repo, "a.txt"), "in the repository");
	git(repo, "init", "-q");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "first");
	return { home, repo };
}

interface Asked { readonly home: string; readonly cwd: string; readonly read?: string[]; readonly more?: string[]; readonly env?: NodeJS.ProcessEnv }

/** A worker's shell and its read tool, with the same places and logins. */
function worker({ home, cwd, read, more, env = {} }: Asked) {
	const logins = loginsIn({ agentDir: join(home, ".pi", "agent"), home, env: {}, ...(more ? { more } : {}) });
	const sessions = join(realpathSync(home), ".pi", "agent", "sessions", "subagents");
	const hidden = withSecrets(withReach({ dirs: [sessions], files: [], readable: () => false }, reachOf({ cwd, home, ...(read ? { read } : {}) })), () => logins([cwd]));
	const prefix = readOnlyShellFor(() => covered(hidden), (why) => assert.fail(why), cwd);
	assert.ok(prefix);
	const shell = (command: string): string => {
		const run = confine(prefix)({ command: `{ ${command}; } 2>&1 || true`, cwd, env: { PATH: process.env.PATH, HOME: home, ...env } });
		return execFileSync("/bin/bash", ["-c", run.command], { cwd, env: run.env, encoding: "utf8" }).trim();
	};
	return { shell, tool: (path: string) => hiddenReason(hidden, "read", { path }, cwd) };
}

test("a login stays hidden under every name that leads to it", { skip }, () => {
	const { home, repo } = place();
	const disk = join(top, `disk-${made}`);
	put(join(disk, "cargo", "credentials.toml"), "LOGIN-A");
	put(join(disk, "cargo", "bin", "tool"), "a program");
	symlinkSync(join(disk, "cargo"), join(home, ".cargo"));
	const linked = worker({ home, cwd: repo });
	assert.ok(linked.tool(join(home, ".cargo", "credentials.toml")));
	assert.doesNotMatch(linked.shell(`cat ~/.cargo/credentials.toml ${disk}/cargo/credentials.toml`), /LOGIN/);
	assert.equal(linked.shell("cat ~/.cargo/bin/tool"), "a program", "the toolchain itself is there by both names");

	const other = place();
	put(join(other.home, ".cargo", "credentials.toml"), "LOGIN-B");
	const homeLink = join(top, `home-link-${made}`);
	symlinkSync(other.home, homeLink);
	const throughLink = worker({ home: homeLink, cwd: join(homeLink, "dev", "repo") });
	assert.doesNotMatch(throughLink.shell(`cat ~/.cargo/credentials.toml ${other.home}/.cargo/credentials.toml`), /LOGIN/);
	assert.equal(throughLink.shell(`cat ${homeLink}/dev/repo/a.txt`), "in the repository");

	const third = place();
	put(join(third.repo, "private", "key"), "LOGIN-C");
	symlinkSync(join(third.home, "dev"), join(third.home, "work"));
	const inside = worker({ home: third.home, cwd: join(third.home, "work", "repo"), more: [join(third.repo, "private")] });
	assert.doesNotMatch(inside.shell(`cat private/key ~/work/repo/private/key ~/dev/repo/private/key`), /LOGIN/);
});

test("a place that the script names in a hidden folder is not shown either", { skip }, () => {
	const { home, repo } = place();
	const named = [put(join(home, ".ssh", "id_x"), "LOGIN-D"), dirname(put(join(home, "clients", "a", "n.md"), "LOGIN-E")), dirname(put(join(home, ".pi", "agent", "sessions", "subagents", "s1", "peer.jsonl"), "LOGIN-F"))];
	const { shell, tool } = worker({ home, cwd: repo, read: [repo, ...named], more: [join(home, "clients")] });
	for (const path of named) assert.ok(tool(path), path);
	assert.doesNotMatch(shell("cat ~/.ssh/id_x ~/clients/a/n.md ~/.pi/agent/sessions/subagents/s1/peer.jsonl"), /LOGIN/);
	assert.equal(shell("cat a.txt"), "in the repository");
});

test("toolchains come without the logins, histories and projects that lie in their folders", { skip }, () => {
	const { home, repo } = place();
	const secret = [".local/share/uv/credentials/credentials.toml", ".julia/servers/pkg.x/auth.toml", ".julia/dev/Mine/src/a.jl", ".julia/logs/repl_history.jl"];
	for (const path of secret) put(join(home, path), "LOGIN");
	for (const path of [".julia/packages/P/x.jl", ".local/share/uv/tools/t/bin/t", ".local/share/pipx/venvs/v/bin/v"]) put(join(home, path), "program");
	const { shell, tool } = worker({ home, cwd: repo });
	for (const path of secret) assert.ok(tool(join(home, path)), path);
	assert.doesNotMatch(shell(secret.map((path) => `cat ~/${path}`).join("; ")), /LOGIN/);
	assert.equal(shell("cat ~/.julia/packages/P/x.jl ~/.local/share/uv/tools/t/bin/t ~/.local/share/pipx/venvs/v/bin/v"), "programprogramprogram");
	const wide = loginsIn({ agentDir: join(home, ".pi", "agent"), home, env: {} })([repo]);
	for (const path of [".local/share/uv/credentials", ".julia/servers"]) assert.ok(wide.dirs.includes(join(home, path)), `${path} is hidden without the narrow reads too`);
	assert.ok(wide.files.includes(join(home, ".julia/logs/repl_history.jl")));
});

test("git in the shell keeps the user's ignore list and works in another owner's repository, without ~/.gitconfig", { skip }, () => {
	const { home, repo } = place();
	put(join(home, "ignored-names"), ".DS_Store\n");
	put(join(home, ".gitconfig"), "[core]\n\texcludesFile = ~/ignored-names\n[github]\n\ttoken = LOGIN\n");
	put(join(repo, ".DS_Store"), "x");
	put(join(repo, "new.txt"), "x");
	const { shell } = worker({ home, cwd: repo });
	assert.equal(shell("git status --short"), "?? new.txt");
	assert.doesNotMatch(shell("cat ~/.gitconfig; git config --list"), /LOGIN/);
	assert.match(worker({ home, cwd: repo, env: { GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" } }).shell("git log --oneline"), /first/);
});

test("the ignore list counts when a file that ~/.gitconfig includes names it", { skip }, () => {
	const { home, repo } = place();
	put(join(home, "ignored-names"), "*.swp\n");
	put(join(home, ".gitconfig"), "[include]\n\tpath = .gitconfig.local\n");
	put(join(home, ".gitconfig.local"), "[core]\n\texcludesFile = ~/ignored-names\n");
	put(join(repo, "a.swp"), "x");
	assert.equal(worker({ home, cwd: repo }).shell("git status --short"), "");
});

test("a session in a link inside one repository to a folder of another reads the one it is in", { skip }, () => {
	const { home, repo } = place();
	const other = join(home, "dev", "other");
	put(join(other, "src", "c.txt"), "in the other");
	git(other, "init", "-q");
	symlinkSync(join(other, "src"), join(repo, "linked"));
	const { shell, tool } = worker({ home, cwd: join(repo, "linked") });
	assert.equal(tool(join(other, "src", "c.txt")), undefined);
	assert.equal(shell("cat c.txt"), "in the other");
	assert.ok(tool(join(repo, "a.txt")), "and not the one that only links to it");
});

test("a session in a link to a folder of a repository reads that repository", { skip }, () => {
	const { home, repo } = place();
	put(join(repo, "src", "b.txt"), "source");
	const link = join(home, "src-link");
	symlinkSync(join(repo, "src"), link);
	const { shell, tool } = worker({ home, cwd: link });
	assert.equal(tool(join(repo, "a.txt")), undefined);
	assert.equal(shell(`cat ${link}/b.txt`), "source");
	assert.match(shell("git log --oneline"), /first/);
});
