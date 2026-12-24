/**
 * The rules that the memory limit of the agent's shell work keeps, for random
 * hosts and random orders of events (lib/work-memory.ts, limitOf). A small model
 * stands in for the kernel: work that would go over the limit first swaps and is
 * then killed, and what others take comes out of the same memory.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { limitOf } from "../lib/work-memory.ts";

const GB = 2 ** 30;
const MB = 2 ** 20;
/** The room that is always there, for a shell with an rm. */
const LEAST = 4 * MB;

/** Numbers in [0, 1) that a seed gives again (mulberry32). */
function randomOf(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
	};
}

interface Job { anon: number; files: number }

class Machine {
	readonly random: () => number;
	readonly ram: number;
	/** A memory.max above the work, on some hosts. */
	readonly cap: number | undefined;
	readonly reserve: number | undefined;
	swapFree: number;
	/** What others hold, under the cap and outside it. */
	inside = 0;
	outside = 0;
	jobs: Job[] = [];
	/** Files that ended jobs left in tmpfs. */
	left = 0;
	unwritten = 0;
	limit = Infinity;

	constructor(seed: number) {
		this.random = randomOf(seed);
		this.ram = Math.floor(2 ** (29 + this.random() * 8));
		this.cap = this.random() < 0.5 ? undefined : Math.max(512 * MB, Math.floor(this.ram * (0.3 + this.random())));
		this.reserve = this.random() < 0.7 ? undefined : Math.floor(this.ram * this.random() * 0.3);
		this.swapFree = this.random() < 0.5 ? 0 : Math.floor(this.ram * this.random());
		this.othersMove();
	}

	get files(): number { return this.left + this.jobs.reduce((sum, job) => sum + job.files, 0); }
	get held(): number { return this.files + this.jobs.reduce((sum, job) => sum + job.anon, 0); }
	/** What the machine has left, swap not counted. */
	get free(): number {
		return Math.min(this.ram - this.inside - this.outside - this.held, (this.cap ?? Infinity) - this.inside - this.held);
	}
	get lowest(): number { return Math.min(this.ram, this.cap ?? Infinity); }
	get kept(): number { return Math.min(this.reserve ?? Math.min(4 * GB, this.lowest / 10), this.lowest / 2); }
	get floor(): number { return Math.min(GB, this.lowest / 4); }
	/** What the work may hold in all, by the rule: all but the reserve, and at least the floor. */
	get fair(): number { return Math.max(this.held + this.free + this.swapFree / 2 - this.kept, this.floor); }

	some(most: number): number { return Math.floor(this.random() * Math.max(0, most)); }

	step(): void {
		const levels = [{ limit: this.ram, held: this.inside + this.outside + this.held }];
		if (this.cap !== undefined) levels.push({ limit: this.cap, held: this.inside + this.held });
		this.limit = limitOf({ levels, swap: this.swapFree, held: this.held, unwritten: this.unwritten, stuck: this.files, last: this.limit }, this.reserve).limit;
	}

	/** The kernel takes swap first, and then ends the largest job. False when it did. */
	take(bytes: number): boolean {
		const over = Math.max(this.held + bytes - this.limit, bytes - this.free);
		if (over <= 0) return true;
		const swapped = Math.min(over, this.swapFree, this.jobs.reduce((sum, job) => sum + job.anon, 0));
		if (swapped < over) { this.end(this.jobs.indexOf(this.jobs.reduce((most, job) => job.anon > most.anon ? job : most))); return false; }
		this.swapFree -= swapped;
		let rest = swapped;
		for (const job of this.jobs) { const part = Math.min(rest, job.anon); job.anon -= part; rest -= part; }
		return true;
	}

	end(index: number): void { this.left += this.jobs.splice(index, 1)[0]?.files ?? 0; }
	othersMove(): void {
		this.inside = this.some(Math.min((this.cap ?? this.ram) - this.held, this.ram - this.held));
		this.outside = this.some(this.ram - this.held - this.inside);
	}

	/** One event of a host that lives. */
	event(): string {
		const job = this.jobs[this.some(this.jobs.length)];
		const pick = this.random();
		if (!job || pick < 0.15) { this.jobs.push({ anon: 0, files: 0 }); return "start"; }
		if (pick < 0.5) { const bytes = this.some(this.lowest / 6); if (this.take(bytes)) job.anon += bytes; return "grow"; }
		if (pick < 0.65) { const bytes = this.some(this.lowest / 12); if (this.take(bytes)) job.files += bytes; return "files"; }
		if (pick < 0.75) { this.end(this.jobs.indexOf(job)); return "end"; }
		if (pick < 0.8) { this.left = 0; return "rm"; }
		if (pick < 0.85) { this.unwritten = this.some(Math.min(this.free, this.limit - this.held)); return "write"; }
		if (pick < 0.95) { this.othersMove(); return "others"; }
		this.limit = Infinity;
		return "reload";
	}
}

/** Every rule that one step keeps, whatever came before it. */
function check(host: Machine, last: number): void {
	const { limit, held, unwritten, files, fair, free, swapFree, floor } = host;
	const room = floor / 4;
	assert.ok(Number.isSafeInteger(limit) && limit > 0, "a whole positive number");
	assert.ok(limit >= Math.floor(held + unwritten), "not below what the slice holds");
	const machine = held + Math.max(free + swapFree / 2, LEAST);
	assert.ok(limit <= Math.max(machine, held + unwritten), "not above what the machine has left");
	assert.ok(limit >= Math.floor(Math.min(fair, machine)), "work that fits may run");
	assert.ok(limit >= Math.floor(Math.min(files + LEAST, machine)), "a shell starts over any files");
	// The reserve is left, but for the floor, a running job whose limit has fallen, and the room once over files.
	const most = Math.max(fair, Math.min(files, fair) + room, files + LEAST, held + unwritten, Math.min(last, held + unwritten + Math.min(room, held - files)));
	assert.ok(limit <= most, "leaves the reserve");
}

test("the limit keeps its rules for any host and any order of events", () => {
	const seen = new Set<string>();
	for (let seed = 1; seed <= 3000; seed++) {
		const host = new Machine(seed);
		const events: string[] = [];
		for (let i = 0; i < 40; i++) {
			const last = host.limit;
			host.step();
			try {
				check(host, last);
			} catch (error) {
				const { random: _, ...state } = host;
				throw new Error(`seed ${seed}, after ${events.join(" ")}: ${JSON.stringify(state)}`, { cause: error });
			}
			const event = host.event();
			events.push(event);
			seen.add(event);
		}
	}
	assert.equal(seen.size, 8, "every event came");
});

test("when no step can free memory, the limit does not rise from step to step, down to the last 4 MB", () => {
	for (let seed = 1; seed <= 3000; seed++) {
		const host = new Machine(seed);
		host.swapFree = 0;
		host.jobs.push({ anon: 0, files: 0 }, { anon: host.some(Math.min(host.free, host.fair)), files: 0 });
		host.step();
		for (let i = 0; i < 20; i++) {
			// The others only take more, and the job takes all that it gets.
			const free = () => Math.max(0, host.free - LEAST);
			host.inside += host.some(free() / 4);
			const job = host.jobs[0] ?? assert.fail();
			job.anon += Math.min(host.some(2 * (host.limit - host.held)), host.limit - host.held, free());
			const last = host.limit;
			host.step();
			assert.ok(host.limit <= last, `seed ${seed}, step ${i}: ${last} to ${host.limit}`);
		}
	}
});
