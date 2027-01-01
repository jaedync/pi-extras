/** The rules of the restart fuzz, with ledgers written by hand: a checker that calls a right order of events wrong, or a lost turn right, is no proof. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { check } from "./support/restart-check.mts";
import type { Fact } from "./support/restart-life.mts";

const JOB = "job-0-0";
/** A job ended just before the decision to restart, so the Pi that ended never listed it as known; the next Pi asks main nothing. */
function ledger({ late, told }: { late: boolean; told: boolean }): Fact[] {
	const start = (n: number, tells: readonly string[]) => ({ start: n, fate: "restarts", late: n > 0 && late, file: "session.jsonl", told: tells }) as const;
	return [
		start(0, []), { jobs: [], more: 0 }, { started: JOB }, { ends: JOB }, { decided: true }, { quit: true },
		start(1, told ? [JOB] : []), { jobs: [JOB], more: 0 }, { known: JOB }, { settled: true }, { quit: true },
	];
}
const session = (waitsForTurn: boolean) => [{ type: "custom_message", customType: "shell-job-complete", content: `Job ${JOB} finished: exit 0`, details: waitsForTurn ? { waitsForTurn } : {} }];

test("a message that waits in a session that the user opens late needs no turn (seed 5 on Pi 1.12.0)", () => {
	check(ledger({ late: true, told: true }), session(true));
});

test("a turn that is missing is a fault", () => {
	const fault = /no turn for job-0-0/;
	assert.throws(() => check(ledger({ late: false, told: true }), session(true)), fault, "the restart was short");
	assert.throws(() => check(ledger({ late: true, told: true }), session(false)), fault, "the message did not wait for a turn");
	assert.throws(() => check(ledger({ late: true, told: false }), session(false)), fault, "the next Pi had it from the hand-over");
});

test("a message that the session does not have at the end is a fault", () => {
	assert.throws(() => check(ledger({ late: true, told: true }), []), /job-0-0 is in the session 0 times/);
});
