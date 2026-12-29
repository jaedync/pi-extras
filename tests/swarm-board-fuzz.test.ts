/**
 * A swarm run's message boards under random orders of events: posts, joins,
 * reads, finishes, failures, provider holds, restarts, a person's stops, a
 * drain, a stop and a resume, also with an edited script, cross in every way
 * that a seed picks. The run, its scheduler, its script process and the team
 * are the real ones; only the models are played. What must hold for each
 * worker's chat: every post that was for it, each once, in the order that the
 * script sees, and nothing else. No one that was stopped or gave its final
 * reply posts. An agent is known here by its prompt, never by its name on the
 * board, since two can share a label.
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
const SEEDS = Number(process.env.PI_EXTRAS_FUZZ_SEEDS ?? 20), STEPS = 90;
const TEAMS = ["red", "blue"];
/**
 * Two teams of four, then one agent of each that joins once its first round ended. Two agents of a team share a label, and each joins behind a
 * gate of its own, so either can be the first. `edited` names the team whose check has another prompt in version `version` of the script: what comes
 * after it runs again in a resume. There its twins have the label `label`.
 */
const script = (edited = "", version = 0, label = "twin"): string => `const twin = async (board, who) => { await agent(board + " gate " + who); return agent(board + " twin " + who, { label: board === "${edited}" ? "${label}" : "twin", board }); };
const round = async (board) => {
	await parallel([
		...["a", "b"].map((label) => () => agent(board + " does " + label, { label, board })),
		async () => { await agent(board + " checks" + (board === "${edited}" ? " again".repeat(${version}) : "")); await parallel([1, 2].map((who) => () => twin(board, who))); },
	]);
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
/** A post that a board took: `from` and `to` are names there, `author` and `reader` the prompts of these agents. */
interface Said { readonly id: string; readonly board: string; readonly from: string; readonly author: string; readonly to?: string | undefined; readonly reader?: string | undefined }

const userTexts = (messages: readonly unknown[]): string[] =>
	(messages as Array<{ role?: string; content: Array<{ text: string }> }>).filter((message) => message.role === "user").map((message) => message.content.map((part) => part.text).join(""));
const idsIn = (texts: readonly string[]): string[] => texts.flatMap((text) => [...text.matchAll(/#(\S+?)#/g)].map((match) => match[1] ?? ""));

/** One run that a seed plays, with a record of what each worker should have read. */
class Play {
	/** Every post the boards took, in the order they took them. */
	readonly said: Said[] = [];
	/** The posts of all boards when a worker's model last ended its turn with nothing left to read. */
	readonly closed = new Map<string, readonly Said[]>();
	/** Workers that gave a final reply. */
	private readonly replied = new Set<string>();
	/** Agents that a person stopped. */
	private readonly halted = new Set<number>();
	private readonly s: Run;
	private readonly next: () => number;
	private readonly tag: string;
	/** What the run that this one resumes said. */
	private readonly old: readonly Said[];

	constructor(s: Run, next: () => number, tag: string, old: readonly Said[]) { this.s = s; this.next = next; this.tag = tag; this.old = old; }

	private pick<T>(items: readonly T[]): T | undefined { return items[Math.floor(this.next() * items.length)]; }
	private entry(name: string) { return this.s.run.agents.find((agent) => agent.name === name); }

	/** The posts of the calls that the journal answered so far. */
	brought(): Said[] {
		const ids = this.s.run.agents.filter((agent) => agent.replay === "reused").flatMap(({ board }) => idsIn((board?.posts ?? []).map(({ text }) => text)));
		return this.old.filter(({ id }) => ids.includes(id));
	}

	post(name: string, reader?: number): void {
		const entry = this.entry(name);
		const record = this.s.h.team.get(name);
		const board = boardOf(record?.swarmBoard);
		if (!board || !record) return;
		const mates = this.s.run.agents.filter((agent) => agent !== entry && (!entry?.board || agent.board?.board === entry.board.board));
		const mate = mates.find(({ seq }) => seq === reader) ?? (this.next() < 0.4 ? this.pick(mates.filter((agent) => agent.board)) : this.next() < 0.3 ? this.pick(mates.filter((agent) => agent.label === "twin")) : undefined);
		const to = mate?.board?.name;
		const id = `${this.tag}${this.said.length}`;
		const open = (agent: typeof entry) => agent !== undefined && ["live", "queued"].includes(agent.state) && !this.halted.has(agent.seq);
		const may = open(entry) && record.state === "running" && !this.replied.has(name);
		try {
			board.post(name, { text: `found #${id}#`, ...(to === undefined ? {} : { to }) });
		} catch (error) {
			assert.ok(!may || (mate && !open(mate)), `refused a post that it should take: ${String(error)}`);
			return;
		}
		assert.ok(may, `took a post from ${name}, ${this.replied.has(name) ? "which gave its final reply" : `which is ${record.state}`}`);
		assert.ok(!mate || open(mate), `took a post to ${to}, who reads no more`);
		this.said.push({ id, board: entry?.board?.board ?? "", from: entry?.board?.name ?? "", author: entry?.prompt ?? "", to, reader: mate?.prompt });
	}

	/** A team in which an agent that is done, and that an edit of the script leaves as it is, wrote to a twin that is not. */
	owed(): string | undefined {
		const done = (prompt: string | undefined) => this.s.run.agents.some((agent) => agent.prompt === prompt && agent.state === "done");
		return this.said.find(({ author, reader }) => author.includes(" does ") && reader?.includes("twin") && done(author) && !done(reader))?.board;
	}

	/** The other twins at work on this worker's board. */
	private twinsOf(name: string) {
		const entry = this.entry(name);
		return this.s.run.agents.filter((agent) => agent !== entry && agent.label === "twin" && agent.board?.board === entry?.board?.board && ["live", "queued"].includes(agent.state) && !this.halted.has(agent.seq));
	}

	/** A worker that ended, was stopped or was replaced tries to post; one whose model just broke has no model that could. */
	private postOfEnded(): void {
		const name = this.pick(this.s.workers().map((record) => record.name).filter((name) => this.replied.has(name) || this.s.h.team.get(name)?.state !== "running"));
		if (name !== undefined) this.post(name);
	}

	/** The worker's model reads what was steered into it between two tool calls. */
	read(name: string, count = Number.POSITIVE_INFINITY): void {
		this.s.h.read(name, Math.min(count, this.s.h.steered.get(name)?.length ?? 0));
	}

	/** The model writes its reply; with `late`, Pi hands back what it had not read, and it must reply again. */
	finish(name: string, late: boolean): void {
		const unread = this.s.h.steered.get(name) ?? [];
		this.replied.add(name);
		if (late && unread.length > 0) {
			this.s.h.steered.delete(name);
			this.s.h.late.set(name, unread);
		} else {
			this.read(name);
			this.closed.set(name, [...this.brought(), ...this.said]);
		}
		this.s.call(name).finish("done");
	}

	/** A run that breaks loses its session's queue, as Pi's does; the team's record has what was unread. Pi keeps what the model had written. */
	async fail(name: string, error: Error): Promise<void> {
		this.s.h.transcripts.set(name, [...(this.s.h.transcripts.get(name) ?? []), { role: "assistant", content: [{ type: "text", text: "a draft that broke off" }], stopReason: "error" }]);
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
		// A check or a gate has no board: most often it just ends, and lets the twins join.
		if (roll < 0.8 && !this.entry(name)?.board) this.finish(name, false);
		else if (roll < 0.05) this.postOfEnded();
		else if (roll < 0.55) this.post(name);
		else if (roll < 0.72) this.read(name, 1 + Math.floor(next() * 3));
		else if (roll < 0.84) {
			// What a run that is resumed later needs: an agent that ends and had written to a twin.
			const twin = this.tag === "old" ? this.pick(this.twinsOf(name)) : undefined;
			if (twin) this.post(name, twin.seq);
			this.finish(name, next() < 0.5);
		}
		else if (roll < 0.87) await this.fail(name, new Error("the model broke"));
		else if (roll < 0.93) await this.fail(name, LIMIT);
		else {
			const seq = this.entry(name)?.seq ?? 0;
			const stops = roll >= 0.97;
			const asked = stops ? s.run.controls.stopAgent(seq) : s.run.controls.restartAgent(seq);
			if (stops) this.halted.add(seq);
			// Refused, as a restart in a drain is, it leaves the worker and its queue as they were.
			void asked.then((refused) => { if (refused === undefined) s.h.steered.delete(name); });
			// Before the run hears of it: from that worker, and to that agent.
			if (next() < 0.5) this.post(name);
			const mate = this.pick(s.live().filter((other) => this.entry(other)?.board?.board === this.entry(name)?.board?.board));
			if (mate !== undefined && this.entry(name)?.board) this.post(mate, seq);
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
		for (const { prompt, state, result: reply } of this.s.run.agents) if (state === "done") assert.equal(reply, "done", `${prompt} has a result that is not its reply`);
		const all = [...this.brought(), ...this.said];
		const seen = result(this.s);
		const chats: string[][] = [];
		for (const { name, task } of this.s.workers()) {
			const board = TEAMS.find((team) => task.startsWith(team)) ?? "";
			const mine = (post: Said | undefined) => post?.board === board && post.author !== task && (post.reader === undefined || post.reader === task);
			const got = idsIn(userTexts(this.s.h.transcripts.get(name) ?? []));
			assert.equal(new Set(got).size, got.length, `${name} read a post twice: ${got.join(" ")}`);
			for (const id of got) assert.ok(mine(all.find((post) => post.id === id)), `${name} (${task}) read ${id}, which is not for it`);
			// A run that was stopped has no result: there the chats, and the order of what was said in it, must agree.
			for (const list of [...chats, this.said.map(({ id }) => id), ...(seen ? [idsIn((seen[board] ?? []).map(({ text }) => text))] : [])]) {
				assert.deepEqual(got.filter((id) => list.includes(id)), list.filter((id) => got.includes(id)), `${name} read posts in another order than a teammate or the script`);
			}
			chats.push(got);
			if (this.s.h.team.get(name)?.swarmBoard === undefined) continue;
			// The agent that a post is for can have lost its name in an edited resume: then no one reads it.
			const known = this.s.run.agents.find((agent) => agent.prompt === task)?.board?.name;
			const due = (this.closed.get(name) ?? []).filter((post) => mine(post) && (post.to === undefined || post.to === known)).map((post) => post.id);
			assert.deepEqual(due.filter((id) => !got.includes(id)), [], `${name} (${task}) ended without posts that were for it`);
		}
		if (!seen) return;
		for (const board of TEAMS) assert.deepEqual(new Set((seen[board] ?? []).map((post) => JSON.stringify(post))), new Set(asPosts(all, board).map((post) => JSON.stringify(post))), "the script's posts");
		assert.deepEqual(seen.none, []);
	}
}

