/** The narrow reads of a swarm worker with the web: its repository, the folders its script names, the system and its tools, and nothing else of the user's. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { covered, hiddenReason, type HiddenPaths, withReach, withSecrets } from "../lib/subagents/hidden.ts";
import { inReach, isWide, reachOf, shownPath } from "../lib/subagents/reach.ts";
import { outsideNote } from "../lib/subagents/reach-note.ts";
import { namedPlaces } from "../lib/subagents/reach-names.ts";
import { confine, readOnlyShellFor, readOnlyShellProblem } from "../lib/subagents/sandbox.ts";

const top = realpathSync(mkdtempSync(join(tmpdir(), "reach-")));
after(() => rmSync(top, { recursive: true, force: true }));
let made = 0;

const put = (path: string, text = "text"): string => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); return path; };
const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

/** A home with a repository to work in, another one, private notes and a toolchain. */
function place() {
	const home = join(top, `home-${made++}`);
	const repo = join(home, "dev", "repo");
	put(join(repo, "src", "a.ts"), "in the repository");
	put(join(home, "dev", "other", "b.ts"), "in another repository");
	put(join(home, "notes", "private.md"), "private notes");
	put(join(home, ".cargo", "bin", "tool"), "tool");
	git(repo, "init", "-q");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "first");
	return { home, repo };
}

const may = (reach: ReturnType<typeof reachOf>, path: string): boolean => inReach(reach.now(), path);

test("a worker reads its whole repository, the system and toolchains, and nothing else in the home folder", () => {
	const { home, repo } = place();
	const reach = reachOf({ cwd: join(repo, "src"), home });
	for (const path of [join(repo, "src", "a.ts"), join(repo, ".git", "HEAD"), repo, "/usr/bin/env", realpathSync("/etc/passwd"), join(home, ".cargo", "bin", "tool")]) assert.ok(may(reach, path), path);
	for (const path of [home, join(home, "dev"), join(home, "dev", "other", "b.ts"), join(home, "notes", "private.md"), join(home, ".cargo-old"), "/", `${repo}-2`]) assert.ok(!may(reach, path), path);
	assert.deepEqual(reach.work, [repo]);
});

test("the folders that the script names take the place of the repository, which a dot keeps, and one file can stand alone", () => {
	const { home, repo } = place();
	const reach = reachOf({ cwd: join(repo, "src"), read: [join(repo, "src"), join(home, "dev", "other"), join(home, "notes", "private.md")], home });
	assert.ok(may(reach, join(home, "dev", "other", "b.ts")));
	assert.ok(may(reach, join(home, "notes", "private.md")));
	assert.ok(!may(reach, join(home, "notes")));
	assert.deepEqual(reach.work, [repo, join(home, "dev", "other"), join(home, "notes", "private.md")]);
	const one = reachOf({ cwd: join(home, "dev"), read: [repo], home });
	assert.ok(may(one, join(repo, "src", "a.ts")));
	assert.ok(!may(one, join(home, "dev", "other", "b.ts")), "a session above many repositories can give one");
	const none = reachOf({ cwd: repo, read: [], home });
	assert.deepEqual(none.work, []);
	assert.ok(!may(none, join(repo, "src", "a.ts")));
	const tree = reachOf({ cwd: repo, read: [], worktree: join(home, "dev", "other"), home });
	assert.ok(may(tree, join(home, "dev", "other", "b.ts")), "a writer always reads its own worktree");
});

test("a linked git worktree brings the git data of its repository, not the main checkout, and the dependencies it links to", () => {
	const { home, repo } = place();
	put(join(repo, "node_modules", "dep", "index.js"));
	put(join(repo, "local.txt"), "not committed");
	const tree = join(home, "dev", "repo.worktrees", "x");
	git(repo, "worktree", "add", "-q", tree);
	symlinkSync(join(repo, "node_modules"), join(tree, "node_modules"));
	symlinkSync(join(home, "notes"), join(tree, "docs"));
	const reach = reachOf({ cwd: tree, home });
	assert.ok(may(reach, join(repo, ".git", "HEAD")));
	assert.ok(may(reach, join(repo, "node_modules", "dep", "index.js")));
	assert.ok(!may(reach, join(repo, "local.txt")));
	assert.ok(!may(reach, join(home, "notes", "private.md")), "a link to anything but dependencies takes no read out");
});

test("the home folder and those above it are no place to work in: a session started there adds nothing", () => {
	const { home, repo } = place();
	for (const cwd of [home, dirname(home), "/"]) {
		assert.ok(isWide(cwd, home), cwd);
		assert.deepEqual(reachOf({ cwd, home }).work, []);
		assert.ok(!may(reachOf({ cwd, home }), join(home, "notes", "private.md")));
	}
	assert.ok(!isWide(repo, home));
	// A dotfiles repository whose top is the home folder.
	git(home, "init", "-q");
	assert.deepEqual(reachOf({ cwd: join(home, "notes"), home }).work, [join(home, "notes")]);
});

