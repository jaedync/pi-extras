/**
 * Bash calls in the agents' memory group, with real systemd scopes and real
 * kills by the kernel, in a slice of this file's own with 280 MB. The group
 * keeps 144 MB free, so its calls can take 136 MB.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { newScope, treeShellOperations } from "../lib/process-tree.ts";
import type { WorkGroup } from "../lib/work-memory.ts";
import { CAP, cappedSlice, RESERVE } from "./support/capped-slice.ts";

const capped = cappedSlice();
const files: string[] = [];
after(() => {
	for (const file of files) rmSync(file, { force: true });
	capped?.remove();
});

/** Takes 200 MB, more than the group has, in one process. */
const HOG = "dd if=/dev/zero of=/dev/null bs=200M count=1 status=none";
/** Takes 100 MB and ends well. */
const FITS = "dd if=/dev/zero of=/dev/null bs=100M count=1 status=none";
/** Files in tmpfs outlive their writer, so the kernel can go on to the shell after it. */
const HIT = /\[The agent jobs on this machine together hit their memory limit, so the kernel killed (a process|\d processes) of this call: run fewer things in parallel\.\]\n/;

/** The slice above gives 280 MB and nothing else is in it. Its own kernel memory takes some, and other calls start and end between the reads. */
function assertLimit(text: string | undefined): void {
	const over = (Number.parseInt(text ?? "", 10) - (CAP - RESERVE)) / 2 ** 20;
	assert.ok(over > -20 && over < 5, `memory.max is ${text}`);
}

interface Ran { output: string; exitCode: number | null; error?: string }

async function run(command: string, options: { group?: WorkGroup | undefined; timeout?: number; onText?: (text: string) => void } = {}): Promise<Ran> {
	const group = "group" in options ? options.group : capped?.group;
	const operations = treeShellOperations(() => ({ shell: "/bin/bash", args: ["-c"] }), { graceMs: 300, mode: "scope", group });
	let output = "";
	const onData = (chunk: Buffer) => { output += chunk.toString(); options.onText?.(chunk.toString()); };
	try {
		const { exitCode } = await operations.exec(command, process.cwd(), { onData, ...(options.timeout === undefined ? {} : { timeout: options.timeout }) });
		return { output, exitCode };
	} catch (error) {
		return { output, exitCode: null, error: error instanceof Error ? error.message : String(error) };
	}
}

