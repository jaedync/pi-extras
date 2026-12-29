/**
 * A swarm run's message boards under random orders of events: posts, joins,
 * reads, finishes, failures, provider holds, restarts, a person's stops, a
 * drain, a stop and a resume cross in every way that a seed picks. The run,
 * its scheduler, its script process and the team are the real ones; only the
 * models are played. What must hold for each worker's chat: every post that
 * was for it, each once, in the board's one order, and nothing else.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { boardOf } from "../lib/swarm/board.ts";
import { WAITS_MS } from "../lib/swarm/model-holds.ts";
import { readJournal, Replay } from "../lib/swarm/replay.ts";
import { clocked, until } from "./support/swarm-run-harness.ts";

/** PI_EXTRAS_FUZZ_SEEDS=300 plays more orders than a test run has time for. */
const SEEDS = Number(process.env.PI_EXTRAS_FUZZ_SEEDS ?? 20), STEPS = 70;
const TEAMS = ["red", "blue"];
/** Two teams of four with two agents that share a label, then one agent of each team that joins once its first round ended. */
const SCRIPT = `const round = async (board) => {
	await parallel(["a", "b", "twin", "twin"].map((label) => () => agent(board + " does " + label, { label, board })));
	return agent(board + " joins late", { label: "late", board });
};
await parallel(["red", "blue"].map((board) => () => round(board)));
return { red: posts("red"), blue: posts("blue"), none: posts("green") };`;
const LIMIT = new Error("429 usage limit reached; resets in 5 minutes");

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

type Run = ReturnType<typeof clocked>;
type Calls = NonNullable<ConstructorParameters<typeof Replay>[1]>;
interface Said { readonly id: string; readonly board: string; readonly from: string; readonly to?: string | undefined }

const userTexts = (messages: readonly unknown[]): string[] =>
	(messages as Array<{ role?: string; content: Array<{ text: string }> }>).filter((message) => message.role === "user").map((message) => message.content.map((part) => part.text).join(""));
