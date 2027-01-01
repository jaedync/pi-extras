/**
 * Messages that come while Pi restarts (lib/restart-turn.ts), with Pi's own session and its file: the write to the file
 * fails, or Pi holds the turn back that the next Pi starts for them.
 */
import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { extrasConfig, removeScratch, scratch, sdk, until, waitingInBash } from "./support/reload-harness.mts";
import { pause, type Pi, quitLast, startPi, told } from "./support/update-restart.mts";

const COMPLETION = "shell-job-complete", REPORT = "subagent-report", TURN = "pi-extras-restart-turn";
/** Each sender has looked again by then, and would have started its own turn. */
const LOOKED_MS = 1_200;

afterEach(quitLast);
after(removeScratch);

const call = (pi: Pi, tool: string, input: object) => pi.session.agent.state.tools.find(({ name }: { name: string }) => name === tool).execute(tool, input, undefined);
/** How many messages of `type` the next Pi reads from the session file. */
const inFile = (file: string, type: string) => (sdk.SessionManager.open(file).getEntries() as Array<{ customType?: string }>).filter(({ customType }) => customType === type).length;

/** A job that ends when the test says so. */
async function gated(pi: Pi, name: string): Promise<() => void> {
	const gate = join(scratch, `gate-${name}`);
	await call(pi, "shell_job_start", { command: `while [ -d '${scratch}' ] && [ ! -e '${gate}' ]; do sleep 0.02; done`, title: name });
	return () => writeFileSync(gate, "");
}

const senders = {
	[COMPLETION]: (pi: Pi) => gated(pi, `job-${Date.now()}`),
	[REPORT]: async (pi: Pi) => {
		await pi.spawn("worker", "Wait for the flag.");
		await waitingInBash(pi, "worker");
		return () => pi.release("worker");
	},
};

for (const [type, sender] of Object.entries(senders)) for (const fails of ["once", "each time"] as const) {
	test(`${type}: its write to the session fails ${fails} while Pi restarts, and the next Pi still has it, with one turn`, async () => {
		extrasConfig({ batchMs: 20 });
		const old = await startPi();
		await old.session.prompt("Hello");
		const end = await sender(old);
		const manager = old.session.sessionManager, persist = manager._persist.bind(manager);
		let failures = 0;
		manager._persist = (entry: { customType?: string }) => {
			if (entry.customType === type && (fails === "each time" || failures === 0)) {
				failures++;
				throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
			}
			persist(entry);
		};
		old.decide();
		end();
		await until("the write fails", () => failures > 0);
		await old.quit();
		assert.equal(inFile(old.file, type), fails === "once" ? 1 : 0);

		const next = await startPi({ file: old.file });
		await until("main replies to it", () => told(next, type).replies > 0 && next.session.isIdle);
		await pause(LOOKED_MS);
		assert.equal(inFile(old.file, type), 1);
		assert.equal(next.requests.length, 1);
	});
}

test("Pi holds the turn back while an extension hears that a run settled: one turn all the same", async () => {
	extrasConfig({ batchMs: 20 });
	const old = await startPi();
	await old.session.prompt("Hello");
	const before = old.session.sessionManager.getLeafId();
	const end = await gated(old, "held-back");
	old.decide();
	end();
	await until("the session has the job's end", () => told(old, COMPLETION).messages === 1);
	await old.quit();
	// So the run of the other extension does not have it.
	sdk.SessionManager.open(old.file).branchWithSummary(before, "The user went back.");

	const slow = join(scratch, "slow.mjs");
	writeFileSync(slow, "export default (pi) => { let heard = false; pi.on('agent_settled', async () => { if (heard) return; heard = true; await new Promise((resolve) => setTimeout(resolve, 2_500)); }); };\n");
	let other: Promise<void> | undefined;
	const next = await startPi({
		file: old.file, extensions: [slow], reply: () => pause(300),
		starting(session) { other = session.sendCustomMessage({ customType: "other-package", content: "News.", display: true }, { triggerTurn: true }); },
	});
	await other;
	await pause(LOOKED_MS);
	await until("main is idle", () => next.session.isIdle);
	assert.equal(inFile(old.file, TURN), 1);
	assert.equal(next.requests.length, 2);
});