describe("a bash call in the memory group", { skip: capped ? false : "no systemd user scope with a memory controller here" }, () => {
	const { dir, group } = capped ?? { dir: "", group: { slice: "" } };
	const read = (name: string) => readFileSync(join(dir, name), "utf8").trim();

	test("runs in the group's slice, under its limit, and may use free swap as before", { timeout: 20_000 }, async () => {
		const result = await run(`cat /proc/self/cgroup ${dir}/memory.max ${dir}/memory.swap.max`);
		const [cgroup = "", max, swap] = result.output.split("\n");
		assert.match(cgroup, new RegExp(`/${group.slice.replaceAll(".", "\\.")}/pi-bash-\\d+-[0-9a-f]+\\.scope$`));
		assertLimit(max);
		assert.equal(swap, "max", "a build that needs swap on a small machine still ends");
	});

	test("keeps the limit when calls start together, and after them", { timeout: 20_000 }, async () => {
		const results = await Promise.all(Array.from({ length: 6 }, () => run(`sleep 0.2; cat ${dir}/memory.max`)));
		for (const result of results) {
			assert.equal(result.exitCode, 0, result.output);
			assertLimit(result.output);
		}
	});

	test("says that the group hit its limit when the kernel kills a process, and the rest of the call goes on", { timeout: 20_000 }, async () => {
		const result = await run(`${HOG}; echo "the command saw $?"`);
		assert.match(result.output, /^the command saw 137$/m);
		assert.match(result.output, HIT);
		assert.equal(result.exitCode, 0);
		const next = await run(FITS);
		assert.equal(next.exitCode, 0, next.output);
		assert.doesNotMatch(next.output, /memory limit/);
	});

	test("says so when the killed process was the whole call", { timeout: 20_000 }, async () => {
		const result = await run(`exec ${HOG}`);
		assert.equal(result.exitCode, 137);
		assert.match(result.output, HIT);
	});

	test("says so when Pi was too busy to see the kill before systemd removed the scope", { timeout: 20_000 }, async () => {
		const result = await run(`echo go; exec ${HOG}`, { onText: (text) => {
			if (text.startsWith("go")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
		} });
		assert.equal(result.exitCode, 137);
		assert.match(result.output, HIT);
	});

	test("says so before a timeout, for a command that waits for the killed process", { timeout: 20_000 }, async () => {
		const result = await run(`${HOG}; sleep 30`, { timeout: 3 });
		assert.equal(result.error, "timeout:3");
		assert.match(result.output, HIT);
	});

	test("still runs a small command when files in /dev/shm fill the limit, and all fits again once they go", { timeout: 20_000 }, async () => {
		const file = `/dev/shm/pi-work-memory-${process.pid}`;
		files.push(file);
		const filled = await run(`head -c 200M /dev/zero > ${file}`);
		assert.match(filled.output, HIT);
		// Not from memory.stat: the kernel can be some seconds late with it.
		assert.ok(Number(read("memory.current")) > 110 * 2 ** 20, "the ended call's file is still charged to the group");
		const small = await run(`echo alive; rm ${file}`);
		assert.match(small.output, /^alive\n/);
		assert.equal(small.exitCode, 0);
		assert.match(small.output, /\[Memory is short on this machine: agent jobs can take about 0\.0 GB more\. Run fewer things in parallel\.\]/);
		assert.equal(existsSync(file), false);
		const next = await run(FITS);
		assert.equal(next.exitCode, 0, next.output);
	});

	test("starts in the group when files fill the last limit and another job still runs", { timeout: 20_000 }, async () => {
		const file = `/dev/shm/pi-work-memory-${process.pid}`;
		files.push(file);
		const running = run(`head -c 100M /dev/zero > ${file}; echo written; sleep 3; echo slept`);
		const sized = () => existsSync(file) && statSync(file).size >= 100 * 2 ** 20;
		for (let waited = 0; waited < 5000 && !sized(); waited += 25) await new Promise((resolve) => setTimeout(resolve, 25));
		assert.ok(sized(), "the job wrote its file");
		// As after more files: nothing of the last limit is left.
		writeFileSync(join(dir, "memory.max"), read("memory.current"));
		const full = Number(read("memory.max"));
		// Before the start: the start itself takes memory, and the kernel would end the running job for it.
		newScope("pi-bash", ["true"], group)?.kills?.close();
		assert.ok(Number(read("memory.max")) > full + 10 * 2 ** 20, read("memory.max"));
		const result = await run("cat /proc/self/cgroup");
		assert.ok(result.output.includes(`/${group.slice}/pi-bash-`), result.output);
		assert.equal((await running).output.split("\n").slice(0, 2).join(" "), "written slept");
	});

	test("runs the command when the limit cannot be set", { timeout: 20_000 }, async () => {
		const result = await run("echo ran", { group: { ...group, reserve: Number.NaN } });
		assert.match(result.output, /^ran\n/);
		assert.equal(result.exitCode, 0);
	});

	test("does not blame the agent jobs for a kill at the limit above them", { timeout: 20_000 }, async () => {
		// With less than no reserve, the group may take more than the slice above has.
		const result = await run(HOG.replace("200M", "300M"), { group: { ...group, reserve: -RESERVE } });
		assert.match(result.output, /\[This machine ran out of memory, so the kernel killed (a process|\d processes) of this call: run fewer things in parallel\.\]/);
	});

	test("runs in a scope of its own when systemd cannot start one in the slice", { timeout: 20_000 }, async () => {
		const result = await run("cat /proc/self/cgroup", { group: { slice: "app--bad.slice" } });
		assert.match(result.output, /\/app\.slice\/pi-bash-\d+-[0-9a-f]+\.scope$/m);
		assert.equal(result.exitCode, 0);
	});

	test("without a group, runs in app.slice as before", { timeout: 20_000 }, async () => {
		const result = await run("cat /proc/self/cgroup", { group: undefined });
		assert.match(result.output, /\/app\.slice\/pi-bash-\d+-[0-9a-f]+\.scope$/m);
	});
});
