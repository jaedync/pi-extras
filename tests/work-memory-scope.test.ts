/**
 * Bash calls in the agents' memory group, with real systemd scopes and real
 * kills by the kernel, in a slice of this file's own with 280 MB. The group
 * keeps 144 MB free, so its calls can take 136 MB, and 17.5 MB more over files.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, describe, test } from "node:test";
import { newScope, treeShellOperations } from "../lib/process-tree.ts";
import type { WorkGroup } from "../lib/work-memory.ts";
import { CAP, cappedSlice, RESERVE } from "./support/capped-slice.ts";

const capped = cappedSlice();
const files: string[] = [];
afterEach(() => { for (const file of files.splice(0)) rmSync(file, { force: true }); });
/** The calls of a failed test too: one that starts after the clean-up would make the slice again. */
const calls: Promise<unknown>[] = [];
after(async () => {
	await Promise.all(calls);
	capped?.remove();
});

const MB = 2 ** 20;
/** Takes 200 MB, more than the group has, in one process; a little later, since Pi sets the limit when the first call runs. */
const TAKE = "dd if=/dev/zero of=/dev/null bs=200M count=1 status=none";
const HOG = `sleep 0.3; ${TAKE}`;
/** Takes 100 MB and ends well. */
const FITS = "dd if=/dev/zero of=/dev/null bs=100M count=1 status=none";
/** Files in tmpfs outlive their writer, so the kernel can go on to the shell after it. */
const HIT = /\[The agent jobs on this machine together hit their memory limit, so the kernel killed (a process|\d processes) of this call: run fewer things in parallel\.\]\n/;
const MAY = /\[The agent jobs on this machine together hit their memory limit, and the kernel may have killed a process of this call: run fewer things in parallel\.\]\n/;

/** The slice above gives 280 MB and nothing else is in it. Its own kernel memory takes some, and other calls start and end between the reads. */
function assertLimit(text: string | undefined): void {
	const over = (Number.parseInt(text ?? "", 10) - (CAP - RESERVE)) / 2 ** 20;
	assert.ok(over > -20 && over < 5, `memory.max is ${text}`);
}

interface Ran { output: string; exitCode: number | null; error?: string }

interface Options { group?: WorkGroup | undefined; timeout?: number; onText?: (text: string) => void }

function run(command: string, options: Options = {}): Promise<Ran> {
	const call = ran(command, options);
	calls.push(call);
	return call;
}

