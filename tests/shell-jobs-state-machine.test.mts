/**
 * Regression tests for PE-001 (Shell Jobs attachment, reload parking, adoption polling, residual reaping)
 * and PE-005 (Shell job execution, stop, and adoption lifecycle).
 */
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import {
	__testing,
	agentDir,
	band,
	cleanup,
	createFakePi,
	fire,
	jiti,
	loadFreshShellJobs,
	makeJob,
	shellJobs,
} from "./support/shell-jobs-harness.mts";

const processMod = (await jiti.import("../../lib/shell-jobs-process.ts")) as typeof import("../lib/shell-jobs-process.ts");
const manageMod = (await jiti.import("../../lib/shell-jobs-manage.ts")) as typeof import("../lib/shell-jobs-manage.ts");
const adoptMod = (await jiti.import("../../lib/shell-jobs-adopt.ts")) as typeof import("../lib/shell-jobs-adopt.ts");
const handoverMod = (await jiti.import("../../lib/shell-jobs-handover.ts")) as typeof import("../lib/shell-jobs-handover.ts");
const intentMod = (await jiti.import("../../lib/restart-intent.ts")) as typeof import("../lib/restart-intent.ts");

type App = ReturnType<typeof createFakePi>;
const apps: App[] = [];
const pids = new Set<number>();

function attachExtension(factory: typeof shellJobs, app: App): void {
	Reflect.apply(factory, undefined, [app.pi]);
}

afterEach(async () => {
	intentMod.clearRestart();
	for (const app of apps.splice(0).reverse()) {
		await fire(app.handlers, "session_shutdown", app.ctx, { reason: "quit" });
	}
	for (const pid of pids) {
		try {
			process.kill(-pid, "SIGKILL");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
		}
	}
	pids.clear();
	rmSync(handoverMod.handoverDir(agentDir), { recursive: true, force: true });
	cleanup();
});

function idleWidget(): import("../lib/shell-jobs-widget.ts").JobsWidget {
	return {
		attach() {},
		detach() {},
		update() {},
		progressOf: () => undefined,
		isQuiet: () => false,
	};
}

test("PE-001 C1: session restart without reload re-attaches tools without duplicate warnings", async () => {
	const app = createFakePi();
	apps.push(app);
	attachExtension(shellJobs, app);
	await fire(app.handlers, "session_start", app.ctx, { reason: "startup" });
	const firstList = await app.tools.get("shell_job").execute("list-1", { op: "list" }, undefined, undefined, app.ctx);
	assert.notEqual(firstList.isError, true);

	// End the session without reloading (e.g., /new or /resume on the same extension instance).
	await fire(app.handlers, "session_shutdown", app.ctx, { reason: "new" });
	const whileDetached = await app.tools.get("shell_job").execute("list-detached", { op: "list" }, undefined, undefined, app.ctx);
	assert.equal(whileDetached.isError, true);

	// Second session starts on the same extension instance.
	await fire(app.handlers, "session_start", app.ctx, { reason: "new" });
	const afterRestart = await app.tools.get("shell_job").execute("list-2", { op: "list" }, undefined, undefined, app.ctx);
	assert.notEqual(afterRestart.isError, true, afterRestart.content[0].text);
	const dupWarnings = app.notices.filter((n) => n.text.includes("already registered"));
	assert.equal(dupWarnings.length, 0, "re-attaching must not emit spurious duplicate-tool warnings");

	// A reload shutdown retires the old extension instance so it never re-attaches.
	await fire(app.handlers, "session_shutdown", app.ctx, { reason: "reload" });
	await fire(app.handlers, "session_start", app.ctx, { reason: "new" });
	const afterRetire = await app.tools.get("shell_job").execute("list-retired", { op: "list" }, undefined, undefined, app.ctx);
	assert.equal(afterRetire.isError, true);
});