/** The boards as the script saw them at its end; none when the run was stopped before it. */
const result = (s: Run): Record<string, Array<{ from: string; to: string | null; text: string }>> | undefined => JSON.parse(readFileSync(join(s.dir, "swarm-test.json"), "utf8")).result;
const asPosts = (said: readonly Said[], board: string) => said.filter((post) => post.board === board).map(({ id, from, to }) => ({ from, to: to ?? null, text: `found #${id}#` }));

async function play(s: Run, next: () => number, tag: string, end: "finish" | "drain" | "stop", old: readonly Said[] = []): Promise<Play> {
	const game = new Play(s, next, tag, old);
	const done = s.run.start();
	await until(() => s.live().length > 0 || s.run.endedAt !== undefined, "a first worker");
	const cut = Math.floor(next() * STEPS);
	for (let step = 0; step < STEPS && s.run.endedAt === undefined; step++) {
		if (step === cut && end === "drain") s.run.drain("enough");
		// A run that is resumed later stops where that is hard: an agent that is done wrote to a twin that is not.
		if (end === "stop" && (tag === "old" ? step === STEPS - 1 || (game.owed() !== undefined && next() < 0.6) : step === cut)) void s.run.stop("the user stopped it");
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
			const s = clocked(script(), { config: { maxConcurrent: 4 + (seed % 4) } });
			try {
				const game = await play(s, next, "p", end);
				game.check();
				if (end !== "stop") assert.ok(result(s), "the script ended");
			} catch (error) {
				throw new Error(`seed ${seed}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
			} finally { await s.cleanup(); }
		}
	});
}

test("resumed runs, also of edited scripts, bring the posts of finished agents once and to the same readers, and drop those of agents that run again", async () => {
	let brought = 0, direct = 0, lost = 0;
	for (let seed = 1; seed <= SEEDS; seed++) {
		const next = random(seed * 104_729);
		const config = { maxConcurrent: 4 + (seed % 4) };
		let calls: Calls = [], before: Said[] = [], edited = "";
		// The run, its resume that is stopped too, and the resume of that one.
		for (const [version, tag] of ["old", "mid", "new"].entries()) {
			// The names of the twins leave the journal in the middle run, or stay in it.
			const s = clocked(script(edited, version, version === 1 && seed % 2 === 0 ? "other" : "twin"), { config, ...(version > 0 ? { deps: { replay: new Replay("swarm-old", calls) } } : {}) });
			try {
				const game = await play(s, next, tag, version === 2 ? "finish" : "stop", before);
				game.check();
				const agents = s.run.agents, reused = agents.filter((agent) => agent.replay === "reused").map((agent) => agent.prompt ?? "");
				const done = calls.filter((call) => call.state === "done").map((call) => call.key.hash);
				assert.ok(agents.every((agent) => agent.replay !== "reused" || done.includes(agent.key?.hash ?? "")), "only what was done is reused");
				if (edited === "") assert.ok(agents.every((agent) => agent.replay === "reused" || !done.includes(agent.key?.hash ?? "")), "all that was done is reused");
				assert.deepEqual(new Set(game.brought().map(({ id }) => id)), new Set(before.filter(({ author }) => reused.includes(author)).map(({ id }) => id)), "the posts that the journal brought");
				for (const { key, label, board } of agents) {
					const old = calls.find((call) => call.key.seq === key?.seq);
					if (old?.board && old.label === label) assert.equal(board?.name, old.board.name, "an agent keeps its name");
				}
				const names = new Set(calls.map((call) => call.board && `${call.board.board} ${call.board.name}`));
				brought += game.brought().length;
				direct += game.brought().filter(({ reader }) => reader?.includes("twin") && !reused.includes(reader)).length;
				lost += game.brought().filter(({ board, to }) => to !== undefined && !names.has(`${board} ${to}`)).length;
				if (version === 2) break;
				before = [...game.brought(), ...game.said];
				if (version === 0) edited = seed % 4 === 1 ? "" : game.owed() ?? "red";
				const read = readJournal(readFileSync(join(s.dir, "swarm-test.json"), "utf8"));
				assert.ok(read.ok);
				calls = read.journal.calls;
			} catch (error) {
				throw new Error(`seed ${seed}, run ${tag}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
			} finally { await s.cleanup(); }
		}
	}
	assert.ok(brought > SEEDS && direct > SEEDS / 10 && lost > 0, `the seeds brought only ${brought} posts, ${direct} of them to one twin that ran again, ${lost} to a name that the journal has no agent for`);
});