async function ran(command: string, options: Options): Promise<Ran> {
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
	const limit = () => Number(read("memory.max"));
	const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
	const until = async (done: () => boolean, what: string) => {
		for (let waited = 0; waited < 5000; waited += 25) { if (done()) return; await sleep(25); }
		assert.fail(`not in 5 s: ${what}`);
	};
	/** A call that runs now: Pi has set the limit, and systemd clears it no more. */
	const begin = async (command: string, options: { group?: WorkGroup } = {}) => {
		let text = "";
		const running = run(`while [ "$(cat ${dir}/memory.max)" = max ]; do sleep 0.01; done; echo go; ${command}`, { ...options, onText: (chunk) => { text += chunk; } });
		await until(() => text.startsWith("go"), "the call runs");
		return { running, said: (word: string) => until(() => text.includes(word), `the call says ${word}`) };
	};
	const shm = (name: string) => { const file = `/dev/shm/pi-work-memory-${process.pid}-${name}`; files.push(file); return file; };

	test("runs in the group's slice, under its limit, and may use free swap as before", { timeout: 20_000 }, async () => {
		const result = await run(`sleep 0.3; cat /proc/self/cgroup ${dir}/memory.max ${dir}/memory.swap.max`);
		const [cgroup = "", max, swap] = result.output.split("\n");
		assert.match(cgroup, new RegExp(`/${group.slice.replaceAll(".", "\\.")}/pi-bash-\\d+-[0-9a-f]+\\.scope$`));
		assertLimit(max);
		assert.equal(swap, "max", "a build that needs swap on a small machine still ends");
	});

	test("keeps the limit when calls start together, and after them", { timeout: 20_000 }, async () => {
		const results = await Promise.all(Array.from({ length: 6 }, () => run(`sleep 0.3; cat ${dir}/memory.max`)));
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
		const result = await run(`sleep 0.3; exec ${TAKE}`);
		assert.equal(result.exitCode, 137);
		assert.match(result.output, HIT);
	});

	test("says that it may be so when Pi was too busy to see the kill before systemd removed the scope, whatever the exit code", { timeout: 20_000 }, async () => {
		const busy = (command: string) => run(`echo go; ${command}`, { onText: (text) => {
			if (text.startsWith("go")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
		} });
		const whole = await busy(`sleep 0.3; exec ${TAKE}`);
		assert.equal(whole.exitCode, 137);
		assert.match(whole.output, MAY);
		const hidden = await busy(`${HOG}; echo "child $?"`);
		assert.match(hidden.output, /^child 137$/m);
		assert.equal(hidden.exitCode, 0);
		assert.match(hidden.output, MAY);
	});

	test("does not say for sure that a call hit the limit which another call hit", { timeout: 20_000 }, async () => {
		const own = run("sleep 1.2; kill -9 $$");
		const other = await run(HOG);
		assert.match(other.output, HIT);
		const result = await own;
		assert.equal(result.exitCode, 137);
		assert.doesNotMatch(result.output, HIT);
	});

	test("gives a running call the memory that others free", { timeout: 20_000 }, async () => {
		const free = capped?.hold(100);
		try {
			const { running } = await begin(`sleep 3; ${FITS}; echo "exit $?"`);
			assert.ok(limit() < 80 * MB, "the limit is low while others hold 100 MB");
			free?.();
			assert.match((await running).output, /^exit 0$/m);
		} finally { free?.(); }
	});

	test("takes the limit down while a call runs, when others need the memory", { timeout: 20_000 }, async () => {
		const { running } = await begin("sleep 3.5");
		assert.ok(limit() > 110 * MB);
		const free = capped?.hold(100);
		try { await until(() => limit() < 80 * MB, "the limit is lower"); } finally { free?.(); }
		await running;
	});

	test("sets the limit again when systemd clears it under a running call, as a daemon-reload does", { timeout: 20_000 }, async () => {
		const { running } = await begin("sleep 3");
		writeFileSync(join(dir, "memory.max"), "max");
		await until(() => limit() < CAP, "the limit is back");
		await running;
	});

	test("a scope that starts late does not take the limit down under a running call", { timeout: 20_000 }, async () => {
		const free = capped?.hold(100);
		try {
			const { running } = await begin("sleep 1.5");
			const late = newScope("pi-bash", ["true"], group);
			free?.();
			await run("true");
			const before = limit();
			assert.ok(before > 110 * MB, `${before}`);
			const [file = "", ...args] = late?.argv ?? [];
			await once(spawn(file, args, { stdio: ["ignore", "ignore", "inherit", "pipe"] }), "exit");
			assert.ok(limit() > 110 * MB, `${limit()}`);
			await running;
		} finally { free?.(); }
	});

	test("after a reload, the newest setting holds for the calls that still run too", { timeout: 20_000 }, async () => {
		const { running } = await begin("sleep 6");
		assert.ok(limit() < CAP - RESERVE + 10 * MB);
		// As Pi does at a /reload: the module again, and a call with the new setting that ends at once.
		const copy = "../lib/work-memory.ts?reloaded";
		const again = await import(copy) as typeof import("../lib/work-memory.ts");
		new again.WorkScope(join(dir, "none.scope"), { ...group, reserve: 10 * MB }).close();
		await until(() => limit() > 230 * MB, "the new reserve holds");
		let lowest = Infinity;
		for (let waited = 0; waited < 3000; waited += 25) { lowest = Math.min(lowest, limit()); await sleep(25); }
		assert.ok(lowest > 230 * MB, `${lowest / MB} MB`);
		await running;
	});

	test("leaves the slice alone once the last call of this Pi has ended", { timeout: 20_000 }, async () => {
		// Work of another Pi: with none at all, systemd clears the limit.
		const other = spawn("systemd-run", ["--user", "--scope", "--collect", "--quiet", `--slice=${group.slice}`, "--", "sh", "-c", `sleep 4; cat ${dir}/memory.max`], { stdio: ["ignore", "pipe", "ignore"] });
		const later = once(other.stdout, "data");
		await run("sleep 0.3");
		writeFileSync(join(dir, "memory.max"), String(99 * MB));
		assert.equal(Number((await later).toString()), 99 * MB);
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

	test("runs small commands of others while the files of a running call fill the limit, and that call goes on", { timeout: 20_000 }, async () => {
		const file = shm("live");
		const { running, said } = await begin(`n=$(( $(cat ${dir}/memory.max) - $(cat ${dir}/memory.current) - ${6 * MB} )); head -c $n /dev/zero > ${file}; echo written; sleep 3; echo slept`);
		await said("written");
		assert.ok(statSync(file).size > 110 * MB);
		for (let i = 0; i < 4; i++) {
			const small = await run("dd if=/dev/zero of=/dev/null bs=8M count=1 status=none && cat /proc/self/cgroup");
			assert.equal(small.exitCode, 0, small.output);
			assert.ok(small.output.includes(`/${group.slice}/pi-bash-`), small.output);
			assert.doesNotMatch(small.output, HIT);
		}
		assert.match((await running).output, /^go\nwritten\nslept\n/);
	});

	test("does not creep up through the reserve when each call leaves files, and an rm always runs", { timeout: 30_000 }, async () => {
		const file = shm("creep");
		let highest = 0;
		for (let i = 0; i < 16; i++) {
			files.push(`${file}-${i}`);
			const { output } = await run(`sleep 0.1; cat ${dir}/memory.max; head -c 15M /dev/zero > ${file}-${i}`);
			highest = Math.max(highest, Number.parseInt(output, 10));
		}
		assert.ok(highest > CAP - RESERVE + 10 * MB, "the files took the room");
		assert.ok(highest < CAP - RESERVE + 60 * MB, `${highest / MB} MB`);
		const small = await run(`rm ${file}-*; cat /proc/self/cgroup`);
		assert.equal(small.exitCode, 0, small.output);
		assert.ok(small.output.includes(`/${group.slice}/pi-bash-`), small.output);
		assertLimit((await run(`sleep 0.3; cat ${dir}/memory.max`)).output);
	});

	test("runs the command when the limit cannot be set", { timeout: 20_000 }, async () => {
		const result = await run("echo ran", { group: { ...group, reserve: Number.NaN } });
		assert.match(result.output, /^ran\n/);
		assert.equal(result.exitCode, 0);
	});

	test("does not blame the agent jobs for a kill at the limit above them", { timeout: 20_000 }, async () => {
		// Others take memory between two steps, so the machine is full before the group is.
		const { running } = await begin(`sleep 1; ${TAKE}`, { group: { ...group, reserve: 10 * MB } });
		assert.ok(limit() > 230 * MB);
		const free = capped?.hold(100);
		const result = await running;
		free?.();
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
