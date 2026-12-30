/**
 * Swarm writers with a check, and some with a schema or a board, under random
 * orders of events: edits, replies, some of them empty or cut, checks that
 * pass, fail or can't run, posts, refusals, a fallback model, breaks, wrap-ups,
 * a person's stops and restarts, also a stop in a restart, a drain, a stop, a
 * worker that no stop ends, and a resume. The run, the team, its checks and the worktrees are the
 * real ones; the models and the check commands are played. A model of the
 * work says what is true: each edit makes a new version, and a check sees the
 * version that is there when it begins. What must hold:
 *
 * - A result that the script gets as checked is of the version that a passed
 *   check saw, and is what its worker said last. Any other call gives null, or
 *   with details no reply.
 * - The report has a line that applies a writer's work only when a passed check
 *   saw its last version. What a worker said is never among its facts.
 * - A check runs only while its worker does nothing, and ends with its worker.
 * - No run of a worker has more fix rounds than its call gives it.
 * - A resume reuses exactly what a check passed, and no worker goes on for ever.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { boardOf } from "../lib/swarm/board.ts";
import { WAITS_MS } from "../lib/swarm/model-holds.ts";
import { END_WAIT_MS } from "../lib/swarm/run.ts";
import { readJournal, Replay } from "../lib/swarm/replay.ts";
import { until } from "./support/swarm-run-harness.ts";
import { FAIL, PASS, type Running, writers } from "./support/writer-harness.ts";

/** PI_EXTRAS_FUZZ_SEEDS=300 plays more orders than a test run has time for. */
const SEEDS = Number(process.env.PI_EXTRAS_FUZZ_SEEDS ?? 5), STEPS = 60, FIXES = 2;
/** A word of the workers' own, in each reply that misses the schema. */
const SAID = "SAID_BY_A_WORKER";
/** What a prompt asks of a worker, by its words: a refusal must have come at each. */
const ASKS = { "a fix round": /it failed\. Fix the cause/, "a correction": /corrected JSON value/, "going on": /had turned you away/, "a post": /news/, "its task": /^do / } as const;
const LIMIT = new Error("429 usage limit reached; resets in 5 minutes");
/** Three writers side by side, then one more: with details, with a schema, on a board, and plain. */
const SCRIPT = `const writer = (label, more) => agent("do " + label, { label, readOnly: false, isolation: "worktree", check: "check " + label, fixUntilPass: ${FIXES}, ...more });
const first = await parallel([
	() => writer("details", { details: true }), () => writer("schema", { schema: { type: "object", required: ["v"], properties: { v: {} }, additionalProperties: false }, details: true }), () => writer("board", { board: "team" }), () => agent("look", { label: "look", board: "team" }),
]);
return [...first.slice(0, 3), await writer("plain", {})];`;

/** A small seeded generator (mulberry32), so that a failing seed runs the same again. */
function random(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
}

type Run = ReturnType<typeof writers>;
type End = "finish" | "drain" | "stop";
interface Seen { readonly running: Running; readonly version: number; readonly run: number }

class Play {
	/** Each worker's version of the work: one more for each edit. */
	private readonly versions = new Map<string, number>();
	/** What the last check of each worker that ran to its end saw. */
	private readonly passed = new Map<string, { readonly version: number; readonly ok: boolean }>();
	private readonly seen: Seen[] = [];
	private readonly halted = new Set<number>();
	/** What was asked of a worker when its provider turned it away. */
	readonly refusedAt = new Set<string>();
	/** The worker that no stop ends, if this play has one. */
	private hung: string | undefined;
	private readonly s: Run;
	private readonly next: () => number;

	constructor(s: Run, next: () => number) { this.s = s; this.next = next; }

