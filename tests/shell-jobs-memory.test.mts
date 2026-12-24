/**
 * Shell jobs in the agents' memory group (lib/work-memory.ts): the completion
 * says when the kernel killed a process of the job for memory, and the start
 * says when memory is short. Real scopes and real kills, in a slice of this
 * file's own with 280 MB, of which 144 stay free.
 */
import { after, afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scopeSlice } from "../lib/process-tree.ts";
import { type Job, isJobScope } from "../lib/shell-jobs-process.ts";
import { jobsFromHandover, toHandoverJob } from "../lib/shell-jobs-adopt.ts";
import { treeShellOperations } from "../lib/process-tree.ts";
import { parseHandover } from "../lib/shell-jobs-handover.ts";
import { WORK_SLICE, WorkScope } from "../lib/work-memory.ts";
import { cappedSlice } from "./support/capped-slice.ts";
import { __testing, cleanup, createFakePi, fire, loadFreshShellJobs, shellJobs, sleep } from "./support/shell-jobs-harness.mts";

const capped = cappedSlice();
const skip = capped ? false : "no systemd user scope with a memory controller here";
const file = `/dev/shm/pi-jobs-memory-${process.pid}`;
afterEach(cleanup);
after(() => {
	__testing.setWorkGroup(undefined);
	rmSync(file, { force: true });
	capped?.remove();
});

/** A little later: Pi sets the limit when the first job runs. */
const HOG = "sleep 0.3; dd if=/dev/zero of=/dev/null bs=200M count=1 status=none";
const HIT = "The agent jobs on this machine together hit their memory limit, so the kernel killed a process of this job: run fewer things in parallel.";

async function started() {
	if (capped) __testing.setWorkGroup(capped.group);
	const app = createFakePi();
	shellJobs(app.pi as any);
	await fire(app.handlers, "session_start", app.ctx);
	return app;
}

async function start(app: Awaited<ReturnType<typeof started>>, command: string, title: string) {
	const result = await app.tools.get("shell_job_start").execute(`t-${Math.random()}`, { command, title }, undefined, undefined, app.ctx);
	assert.notStrictEqual(result.isError, true, result.content[0].text);
	return result as { content: { text: string }[]; details: { id: string; pid: number } };
}

/** The completion message of a job, once it is sent. */
async function completion(app: Awaited<ReturnType<typeof started>>, id: string): Promise<string> {
	for (let waited = 0; waited < 8000; waited += 50) {
		const found = app.messages.map((message: any) => String(message.message?.content ?? message.content)).find((text: string) => text.includes(`Job ${id} finished`));
		if (found) return found;
		await sleep(50);
	}
	throw new Error(`no completion of ${id}`);
}