const idsIn = (texts: readonly string[]): string[] => texts.flatMap((text) => [...text.matchAll(/#(\S+?)#/g)].map((match) => match[1] ?? ""));

/** One run that a seed plays, with a record of what each worker should have read. */
class Play {
	/** Every post the boards took, in the order they took them. */
	readonly said: Said[] = [];
	/** The posts of all boards when a worker's model last ended its turn with nothing left to read. */
	readonly closed = new Map<string, readonly Said[]>();
	private readonly s: Run;
	private readonly next: () => number;
	private readonly tag: string;

	constructor(s: Run, next: () => number, tag: string) { this.s = s; this.next = next; this.tag = tag; }

	private pick<T>(items: readonly T[]): T | undefined { return items[Math.floor(this.next() * items.length)]; }
	private entry(name: string) { return this.s.run.agents.find((agent) => agent.name === name); }

	/** The posts of the calls that the journal answered so far. */
	brought(): Said[] {
		return this.s.run.agents.filter((agent) => agent.replay === "reused").flatMap(({ board }) => (board?.posts ?? []).map(({ text, to }) => ({ id: idsIn([text])[0] ?? "", board: board?.board ?? "", from: board?.name ?? "", to })));
	}

	post(name: string): void {
		const seat = this.entry(name)?.board;
		const board = boardOf(this.s.h.team.get(name)?.swarmBoard);
		if (!seat || !board) return;
		const mates = this.s.run.agents.filter((agent) => agent.board?.board === seat.board && agent !== this.entry(name));
		const to = this.next() < 0.4 ? this.pick(mates)?.board?.name : undefined;
		const id = `${this.tag}${this.said.length}`;
		const reads = mates.some((mate) => mate.board?.name === to && (mate.state === "live" || mate.state === "queued"));
		try {
			board.post(name, { text: `found #${id}#`, ...(to === undefined ? {} : { to }) });
		} catch (error) {
			const ended = !["live", "queued"].includes(this.entry(name)?.state ?? "");
			assert.ok(ended || (to !== undefined && !reads), `refused a post that it should take: ${String(error)}`);
			return;
		}
		assert.ok(to === undefined || reads, `took a post to ${to}, who reads no more`);
		this.said.push({ id, board: seat.board, from: seat.name, to });
	}

	/** The worker's model reads what was steered into it between two tool calls. */
	read(name: string, count = Number.POSITIVE_INFINITY): void {
		this.s.h.read(name, Math.min(count, this.s.h.steered.get(name)?.length ?? 0));
	}

	/** The model writes its reply; with `late`, Pi hands back what it had not read, and it must reply again. */
	finish(name: string, late: boolean): void {
		const unread = this.s.h.steered.get(name) ?? [];
		if (late && unread.length > 0) {
			this.s.h.steered.delete(name);
			this.s.h.late.set(name, unread);
		} else {
			this.read(name);
			this.closed.set(name, [...this.brought(), ...this.said]);
		}
		this.s.call(name).finish("done");
	}

	/** A run that breaks loses its session's queue, as Pi's does; the team's record has what was unread. */
	async fail(name: string, error: Error): Promise<void> {
		this.s.call(name).fail(error);
		this.s.h.steered.delete(name);
		if (this.next() < 0.5) await tick();
	}

	async step(): Promise<void> {
		const { s, next } = this;
		const name = this.pick(s.live());
		const roll = next();
		if (roll < 0.03) s.pass(5 * 60_000);
		if (name === undefined) return void s.pass(WAITS_MS[0] ?? 0);
		if (roll < 0.55) this.post(name);
		else if (roll < 0.72) this.read(name, 1 + Math.floor(next() * 3));
		else if (roll < 0.84) this.finish(name, next() < 0.5);
		else if (roll < 0.87) await this.fail(name, new Error("the model broke"));
		else if (roll < 0.93) await this.fail(name, LIMIT);
		else {
			const seq = this.entry(name)?.seq ?? 0;
			const asked = roll < 0.97 ? s.run.controls.restartAgent(seq) : s.run.controls.stopAgent(seq);
			// Refused, as a restart in a drain is, it leaves the worker and its queue as they were.
			void asked.then((refused) => { if (refused === undefined) s.h.steered.delete(name); });
		}
	}

	/** Every live worker reads what it has and ends, until the run ended. */
	async settle(): Promise<void> {
		await until(() => {
			for (const name of this.s.live()) this.finish(name, false);
			if (this.s.live().length === 0) this.s.pass(60 * 60_000);
			return this.s.run.endedAt !== undefined;
		}, "the run's end");
	}

	/** What must hold of each worker's chat. */
	check(): void {
		const all = [...this.brought(), ...this.said];
		const place = new Map(all.map((post, at) => [post.id, at]));
		const chats: string[][] = [];
		for (const { name } of this.s.workers()) {
			const seat = this.entry(name)?.board ?? this.s.run.agents.find((agent) => name.startsWith(`test-run-${agent.seq}`) && !/\d/.test(name.slice(`test-run-${agent.seq}`.length)[0] ?? ""))?.board;
			assert.ok(seat, name);
			const mine = (post: Said) => post.board === seat.board && post.from !== seat.name && (post.to === undefined || post.to === seat.name);
			const got = idsIn(userTexts(this.s.h.transcripts.get(name) ?? []));
			assert.equal(new Set(got).size, got.length, `${name} read a post twice: ${got.join(" ")}`);
			for (const id of got) assert.ok(mine(all[place.get(id) ?? -1] ?? { id, board: "", from: "" }), `${name} (${seat.name} on ${seat.board}) read ${id}, which is not for it`);
			const own = got.filter((id) => this.said.some((post) => post.id === id));
			assert.deepEqual(own, [...own].sort((a, b) => (place.get(a) ?? 0) - (place.get(b) ?? 0)), `${name} read posts out of order`);
			for (const chat of chats) assert.deepEqual(got.filter((id) => chat.includes(id)), chat.filter((id) => got.includes(id)), `${name} read posts in another order than a teammate`);
			chats.push(got);
			const due = (this.closed.get(name) ?? []).filter(mine).map((post) => post.id);
			assert.deepEqual(due.filter((id) => !got.includes(id)), [], `${name} ended without posts that were for it`);
		}
	}
}

/** The boards as the script saw them at its end. */
const result = (s: Run): Record<string, Array<{ from: string; to: string | null; text: string }>> => JSON.parse(readFileSync(join(s.dir, "swarm-test.json"), "utf8")).result;
const asPosts = (said: readonly Said[], board: string) => said.filter((post) => post.board === board).map(({ id, from, to }) => ({ from, to: to ?? null, text: `found #${id}#` }));

async function play(s: Run, next: () => number, tag: string, end: "finish" | "drain" | "stop"): Promise<Play> {
	const game = new Play(s, next, tag);
	const done = s.run.start();
	await until(() => s.live().length > 0 || s.run.endedAt !== undefined, "a first worker");
	const cut = Math.floor(next() * STEPS);
	for (let step = 0; step < STEPS && s.run.endedAt === undefined; step++) {
		if (step === cut && end === "drain") s.run.drain("enough");
		if (step === cut && end === "stop") void s.run.stop("the user stopped it");
		await game.step();
		// Often no turn of the event loop between two events, so that they cross inside the team's own steps.
		for (let turns = Math.floor(next() * 4) - 1; turns > 0; turns--) await tick();
	}
	await game.settle();
	await done;
	return game;
}

for (const end of ["finish", "drain", "stop"] as const) {
	test(`each post reaches each teammate it is for once and in one order, whatever crosses it (${end})`, async () => {
		for (let seed = 1; seed <= SEEDS; seed++) {
			const next = random(seed * 7919 + end.charCodeAt(0));
			const s = clocked(SCRIPT, { config: { maxConcurrent: 5 } });
			try {
				const game = await play(s, next, "p", end);
				game.check();
				if (end !== "stop") for (const board of TEAMS) assert.deepEqual(result(s)[board], asPosts(game.said, board), "the script's posts");
				if (end !== "stop") assert.deepEqual(result(s).none, []);
			} catch (error) {
				throw new Error(`seed ${seed}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
			} finally { await s.cleanup(); }
		}
	});
}

test("a resumed run brings the posts of finished agents once, and drops those of agents that run again", async () => {
	let brought = 0;
	for (let seed = 1; seed <= SEEDS; seed++) {
		const next = random(seed * 104_729);
		const first = clocked(SCRIPT, { config: { maxConcurrent: 5 } });
		let calls: Calls, before: Said[];
		try {
			const game = await play(first, next, "old", "stop");
			const read = readJournal(readFileSync(join(first.dir, "swarm-test.json"), "utf8"));
			assert.ok(read.ok);
			calls = read.journal.calls;
			const kept = new Set(first.run.agents.filter((agent) => agent.state === "done").map((agent) => `${agent.board?.board} ${agent.board?.name}`));
			before = game.said.filter((post) => kept.has(`${post.board} ${post.from}`));
			brought += before.length;
		} finally { await first.cleanup(); }
		const s = clocked(SCRIPT, { config: { maxConcurrent: 5 }, deps: { replay: new Replay("swarm-old", calls) } });
		try {
			const game = await play(s, next, "new", "finish");
			game.check();
			assert.deepEqual(new Set(game.brought().map(({ id }) => id)), new Set(before.map(({ id }) => id)), "the posts that the journal brought");
			for (const board of TEAMS) assert.deepEqual(result(s)[board], asPosts([...before, ...game.said], board), "the script's posts");
		} catch (error) {
			throw new Error(`seed ${seed}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
		} finally { await s.cleanup(); }
	}
	assert.ok(brought > SEEDS, `the seeds brought only ${brought} posts`);
});