function narrow(home: string, repo: string, asked: string[] = []): HiddenPaths {
	const sessions = join(home, ".pi", "agent", "sessions", "subagents");
	const own = put(join(sessions, "s", "me.jsonl"));
	put(join(sessions, "s", "peer.jsonl"));
	return withReach({ dirs: [sessions], files: [], readable: (path) => path === own }, reachOf({ cwd: repo, home }), (path) => asked.push(path));
}

test("the read tools stay in it, say what the worker may read, and tell the run what it asked for", () => {
	const { home, repo } = place();
	const asked: string[] = [];
	const hidden = narrow(home, repo, asked);
	const why = (tool: string, path?: string) => hiddenReason(hidden, tool, path === undefined ? {} : { path }, repo);
	for (const path of [undefined, "src/a.ts", "/usr/share", join(repo, "src")]) for (const tool of ["read", "ls", "grep", "find"]) assert.equal(why(tool, path), undefined, `${tool} ${path}`);
	const other = join(home, "dev", "other", "b.ts");
	assert.match(why("read", other) ?? "", /outside the folders that this swarm's workers read/);
	assert.ok((why("read", other) ?? "").includes(repo), "it names the folders");
	assert.match(why("grep", "../other") ?? "", /outside/);
	assert.match(why("ls", "..") ?? "", /outside/);
	assert.deepEqual([...new Set(asked)], [other, join(home, "dev", "other"), join(home, "dev")]);
	asked.length = 0;
	assert.match(why("read", join(home, "nothing-here")) ?? "", /outside/);
	assert.deepEqual(asked, [], "a guess at a path that is not there is no lack");
	symlinkSync(join(home, "notes"), join(repo, "way-out"));
	assert.match(why("read", "way-out/private.md") ?? "", /outside/);
});

test("a worker still reads its own session and the log of its own long command, not those of others", () => {
	const { home, repo } = place();
	const hidden = narrow(home, repo);
	const read = (path: string) => hiddenReason(hidden, "read", { path }, repo);
	const sessions = join(home, ".pi", "agent", "sessions", "subagents", "s");
	assert.equal(read(join(sessions, "me.jsonl")), undefined);
	assert.match(read(join(sessions, "peer.jsonl")) ?? "", /hidden from subagents/);
	assert.equal(read(join(tmpdir(), "pi-bash-0123456789abcdef.log")), undefined, "its name is the key: only the agent that ran the command was told it");
	assert.match(read(join(tmpdir(), "pi-bash-notes.log")) ?? "", /outside/);
	assert.match(hiddenReason(hidden, "ls", { path: tmpdir() }, repo) ?? "", /outside/);
});

test("a web tool that takes a local file is held to the same folders", () => {
	const { home, repo } = place();
	const hidden = narrow(home, repo);
	const film = put(join(home, "films", "a.mp4"));
	put(join(repo, "b.mp4"));
	const why = (input: object) => hiddenReason(hidden, "fetch_content", input, repo);
	assert.match(why({ url: film }) ?? "", /outside/);
	assert.match(why({ url: `file://${film}` }) ?? "", /outside/);
	assert.match(why({ urls: ["https://example.com/home", film] }) ?? "", /outside/);
	assert.equal(why({ url: "./b.mp4" }), undefined);
	assert.equal(why({ url: "https://example.com/a" }), undefined);
	assert.equal(why({}), undefined);
});

test("text that names a place outside gives that place, when it is there", () => {
	const { home, repo } = place();
	const reach = reachOf({ cwd: repo, home });
	const names = (text: string) => namedPlaces(text, reach, { cwd: repo, home }).outside;
	const other = join(home, "dev", "other");
	assert.deepEqual(names(`Read ${other}/b.ts, then ~/notes.`), [join(other, "b.ts"), join(home, "notes")]);
	assert.deepEqual(names(`"Work in:\\n~/notes/private.md\\n"`), [join(home, "notes", "private.md")], "after an escaped line end");
	assert.deepEqual(names(`cat ../other/b.ts ~/notes/*.md`), [join(other, "b.ts"), join(home, "notes")]);
	assert.deepEqual(names(`see src/a.ts, ${repo}/src/a.ts, https://example.com${other}, /api/x, </usr>, \${dir}/etc, 2>/dev/null, /tmp and ~`), []);
	assert.deepEqual(names(`the repository in ${join(home, "dev")}`), [], "a folder that holds its own is shown in part");
	put(join(home, "My Files", "a b.txt"));
	assert.deepEqual(names(`Read "~/My Files/a b.txt" and '$HOME/notes', then \${HOME}/dev/other`), [join(home, "notes"), join(home, "dev", "other"), join(home, "My Files", "a b.txt")]);
});

test("a text made to be slow to search takes no time", () => {
	const { home, repo } = place();
	const reach = reachOf({ cwd: repo, home });
	const spaces = " ".repeat(100_000), folders = "/..".repeat(60_000), names = "/a".repeat(60_000);
	for (const text of [`"/${spaces}'`, `"/${spaces}`, `'~/${"a ".repeat(60_000)}`, `..${folders}`, `~${names}`, `"/ '/ `.repeat(20_000), "\"".repeat(100_000)]) {
		const began = performance.now();
		namedPlaces(text, reach, { cwd: repo, home });
		assert.ok(performance.now() - began < 1_000, `${text.slice(0, 12)}: ${performance.now() - began} ms`);
	}
});

test("a folder that holds what it may read is named as shown in part", () => {
	const { home, repo } = place();
	const reach = reachOf({ cwd: repo, home });
	const partial = (text: string) => namedPlaces(text, reach, { cwd: repo, home }).partial;
	assert.deepEqual(partial(`Compare all projects in ~/dev, not ${repo} or ~/dev/other or /tmp`), [join(home, "dev")]);
	assert.deepEqual(partial(`ls ${home}`), [home]);
	assert.deepEqual(partial("the root / and .. and ..."), []);
	const asked: string[] = [];
	const hidden = withReach(undefined, reach, (path) => asked.push(path));
	const note = (command: string) => outsideNote(command, hidden, repo, home) ?? "";
	assert.equal(outsideNote("ls ~ ~/notes; echo x > ~/t", hidden, repo, home, "/w/w1"), undefined, "~ is the home folder of a shell in a VM");
	for (const command of ["ls ~/dev", "ls $HOME/dev", "cd .. && ls", "ls ..", "(cd ..; ls)"]) assert.match(note(command), /^~\/dev is shown only in part: your sandbox has ~\/dev\/repo of it/, command);
	assert.match(note("ls ~/dev; cat ~/notes/private.md"), /~\/notes\/private\.md is there, but outside[^]*~\/dev is shown only in part/);
	assert.equal(note("ls src; echo ...; git log a..b; cat ../repo/src/a.ts"), "");
	for (const command of ["ls ~", "ls -a ~/", "cd ~ && ls", "ls $HOME"]) assert.match(note(command), /^~ is shown only in part/, command);
	assert.deepEqual([...new Set(asked)], [join(home, "dev"), join(home, "notes", "private.md")], "the report asks nobody to open the whole home folder");
});

test("a path is shown from the home folder", () => {
	assert.equal(shownPath("/home/u/dev/x", "/home/u"), "~/dev/x");
	assert.equal(shownPath("/home/u", "/home/u"), "~");
	assert.equal(shownPath("/srv/x", "/home/u"), "/srv/x");
});

test("the shell sees the same folders and no more, with git and the system's tools", { skip: readOnlyShellProblem() }, () => {
	const { home, repo } = place();
	const named = join(home, "link-to-other");
	symlinkSync(join(home, "dev", "other"), named);
	const key = put(join(repo, "keys", "id"), "a login");
	const hidden = withSecrets(withReach(undefined, reachOf({ cwd: repo, read: [repo, named], home })), () => ({ dirs: [join(home, "notes")], files: [key] }));
	const prefix = readOnlyShellFor(() => covered(hidden), (why) => assert.fail(why), repo);
	assert.ok(prefix);
	const run = (command: string): string => {
		const context = confine(prefix)({ command, cwd: repo, env: { ...process.env, HOME: home } });
		return execFileSync("/bin/bash", ["-c", context.command], { cwd: context.cwd, env: context.env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	};
	assert.equal(run("pwd; cat src/a.ts"), `${repo}\nin the repository`);
	assert.equal(run("git log --format=%s"), "first");
	assert.equal(run(`cat ${named}/b.ts`), "in another repository", "by the name that the script gave");
	assert.equal(run(`cat ${join(home, "dev", "other")}/b.ts`), "in another repository");
	assert.equal(run("ls -A ~"), ".cargo\ndev\nlink-to-other", "nothing tells of the private notes, not even an empty cover");
	assert.equal(run("cat ~/notes/private.md 2>/dev/null || echo gone"), "gone");
	assert.equal(run("cat keys/id 2>/dev/null || echo covered"), "covered", "a login in the repository stays covered");
	assert.equal(run("touch /x 2>/dev/null || touch src/x 2>/dev/null || echo read-only"), "read-only");
	assert.equal(run("echo ok > /tmp/x && cat /tmp/x"), "ok");
	assert.equal(run("node -p 1+1"), "2");
});