describe("a shell job in the memory group", { skip }, () => {
	test("runs in the group's slice", { timeout: 20_000 }, async () => {
		const app = await started();
		const job = await start(app, "sleep 5", "Sleep");
		assert.match(readFileSync(`/proc/${job.details.pid}/cgroup`, "utf8"), new RegExp(`/${capped!.group.slice.replaceAll(".", "\\.")}/pi-job-`));
	});

	test("says in its completion that the group hit its limit, and its other commands go on", { timeout: 20_000 }, async () => {
		const app = await started();
		const job = await start(app, `${HOG}; echo "the job saw $?"`, "Hog");
		const text = await completion(app, job.details.id);
		assert.ok(text.includes(`warning: ${HIT}`), text);
		assert.match(text, /^the job saw 137$/m);
	});

	test("tells the model once, at that time, when the job runs on after a kill, and again in the completion", { timeout: 20_000 }, async () => {
		const app = await started();
		const job = await start(app, `${HOG}; ${HOG}; sleep 4`, "Hog, then wait");
		const told = () => app.messages.map((sent: any) => sent.message).filter((message: any) => message.customType === "shell-job-killed");
		for (let waited = 0; waited < 5000 && told().length === 0; waited += 50) await sleep(50);
		assert.equal([...__testing.getRuntimes()][0]?.jobs.get(job.details.id)?.state, "running");
		assert.equal(told()[0]?.content, [
			`Job ${job.details.id} still runs, but it lost a process.`, "title: Hog, then wait", `log: ${(job.details as any).logPath}`,
			`warning: ${HIT.replace("a process", "2 processes")}`,
			"If the job only waits for that process, kill it with shell_job. If not, its completion still arrives.",
		].join("\n"));
		assert.ok((await completion(app, job.details.id)).includes("warning: The agent jobs on this machine together hit their memory limit"));
		assert.equal(told().length, 1);
	});

	test("tells the model of a kill during a reload once, after it, and the limit still follows", { timeout: 20_000 }, async () => {
		const app = await started();
		const job = await start(app, `echo go; ${HOG}; sleep 6`, "Hog, then wait");
		await fire(app.handlers, "session_shutdown", app.ctx, { reason: "reload" });
		// With no session attached, the message waits.
		const waits = () => [...__testing.getRuntimes()][0]?.killed?.size === 1;
		for (let waited = 0; waited < 5000 && !waits(); waited += 50) await sleep(50);
		assert.ok(waits());
		const next = createFakePi();
		next.ctx.sessionManager = app.ctx.sessionManager;
		(await loadFreshShellJobs()).default(next.pi as any);
		await fire(next.handlers, "session_start", next.ctx, { reason: "reload" });
		const max = join(capped!.dir, "memory.max");
		writeFileSync(max, "max");
		for (let waited = 0; waited < 3000 && readFileSync(max, "utf8") === "max\n"; waited += 50) await sleep(50);
		assert.notEqual(readFileSync(max, "utf8"), "max\n");
		await completion(next, job.details.id);
		assert.deepEqual([...app.messages, ...next.messages].map((sent: any) => sent.message.customType), ["shell-job-killed", "shell-job-complete"]);
	});

	test("sends no message of its own for a job that the kill ends", { timeout: 20_000 }, async () => {
		const app = await started();
		const job = await start(app, HOG, "Hog");
		await completion(app, job.details.id);
		// Longer than a job must run on to get one.
		await completion(app, (await start(app, "sleep 2.5", "Later")).details.id);
		assert.equal(app.messages.length, 2);
	});

	test("does not say which limit was hit for a kill before this Pi took the job over", { timeout: 20_000 }, async () => {
		const operations = treeShellOperations(() => ({ shell: "/bin/bash", args: ["-c"] }), { graceMs: 300, group: capped!.group });
		let output = "";
		const running = operations.exec(`tail -1 /proc/self/cgroup; ${HOG}; echo hit; sleep 1`, process.cwd(), { onData: (chunk) => { output += chunk; } });
		for (let waited = 0; waited < 5000 && !output.includes("hit"); waited += 25) await sleep(25);
		const scope = new WorkScope(join("/sys/fs/cgroup", output.split("\n")[0]!.slice(3)), capped!.group);
		assert.equal(scope.killNote("job"), "Memory ran out, so the kernel killed a process of this job: run fewer things in parallel.");
		await running;
	});

	test("does not say so for a job that ends well", { timeout: 20_000 }, async () => {
		const app = await started();
		const job = await start(app, "echo fine", "Fine");
		assert.doesNotMatch(await completion(app, job.details.id), /memory/);
	});

	test("says at its start that memory is short", { timeout: 20_000 }, async () => {
		const app = await started();
		const fill = await start(app, `head -c 200M /dev/zero > ${file}`, "Fill");
		await completion(app, fill.details.id);
		const job = await start(app, `rm ${file}`, "Free");
		assert.match(job.content[0]!.text, /\n\[Memory is short on this machine: agent jobs can take about 0\.0 GB more\. Run fewer things in parallel\.\]$/);
		assert.match(await completion(app, job.details.id), /exit 0/);
	});
});

test("a hand-over keeps what the kernel killed, and names a scope in the group's slice or straight in app.slice", { skip: scopeSlice() === null ? "no systemd user scope here" : false }, () => {
	const slice = scopeSlice() ?? "";
	// A job of a pi-extras before the group is in app.slice; an update hands it to this version.
	assert.equal(isJobScope(join(slice, "pi-job-1-abc.scope")), true);
	assert.equal(isJobScope(join(slice, WORK_SLICE, "pi-job-1-abc.scope")), true);
	assert.equal(isJobScope(join(slice, "other.slice", "pi-job-1-abc.scope")), false);
	assert.equal(isJobScope(join(slice, WORK_SLICE, "run-1.scope")), false);
	const job: Job = {
		id: "hog", pid: 4242, pidStart: null, command: "x", title: null, toolCallId: null, cwd: "/tmp", logPath: "/tmp/pi-shell-jobs-x/hog.log",
		exitPath: "/tmp/pi-shell-jobs-x/hog.exit", startedAt: 1, epoch: 0, state: "done", code: 1, signal: null, endedAt: 2,
		claimed: false, attempts: 1, delivered: false, deliveryFailed: false, cleanupError: null, runtimeId: "r1", memoryNote: HIT,
	};
	const record = parseHandover(JSON.stringify({ version: 1, writtenAt: 1, sessionFile: "/s.jsonl", sessionId: null, runtimeId: "r1", logDir: "/tmp/pi-shell-jobs-x", counter: 1, abandoned: 0, jobs: [toHandoverJob(job)] }));
	assert.notEqual(typeof record, "string", String(record));
	assert.equal(typeof record === "string" ? undefined : jobsFromHandover(record, "r2", 1)[0]?.memoryNote, HIT);
	// Of a running job too: the next Pi must not tell the model again.
	assert.equal(toHandoverJob({ ...job, state: "running" }).memoryNote, HIT);
});
