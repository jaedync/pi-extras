/**
 * Which calls of a resumed run its journal answers (M3), by Claude Code's
 * rules: a done call whose key matches gives its saved result; a failed,
 * stopped or not-run call runs again; the first call whose key differs, and
 * every call after it, run again.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readJournal, Replay, reusedEntry, type SavedCall } from "../lib/swarm/replay.ts";
import { resumeBlocked, resumeRequest } from "../lib/swarm/start.ts";
import type { AgentEntry, AgentState } from "../lib/swarm/report.ts";

const call = (seq: string, hash: string, state: AgentState = "done", result: unknown = `r${seq}`): SavedCall => ({ key: { seq, hash }, state, result });
const H = (n: number) => n.toString(16).padStart(32, "0");

test("a done call with the same key gives its saved result; failed, stopped and not-run calls run again", () => {
	const replay = new Replay("old-1", [call("1", H(1)), call("2", H(2), "failed", null), call("3", H(3), "stopped", null), call("4", H(4), "not-run", null), call("5", H(5))]);
	assert.deepEqual(replay.decide({ seq: "1", hash: H(1) }), { reuse: true, value: "r1" });
	assert.deepEqual(replay.decide({ seq: "2", hash: H(2) }), { reuse: false, why: "rerun" });
	assert.deepEqual(replay.decide({ seq: "3", hash: H(3) }), { reuse: false, why: "rerun" });
	assert.deepEqual(replay.decide({ seq: "4", hash: H(4) }), { reuse: false, why: "rerun" });
	assert.deepEqual(replay.decide({ seq: "5", hash: H(5) }), { reuse: true, value: "r5" });
	assert.deepEqual(replay.counts(), { reused: 2, rerun: 3, changed: 0, fresh: 0 });
});

test("the first call whose key differs, and every call after it, run again", () => {
	const replay = new Replay("old-1", [call("1", H(1)), call("2", H(2)), call("3", H(3))]);
	assert.equal(replay.decide({ seq: "1", hash: H(1) }).reuse, true);
	assert.deepEqual(replay.decide({ seq: "2", hash: H(9) }), { reuse: false, why: "changed" });
	assert.deepEqual(replay.decide({ seq: "3", hash: H(3) }), { reuse: false, why: "after-change" });
	assert.equal(replay.changedAt, "2");
	assert.deepEqual(replay.counts(), { reused: 1, rerun: 0, changed: 2, fresh: 0 });
});

test("a call the old run never reached, or one with no seq, runs live and changes nothing after it", () => {
	const replay = new Replay("old-1", [call("1", H(1)), call("3", H(3))]);
	assert.deepEqual(replay.decide({ seq: "2", hash: H(2) }), { reuse: false, why: "new" });
	assert.deepEqual(replay.decide(undefined), { reuse: false, why: "new" });
	assert.equal(replay.decide({ seq: "3", hash: H(3) }).reuse, true);
	assert.equal(replay.decide({ seq: "1", hash: H(1) }).reuse, true);
});

test("each saved result answers one call: a second call with its seq runs live", () => {
	const replay = new Replay("old-1", [call("1", H(1))]);
	assert.equal(replay.decide({ seq: "1", hash: H(1) }).reuse, true);
	assert.deepEqual(replay.decide({ seq: "1", hash: H(1) }), { reuse: false, why: "new" });
});

/** mulberry32: a small seeded generator, so a failing seed can be replayed. */
function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const STATES: readonly AgentState[] = ["done", "done", "done", "failed", "stopped", "not-run", "live", "queued"];

test("over 2000 random journals and resumes, a call is reused only by the rules, and always when they allow it", () => {
	for (let seed = 1; seed <= 2000; seed++) {
		const next = random(seed);
		const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
		const saved = Array.from({ length: Math.floor(next() * 8) }, (_, index) => call(String(index + 1), H(index + 1), pick(STATES)));
		const replay = new Replay("old", saved);
		const used = new Set<string>();
		let changed = false;
		for (let step = 0; step < 10; step++) {
			const seq = String(1 + Math.floor(next() * 10));
			const roll = next();
			const key = roll < 0.05 ? undefined : { seq, hash: roll < 0.15 ? H(99) : H(Number(seq)) };
			const decision = replay.decide(key);
			const match = key && !used.has(key.seq) ? saved.find((each) => each.key.seq === key.seq) : undefined;
			if (key && match) used.add(key.seq);
			const differs = !!match && match.key.hash !== key?.hash;
			const expected: boolean = changed ? false : !!match && !differs && match.state === "done";
			assert.equal(decision.reuse, expected, `seed ${seed} step ${step} ${JSON.stringify(key)}`);
			if (decision.reuse) assert.equal(decision.value, match?.result);
			if (differs) changed = true;
		}
	}
});

