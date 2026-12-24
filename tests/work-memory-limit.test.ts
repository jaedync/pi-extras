/**
 * The rules that the memory limit of the agent's shell work keeps, for random
 * hosts and random orders of events (lib/work-memory.ts, limitOf). A small model
 * stands in for the kernel: work that would go over the limit first swaps and is
 * then killed, and what others take comes out of the same memory.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { limitOf, type Memory } from "../lib/work-memory.ts";

const GB = 2 ** 30;
const MB = 2 ** 20;
/** The room that is always there, for a shell with an rm. */
const LEAST = 4 * MB;

/** The RAM that a byte in zram takes, as measured: 3.4 GB for 7.7. */
const ZRAM_COST = 0.44;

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
	/** Swap, in zram or on a disk. */
	swapFree: number;
	readonly zram: boolean;
	/** The RAM that zram takes for what is in it. */
	zramHolds = 0;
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
		this.reserve = this.lowest >= 16 * GB && this.random() < 0.7 ? undefined : Math.floor(this.ram * this.random() * 0.3);
		this.zram = this.random() < 0.5;
		this.swapFree = this.random() < 0.5 ? 0 : Math.floor(this.ram * this.random());
		this.othersMove();
	}

	get files(): number { return this.left + this.jobs.reduce((sum, job) => sum + job.files, 0); }
	get held(): number { return this.files + this.jobs.reduce((sum, job) => sum + job.anon, 0); }
	/** What the machine has left, swap not counted. */
	get free(): number {
		return Math.min(this.ram - this.inside - this.outside - this.zramHolds - this.held, (this.cap ?? Infinity) - this.inside - this.held);
	}
	get lowest(): number { return Math.min(this.ram, this.cap ?? Infinity); }
	get kept(): number { return Math.min(this.reserve ?? Math.min(4 * GB, this.lowest / 10), this.lowest / 2); }
	get floor(): number { return Math.min(GB, this.lowest / 4); }
	/** What the work may hold in all, by the rule: all but the reserve, and at least the floor. */
	get fair(): number {
		const ram = this.ram - this.inside - this.outside - this.zramHolds - (this.zram ? Math.min(this.swapFree / 2, this.kept) : 0);
		return Math.max(Math.min(ram, (this.cap ?? Infinity) - this.inside) - this.kept, this.floor);
	}

	some(most: number): number { return Math.floor(this.random() * Math.max(0, most)); }

	step(): void {
		const levels: Memory["levels"] = [
			{ limit: this.ram, held: this.inside + this.outside + this.zramHolds + this.held, zram: this.zram ? this.swapFree : 0 },
			...(this.cap === undefined ? [] : [{ limit: this.cap, held: this.inside + this.held }]),
		];
		this.limit = limitOf({ levels, held: this.held, unwritten: this.unwritten, stuck: this.files, last: this.limit }, this.reserve).limit;
	}

	/** The kernel takes swap first, and then ends the largest job. False when it did. */
	take(bytes: number): boolean {
		const over = Math.max(this.held + bytes - this.limit, bytes - this.free);
		if (over <= 0) return true;
		const swapped = Math.min(over, this.swapFree, this.jobs.reduce((sum, job) => sum + job.anon, 0));
		if (swapped < over) { this.end(this.jobs.indexOf(this.jobs.reduce((most, job) => job.anon > most.anon ? job : most))); return false; }
		this.swapFree -= swapped;
		if (this.zram) this.zramHolds += Math.floor(swapped * ZRAM_COST);
		let rest = swapped;
		for (const job of this.jobs) { const part = Math.min(rest, job.anon); job.anon -= part; rest -= part; }
		return true;
	}

	end(index: number): void { this.left += this.jobs.splice(index, 1)[0]?.files ?? 0; }
	othersMove(): void {
		const ram = this.ram - this.zramHolds - this.held;
		this.inside = this.some(Math.min((this.cap ?? this.ram) - this.held, ram));
		this.outside = this.some(ram - this.inside);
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
	const { limit, held, unwritten, files, fair, free, floor } = host;
	const room = floor / 4;
	assert.ok(Number.isSafeInteger(limit) && limit > 0, "a whole positive number");
	assert.ok(limit >= Math.floor(held + unwritten), "not below what the slice holds");
	const machine = held + Math.max(free, LEAST);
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

/**
 * The RAM that is left at the least, in GB, while work grows to `want`: it swaps its own pages at the limit, and is
 * killed there once swap is full. Not by the formula of limitOf, but by what a machine has.
 */
function leastLeft({ ram, cap, inside, outside = 0, swap, zram, want }: { ram: number; cap?: number; inside: number; outside?: number; swap: number; zram: boolean; want: number }) {
	const grow = 0.125;
	let held = 0;
	let swapped = 0;
	let last = Infinity;
	let least = Infinity;
	let killed = false;
	for (let step = 0; step < 4 * want / grow && !killed; step++) {
		const holds = zram ? swapped * ZRAM_COST : 0;
		const levels = [
			{ limit: ram * GB, held: (inside + outside + holds + held) * GB, zram: zram ? (swap - swapped) * GB : 0 },
			...(cap === undefined ? [] : [{ limit: cap * GB, held: (inside + held) * GB }]),
		];
		last = limitOf({ levels, held: held * GB, unwritten: 0, stuck: 0, last }).limit;
		if (held + swapped < want) held += grow;
		const over = Math.max(0, held - last / GB);
		killed = over > swap - swapped;
		if (!killed) { swapped += over; held -= over; } else held -= grow;
		least = Math.min(least, ram - inside - outside - (zram ? swapped * ZRAM_COST : 0) - held, (cap ?? Infinity) - inside - held);
	}
	return { least, killed, swapped };
}

test("the reserve is left while the work fills swap, also in zram up to twice the reserve, and when it is then killed", () => {
	for (const zram of [true, false]) {
		for (const [want, ends] of [[8, true], [10, true], [20, false]] as const) {
			const { least, killed } = leastLeft({ ram: 16, inside: 6, swap: zram ? 3.2 : 8, zram, want });
			assert.ok(least >= 1.6 - 0.001, `16 GB, work wants ${want}: ${least}`);
			assert.equal(killed, !ends, `${want}`);
		}
		// A host with 40 GB, a user limit of 30, and all of its swap free after a restart.
		for (const want of [10, 16, 30]) {
			const { least } = leastLeft({ ram: 40, cap: 30, inside: 17, outside: 8, swap: zram ? 6 : 8, zram, want });
			assert.ok(least >= 3 - 0.001, `40 GB, work wants ${want}: ${least}`);
		}
	}
	for (let seed = 1; seed <= 1000; seed++) {
		const random = randomOf(seed);
		const ram = 16 + 100 * random();
		const inside = ram * 0.5 * random();
		const swap = ram * 0.4 * random();
		const reserve = Math.min(4, ram / 10);
		// Where the floor does not take from the reserve.
		if (ram - inside - swap / 2 - reserve < 1) continue;
		const { least } = leastLeft({ ram, inside, swap, zram: swap <= 2 * reserve, want: ram * random() });
		assert.ok(least >= reserve - 0.001, `seed ${seed}: ${least} of ${reserve}`);
	}
});

test("work that fits stays in RAM, however large the zram is", () => {
	for (const [ram, inside, swap, want] of [[16, 6, 8, 6], [16, 6, 16, 6], [32, 8, 32, 16]] as const) {
		assert.equal(leastLeft({ ram, inside, swap, zram: true, want }).swapped, 0, `${ram} GB with ${swap} GB of zram`);
	}
});