	private pick<T>(items: readonly T[]): T | undefined { return items[Math.floor(this.next() * items.length)]; }
	private version(name: string): number { return this.versions.get(name) ?? 0; }
	private live(): string[] { return this.s.live().filter((name) => name !== this.hung); }
	private checking(): string[] { return [...this.s.checks.keys()].filter((name) => name !== this.hung); }
	private entry(name: string) { return this.s.run.agents.find((agent) => agent.name === name); }

	/** Notes the checks that began since the last look, and what must hold of all now. */
	look(): void {
		for (const running of this.s.begun.slice(this.seen.length)) {
			const run = this.s.h.team.get(running.name)?.runs ?? 0;
			this.seen.push({ running, version: this.version(running.name), run });
			const inRun = this.seen.filter((seen) => seen.running.name === running.name && seen.run === run).length;
			// Posts can make a worker reply again after its last fix round, and what it changed then is checked.
			if (this.entry(running.name)?.board === undefined) assert.ok(inRun <= FIXES + 1, `${running.name} got check ${inRun} of run ${run}`);
		}
		for (const name of this.checking()) {
			assert.ok(!this.s.live().includes(name), `${name} works while its check runs`);
			assert.equal(this.s.h.team.get(name)?.state, "running", `the check of ${name} outlived it`);
		}
	}

	edit(name: string): void {
		this.versions.set(name, this.version(name) + 1);
		this.s.edits(name);
	}

	/** The worker's words claim the version that is there; some replies miss the schema, and some are empty or cut. */
	finish(name: string, how: "whole" | "wrong" | "empty" | "cut" = "whole"): void {
		const unread = this.s.h.steered.get(name) ?? [];
		this.s.h.steered.delete(name);
		if (unread.length > 0 && this.next() < 0.7) this.s.h.late.set(name, unread);
		if (how === "empty") return this.s.call(name).end({ role: "assistant", content: [] });
		if (how === "cut") return this.s.call(name).end({ role: "assistant", stopReason: "length", content: [{ type: "text", text: `{"${SAID}` }] });
		this.s.call(name).finish(this.entry(name)?.label === "schema" && how === "wrong" ? JSON.stringify({ [SAID]: 1 }) : JSON.stringify({ v: this.version(name) }));
	}

	private refuse(name: string): void {
		const { text, fail } = this.s.call(name);
		for (const [what, words] of Object.entries(ASKS)) if (words.test(text)) this.refusedAt.add(what);
		fail(LIMIT);
	}

	/** From now on no stop of one worker ever ends, as when its process hangs. */
	hang(): void {
		const team = this.s.h.team, stop = team.stop.bind(team);
		this.hung = this.pick([...this.live(), ...this.checking()].filter((name) => this.entry(name)?.label !== "look"));
		team.stop = (name, options) => (name === this.hung ? new Promise(() => undefined) : stop(name, options));
	}

	private async stopInRestart(seq: number): Promise<void> {
		this.halted.add(seq);
		const restarted = this.s.run.controls.restartAgent(seq);
		if (this.next() < 0.5) await restarted;
		for (let turns = Math.floor(this.next() * 4); turns > 0; turns--) await tick();
		await this.s.run.controls.stopAgent(seq);
	}

	endCheck(name: string, roll: number): void {
		this.look();
		const running = this.s.checks.get(name);
		if (!running) return;
		const result = roll < 0.55 ? PASS : roll < 0.9 ? FAIL : roll < 0.95 ? { exitCode: null, output: "Command timed out", timedOut: true } : { exitCode: null, output: "bash is off" };
		this.passed.set(name, { version: this.version(name), ok: result.exitCode === 0 });
		running.end(result);
	}

	private post(name: string): void {
		const mate = this.s.live().find((other) => this.entry(other)?.label === "look");
		if (mate === undefined || this.entry(name)?.label !== "board") return;
		// Refused once its writer gave a final reply, or its reader ended.
		try { boardOf(this.s.h.team.get(mate)?.swarmBoard)?.post(mate, { text: "news" }); } catch (error) { assert.match(String(error), /final reply|ended|no more/); }
	}

