/**
 * Live repro of finding F10 (review round 6, H1, README.md): an abort in the
 * failed run's tail, after the server answered, still gave a run after it
 * when an extension that loads before rate-limit-recovery has a slow
 * agent_settled handler. Pi makes isIdle() true (agent-session.js:685) before
 * it awaits the agent_settled handlers in load order (:689), so the wait's
 * idle poll sent the resume before our handler ended the wait (the F9 fix).
 *
 *   node formal/rate-limit-recovery/repro-f10.mts             (slow handler, Esc in the tail: a run starts after the Esc)
 *   node formal/rate-limit-recovery/repro-f10.mts --control   (no slow handler: the F9 order)
 *   node formal/rate-limit-recovery/repro-f10.mts --no-esc    (slow handler, no Esc: the one owed resume)
 *
 * Real: Pi's AgentSession.prompt() and abort(), and the whole
 * rate-limit-recovery extension. Not real: the model (a faux provider), the
 * server check, the timers and the two slow handlers of other extensions. It
 * exits 1 when a run starts after the abort.
 *
 * Based on the round-6 reviewer's h1-settled-gap.mts. The results in
 * parentheses are for the code at 7668cc4, before the F10 fix. With the fix,
 * no run comes after the abort, and the script exits 0.
 * tests/rate-limit-resume-sdk.test.mts runs it as a regression test.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { LOCAL_FAILURE, ai, cli, world } from "./repro-support.mts";

export async function reproF10({ esc = true, slowMs = 400 }: { esc?: boolean; slowMs?: number } = {}) {
	const w = await world();
	try {
		const s = () => w.host.session;
		w.faux.setResponses([LOCAL_FAILURE(), ai.fauxAssistantMessage("I continue the old task.")]);
		// The server answers at once, while the failed run is still in its slow tail.
		w.release();
		w.tail.ms = 800;
		w.settled.ms = slowMs;
		const run = s().prompt("Work on the task.");
		for (let i = 0; i < 100 && !w.tail.inside; i++) await sleep(10);
		const inTail = w.tail.inside;
		await sleep(100);
		// The user stops the run.
		if (esc) void s().abort();
		await Promise.race([run, sleep(5000)]);
		w.tail.ms = 0;
		await sleep(1500);
		w.settled.ms = 0;
		await w.idle();
		await sleep(500);
		await w.idle();
		const calls = w.faux.state.callCount;
		return { esc, slowMs, inTail, modelCalls: calls, runsAfterEsc: esc ? calls - 1 : 0, entries: w.localWaits(), resumeMessages: w.resumeMessages(), branch: w.branchShape(), extensionErrors: w.errors.length };
	} finally { await w.close(); }
}

if (import.meta.main) await cli(reproF10({ esc: !process.argv.includes("--no-esc"), slowMs: process.argv.includes("--control") ? 0 : 400 }), (r) => r.runsAfterEsc > 0);
