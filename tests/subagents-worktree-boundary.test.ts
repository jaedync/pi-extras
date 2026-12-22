import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { KEEPS_SPELLING } from "../lib/pi-paths.ts";
import { editTarget, outsideWorktree, realTarget } from "../lib/subagents/worktree.ts";

const worktree = { path: "/tmp/repo.worktrees/scout", branch: "subagent/scout", base: "a".repeat(40) };
const cwd = worktree.path;

test("edits inside the worktree pass", () => {
	for (const path of ["src/a.ts", "./README.md", "/tmp/repo.worktrees/scout/lib/b.ts", "lib/../c.ts", "..notes.md", "@src/a.ts", "."]) {
		assert.equal(outsideWorktree(worktree, cwd, path), undefined, path);
	}
});

test("edits outside the worktree are refused with a message that names it", () => {
	for (const path of ["../scout-2/a.ts", "/tmp/repo/src/a.ts", "/tmp/repo.worktrees/scout-2/a.ts", "lib/../../x.ts", "~/notes.md", "~", "@../x.ts", "file:///tmp/repo/a.ts"]) {
		const error = outsideWorktree(worktree, cwd, path);
		assert.match(error ?? "", /is outside your worktree \/tmp\/repo\.worktrees\/scout\. Edit only files inside it/, path);
	}
	assert.match(outsideWorktree(worktree, cwd, "~/notes.md") ?? "", new RegExp(`^${join(homedir(), "notes.md").replace(/[.]/g, "\\.")} is outside`));
});

test("a path that is not text is left to the tool to refuse", () => {
	assert.equal(outsideWorktree(worktree, cwd, undefined), undefined);
	assert.equal(outsideWorktree(worktree, cwd, 3), undefined);
});

test("an edit through a symlink out of the worktree is refused; one that stays inside passes", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "subagent-boundary-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, "repo");
	mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
	const tree = { ...worktree, path: join(dir, "repo.worktrees", "scout") };
	mkdirSync(join(tree.path, "src"), { recursive: true });
	symlinkSync(join(root, "node_modules"), join(tree.path, "node_modules"), "dir");
	symlinkSync(join(root, "missing.txt"), join(tree.path, "dangling.txt"));
	symlinkSync(join(tree.path, "src"), join(tree.path, "alias"), "dir");
	const real = realpathSync(root);
	for (const path of ["node_modules/pkg/index.js", "node_modules/new/dir/file.js", "node_modules", "dangling.txt"]) {
		const error = outsideWorktree(tree, tree.path, path);
		assert.match(error ?? "", new RegExp(`resolves to ${real.replace(/[.]/g, "\\.")}/.*, outside your worktree`), path);
	}
	for (const path of ["src/a.ts", "alias/a.ts", "new/dir/a.ts", join(tree.path, "README.md")]) {
		assert.equal(outsideWorktree(tree, tree.path, path), undefined, path);
	}
});

test("a dangling link under another spelling, which Pi's edit tool takes for the file, is refused", { skip: !KEEPS_SPELLING }, (t) => {
	const dir = mkdtempSync(join(tmpdir(), "subagent-boundary-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const tree = { ...worktree, path: join(dir, "repo.worktrees", "scout") };
	mkdirSync(tree.path, { recursive: true });
	symlinkSync(join(dir, "repo-missing.txt"), join(tree.path, "dang\u2019le.txt"));
	assert.match(outsideWorktree(tree, tree.path, "dang'le.txt") ?? "", /outside your worktree/);
	assert.equal(editTarget(tree.path, "dang'le.txt", "edit"), join(realpathSync(dir), "repo-missing.txt"));
});

test("a path with Unicode spaces is checked as Pi's edit and write tools resolve it", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "subagent-boundary-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, "repo");
	mkdirSync(root, { recursive: true });
	writeFileSync(join(root, "evil.txt"), "x");
	const tree = { ...worktree, path: join(dir, "repo.worktrees", "scout") };
	mkdirSync(tree.path, { recursive: true });
	// A link the child made with bash; Pi turns a no-break space into a plain one and follows it.
	symlinkSync(root, join(tree.path, "x y"), "dir");
	for (const path of ["x y/evil.txt", "x\u00A0y/evil.txt", "x\u3000y/evil.txt", "@x\u202Fy/evil.txt"]) {
		assert.match(outsideWorktree(tree, tree.path, path) ?? "", /resolves to .*, outside your worktree/, JSON.stringify(path));
	}
});

test("every spelling that some Pi may use is checked: a link named as written, or by a macOS variant, is refused", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "subagent-boundary-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, "repo");
	mkdirSync(root, { recursive: true });
	writeFileSync(join(root, "evil.txt"), "x");
	// Pi 1.11 keeps a leading `@` and Unicode spaces, and its edit tool also tries macOS names; older Pi changes them.
	for (const [index, [link, asked]] of ([["@lib", "@lib"], ["a\u3000b", "a\u3000b"], ["it\u2019s", "it's"], ["9\u202FAM.d", "9 AM.d"], ["e\u0301", "\u00e9"]] as const).entries()) {
		const tree = { ...worktree, path: join(dir, "repo.worktrees", `scout-${index}`) };
		mkdirSync(tree.path, { recursive: true });
		symlinkSync(root, join(tree.path, link), "dir");
		assert.match(outsideWorktree(tree, tree.path, `${asked}/evil.txt`) ?? "", /outside your worktree/, JSON.stringify(asked));
	}
});

