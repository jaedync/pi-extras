/**
 * Live repro of finding F7 (review round 4, README.md): /tree with a branch
 * summary during the idle wait for a local server. navigateTree awaits the
 * summary before it moves the leaf and emits session_tree
 * (agent-session.js:3331-3343, :3381-3412). The server answers during the
 * summary: the idle wait sends its resume, a run starts on the old branch, and
 * then the leaf moves. The "continue the task" reply lands on the new branch.
 *
 *   node formal/rate-limit-recovery/repro-f7.mts             (the reply lands on the new branch)
 *   node formal/rate-limit-recovery/repro-f7.mts --no-nav    (control: no /tree, the owed resume runs on branch X)
 *
 * Real: Pi's AgentSession.navigateTree() with a summary, and the whole
 * rate-limit-recovery extension. Not real: the model (a faux provider), the
 * server check and the timers. It exits 1 when a run starts that nothing owes.
 *
 * The results in parentheses are for the code at 44c6b54, before the F7 fix.
 * With the fix, no run or message comes that nothing owes, and the script
 * exits 0. tests/rate-limit-resume-sdk.test.mts runs it as a regression test.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { LOCAL_FAILURE, ai, cli, world } from "./repro-support.mts";

export async function reproF7({ nav = true }: { nav?: boolean } = {}) {
	const w = await world();
	try {
		const s = () => w.host.session;
		const log: string[] = [];
		w.faux.setResponses([
			// An earlier turn that worked: since Pi 1.6, a branch with only a failed run has nothing to summarize.
			ai.fauxAssistantMessage("I finished the first part."),
			LOCAL_FAILURE(),
			// With nav: the branch summary request. The server answers during it.
			async () => { log.push("request 3 starts"); if (nav) w.release(); await sleep(300); log.push("request 3 ends"); return ai.fauxAssistantMessage(nav ? "Summary of the old branch." : "I continue the old task."); },
			// The resumed run's request outlasts the summary, so its reply comes after the move.
			async () => { log.push("request 4 starts"); await sleep(600); log.push("request 4 ends"); return ai.fauxAssistantMessage("I continue the old task."); },
		]);
		// 1. The request to the local server fails on branch X, and the idle wait starts.
		await s().prompt("Do the first part.");
		await w.idle();
		await s().prompt("Work on the task.");
		await w.idle();
		const onX = w.localWaits();
		// 2. /tree with a summary to the first prompt (branch Y), or, in the control, the server answers.
		if (nav) {
			await s().navigateTree(w.firstPromptId(), { summarize: true });
		} else w.release();
		await sleep(1500);
		await w.idle();
		const shape = w.branchShape();
		return {
			nav, entriesOnX: onX, log, modelCalls: w.faux.state.callCount, branchAtEnd: shape,
			// With nav, the owed calls are the first turn, the failure and the summary; without, the first turn, the failure and the resume.
			runsNothingOwes: w.faux.state.callCount - 3,
			resumedReplyOnBranch: shape.some((x: string) => x.includes("I continue the old task")),
			resumeMessages: w.resumeMessages(), extensionErrors: w.errors.length,
		};
	} finally { await w.close(); }
}

if (import.meta.main) await cli(reproF7({ nav: !process.argv.includes("--no-nav") }), (r) => r.runsNothingOwes > 0);
