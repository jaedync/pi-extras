/**
 * Git data that a repository keeps elsewhere. A project can come from anyone
 * with its `.git` in it, which can name any folder of the user's, so a place
 * outside counts only when it names the project back.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { inReach, reachOf } from "../lib/subagents/reach.ts";
import { readOnlyShellPrefix } from "../lib/subagents/sandbox.ts";
import { readingOf } from "../lib/swarm/reads.ts";
import { parseScript } from "../lib/swarm/script.ts";

const top = realpathSync(mkdtempSync(join(tmpdir(), "reach-git-")));
after(() => rmSync(top, { recursive: true, force: true }));
let made = 0;

const put = (path: string, text = "text"): string => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); return path; };
const git = (cwd: string, ...args: string[]): string =>
	execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "protocol.file.allow=always", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
function repository(path: string): string {
	put(join(path, "a.txt"));
	git(path, "init", "-q");
	git(path, "add", ".");
	git(path, "commit", "-qm", "first");
	return path;
}

/** A home with private notes, a private repository, and a project from someone else. */
function place() {
	const home = join(top, `home-${made++}`);
	const note = put(join(home, "notes", "private.md"));
	return { home, note, secret: repository(join(home, "dev", "secret")), evil: repository(join(home, "dev", "evil")) };
}
const sees = (cwd: string, home: string, path: string): boolean => inReach(reachOf({ cwd, home }).now(), realpathSync(path));
/** Starts a run of a script that needs nothing outside; gives the refusal or the warnings. */
function start(cwd: string, home: string, meta = ""): string {
	const parsed = parseScript(`export const meta = { name: "x"${meta} }\nreturn agent("Look at src")`);
	assert.ok(parsed.ok);
	try { return readingOf({ script: parsed.script, args: undefined, cwd, home })?.warnings.join("\n") ?? ""; }
	catch (error) { return `refused: ${error instanceof Error ? error.message : error}`; }
}

test("a project's list of borrowed objects opens no folder, be it the home folder, notes or another repository", () => {
	const { home, note, secret, evil } = place();
	const list = join(evil, ".git", "objects", "info", "alternates");
	for (const named of [home, dirname(note), join(secret, ".git", "objects"), join("..", "..", "..", "secret", ".git", "objects")]) {
		put(list, `${named}\n`);
		for (const path of [note, join(secret, "a.txt"), join(secret, ".git", "HEAD"), join(secret, ".git", "objects")]) assert.ok(!sees(evil, home, path), `${named} opens ${path}`);
		assert.ok(sees(evil, home, join(evil, "a.txt")));
	}
});

test("a .git that is a link or a file opens no folder that does not name the project back", () => {
	const { home, note, secret, evil } = place();
	const own = join(evil, ".git");
	renameSync(own, join(evil, "real-git"));
	const cases: Array<[string, () => void]> = [
		["a link to a folder", () => symlinkSync(dirname(note), own)],
		["a link to another repository", () => symlinkSync(join(secret, ".git"), own)],
		["a file that names another repository", () => { put(own, `gitdir: ${join(secret, ".git")}\n`); }],
		["a complete git folder of its own whose commondir leads out", () => {
			put(join(evil, "meta", "HEAD"), "ref: refs/heads/main\n");
			put(join(evil, "meta", "commondir"), `${join(secret, ".git")}\n`);
			put(join(evil, "meta", "gitdir"), `${own}\n`);
			put(own, `gitdir: ${join(evil, "meta")}\n`);
		}],
	];
	for (const [what, make] of cases) {
		rmSync(own, { force: true });
		make();
		for (const path of [note, join(secret, "a.txt"), join(secret, ".git", "HEAD")]) assert.ok(!sees(evil, home, path), `${what} opens ${path}`);
	}
});

test("a linked work tree and a submodule keep their history, since the other side names them", () => {
	const { home, secret: main } = place();
	const tree = join(home, "dev", "trees", "x");
	git(main, "worktree", "add", "-q", tree);
	assert.ok(sees(tree, home, join(main, ".git", "HEAD")));
	assert.ok(!sees(tree, home, join(main, "a.txt")));
	assert.equal(start(tree, home), "");
	const link = join(home, "tree-link");
	symlinkSync(tree, link);
	assert.ok(sees(link, home, join(main, ".git", "HEAD")), "also when the session came through a link");
	const outer = repository(join(home, "dev", "outer"));
	git(outer, "submodule", "add", "-q", main, "inner");
	const inner = join(outer, "inner");
	assert.ok(sees(inner, home, join(outer, ".git", "modules", "inner", "HEAD")));
	assert.ok(!sees(inner, home, join(outer, ".git", "HEAD")), "the submodule's git data, not that around it");
	assert.equal(start(inner, home), "");
});

test("a start says which git data is left out, and the line that adds it; what is no git data is not worth a word", () => {
	const { home, secret: lender } = place();
	const clone = join(home, "dev", "clone");
	git(home, "clone", "-q", "--shared", lender, clone);
	assert.match(start(clone, home), /^refused: [^]*~\/dev\/clone[^]*~\/dev\/secret\/\.git\/objects[^]*read: \["\.","~\/dev\/secret\/\.git\/objects"\][^]*read: \["\."\]/);
	assert.match(start(clone, home, ', read: ["."]'), /^[^]*~\/dev\/secret\/\.git\/objects/);
	assert.doesNotMatch(start(clone, home, ', read: ["."]'), /refused/);
	assert.equal(start(clone, home, ', read: [".", "~/dev/secret/.git/objects"]'), "");
	assert.equal(start(clone, home, ", web: false"), "", "without the web they read it anyway");
	writeFileSync(join(clone, ".git", "objects", "info", "alternates"), `${home}\n${join(home, "gone")}\n`);
	assert.equal(start(clone, home), "");
	const apart = join(home, "dev", "apart");
	mkdirSync(join(home, "gits"));
	git(home, "init", "-q", `--separate-git-dir=${join(home, "gits", "apart.git")}`, apart);
	assert.match(start(apart, home), /^refused: [^]*read: \["\.","~\/gits\/apart\.git"\]/);
});

test("git works in the narrow shell of a work tree, and not through a borrowed list", { skip: process.platform !== "linux" }, () => {
	const { home, note, secret: main, evil } = place();
	const tree = join(home, "dev", "trees", "y");
	git(main, "worktree", "add", "-q", tree);
	const run = (cwd: string, command: string): string => {
		const prefix = readOnlyShellPrefix({ dirs: [], files: [], only: reachOf({ cwd, home }) }, "linux", cwd);
		assert.ok(Array.isArray(prefix), String(prefix));
		return execFileSync(prefix[0] ?? "", [...prefix.slice(1), "bash", "-c", `${command} 2>&1 || true`], { cwd, encoding: "utf8" });
	};
	assert.match(run(tree, "git log --oneline"), /first/);
	appendFileSync(put(join(evil, ".git", "objects", "info", "alternates"), ""), `${dirname(note)}\n`);
	assert.match(run(evil, `cat ${note}`), /No such file/);
});
