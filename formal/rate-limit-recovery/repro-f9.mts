/**
 * Live repro of finding F9 (review round 5, README.md): the server answers
 * while the failed run is still in its tail (here another extension's slow
 * agent_end handler). With the F7 fix, the wait closed its line and waited for
 * Pi to be idle (idle-wait.ts:200). The user stops the run (Esc, or an abort
 * from RPC or an extension): Pi aborts it, but nothing ended the wait, so it
 * resumed after the run ended.
 *
 *   node formal/rate-limit-recovery/repro-f9.mts            (a run starts after the abort)
 *   node formal/rate-limit-recovery/repro-f9.mts --no-esc   (control: no abort, the one owed resume)
 *
 * Real: Pi's AgentSession.prompt() and abort(), and the whole
 * rate-limit-recovery extension. Not real: the model (a faux provider), the
 * server check, the timers and the slow agent_end handler. It exits 1 when a
 * run starts after the abort.
 *
 * The results in parentheses are for the code at 3080f8e, before the F9 fix.
 * With the fix, no run comes after the abort, and the script exits 0.
 * tests/rate-limit-resume-sdk.test.mts runs it as a regression test.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { LOCAL_FAILURE, ai, cli, world } from "./repro-support.mts";

export async function reproF9({ esc = true }: { esc?: boolean } = {}) {
	const w = await world();
	try {
		const s = () => w.host.session;
		w.faux.setResponses([LOCAL_FAILURE(), ai.fauxAssistantMessage("I continue the old task.")]);
		// The server answers at once, while the failed run is still in its slow tail.
		w.release();
		w.tail.ms = 800;
		const run = s().prompt("Work on the task.");
		for (let i = 0; i < 100 && !w.tail.inside; i++) await sleep(10);
		const inTail = w.tail.inside;
		await sleep(100);
		// The user stops the run.
		if (esc) void s().abort();
		await Promise.race([run, sleep(5000)]);
		w.tail.ms = 0;
		await sleep(1500);
		await w.idle();
		const calls = w.faux.state.callCount;
		return { esc, inTail, modelCalls: calls, runsAfterEsc: esc ? calls - 1 : 0, entries: w.localWaits(), resumeMessages: w.resumeMessages(), extensionErrors: w.errors.length };
	} finally { await w.close(); }
}

if (import.meta.main) await cli(reproF9({ esc: !process.argv.includes("--no-esc") }), (r) => r.runsAfterEsc > 0);