	async step(): Promise<void> {
		const { s, next } = this;
		this.look();
		const roll = next(), checking = this.pick(this.checking()), name = this.pick(this.live());
		if (checking !== undefined && roll < 0.35) return this.endCheck(checking, next());
		if (checking !== undefined && roll < 0.4) this.post(checking);
		if (name === undefined && checking === undefined) return void s.pass(WAITS_MS[0] ?? 0);
		const any = name !== undefined && (checking === undefined || next() < 0.6) ? name : checking ?? "";
		const seq = this.entry(any)?.seq ?? 0;
		if (roll > 0.985) { s.h.team.wrapUp(any, "over its budget"); return; }
		if (roll > 0.965) { this.halted.add(seq); void s.run.controls.stopAgent(seq); return; }
		if (roll > 0.955) return this.stopInRestart(seq);
		if (roll > 0.94) return void s.run.controls.restartAgent(seq);
		if (name === undefined) return;
		const how = next();
		if (roll < 0.58) this.edit(name);
		else if (roll < 0.66) this.post(name);
		else if (roll < 0.88) this.finish(name, how < 0.55 ? "whole" : how < 0.8 ? "wrong" : how < 0.9 ? "empty" : "cut");
		else if (roll < 0.92) this.refuse(name);
		else if (roll < 0.93) s.call(name).fail(new Error("the model broke"));
	}

	async settle(): Promise<void> {
		let turns = 0;
		await until(() => {
			this.look();
			assert.ok(turns++ < 2_000, "a worker goes on for ever");
			for (const name of this.checking()) this.endCheck(name, this.next());
			for (const name of this.live()) this.finish(name);
			if (this.live().length === 0 && this.checking().length === 0) {
				this.s.pass(60 * 60_000);
				if (this.hung !== undefined) this.s.timers.fire(END_WAIT_MS);
			}
			return this.s.run.endedAt !== undefined;
		}, "the run's end");
	}

	/** What the script, the journal and the entries say, against what is true. */
	check(): { good: number; bad: number } {
		assert.deepEqual(this.checking(), [], "a check outlived the run");
		this.report();
		const agents = this.s.run.agents;
		// A stop can come before the worker of a restart.
		assert.ok(this.s.workers().length <= agents.filter(({ name }) => name).length + agents.reduce((sum, { restarts = 0 }) => sum + restarts, 0), "only a restart gives an agent another worker");
		let good = 0, bad = 0;
		for (const { label, name = "", state, result, check, replay, reason, checking, seq } of this.s.run.agents) {
			if (name === this.hung) assert.notEqual(state, "done", label);
			if (label === "look" || replay === "reused") continue;
			const what = `${label} (${name}, ${state}, ${reason})`;
			if (name !== this.hung) assert.equal(checking, undefined, what);
			const details = label === "details" || label === "schema";
			const given = result as { reply: unknown; check?: { passed: boolean } } | string | null | undefined;
			const reply = details ? (given as { reply: unknown } | null)?.reply ?? null : given ?? null;
			if (details && given) assert.equal((given as { check?: { passed: boolean } }).check?.passed, reply !== null, `${what}: check.passed and the reply disagree`);
			if (this.halted.has(seq)) assert.equal(state === "done" || reply === null, true, what);
			if (reply === null) { bad++; assert.notEqual(state, "done", what); continue; }
			good++;
			assert.equal(state, "done", what);
			assert.equal(check?.passed, true, what);
			assert.deepEqual(this.passed.get(name), { version: this.version(name), ok: true }, `${what}: its work is not what a check passed`);
			assert.deepEqual(typeof reply === "string" ? JSON.parse(reply) : reply, { v: this.version(name) }, `${what}: a reply about older work`);
		}
		return { good, bad };
	}

