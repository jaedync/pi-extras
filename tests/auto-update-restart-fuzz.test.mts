/**
 * Update restarts under random orders of events, with Pi's own session, shell
 * jobs and subagents. Subagents and jobs end at any moment around the decision
 * to restart, while Pi closes, while no Pi runs (jobs only), and after the next
 * Pi started. What must hold: a Pi that restarts takes none of it and asks the
 * model nothing. The next Pi knows each job, and has each report and job end in
 * the session once, with a reply after it, also when nothing else happens there.
 */
import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentDir, removeScratch, scratch, until, waitingInBash } from "./support/reload-harness.mts";
import { pause, type Pi, quitLast, startPi, told } from "./support/update-restart.mts";
import { seeded } from "./support/virtual-loop.ts";

/** RESTART_FUZZ_RUNS=50 plays more orders than a test run has time for. */
const RUNS = Number(process.env.RESTART_FUZZ_RUNS ?? 4), LIVES = 3;
const REPORT = "subagent-report", JOB = "shell-job-complete";

afterEach(quitLast);
after(removeScratch);

for (let seed = 1; seed <= RUNS; seed++) {
	test(`each report and job end gets its turn once over ${LIVES - 1} restarts (seed ${seed})`, { timeout: 180_000 }, async () => {
		const random = seeded(seed), story: string[] = [];
		const upTo = (most: number) => Math.floor(random() * (most + 1));
		const shuffled = <T,>(list: readonly T[]) => list.map((item) => ({ item, at: random() })).sort((a, b) => a.at - b.at).map(({ item }) => item);
		const sofar = (what: string) => `${what}\n${story.join("\n")}\n`;
		/** What happened so far that main must hear: a message of this type with this text. */
		const due: Array<{ readonly type: string; readonly text: string }> = [];
		/** All of it got its turn, with no help from a later event. */
		const settled = (pi: Pi) => until(sofar("main hears all and replies"), () => pi.session.isIdle && due.every(({ type, text }) => told(pi, type, text).replies > 0));
		let running: Array<() => void> = [], jobs = 0, file: string | undefined;
		const call = (pi: Pi, tool: string, input: object) => pi.session.agent.state.tools.find(({ name }: { name: string }) => name === tool).execute(tool, input, undefined);

		const startJob = async (pi: Pi, name: string) => {
			const gate = join(scratch, `gate-${seed}-${name}`);
			await call(pi, "shell_job_start", { command: `while [ -d '${scratch}' ] && [ ! -e '${gate}' ]; do sleep 0.02; done`, title: name });
			jobs++;
			running.push(() => {
				story.push(`${name} ends`);
				due.push({ type: JOB, text: name });
				writeFileSync(gate, "");
			});
		};
		/** Takes some of the running jobs, to end them. */
		const take = (count: number) => {
			const mixed = shuffled(running);
			running = mixed.slice(count);
			return mixed.slice(0, count);
		};

		for (let life = 0; life < LIVES; life++) {
			const last = life === LIVES - 1;
			// A report waits this long for others to go with it, so the long one is still held when Pi closes.
			const batchMs = last || random() < 0.5 ? 20 : 30_000;
			writeFileSync(join(agentDir, "pi-extras.json"), JSON.stringify({ subagents: { batchMs }, shellMemory: { reserveGB: 0 } }));
			story.push(`Pi ${life} starts, batch ${batchMs}`);
			const replyMs = upTo(40);
			const pi = await startPi({ file, reply: () => pause(replyMs) });
			file = pi.file;
			assert.equal((await call(pi, "shell_job", { op: "list" })).details.jobs.length, jobs, sofar("each job is still known"));
			// A session file exists from the first reply on.
			if (life === 0) await pi.session.prompt("Hello");
			else if (random() < 0.7) await settled(pi);
			for (let n = 0; n < (last ? 1 : 3); n++) await startJob(pi, `job-${life}-${n}`);
			const workers = [0, 1].map((n) => `worker-${life}-${n}`);
			for (const name of workers) {
				await pi.spawn(name, "Wait for the flag.");
				await waitingInBash(pi, name);
			}

			const busy = new Set(workers);
			const taken = () => [pi.requests.length, told(pi, REPORT).messages, told(pi, JOB).messages];
			let before: number[] | undefined;
			const decide = async () => {
				if (batchMs === 20 && random() < 0.7) await settled(pi);
				// Auto-update restarts only an idle Pi.
				while (!pi.session.isIdle) await pause(5);
				story.push("restart decided");
				pi.decide();
				before = taken();
			};
			const events = shuffled([
				...workers.map((name) => () => {
					story.push(`${name} ends`);
					busy.delete(name);
					// The first report waits for the other, as both subagents came in one turn. It names that one too, so look for its own text.
					if (busy.size === 0) due.push(...workers.map((worker) => ({ type: REPORT, text: `${worker} done` })));
					pi.release(name);
				}),
				...take(last ? running.length : 2),
			]);
			const restartAt = last ? Number.POSITIVE_INFINITY : upTo(events.length);
			for (const [index, event] of events.entries()) {
				if (index === restartAt) await decide();
				event();
				await pause(upTo(60));
			}
			if (last) {
				await settled(pi);
				await pause(700);
				for (const { type, text } of due) assert.equal(told(pi, type, text).messages, 1, sofar(`${text} is told once`));
				await pi.quit();
				break;
			}
			if (before === undefined) await decide();
			await until("the subagents end", () => workers.every((name) => pi.record(name)?.state === "idle"));
			await pause(upTo(300));
			if (random() < 0.5) take(1).forEach((end) => end());
			story.push("Pi closes");
			await pi.quit();
			assert.deepEqual(taken(), before, sofar("a Pi that restarts asks nothing, and takes no report and no job end"));
			if (random() < 0.5) take(1).forEach((end) => end());
			await pause(upTo(100));
		}
		const after = await startPi({ file });
		await pause(300);
		assert.equal(after.requests.length, 0, "nothing is told again");
		await after.quit();
	});
}