test("PE-001 C2: parkForReload stops adoptTimer and reload re-arms adoption polling on the new module", async (t) => {
	const runtime = processMod.createRuntime(idleWidget());
	const adoptedJob = makeJob({
		id: "adopted-1",
		pid: 2 ** 22 + 101,
		state: "running",
		adopted: true,
		runtimeId: runtime.runtimeId,
	});
	runtime.jobs.set(adoptedJob.id, adoptedJob);

	let oldCalls = 0;
	t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
	adoptMod.watchAdopted(runtime, async () => { oldCalls += 1; }, () => {});
	assert.notEqual(runtime.adoptTimer, null, "watchAdopted should arm adoptTimer");

	const sessionToken = {};
	processMod.parkForReload(sessionToken, runtime, () => {});
	assert.equal(runtime.adoptTimer, null, "parkForReload must stop and clear adoptTimer");
	assert.equal(runtime.lifecycle, "parked");

	// Advancing timers while parked must never invoke the pre-reload adoption callback.
	t.mock.timers.tick(adoptMod.ADOPTED_POLL_MS * 3);
	assert.equal(oldCalls, 0);

	// Claiming transitions lifecycle back to active.
	const reclaimed = processMod.takeReload(sessionToken);
	assert.equal(reclaimed, runtime);
	assert.equal(runtime.lifecycle, "active");
	t.mock.timers.reset();
});

test("PE-001 C2b: reloading after restart adoption re-arms adoption polling with the fresh module", async () => {
	const app1 = createFakePi();
	const sessionFile = "/sessions/pe001-c2.jsonl";
	Object.assign(app1.ctx.sessionManager, {
		getSessionFile: () => sessionFile,
		getSessionId: () => "pe001-c2-session",
	});
	apps.push(app1);
	attachExtension((await loadFreshShellJobs()).default, app1);
	await fire(app1.handlers, "session_start", app1.ctx, { reason: "startup" });

	const started = await app1.tools.get("shell_job_start").execute("s1", { command: "sleep 30", title: "Adopted across reload" }, undefined, undefined, app1.ctx);
	assert.notEqual(started.isError, true, started.content[0].text);
	pids.add(started.details.pid);

	// Hand over via restart.
	intentMod.markRestart(sessionFile);
	await fire(app1.handlers, "session_shutdown", app1.ctx, { reason: "quit" });
	apps.splice(apps.indexOf(app1), 1);
	intentMod.clearRestart();

	// New Pi adopts the running job.
	const app2 = createFakePi();
	Object.assign(app2.ctx.sessionManager, {
		getSessionFile: () => sessionFile,
		getSessionId: () => "pe001-c2-session",
	});
	apps.push(app2);
	attachExtension((await loadFreshShellJobs()).default, app2);
	await fire(app2.handlers, "session_start", app2.ctx, { reason: "startup" });

	const runtime = [...__testing.getRuntimes()][0];
	assert.ok(runtime, "adopted runtime should be registered");
	const preReloadTimer = runtime.adoptTimer;
	assert.notEqual(preReloadTimer, null, "adopted runtime should have an active adoptTimer");

	// Reload parks the runtime: adoptTimer must be cleared during park.
	await fire(app2.handlers, "session_shutdown", app2.ctx, { reason: "reload" });
	assert.equal(runtime.adoptTimer, null, "parkForReload must stop pre-reload adoptTimer");

	// Fresh module claims the parked runtime: adoptTimer must be re-armed by the new module.
	const app3 = createFakePi();
	app3.ctx.sessionManager = app2.ctx.sessionManager;
	apps.push(app3);
	attachExtension((await loadFreshShellJobs()).default, app3);
	await fire(app3.handlers, "session_start", app3.ctx, { reason: "reload" });
	assert.notEqual(runtime.adoptTimer, null, "reload session_start must re-arm adoptTimer for adopted running jobs");
	assert.notEqual(runtime.adoptTimer, preReloadTimer, "re-armed adoptTimer must be a fresh timer");

	// Clean up running job.
	await fire(app3.handlers, "session_shutdown", app3.ctx, { reason: "quit" });
	apps.splice(apps.indexOf(app3), 1);
});

