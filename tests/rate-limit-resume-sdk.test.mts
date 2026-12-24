/**
 * Regression tests for the rate-limit recovery findings F1 to F10
 * (formal/rate-limit-recovery/README.md). Each test runs a live repro script in
 * Pi's real AgentSessionRuntime with the real extension; only the model (a faux
 * provider), the server check and the timers are fakes. Each finding was a
 * "continue the task" run or message that nothing owed. The controls check that
 * the resume a failure is owed still comes.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import { LOCAL_FAILURE, ai, world } from "../formal/rate-limit-recovery/repro-support.mts";
import { reproF1 } from "../formal/rate-limit-recovery/repro-f1.mts";
import { reproF2 } from "../formal/rate-limit-recovery/repro-f2.mts";
import { reproF3 } from "../formal/rate-limit-recovery/repro-f3.mts";
import { reproF4 } from "../formal/rate-limit-recovery/repro-f4.mts";
import { reproF5 } from "../formal/rate-limit-recovery/repro-f5.mts";
import { reproF6 } from "../formal/rate-limit-recovery/repro-f6.mts";
import { reproF7 } from "../formal/rate-limit-recovery/repro-f7.mts";
import { reproF8 } from "../formal/rate-limit-recovery/repro-f8.mts";
import { reproF9 } from "../formal/rate-limit-recovery/repro-f9.mts";
import { reproF10 } from "../formal/rate-limit-recovery/repro-f10.mts";

test("F1: a /clone during the idle wait closes the copied entry, and a /reload in the clone starts nothing", async () => {
	const r = await reproF1({ clone: true });
	assert.deepEqual(r.localWaitEntriesBeforeReload, ["open", "closed"]);
	assert.equal(r.runsStartedOnTheirOwn, 0);
	assert.equal(r.resumeMessages, 0);
	assert.equal(r.extensionErrors, 0);
});

test("F1 control: the same steps in the first session start nothing", async () => {
	const r = await reproF1({ clone: false });
	assert.equal(r.runsStartedOnTheirOwn, 0);
	assert.equal(r.extensionErrors, 0);
});

for (const report of [false, true]) {
	test(`F2: a ${report ? "shell job report" : "user message"} that steers into the failing run ends the idle wait, and no second resume comes`, async () => {
		const r = await reproF2({ steer: true, report });
		assert.equal(r.modelCallsBeforeRelease, 2, "the steered message continues the run");
		assert.deepEqual(r.localWaitEntriesBeforeRelease, ["open", "closed"]);
		assert.equal(r.modelCallsAfterRelease, 2);
		assert.equal(r.resumeMessages, 0);
		assert.equal(r.runsAfterTheTaskWentOn, 0);
		assert.equal(r.extensionErrors, 0);
	});
}

test("F2 control: with no steer, the idle wait still sends its one resume", async () => {
	const r = await reproF2({ steer: false });
	assert.equal(r.resumeMessages, 1);
	assert.equal(r.modelCallsAfterRelease, 2);
	assert.equal(r.lastReply, "Done with the task and the tests.");
});

test("F3: a return after the restore limit closes the open entry, and a later /reload starts nothing", async () => {
	const r = await reproF3({ late: true });
	assert.equal(r.localWaitEntriesAfterResume.at(-1), "closed");
	assert.equal(r.runsStartedOnTheirOwn, 0);
	assert.equal(r.resumeMessages, 0);
	assert.equal(r.extensionErrors, 0);
});

test("F3 control: a return at once still restores the wait", async () => {
	const r = await reproF3({ late: false });
	assert.equal(r.localWaitEntriesAfterResume.at(-1), "open");
	assert.equal(r.runsStartedOnTheirOwn, 0);
});

test("F4: /tree while idle ends the idle wait, and no run starts on the new branch", async () => {
	const r = await reproF4({ nav: true });
	assert.equal(r.runsStartedOnTheirOwn, 0);
	assert.ok(!r.branchAfterRelease.includes("custom_message:rate-limit-recovery-local-resume"));
	assert.equal(r.extensionErrors, 0);
});

test("F4 control: with no /tree, the idle wait still resumes the run it owes", async () => {
	const r = await reproF4({ nav: false });
	assert.equal(r.runsStartedOnTheirOwn, 1);
	assert.equal(r.lastReply, "I continue the old task.");
});

for (const fix of [false, true]) {
	test(`F5: /tree away and back closes the stale entry on arrival, and a /reload starts nothing${fix ? " (cancel by hand after the move)" : ""}`, async () => {
		const r = await reproF5({ fix });
		assert.equal(r.entriesBackOnX.at(-1), "closed");
		assert.equal(r.runsStartedOnTheirOwnAfterReload, 0);
		assert.equal(r.extensionErrors, 0);
	});
}

for (const backToClosed of [false, true]) {
	test(`F6: a cancel before the move, /tree away and back${backToClosed ? " to the closed entry" : " to the old leaf"}, then /reload starts nothing`, async () => {
		const r = await reproF6({ backToClosed });
		assert.equal(r.entriesBackOnX.at(-1), "closed");
		assert.equal(r.runsStartedOnTheirOwnAfterReload, 0);
		assert.equal(r.extensionErrors, 0);
	});
}

test("F7: the server answers during a /tree summary: no run starts, and no reply lands on the new branch", async () => {
	const r = await reproF7({ nav: true });
	assert.equal(r.runsNothingOwes, 0);
	assert.equal(r.resumedReplyOnBranch, false);
	assert.equal(r.resumeMessages, 0);
	assert.ok(r.branchAtEnd.includes("branch_summary"));
	assert.equal(r.extensionErrors, 0);
});

test("F7 control: with no /tree, the owed resume still runs", async () => {
	const r = await reproF7({ nav: false });
	assert.equal(r.runsNothingOwes, 0);
	assert.equal(r.resumeMessages, 1);
	assert.equal(r.resumedReplyOnBranch, true);
});

test("F8: a model switch during a /tree summary: no run starts, and no reply lands on the new branch", async () => {
	const r = await reproF8({ nav: true });
	assert.equal(r.runsNothingOwes, 0);
	assert.equal(r.resumedReplyOnBranch, false);
	assert.ok(r.branchAtEnd.includes("branch_summary"));
	assert.equal(r.extensionErrors, 0);
});

test("F8 control: a model switch while idle still resumes at once with the new model", async () => {
	const r = await reproF8({ nav: false });
	assert.equal(r.runsNothingOwes, 0);
	assert.equal(r.resumeMessages, 1);
	assert.equal(r.resumedReplyOnBranch, true);
});

test("F9: an abort after the server answered, in the failed run's tail, ends the wait: no run starts after it", async () => {
	const r = await reproF9({ esc: true });
	assert.equal(r.inTail, true);
	assert.equal(r.runsAfterEsc, 0);
	assert.equal(r.resumeMessages, 0);
	assert.equal(r.entries.at(-1), "closed");
	assert.equal(r.extensionErrors, 0);
});

test("F10: an abort in the tail ends the wait also when an earlier extension's agent_settled handler is slow", async () => {
	const r = await reproF10({ esc: true });
	assert.equal(r.inTail, true);
	assert.equal(r.runsAfterEsc, 0);
	assert.equal(r.resumeMessages, 0);
	assert.equal(r.entries.at(-1), "closed");
	assert.equal(r.extensionErrors, 0);
});

test("F10 control: with a slow agent_settled handler and no abort, the one owed resume still comes", async () => {
	const r = await reproF10({ esc: false });
	assert.equal(r.resumeMessages, 1);
	assert.equal(r.modelCalls, 2);
});

test("F9 control: with no abort, the one owed resume runs after the tail", async () => {
	const r = await reproF9({ esc: false });
	assert.equal(r.resumeMessages, 1);
	assert.equal(r.modelCalls, 2);
});

test("a restore that the config refuses closes the open entry, so a later /reload starts nothing", async () => {
	const w = await world();
	try {
		w.faux.setResponses([LOCAL_FAILURE(), ai.fauxAssistantMessage("I continue the old task.")]);
		await w.host.session.prompt("Work on the task.");
		await w.idle();
		assert.deepEqual(w.localWaits(), ["open"]);
		// The user turns local retries off, and reloads.
		writeFileSync(w.configFile, JSON.stringify({ rateLimitRecovery: { autoWait: true, localRetry: false } }));
		await w.host.session.reload();
		await w.idle();
		assert.equal(w.localWaits().at(-1), "closed");
		// Later local retries are on again. The server answers, and the user reloads.
		writeFileSync(w.configFile, JSON.stringify({ rateLimitRecovery: { autoWait: true, localRetry: true } }));
		w.release();
		const calls = w.faux.state.callCount;
		await w.host.session.reload();
		await w.idle();
		assert.equal(w.faux.state.callCount - calls, 0);
		assert.equal(w.resumeMessages(), 0);
		assert.equal(w.errors.length, 0);
	} finally { await w.close(); }
});
