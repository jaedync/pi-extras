/** The commands that a swarm worker's read tools run in its VM take no option or action from a path or a pattern. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MachineWorker } from "../lib/swarm-vm/machine.ts";
import { findOperations, lsOperations } from "../lib/swarm-vm/tools.ts";

/** A worker whose programs run here, in `cwd`, in place of a VM. */
function localWorker(cwd: string): { worker: MachineWorker; ran: string[][] } {
	const ran: string[][] = [];
	const run: MachineWorker["run"] = async (argv, options = {}) => {
		ran.push([...argv]);
		const { status, stdout, stderr } = spawnSync(argv[0]!, argv.slice(1), { cwd });
		options.onData?.(stdout);
		options.onError?.(stderr);
		return { exitCode: status ?? 1, stdout: "", stderr: "" };
	};
	return { ran, worker: { home: cwd, run, bash: () => assert.fail("no shell command of the worker's own") } };
}

function folder(...files: string[]) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "swarm-vm-tools-")));
	for (const file of files) writeFileSync(join(dir, file), "x");
	return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const gnuFind = spawnSync("find", ["--version"], { encoding: "utf8" }).stdout?.includes("GNU") === true;
const fd = spawnSync("fd", ["--version"]).status === 0;
/** What GNU find reads as an action, a test, an operator or an option when it is an argument of its own. */
const EXPRESSIONS = ["-delete", "-exec", "-execdir", "-ok", "-fprintf", "-quit", "-L", "--", "(", ")", "!", ","];

test("ls gives find a path that can only be a place", async () => {
	const { worker, ran } = localWorker("/");
	const ls = async (path: string) => lsOperations(worker).readdir(path);
	// None of these is there, so each call fails after its command was seen.
	await Promise.allSettled([...EXPRESSIONS, "src", ""].map(ls));
	for (const argv of ran) {
		assert.deepEqual(argv.slice(0, 2), ["find", "-H"]);
		assert.match(argv[2]!, /^\.?\//, argv.join(" "));
		assert.deepEqual(argv.slice(3), ["-mindepth", "1", "-maxdepth", "1", "-printf", "%f\\0"]);
	}
	assert.equal(ran.length, EXPRESSIONS.length + 2);
	ran.length = 0;
	await Promise.allSettled([ls("/w/one")]);
	assert.equal(ran[0]![2], "/w/one", "a whole path stays as it is");
});

test("ls of a folder whose name is a find action lists that folder, and find does nothing else", { skip: !gnuFind && "needs GNU find" }, async () => {
	const { dir, done } = folder("keep.txt");
	try {
		const { worker } = localWorker(dir);
		const ls = async (path: string) => lsOperations(worker).readdir(path);
		for (const name of EXPRESSIONS) {
			await assert.rejects(ls(name), { code: "ENOENT" }, `${name} is not there`);
			mkdirSync(join(dir, name));
			writeFileSync(join(dir, name, "inside"), "x");
			assert.deepEqual(await ls(name), ["inside"], name);
			assert.deepEqual(await ls(join(dir, name)), ["inside"], name);
		}
		assert.deepEqual(readdirSync(dir).sort(), [...EXPRESSIONS, "keep.txt"].sort(), "nothing is gone and nothing is new");
	} finally { done(); }
});

test("find gives fd its pattern and folder after every option", async () => {
	const { worker, ran } = localWorker("/");
	for (const [pattern, cwd] of [["--exec=touch owned", "/x"], ["-x", "-X"], ["./--exec=id", "--base-directory=/etc"], ["-a/*.ts", "/x"]] as const) {
		const glob = async () => findOperations(worker).glob(pattern, cwd, { ignore: ["--exec=id", "**/node_modules/**"], limit: 5 });
		await Promise.allSettled([glob()]);
		const [shell, flag, script, name, first, place, ...options] = ran.at(-1)!;
		assert.deepEqual([shell, flag, name], ["bash", "-c", "bash"]);
		assert.match(script!, /exec fd "\$\{@:3\}" -- "\$1" "\$2"$/, "the options, then --, then the pattern and the folder");
		assert.ok(first!.endsWith(pattern.replace(/^\.\//, "")), first);
		assert.equal(place, cwd);
		assert.ok(options.includes("--exclude=--exec=id") && options.includes("--exclude=**/node_modules/**"), "an excluded name is part of its option");
	}
});

test("a pattern that reads as an fd option runs no program, and finds the files that it names", { skip: !fd && "needs fd" }, async () => {
	const { dir, done } = folder("a.txt", "-x", "--exec=touch", "-H.txt");
	try {
		const { worker } = localWorker(dir);
		const glob = async (pattern: string, cwd = dir, ignore: string[] = []) => findOperations(worker).glob(pattern, cwd, { ignore, limit: 100 });
		const owned = join(dir, "owned");
		for (const pattern of [`--exec=touch ${owned}`, `--exec-batch=touch ${owned}`, `-xtouch`, "--exec", "-X", "--help", "--base-directory=/etc", "--no-ignore", "(", "!"]) {
			assert.deepEqual(await glob(pattern), [], pattern);
		}
		// `-x` takes all that follows as a command, so the folder of the call would be the program.
		const program = join(dir, "program");
		writeFileSync(program, `#!/bin/sh\ntouch ${owned}\n`, { mode: 0o755 });
		for (const pattern of ["-x", "-X", "--exec", "--exec-batch"]) await assert.rejects(glob(pattern, program), { code: "EIO" }, `${pattern}: a file is no folder`);
		rmSync(program);
		assert.equal(existsSync(owned), false);
		assert.deepEqual(readdirSync(dir).sort(), ["--exec=touch", "-H.txt", "-x", "a.txt"].sort(), "no program ran");
		assert.deepEqual(await glob("-x"), [join(dir, "-x")]);
		assert.deepEqual(await glob("--exec=*"), [join(dir, "--exec=touch")]);
		assert.deepEqual((await glob("*.txt")).sort(), [join(dir, "-H.txt"), join(dir, "a.txt")]);
		assert.deepEqual(await glob("*.txt", dir, ["-H*"]), [join(dir, "a.txt")], "an excluded name with a dash");
		mkdirSync(join(dir, "--search-path=x"));
		writeFileSync(join(dir, "--search-path=x", "in.md"), "x");
		assert.deepEqual((await glob("*.md", "--search-path=x")).map((path) => path.replace(/^\.\//, "")), ["--search-path=x/in.md"], "a folder with such a name");
	} finally { done(); }
});