test("PE-001 C3: scheduleResidualReaper calls forgetScope and closes WorkScope when dropping residual pgid", (t) => {
	const runtime = processMod.createRuntime(idleWidget());
	const pgid = 2 ** 22 + 303;
	let closed = 0;
	const fakeWork = {
		close() {
			closed += 1;
		},
	};

	Reflect.apply(processMod.rememberScope, undefined, [pgid, "/sys/fs/cgroup/fake-scope", fakeWork]);
	assert.equal(processMod.scopeOf(pgid), "/sys/fs/cgroup/fake-scope");
	assert.equal(processMod.workOf(pgid), fakeWork);

	t.mock.timers.enable({ apis: ["setInterval", "Date"] });
	runtime.residualClaims.set(pgid, Date.now());
	runtime.released = true;
	processMod.scheduleResidualReaper(runtime, 100, 50);

	t.mock.timers.tick(150);
	assert.equal(runtime.residualClaims.has(pgid), false, "expired/dead residual claim must be deleted");
	assert.equal(processMod.scopeOf(pgid), undefined, "scope record must be forgotten when residual claim drops");
	assert.equal(processMod.workOf(pgid), undefined, "WorkScope record must be forgotten when residual claim drops");
	assert.equal(closed, 1, "WorkScope.close() must be invoked once");
	assert.equal(processMod.registry().runtimes.has(runtime), false, "released runtime should be removed once residualClaims empties");
	t.mock.timers.reset();
});

test("PE-005 C1: finalize resuming after stopEverything must not overwrite done record", async () => {
	const runtime = processMod.createRuntime(idleWidget());
	const deadPgid = 2 ** 22 + 501;
	const job = makeJob({
		id: "race-shutdown",
		pid: deadPgid,
		state: "running",
		adopted: true,
		unverified: true,
		runtimeId: runtime.runtimeId,
	});
	runtime.epoch = job.epoch;
	runtime.jobs.set(job.id, job);
	let finalResolvedCount = 0;
	let lastResolved: import("../lib/shell-jobs-process.ts").Job | undefined;
	const finalPromise = new Promise<import("../lib/shell-jobs-process.ts").Job>((resolve) => {
		runtime.finals.set(job.id, {
			promise: Promise.resolve(job),
			resolve: (value) => {
				finalResolvedCount += 1;
				lastResolved = value;
				resolve(value);
			},
		});
	});
	void finalPromise;

	// Start finalize: synchronously transitions job to "stopping" and suspends on stopGroup.
	const finalizePromise = __testing.finalize(runtime, job.id, 0, null);
	assert.equal(runtime.jobs.get(job.id)?.state, "stopping");

	// Concurrent shutdown settles the job first with SIGTERM.
	runtime.closing = true;
	await __testing.stopEverything(runtime);
	const shutdownRecord = runtime.jobs.get(job.id);
	assert.ok(shutdownRecord);
	assert.equal(shutdownRecord.state, "done");
	assert.equal(shutdownRecord.signal, "SIGTERM");
	assert.equal(shutdownRecord.code, null);
	assert.equal(finalResolvedCount, 1);

	// Now let finalize resume: it must see latest.state === "done" and leave shutdownRecord intact.
	await finalizePromise;
	const afterFinalize = runtime.jobs.get(job.id);
	assert.deepEqual(afterFinalize, shutdownRecord, "finalize must not overwrite an already-done job record");
	assert.equal(finalResolvedCount, 1, "finals must not be resolved twice");
	assert.equal(lastResolved?.signal, "SIGTERM");
});

test("PE-005 C2: stopJob timeout clears completion suppression while preserving killRequested aborted outcome", async (t) => {
	const runtime = processMod.createRuntime(idleWidget());
	const deadPgid = 2 ** 22 + 502;
	const job = makeJob({
		id: "slow-stop",
		pid: deadPgid,
		state: "running",
		claimed: false,
		runtimeId: runtime.runtimeId,
	});
	runtime.epoch = job.epoch;
	runtime.jobs.set(job.id, job);
	let resolveFinal: ((value: import("../lib/shell-jobs-process.ts").Job) => void) | undefined;
	const finalPromise = new Promise<import("../lib/shell-jobs-process.ts").Job>((resolve) => {
		resolveFinal = resolve;
	});
	runtime.finals.set(job.id, { promise: finalPromise, resolve: (value) => resolveFinal?.(value) });

	t.mock.timers.enable({ apis: ["setTimeout"] });
	const stopPromise = manageMod.stopJob(runtime, job);
	for (let i = 0; i < 10; i++) await Promise.resolve();
	t.mock.timers.tick(5_000);
	const result = await stopPromise;
	t.mock.timers.reset();

	assert.notEqual("isError" in result && result.isError, true);
	assert.match(result.content[0].text, /still stopping/);

	const afterTimeout = runtime.jobs.get(job.id);
	assert.ok(afterTimeout);
	assert.equal(afterTimeout.claimed, false, "timeout must clear claimed so completion message is still delivered");
	assert.equal(afterTimeout.killRequested, true, "timeout must preserve killRequested");

	await __testing.finalize(runtime, job.id, null, "SIGKILL", { touchGroup: false });
	const done = runtime.jobs.get(job.id);
	assert.ok(done);
	assert.equal(done.state, "done");
	assert.equal(runtime.outbox.has(job.id), true, "completion must be queued in outbox after stopJob timed out");
	assert.equal(band.jobOutcome(band.factsOf(done)), "aborted", "user-requested kill that times out must still render as aborted, not fail");
});

