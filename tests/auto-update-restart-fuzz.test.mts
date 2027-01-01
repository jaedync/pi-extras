/**
 * Update restarts under random orders of events, with Pi's own session, shell
 * jobs and subagents, and each Pi in a process of its own (restart-life.mts).
 * Subagents and jobs end at any moment around the decision to restart, while
 * Pi closes and while no Pi runs. Pi gets a SIGKILL at a random moment after
 * the decision or after its start, writes of the subagents' index and of the
 * jobs' hand-over fail, a write of a report or a job end to the session fails
 * once, the session goes on from another branch, the user stops a run, and a
 * prompt or another package's message comes as the next Pi starts or after the
 * decision.
 *
 * What must hold for each report and each job end that a Pi knew of: it is in
 * main's session once, and main is asked with it in its context, also when
 * nothing else happens there. No request comes without news, so none repeats
 * what main has answered or the user has stopped, and a Pi that restarts asks
 * nothing on its own. A request that the restart cut off does not count. In a
 * session that the user opens much later, what waits there for its turn gets
 * none; what the next Pi has from elsewhere still does.
 * After a stop, the messages that came during the run are for the user's next
 * one, in any version, and need no turn. Pi has a job's end in memory until
 * then, so a SIGKILL or a plain quit loses it. A SIGKILL also loses what did not
 * get into the session file.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { after, test } from "node:test";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { removeScratch, scratch, sdk } from "./support/reload-harness.mts";
import { check } from "./support/restart-check.mts";
import type { Fact, Fate, Life } from "./support/restart-life.mts";
import { seeded } from "./support/virtual-loop.ts";

/** RESTART_FUZZ_RUNS=50 plays more orders than a test run has time for; RESTART_FUZZ_FIRST=7 starts at seed 7. */
const RUNS = Number(process.env.RESTART_FUZZ_RUNS ?? 3), FIRST = Number(process.env.RESTART_FUZZ_FIRST ?? 1), LIVES = 5;

after(removeScratch);

/** Runs one Pi to its end, and says how it ended. */
async function run(life: Life, home: string): Promise<void> {
	const child = spawn(process.execPath, [fileURLToPath(new URL("./support/restart-life.mts", import.meta.url))], { stdio: ["ignore", "ignore", "pipe"], timeout: 180_000, env: { ...process.env, PI_TEST_SCRATCH: home, TMPDIR: join(home, "tmp"), RESTART_LIFE: JSON.stringify(life) } });
	let errors = "";
	child.stderr.on("data", (text) => { errors += text; });
	const [code, signal] = await once(child, "close");
	assert.ok(life.fate === "restarts" ? code === 0 : signal === "SIGKILL", `Pi ${life.n} (${life.fate}) ended with ${code ?? signal}\n${errors}`);
}

for (let seed = FIRST; seed < FIRST + RUNS; seed++) {
	test(`each report and job end reaches main once over ${LIVES - 1} restarts (seed ${seed})`, { timeout: 400_000 }, async () => {
		const random = seeded(seed);
		const home = mkdtempSync(join(scratch, "home-")), ledger = join(home, "ledger.jsonl");
		// A Pi that is killed leaves its log folder there.
		mkdirSync(join(home, "tmp"));
		const facts = () => readFileSync(ledger, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Fact);
		const note = (fact: Fact) => writeFileSync(ledger, `${JSON.stringify(fact)}\n`, { flag: "a" });
		let file: string | undefined, clockMs = 0;
		for (let n = 0; n < LIVES; n++) {
			const some = n < LIVES - 2, chance = random();
			const fate: Fate = !some || chance < 0.4 ? "restarts" : chance < 0.65 || n === 0 ? "killed" : "killed early";
			const late = n > 0 && random() < 0.2;
			if (late) clockMs += 11 * 60_000;
			await run({ seed, n, fate, work: some ? "some" : n < LIVES - 1 ? "ends" : "none", ledger, clockMs, late, ...(file ? { file } : {}) }, home);
			file ??= facts().flatMap((fact) => "file" in fact ? [fact.file] : [])[0]!;
			if (random() < (fate === "killed early" ? 0.7 : 0.3)) note({ branch: moveBack(file, random()) });
		}
		check(facts(), sdk.SessionManager.open(file!).getEntries());
	});
}

/** The session goes on from an earlier point, as after /tree. */
function moveBack(file: string, where: number): string {
	const session = sdk.SessionManager.open(file), branch = session.getBranch();
	const replies = branch.flatMap(({ type, id }, index) => type === "message" && index > 1 ? [id] : []);
	const id = replies[Math.floor(where * replies.length)]!;
	session.branchWithSummary(id, "The user went back.");
	return id;
}