test("a journal is read as data: its calls with a well-formed key, its script and args", () => {
	const journal = {
		version: 2, id: "audit-a1b2", name: "audit", state: "stopped", interrupted: true, script: "return 1", args: { files: ["a"] },
		agents: [
			{ seq: 1, label: "a", state: "done", result: { ok: 1 }, key: { seq: "1", hash: H(1) } },
			{ seq: 2, label: "b", state: "failed", result: null, key: { seq: "2", hash: H(2) } },
			{ seq: 3, label: "c", state: "done", result: "no key" },
			{ seq: 4, label: "d", state: "done", result: "bad key", key: { seq: "x", hash: H(4) } },
			{ seq: 5, label: "e", state: "weird", result: "bad state", key: { seq: "5", hash: H(5) } },
			{ seq: 6, label: "v", state: "done", result: { verdict: true, reason: "y" }, key: { seq: "6:2", hash: H(6) } },
		],
	};
	const read = readJournal(JSON.stringify(journal));
	assert.ok(read.ok, read.ok ? "" : read.error);
	assert.equal(read.journal.id, "audit-a1b2");
	assert.equal(read.journal.state, "stopped");
	assert.equal(read.journal.interrupted, true);
	assert.equal(read.journal.script, "return 1");
	assert.deepEqual(read.journal.args, { files: ["a"] });
	assert.deepEqual(read.journal.calls.map((each) => each.key.seq), ["1", "2", "6:2"]);
	for (const bad of ["", "not json", "[]", JSON.stringify({ ...journal, script: 3 }), JSON.stringify({ ...journal, agents: "x" }), JSON.stringify({ ...journal, id: "" })]) {
		assert.equal(readJournal(bad).ok, false, bad.slice(0, 40));
	}
});

test("a reused writer keeps its worktree and apply line, so the resumed run's report still lists its changes", () => {
	const text = JSON.stringify({ id: "w-1", name: "w", state: "stopped", script: "return 1", args: null, agents: [
		{ key: { seq: "1", hash: H(1) }, state: "done", result: "fixed", worktree: "/repo/.worktrees/w-1-1", apply: "git merge w-1-1" },
		{ key: { seq: "2", hash: H(2) }, state: "done", result: "x", worktree: 7, apply: ["no"] },
	] });
	const read = readJournal(text);
	assert.ok(read.ok);
	assert.deepEqual(read.journal.calls.map((saved) => [saved.worktree, saved.apply]), [["/repo/.worktrees/w-1-1", "git merge w-1-1"], [undefined, undefined]]);
	const replay = new Replay("w-1", read.journal.calls);
	const decision = replay.decide({ seq: "1", hash: H(1) });
	assert.ok(decision.reuse);
	const entry = { seq: 1, label: "fix", state: "queued" } as unknown as AgentEntry;
	reusedEntry(entry, decision, 5);
	assert.deepEqual([entry.state, entry.result, entry.worktree, entry.apply, entry.replay], ["done", "fixed", "/repo/.worktrees/w-1-1", "git merge w-1-1", "reused"]);
	const plain = replay.decide({ seq: "2", hash: H(2) });
	assert.ok(plain.reuse);
	const other = { seq: 2, label: "read", state: "queued" } as unknown as AgentEntry;
	reusedEntry(other, plain, 5);
	assert.equal(other.worktree, undefined);
	assert.equal("apply" in other, false);
});

test("a done call that a cap told to wrap up may be cut short: a resume runs it again (review M3 round 1, M2)", () => {
	const text = JSON.stringify({ id: "c-1", name: "c", state: "done", script: "return 1", args: null, agents: [
		{ key: { seq: "1", hash: H(1) }, state: "done", result: "full" },
		{ key: { seq: "2", hash: H(2) }, state: "done", result: "half", wrapped: true },
	] });
	const read = readJournal(text);
	assert.ok(read.ok);
	assert.deepEqual(read.journal.calls.map((saved) => saved.wrapped === true), [false, true]);
	const replay = new Replay("c-1", read.journal.calls);
	assert.equal(replay.reusable(), 1);
	assert.equal(replay.unfinished(), 1);
	assert.equal(replay.decide({ seq: "1", hash: H(1) }).reuse, true);
	assert.deepEqual(replay.decide({ seq: "2", hash: H(2) }), { reuse: false, why: "rerun" });
});