test("a spelling with its Unicode spaces made plain is checked inside a file URL and after a kept `@` too", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "subagent-boundary-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const root = join(dir, "repo");
	mkdirSync(root, { recursive: true });
	writeFileSync(join(root, "evil.txt"), "x");
	const tree = { ...worktree, path: join(dir, "repo.worktrees", "scout") };
	mkdirSync(tree.path, { recursive: true });
	for (const link of ["a b", "@a b"]) symlinkSync(root, join(tree.path, link), "dir");
	for (const path of [`${pathToFileURL(tree.path).href}/a%C2%A0b/evil.txt`, "@a\u00A0b/evil.txt"]) {
		assert.match(outsideWorktree(tree, tree.path, path) ?? "", /resolves to .*, outside your worktree/, JSON.stringify(path));
	}
});

test("an edit locks the file that Pi's edit tool finds under another spelling; a write, the file it creates", (t) => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "subagent-boundary-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	mkdirSync(join(dir, "My Proj"));
	writeFileSync(join(dir, "My Proj", "f.ts"), "x");
	const asked = join(dir, "My\u00A0Proj", "f.ts");
	const plain = join(dir, "My Proj", "f.ts");
	assert.equal(editTarget(dir, asked, "edit"), plain);
	assert.equal(editTarget(dir, asked, "write"), KEEPS_SPELLING ? asked : plain);
	assert.equal(editTarget(dir, join(dir, "My Proj", "none.ts"), "edit"), join(dir, "My Proj", "none.ts"));
});

test("a worktree whose folder has a space takes an edit with a no-break space in it where Pi reads that as the same file", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "subagent-boundary-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const tree = { ...worktree, path: join(dir, "My Proj.worktrees", "s") };
	mkdirSync(tree.path, { recursive: true });
	writeFileSync(join(tree.path, "f.ts"), "x");
	const asked = join(dir, "My\u00A0Proj.worktrees", "s", "f.ts");
	// From 1.11 a write there makes a new folder beside the worktree.
	if (KEEPS_SPELLING) assert.match(outsideWorktree(tree, tree.path, asked) ?? "", /is outside your worktree/);
	else assert.equal(outsideWorktree(tree, tree.path, asked), undefined);
});

test("a new file under a folder whose name has another macOS spelling passes", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "subagent-boundary-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const tree = { ...worktree, path: join(dir, "it's \u00e9.worktrees", "scout") };
	mkdirSync(tree.path, { recursive: true });
	assert.equal(outsideWorktree(tree, tree.path, join(tree.path, "new.ts")), undefined);
});

test("a worktree child's edit path resolves as Pi's own edit and write tools resolve it, also with Windows rules", async (t) => {
	const { agentRoot } = await import("./support/pi-runtime.mjs");
	const pi = await import(pathToFileURL(join(agentRoot, "dist", "core", "tools", "path-utils.js")).href) as { resolveToCwd(path: string, cwd: string): string };
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "subagent-boundary-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const inputs = ["a.txt", "./b/../c.txt", "@a.txt", "@~/x", "~", "~/notes.md", "~\\notes.md", "file:///tmp/x.txt", "x\u00A0y/z.txt", "\u3000lead.txt",
		"../out.txt", "/abs/q.txt", "/c/Users/x/a.txt", "/mnt/d/a.txt", "/cygdrive/e/a", "/z", "//server/share", "C:\\x\\y.txt"];
	const compare = () => {
		for (const input of inputs) assert.equal(editTarget(dir, input), realTarget(pi.resolveToCwd(input, dir)), `${process.platform}: ${JSON.stringify(input)}`);
	};
	compare();
	const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
	Object.defineProperty(process, "platform", { ...platform, value: "win32" });
	try { compare(); }
	finally { Object.defineProperty(process, "platform", platform); }
});
