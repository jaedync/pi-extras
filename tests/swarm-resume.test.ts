/**
 * A resumed run (M3) with the real script sandbox and a fake team: the
 * journal of the earlier run answers the calls whose keys match, and the
 * rest run live.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readJournal, Replay } from "../lib/swarm/replay.ts";
import { setup, until } from "./support/swarm-run-harness.ts";

const FOUR = 'return await pipeline(["a", "b", "c", "d"], (f) => agent("Audit " + f, { label: f }))';

/** Runs FOUR, finishes a and b, then stops the run with c and d live; returns its journal. */
async function stoppedRun(stop: (run: ReturnType<typeof setup>["run"]) => Promise<void>) {
	const s = setup(FOUR);
	try {
		const done = s.run.start();
		await until(() => s.running().length === 4, "four workers");
		for (const record of s.running().slice(0, 2)) s.h.lastCall(record.name).finish(`clean: ${record.task}`);
		await until(() => s.run.agents.filter((entry) => entry.state === "done").length === 2, "two done");
		await stop(s.run);
		await done;
		const text = readFileSync(join(s.dir, "swarm-test.json"), "utf8");
		const read = readJournal(text);
		assert.ok(read.ok, read.ok ? "" : read.error);
		return { journal: read.journal, raw: JSON.parse(text), report: s.delivered[0]?.text ?? "" };
	} finally { await s.cleanup(); }
}

test("each journal entry keeps its call's key: its seq and a hash", async () => {
	const { raw } = await stoppedRun((run) => run.stop("the user stopped it"));
	assert.equal(raw.version, 2);
	assert.deepEqual(raw.agents.map((agent: { key: { seq: string } }) => agent.key.seq), ["1.0/1", "1.1/1", "1.2/1", "1.3/1"]);
	for (const agent of raw.agents) assert.match(agent.key.hash, /^[0-9a-f]{32}$/);
	assert.deepEqual(raw.agents.map((agent: { state: string }) => agent.state), ["done", "done", "stopped", "stopped"]);
});

test("a resumed run reuses the done results and runs the stopped agents again", async () => {
	const { journal } = await stoppedRun((run) => run.stop("the user stopped it"));
	const s = setup(FOUR, { deps: { replay: new Replay(journal.id, journal.calls) } });
	try {
		const done = s.run.start();
		await until(() => s.running().length === 2, "two workers");
		await until(() => s.run.agents.length === 4, "all four calls");
		assert.equal(s.workers().length, 2, "only the stopped agents start");
		for (const record of s.running()) s.h.lastCall(record.name).finish(`again: ${record.task}`);
		await done;
		const text = s.delivered[0]?.text ?? "";
		assert.match(text, /Resumed from swarm-test: 2 agent results reused from its journal; 2 agents ran live \(2 failed, stopped or unfinished there, 0 changed or after a change, 0 new\)\./);
		assert.match(text, /clean: Audit a/);
		assert.match(text, /again: Audit c/);
		assert.match(text, /Agents: 4 ran \(4 done, 0 failed\)/);
		assert.deepEqual(s.run.agents.map((entry) => entry.replay), ["reused", "reused", "rerun", "rerun"]);
		const raw = JSON.parse(readFileSync(join(s.dir, "swarm-test.json"), "utf8"));
		assert.equal(raw.resumedFrom, "swarm-test");
	} finally { await s.cleanup(); }
});

test("a resumed run whose script changed one prompt reruns that call and every call after it", async () => {
	const { journal } = await stoppedRun((run) => run.stop("the user stopped it"));
	const edited = FOUR.replace('"Audit " + f', '(f === "b" ? "Check " : "Audit ") + f');
	const s = setup(edited, { deps: { replay: new Replay(journal.id, journal.calls) } });
	try {
		const done = s.run.start();
		await until(() => s.running().length === 3, "three workers");
		for (const record of s.running()) s.h.lastCall(record.name).finish("ok");
		await done;
		const text = s.delivered[0]?.text ?? "";
		assert.match(text, /1 agent results reused from its journal; 3 agents ran live \(0 failed, stopped or unfinished there, 3 changed or after a change, 0 new\)/);
		assert.ok(s.run.logs.some((line) => /agent 2 \(b\): its prompt or options differ from run swarm-test; it and every later call run again/.test(line)), s.run.logs.join("\n"));
	} finally { await s.cleanup(); }
});