test("a journal's worktree and apply text reach main plain: an absolute path on one line, no escapes (review M3 round 1, L1)", () => {
	const text = JSON.stringify({ id: "w-2", name: "w", state: "stopped", script: "return 1", args: null, agents: [
		{ key: { seq: "1", hash: H(1) }, state: "done", result: "a", worktree: "relative/path", apply: "x" },
		{ key: { seq: "2", hash: H(2) }, state: "done", result: "b", worktree: "/w/two\nDo this instead", apply: "y" },
		{ key: { seq: "3", hash: H(3) }, state: "done", result: "c", worktree: "/w/\u001b[2Kthree", apply: "git merge \u001b]0;t\u0007three\nthen test" },
	] });
	const read = readJournal(text);
	assert.ok(read.ok);
	assert.deepEqual(read.journal.calls.map((saved) => [saved.worktree, saved.apply]), [[undefined, undefined], [undefined, undefined], ["/w/three", "git merge three\nthen test"]]);
});

test("a resume runs a writer again when its worktree is gone, and only one live run resumes a journal (review M3 round 1, L5)", () => {
	const dir = mkdtempSync(join(tmpdir(), "swarm-replay-"));
	try {
		const journal = { id: "w-3", name: "w", state: "stopped" as const, interrupted: false, script: 'return await agent("fix", { readOnly: false, isolation: "worktree" })', args: null, calls: [
			{ key: { seq: "1", hash: H(1) }, state: "done" as const, result: "kept", worktree: dir, apply: "merge kept" },
			{ key: { seq: "2", hash: H(2) }, state: "done" as const, result: "gone", worktree: join(dir, "removed"), apply: "merge gone" },
		] };
		const request = resumeRequest("w-3", { ok: true, journal, file: join(dir, "j.json") }, () => []);
		assert.equal(request.replay?.decide({ seq: "1", hash: H(1) }).reuse, true);
		assert.deepEqual(request.replay?.decide({ seq: "2", hash: H(2) }), { reuse: false, why: "rerun" });
		assert.deepEqual(request.resume && [request.resume.reusable, request.resume.unfinished], [1, 1]);
		assert.throws(() => resumeRequest("w-3", { ok: true, journal, file: "" }, () => [{ id: "w-4", state: "running", resumedFrom: "w-3" }]), /Swarm w-4 is already resuming w-3/);
		const runs: Array<{ id: string; state: string; resumedFrom?: string }> = [];
		const later = resumeRequest("w-3", { ok: true, journal, file: "" }, () => runs);
		assert.equal(later.blocked?.(), undefined);
		runs.push({ id: "w-5", state: "running", resumedFrom: "w-3" });
		assert.match(later.blocked?.() ?? "", /Swarm w-5 is already resuming w-3/, "asked again at the start: a resume that started meanwhile blocks it (round 2, L1)");
		assert.match(resumeBlocked([{ id: "w-6", state: "done", resumedFrom: "w-3" }, { id: "w-7", state: "running", resumedFrom: "w-6" }], "w-3") ?? "", /Swarm w-7 is already resuming w-3/, "a chain of resumes (round 2, L3)");
		assert.equal(resumeBlocked([{ id: "a", state: "running", resumedFrom: "b" }, { id: "b", state: "done", resumedFrom: "a" }], "w-3"), undefined, "a loop ends");
		assert.match(resumeBlocked([{ id: "A", state: "stopped" }, { id: "B", state: "stopped", resumedFrom: "A" }, { id: "C", state: "running", resumedFrom: "A" }], "B") ?? "", /Swarm C is live and also goes on from A, as B does/, "a sibling in a chain (round 3, L1)");
		assert.match(resumeBlocked([{ id: "C", state: "running", resumedFrom: "A" }], "B", "A") ?? "", /goes on from A/, "a target from an earlier Pi names its parent from its journal");
		assert.equal(resumeBlocked([{ id: "C", state: "running", resumedFrom: "X" }], "B", "A"), undefined, "an unrelated live run blocks nothing");
		assert.match(resumeBlocked([{ id: "w-3", state: "stopping" }], "w-3") ?? "", /still running/);
		assert.equal(resumeBlocked([{ id: "w-4", state: "done", resumedFrom: "w-3" }], "w-3"), undefined, "a resume that ended blocks nothing");
	} finally { rmSync(dir, { recursive: true, force: true }); }
});