test("PE-005 C3: handover during stopping_claimed clears claimed suppression while preserving killRequested", async () => {
	const logDir = "/tmp/pi-shell-jobs-pe005";
	const job = makeJob({
		id: "stopping-kill",
		pid: 4242,
		pidStart: "12345",
		logPath: join(logDir, "stopping-kill.log"),
		exitPath: join(logDir, "stopping-kill.exit"),
		state: "stopping",
		claimed: true,
		killRequested: true,
	});
	const saved = adoptMod.toHandoverJob(job);
	assert.equal(saved.state, "running");
	assert.equal(saved.claimed, false, "unfinished stopping job must not suppress completion after restart");
	assert.equal(saved.killRequested, true, "killRequested must survive handover");

	const parsed = handoverMod.parseHandover(JSON.stringify({
		version: 1,
		writtenAt: 1000,
		sessionFile: "/sessions/pe005.jsonl",
		sessionId: "s1",
		runtimeId: "rt1",
		logDir,
		counter: 1,
		abandoned: 0,
		jobs: [saved],
	}));
	assert.equal(typeof parsed, "object", `parseHandover failed: ${String(parsed)}`);
	if (typeof parsed === "string") return;

	const [adopted] = adoptMod.jobsFromHandover(parsed, "rt2", 2);
	assert.ok(adopted);
	assert.equal(adopted.claimed, false);
	assert.equal(adopted.killRequested, true);

	// Finalizing the adopted job queues its completion AND shows aborted outcome.
	const runtime = processMod.createRuntime(idleWidget(), "rt2");
	runtime.epoch = 2;
	runtime.jobs.set(adopted.id, adopted);
	await __testing.finalize(runtime, adopted.id, null, "SIGKILL", { touchGroup: false });
	const done = runtime.jobs.get(adopted.id);
	assert.ok(done);
	assert.equal(runtime.outbox.has(adopted.id), true, "adopted job must deliver completion after restart");
	assert.equal(band.jobOutcome(band.factsOf(done)), "aborted");

	// Legacy handover written by an older version with state: "running" and claimed: true (no killRequested):
	const legacyParsed = handoverMod.parseHandover(JSON.stringify({
		version: 1,
		writtenAt: 1000,
		sessionFile: "/sessions/pe005.jsonl",
		sessionId: "s1",
		runtimeId: "rt1",
		logDir,
		counter: 1,
		abandoned: 0,
		jobs: [{ ...saved, claimed: true, killRequested: undefined }],
	}));
	assert.equal(typeof legacyParsed, "object");
	if (typeof legacyParsed === "string") return;
	const [legacyAdopted] = adoptMod.jobsFromHandover(legacyParsed, "rt2", 2);
	assert.ok(legacyAdopted);
	assert.equal(legacyAdopted.claimed, false, "legacy running+claimed job must clear claimed on adoption");
	assert.equal(legacyAdopted.killRequested, true, "legacy running+claimed job must retain killRequested");

	// Already-done killed job must KEEP claimed: true so it does not emit a duplicate completion after restart.
	const doneJob = makeJob({
		id: "already-killed",
		pid: 4243,
		pidStart: "12346",
		logPath: join(logDir, "already-killed.log"),
		exitPath: join(logDir, "already-killed.exit"),
		state: "done",
		code: null,
		signal: "SIGTERM",
		endedAt: 1500,
		claimed: true,
		killRequested: true,
	});
	const savedDone = adoptMod.toHandoverJob(doneJob);
	assert.equal(savedDone.state, "done");
	assert.equal(savedDone.claimed, true);
	assert.equal(savedDone.killRequested, true);
});