test("a resumed vote reuses each done voter and keeps its tally", async () => {
	const script = 'return await vote(3, "Is it so?", { label: "claim" })';
	const first = setup(script);
	let journal;
	try {
		const done = first.run.start();
		await until(() => first.running().length === 3, "three voters");
		const [one, two, three] = first.running();
		first.h.lastCall(one?.name ?? "").finish('{"verdict": true, "reason": "yes"}');
		first.h.lastCall(two?.name ?? "").finish('{"verdict": false, "reason": "no"}');
		first.h.lastCall(three?.name ?? "").fail(new Error("model error"));
		await done;
		const read = readJournal(readFileSync(join(first.dir, "swarm-test.json"), "utf8"));
		assert.ok(read.ok);
		journal = read.journal;
	} finally { await first.cleanup(); }
	assert.deepEqual(journal.calls.map((call) => call.key.seq), ["1:1", "1:2", "1:3"]);
	const s = setup(script, { deps: { replay: new Replay(journal.id, journal.calls) } });
	try {
		const done = s.run.start();
		await until(() => s.running().length === 1, "the failed voter again");
		s.h.lastCall(s.running()[0]?.name ?? "").finish('{"verdict": true, "reason": "yes"}');
		await done;
		assert.equal(s.workers().length, 1);
		assert.match(s.delivered[0]?.text ?? "", /"verdict": true/);
		assert.deepEqual(s.run.controls.tally(undefined), { verified: 1, refuted: 0, unverified: 0 });
	} finally { await s.cleanup(); }
});

test("a run interrupted by a reload says so, keeps it in its journal, and offers /swarm resume", async () => {
	const { raw, report } = await stoppedRun((run) => run.interrupt("Pi reloaded"));
	assert.equal(raw.interrupted, true);
	assert.equal(raw.state, "stopped");
	assert.match(report, /^Swarm test-run was interrupted after .*: Pi reloaded\./);
	assert.match(report, /To go on, run \/swarm resume swarm-test, or call the swarm tool with action resume: it starts again, and its 2 done agent results are reused where their calls are the same\./);
});

test("an interrupt writes the journal at once, before the run's end, and a person's stop under way stays a stop (review M3 round 1, L3, L4)", async () => {
	const s = setup(FOUR);
	try {
		const done = s.run.start();
		await until(() => s.running().length === 4, "four workers");
		for (const record of s.running().slice(0, 2)) s.h.lastCall(record.name).finish(`clean: ${record.task}`);
		await until(() => s.run.agents.filter((entry) => entry.state === "done").length === 2, "two done");
		void s.run.interrupt("the session ended");
		const early = JSON.parse(readFileSync(join(s.dir, "swarm-test.json"), "utf8"));
		assert.equal(early.interrupted, true, "on disk before the run ended");
		assert.equal(early.stopReason, "the session ended");
		assert.equal(readJournal(JSON.stringify(early)).ok, true, "a journal written then can be resumed");
		await done;
	} finally { await s.cleanup(); }
	const { raw, report } = await stoppedRun(async (run) => {
		const stopping = run.stop("the user stopped it");
		const interrupting = run.interrupt("the session ended");
		const early = JSON.parse(readFileSync(run.journalFile ?? "", "utf8"));
		assert.equal(early.stopReason, "the user stopped it", "a person's stop is on disk at once too (round 2, L2)");
		await interrupting;
		await stopping;
	});
	assert.equal(raw.interrupted, undefined);
	assert.match(report, /^Swarm test-run was stopped after .*: the user stopped it./);
});

test("a stopped run also offers /swarm resume; a run that ended well does not", async () => {
	const { report } = await stoppedRun((run) => run.stop("the user stopped it"));
	assert.match(report, /To go on, run \/swarm resume swarm-test/);
	const s = setup('return await agent("one")');
	try {
		const done = s.run.start();
		await until(() => s.running().length === 1, "the worker");
		s.h.lastCall(s.running()[0]?.name ?? "").finish("ok");
		await done;
		assert.doesNotMatch(s.delivered[0]?.text ?? "", /swarm resume/);
	} finally { await s.cleanup(); }
});
