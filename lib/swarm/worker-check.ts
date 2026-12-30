/**
 * The check of a swarm writer: a command that the harness runs in the
 * worker's worktree, in the sandbox of its shell (subagents/child.ts
 * `childBash`). The subagent team runs it as any subagent's check
 * (subagents/checks.ts, `Team.work`). This file says what its end means for
 * the script. A worker goes through these steps:
 *
 * 1. It replies. Posts of its board that it has not read go to it first, and
 *    it replies again.
 * 2. The check runs. Posts that come now wait for its end.
 * 3. A failure goes back to the worker while it has a fix round left, after
 *    the posts that waited. Then step 1 comes again. Posts alone make it reply
 *    again too; a check is skipped when the worker called nothing since the
 *    last one that can change files, and the last one counts.
 * 4. Only the worker's last reply counts, and only when its check passed: what
 *    it said before is about work that has changed since. That reply is held to
 *    the schema. The one correction is a new run of the same worker, which ends
 *    with steps 1 to 3.
 *
 * What crosses these steps:
 *
 * - A turn limit, a time budget, or a cap that makes workers wrap up kills the
 *   check that runs, and starts none. The worker still replies, but unchecked.
 * - A stop (of the agent, of the run, at the script's end or a reload) kills
 *   the check that runs, without a wait for its end. The call gives null.
 * - A restart is that stop and a new worker, in a new worktree, at step 1.
 * - A drain lets a worker go on through all steps.
 * - A worker that its provider turned away goes on in its chat and worktree, at
 *   step 1, with all its fix rounds again.
 * - A resume reuses only what a check passed.
 */
import { checkVerdict, MAX_FIX_ROUNDS } from "../subagents/checks.ts";
import type { AgentRecord } from "../subagents/types.ts";
import { oneLine, plainText } from "./text.ts";

/** How a worker's check ended. */
export interface WorkerCheck {
	/** The last thing that the worker did before its end is what this check saw, and it passed. */
	readonly passed: boolean;
	/** Null when it did not run to its end. */
	readonly exitCode: number | null;
	/** In the runtime's own words: `failed (exit 1)`; empty while nothing is known. */
	readonly verdict: string;
	/** The fix rounds that the worker had before it. */
	readonly rounds: number;
	/** The last lines of its output: the worker's words, as its reply is. */
	readonly output: string;
}

/** What a call with a check starts from, and each worker of it: whatever ends it, only a check that passed makes its work count. */
export const NOT_CHECKED: WorkerCheck = { passed: false, exitCode: null, verdict: "", rounds: 0, output: "" };

/** How the check of an ended worker ended. */
export function workerCheck({ checked, checkSkipped, runs, state, budgetEnd }: AgentRecord): WorkerCheck {
	const last = checked?.run === runs || checkSkipped === runs ? checked : undefined;
	const rounds = last ? last.attempt - 1 : 0;
	if (last && state === "idle" && budgetEnd === undefined) return { passed: last.exitCode === 0, exitCode: last.exitCode, verdict: checkVerdict(last), rounds, output: last.tail };
	// Cut short, by itself or by others: it may have changed files after the last check.
	const verdict = `did not pass before it ended${budgetEnd === undefined ? "" : ` (${budgetEnd})`}`;
	return { passed: false, exitCode: null, verdict, rounds, output: last && last.exitCode !== 0 ? last.tail : "" };
}

/** ` after 2 fix rounds`, or nothing for a worker that had none. */
export const afterRounds = (check: Pick<WorkerCheck, "rounds"> | undefined): string => (check?.rounds ? ` after ${check.rounds} fix round${check.rounds === 1 ? "" : "s"}` : "");

/** `check passed after 2 fix rounds`; the verdict of one that did not pass, whole; `not checked` when there is none. */
export const checkText = (check: WorkerCheck): string => (check.verdict ? `check ${check.passed ? "passed" : check.verdict}${afterRounds(check)}` : "not checked");

const MAX_VERDICT_CHARS = 300, MAX_OUTPUT_CHARS = 4_000;

/** A check as a journal has it; undefined when it is not well-formed. */
export function savedCheck(value: unknown): WorkerCheck | undefined {
	const { passed, exitCode, verdict, rounds, output } = (value ?? {}) as Partial<Record<keyof WorkerCheck, unknown>>;
	if (typeof passed !== "boolean" || typeof verdict !== "string" || typeof output !== "string" || !(exitCode === null || Number.isInteger(exitCode))) return undefined;
	const words = oneLine(verdict).slice(0, MAX_VERDICT_CHARS);
	// Without words it reads as not checked (NOT_CHECKED), so it can't say that it passed.
	if (!Number.isInteger(rounds) || (rounds as number) < 0 || (rounds as number) > MAX_FIX_ROUNDS || (passed && (exitCode !== 0 || !words))) return undefined;
	return { passed, exitCode: exitCode as number | null, verdict: words, rounds: rounds as number, output: plainText(output).slice(-MAX_OUTPUT_CHARS) };
}
