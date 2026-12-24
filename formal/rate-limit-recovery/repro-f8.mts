/**
 * Live repro of finding F8 (review round 5, README.md): a model switch during
 * a /tree branch summary. setModel has no busy check
 * (agent-session.js:2008-2024), and idleWait.skip() resumed at once, so a run
 * started on the old branch while navigateTree awaited the summary. Pi then
 * moved the leaf under the run (agent-session.js:3381-3413). Same harm as F7.
 *
 *   node formal/rate-limit-recovery/repro-f8.mts            (the reply lands on the new branch)
 *   node formal/rate-limit-recovery/repro-f8.mts --no-nav   (control: a switch with no /tree, the owed resume runs on X)
 *
 * Real: Pi's AgentSession.navigateTree() with a summary and setModel(), and
 * the whole rate-limit-recovery extension. Not real: the model (a faux
 * provider), the server check and the timers. It exits 1 when a run starts
 * that nothing owes.
 *
 * The results in parentheses are for the code at 2f6ddd0, before the F8 fix.
 * With the fix, no run or message comes that nothing owes, and the script
 * exits 0. tests/rate-limit-resume-sdk.test.mts runs it as a regression test.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { LOCAL_FAILURE, ai, cli, world } from "./repro-support.mts";

export async function reproF8({ nav = true }: { nav?: boolean } = {}) {
	const w = await world();
	try {
		const s = () => w.host.session;
		const other = w.faux.getModel("qwen-other");
		let switched: Promise<unknown> | undefined;
		w.faux.setResponses([
			// An earlier turn that worked: since Pi 1.6, a branch with only a failed run has nothing to summarize.
			ai.fauxAssistantMessage("I finished the first part."),
			LOCAL_FAILURE(),
			// With nav: the branch summary request. The user switches the model during it.
			async () => { if (nav) switched = s().setModel(other); await sleep(300); return ai.fauxAssistantMessage(nav ? "Summary of the old branch." : "I continue the old task."); },
			// The resumed run's request outlasts the summary, so its reply comes after the move.
			async () => { await sleep(600); return ai.fauxAssistantMessage("I continue the old task."); },
		]);
		// 1. The request to the local server fails on branch X, and the idle wait starts.
		await s().prompt("Do the first part.");
		await w.idle();
		await s().prompt("Work on the task.");
		await w.idle();
		// 2. /tree with a summary to the first prompt (branch Y), or, in the control, a model switch while idle.
		if (nav) {
			await s().navigateTree(w.firstPromptId(), { summarize: true });
		} else await s().setModel(other);
		await switched;
		await sleep(1500);
		await w.idle();
		const shape = w.branchShape();
		return {
			nav, modelCalls: w.faux.state.callCount, branchAtEnd: shape,
			// With nav, the owed calls are the first turn, the failure and the summary; without, the first turn, the failure and the resume.
			runsNothingOwes: w.faux.state.callCount - 3,
			resumedReplyOnBranch: shape.some((x: string) => x.includes("I continue the old task")),
			resumeMessages: w.resumeMessages(), extensionErrors: w.errors.length,
		};
	} finally { await w.close(); }
}

if (import.meta.main) await cli(reproF8({ nav: !process.argv.includes("--no-nav") }), (r) => r.runsNothingOwes > 0);