	/** The report names each writer's worktree with how its check ended, and applies only what a passed check saw last. */
	private report(): void {
		const text = this.s.delivered[0]?.text ?? "";
		assert.ok(!(text.split(/; it ends at the line swarm-data-/)[0] ?? "").includes(SAID), `a worker's words are among the facts: ${text}`);
		for (const { label, worktree, check, replay } of this.s.run.agents) {
			if (worktree === undefined) continue;
			assert.match(text.split("\n").find((line) => line.endsWith(`: ${worktree}`)) ?? "", /^- "\w+" \((not checked|check .*)\): /, `${label}: ${text}`);
			const applies = text.split(`\nWorktree: ${worktree} (`)[1]?.split("\n")[1]?.startsWith("Apply: ") === true, name = basename(worktree);
			assert.equal(applies, check?.passed === true, `${label}: ${text}`);
			if (applies && replay !== "reused") assert.deepEqual(this.passed.get(name), { version: this.version(name), ok: true }, `${label}: its last version is not what a check passed`);
		}
	}
}

async function play(s: Run, next: () => number, end: End, refusedAt: Set<string>): Promise<{ good: number; bad: number }> {
	const game = new Play(s, next);
	const done = s.run.start();
	await until(() => s.live().length > 0 || s.run.endedAt !== undefined, "a first worker");
	const cut = Math.floor(next() * STEPS);
	for (let step = 0; step < STEPS && s.run.endedAt === undefined; step++) {
		if (step === cut && end === "drain") s.run.drain("enough");
		if (step === cut && end === "stop") {
			if (next() < 0.5) game.hang();
			void s.run.stop("the user stopped it");
		}
		await game.step();
		// Often no turn of the event loop between two events, so that they cross inside the team's own steps.
		for (let turns = Math.floor(next() * 5) - 1; turns > 0; turns--) await tick();
	}
	await game.settle();
	await done;
	for (const what of game.refusedAt) refusedAt.add(what);
	return game.check();
}

for (const end of ["finish", "drain", "stop"] as const) {
	test(`a script gets a result only of work that a check passed, whatever crosses it, also after a resume (${end})`, { timeout: 60_000 * Math.max(1, SEEDS / 5) }, async () => {
		const sum = { good: 0, bad: 0, reused: 0 }, refusedAt = new Set<string>();
		for (let seed = 1; seed <= SEEDS; seed++) {
			const next = random(seed * 6_151 + end.charCodeAt(0));
			const first = writers(SCRIPT, seed % 2 === 0 ? { team: { fallbackModels: ["other/model"] } } : {});
			try {
				const { good, bad } = await play(first, next, end, refusedAt);
				sum.good += good; sum.bad += bad;
				const read = readJournal(readFileSync(join(first.dir, "swarm-test.json"), "utf8"));
				assert.ok(read.ok);
				const { calls } = read.journal;
				const again = writers(SCRIPT, { deps: { replay: new Replay("old", calls) } });
				try {
					await play(again, next, "finish", refusedAt);
					for (const { label, replay, result, key } of again.run.agents) {
						const old = calls.find((call) => call.key.seq === key?.seq);
						const whole = old?.state === "done" && old.wrapped !== true;
						assert.equal(replay === "reused", whole, `${label} was ${old?.state}, and is ${replay}`);
						if (!whole) continue;
						sum.reused++;
						assert.deepEqual(result, old.result);
						if (label !== "look") assert.equal(old.check?.passed, true, `${label} was reused with no passed check`);
					}
				} finally { await again.cleanup(); }
			} catch (error) {
				throw new Error(`seed ${seed}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
			} finally { await first.cleanup(); }
		}
		assert.ok(sum.bad > 0 && sum.reused > 0 && (end === "stop" || sum.good > SEEDS / 2), `the seeds reached too little: ${JSON.stringify(sum)}`);
		if (SEEDS >= 100 && end !== "stop") assert.deepEqual([...refusedAt].sort(), Object.keys(ASKS).sort(), "a provider turned workers away at each step");
	});
}
