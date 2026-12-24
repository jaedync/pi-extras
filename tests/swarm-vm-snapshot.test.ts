import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { takeSnapshot } from "../lib/swarm-vm/snapshot.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" }).trim();

function project(t: TestContext): { base: string; repo: string; to: string } {
	// takeSnapshot asks about real paths, and the temp folder of macOS is a link.
	const base = realpathSync(mkdtempSync(join(tmpdir(), "swarm-vm-snapshot-")));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const repo = join(base, "repo");
	mkdirSync(join(repo, "src"), { recursive: true });
	git(base, "init", "-q", "repo");
	writeFileSync(join(repo, ".gitignore"), ".env\nbuild/\n");
	writeFileSync(join(repo, "src/a.txt"), "one\n");
	writeFileSync(join(repo, "gone.txt"), "x\n");
	writeFileSync(join(repo, "run.sh"), "#!/bin/sh\n"); chmodSync(join(repo, "run.sh"), 0o755);
	symlinkSync("src/a.txt", join(repo, "link"));
	git(repo, "add", "-A"); git(repo, "commit", "-qm", "first");
	return { base, repo, to: join(base, "snapshot") };
}

test("a snapshot has the user's uncommitted work and history, and no ignored file", async (t) => {
	const { repo, to } = project(t);
	writeFileSync(join(repo, "src/a.txt"), "two\n");
	writeFileSync(join(repo, "new file.txt"), "new\n");
	writeFileSync(join(repo, ".env"), "SECRET=1\n");
	mkdirSync(join(repo, "build")); writeFileSync(join(repo, "build/out"), "x");
	rmSync(join(repo, "gone.txt"));
	await takeSnapshot(repo, to);
	assert.equal(readFileSync(join(to, "src/a.txt"), "utf8"), "two\n");
	assert.equal(readFileSync(join(to, "new file.txt"), "utf8"), "new\n");
	assert.equal(readlinkSync(join(to, "link")), "src/a.txt");
	assert.ok(lstatSync(join(to, "run.sh")).mode & 0o100);
	for (const absent of [".env", "build", "gone.txt"]) assert.equal(existsSync(join(to, absent)), false, absent);
	assert.equal(git(to, "log", "--format=%s"), "first");
	await takeSnapshot(repo, `${to}-2`, (path) => path === join(repo, "run.sh"));
	assert.equal(existsSync(join(`${to}-2`, "run.sh")), false, "a hidden file stays out");
	assert.deepEqual(git(to, "status", "--porcelain").split("\n").map((line) => line.trim()).sort(), ['?? "new file.txt"', "D gone.txt", "M src/a.txt"]);
	assert.equal(git(repo, "status", "--porcelain").includes("src/a.txt"), true);
});

test("a tracked folder that is now a link to another place brings nothing from there", async (t) => {
	const { base, repo, to } = project(t);
	mkdirSync(join(base, "private")); writeFileSync(join(base, "private/a.txt"), "SECRET");
	renameSync(join(repo, "src"), join(base, "old-src"));
	symlinkSync(join(base, "private"), join(repo, "src"));
	await takeSnapshot(repo, to);
	assert.ok(lstatSync(join(to, "src")).isSymbolicLink());
	assert.equal(existsSync(join(to, "src")) && lstatSync(join(to, "src")).isDirectory(), false);
});

test("a folder that moved, with a link in its place, comes as it is, and the user's files keep their rights", async (t) => {
	const { repo, to } = project(t);
	for (let i = 0; i < 300; i++) writeFileSync(join(repo, `more-${i}`), "x");
	chmodSync(join(repo, "src/a.txt"), 0o600);
	renameSync(join(repo, "src"), join(repo, "lib"));
	symlinkSync(join(repo, "lib"), join(repo, "src"));
	await takeSnapshot(repo, to);
	assert.equal(readFileSync(join(to, "lib/a.txt"), "utf8"), "one\n");
	assert.ok(lstatSync(join(to, "src")).isSymbolicLink());
	assert.equal(lstatSync(join(repo, "lib/a.txt")).mode & 0o777, 0o600);
});

test("another user can read all of a snapshot, whatever the umask", async (t) => {
	const { repo, to } = project(t);
	const before = process.umask(0o077);
	t.after(() => process.umask(before));
	writeFileSync(join(repo, "private.txt"), "x");
	await takeSnapshot(repo, to);
	for (const folder of ["", "src", ".git", ".git/objects"]) assert.equal(lstatSync(join(to, folder)).mode & 0o055, 0o055, folder);
	for (const file of ["private.txt", "src/a.txt", ".git/HEAD", ".git/index"]) assert.equal(lstatSync(join(to, file)).mode & 0o044, 0o044, file);
});

test("a snapshot that is stopped leaves nothing", async (t) => {
	const { repo, to } = project(t);
	await assert.rejects(takeSnapshot(repo, to, undefined, AbortSignal.abort()));
	assert.equal(existsSync(to), false);
});

test("the project's git settings run no program and lend no other object store", async (t) => {
	const { base, repo, to } = project(t);
	const mark = join(base, "ran");
	writeFileSync(join(base, "hook.sh"), `#!/bin/sh\ntouch ${mark}\n`); chmodSync(join(base, "hook.sh"), 0o755);
	git(repo, "config", "core.fsmonitor", join(base, "hook.sh"));
	git(repo, "config", "http.extraHeader", "Authorization: SECRET");
	writeFileSync(join(repo, ".git/hooks/post-checkout"), `#!/bin/sh\ntouch ${mark}\n`); chmodSync(join(repo, ".git/hooks/post-checkout"), 0o755);
	await takeSnapshot(repo, to);
	assert.equal(existsSync(mark), false);
	assert.doesNotMatch(readFileSync(join(to, ".git/config"), "utf8"), /SECRET/);
	assert.equal(existsSync(join(to, ".git/objects/info/alternates")), false);
});

test("a repository with no commit, and a folder that is no repository", async (t) => {
	const { base } = project(t);
	mkdirSync(join(base, "fresh")); git(base, "init", "-q", "fresh"); writeFileSync(join(base, "fresh/a"), "x");
	await takeSnapshot(join(base, "fresh"), join(base, "s1"));
	assert.equal(readFileSync(join(base, "s1/a"), "utf8"), "x");
	mkdirSync(join(base, "plain"));
	await assert.rejects(takeSnapshot(join(base, "plain"), join(base, "s2")), /not a git repository/);
	assert.equal(existsSync(join(base, "s2")), false);
});
