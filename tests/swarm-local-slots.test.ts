/**
 * The local model's limit of 2 live agents across every run and session on
 * the machine (M2): a ticket file for each claim in one shared folder, served
 * in ticket order, with claims of dead processes freed. A model of the
 * protocol runs every interleaving a random scheduler finds, with crashes,
 * over a folder whose listing is not atomic; real processes check it too.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ClaimId, claimId, LocalSlots, machineSlots, ownerAlive, protocol, type SlotOp } from "../lib/swarm/local-slots.ts";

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

function folder() {
	const dir = mkdtempSync(join(tmpdir(), "swarm-slots-"));
	return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a claim that fails part way (a full disk) leaves no file that would make every other claim wait (review M2 round 1, L1)", () => {
	const f = folder();
	try {
		let failTicket = true;
		const faulty = new LocalSlots(f.dir, 2, { apply: (dir, op, real) => {
			if (failTicket && op.kind === "create" && op.name.startsWith("ticket-")) throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
			return real(dir, op);
		} });
		assert.throws(() => faulty.ask("r:1"), /no space left on device/);
		assert.deepEqual(readdirSync(f.dir), [], "the choosing file is gone");
		const other = new LocalSlots(f.dir, 2, { pid: process.ppid });
		assert.equal(other.ask("q:1"), true, "another claim is not held back");
		other.releaseAll();
		failTicket = false;
		assert.equal(faulty.ask("r:1"), true, "the key can claim again");
		faulty.releaseAll();
	} finally { f.done(); }
});

test("two claims hold, a third waits, and a release lets it in, across processes", () => {
	const f = folder();
	try {
		const dead = new Set<number>();
		const alive = (id: ClaimId) => !dead.has(id.pid);
		const one = new LocalSlots(f.dir, 2, { pid: 101, start: "1", alive });
		const two = new LocalSlots(f.dir, 2, { pid: 102, start: "1", alive });
		assert.equal(one.ask("run-a:1"), true);
		assert.equal(two.ask("run-b:1"), true);
		assert.equal(two.ask("run-b:2"), false, "a third claim waits");
		assert.equal(one.ask("run-a:2"), false, "and so does a fourth, behind it");
		one.release("run-a:1");
		assert.equal(one.ask("run-a:2"), false, "tickets are served in order: run-b:2 came first");
		assert.equal(two.ask("run-b:2"), true);
		assert.equal(one.ask("run-a:2"), false);
		assert.equal(two.ask("run-b:2"), true, "a held claim stays held");
		two.release("run-b:1");
		assert.equal(one.ask("run-a:2"), true);
		one.releaseAll();
		two.releaseAll();
		assert.deepEqual(readdirSync(f.dir), []);
	} finally { f.done(); }
});

test("claims of a process that died are freed, and a reused pid with another start time counts as dead", () => {
	const f = folder();
	try {
		const dead = new Set<string>();
		const alive = (id: ClaimId) => !dead.has(`${id.pid}.${id.start}`);
		const crashed = new LocalSlots(f.dir, 2, { pid: 7, start: "100", alive });
		assert.equal(crashed.ask("a"), true);
		assert.equal(crashed.ask("b"), true);
		const next = new LocalSlots(f.dir, 2, { pid: 8, start: "1", alive });
		assert.equal(next.ask("c"), false);
		dead.add("7.100");
		assert.equal(next.ask("c"), true, "the dead claims no longer count");
		assert.equal(readdirSync(f.dir).filter((name) => name.includes(".100.")).length, 0, "and their files are gone");
		const self = claimId(process.pid, "1", "n");
		assert.equal(ownerAlive(self, () => "1"), true);
		assert.equal(ownerAlive(self, () => "2"), false, "same pid, another start: a reused pid");
		assert.equal(ownerAlive(claimId(2 ** 22 + 12345, "1", "n"), () => undefined), false, "no such process");
	} finally { f.done(); }
});

/** One simulated process: its claim's generator, run one folder operation per step. */
interface Proc { id: string; pid: number; phase: "idle" | "begin" | "check" | "held" | "crashed"; gen?: Generator<SlotOp, unknown, unknown>; ticket?: number; listing?: { seen: string[]; after: string | undefined; out: string[] }; pendingInput?: unknown; entered: number }

/** A name's place in a listing: a hash, as a hashed directory (ext4's htree) orders names, not their text. */
function place(name: string): number {
	let hash = 0x811c9dc5;
	for (let index = 0; index < name.length; index++) hash = Math.imul(hash ^ name.charCodeAt(index), 0x01000193) >>> 0;
	return hash;
}

/**
 * Runs the protocol of several processes over an in-memory folder, one
 * operation of one process at a time, in the order `next` picks. A listing
 * reads one name per step, in hash order, from the folder as it is then, as a
 * directory read does: names added behind it or removed ahead of it are missed.
 */
function simulate(seed: number, procs: number, slots: number, steps: number): { violations: string[]; entered: number; crashes: number } {
	const next = random(seed);
	const files = new Set<string>();
	const dead = new Set<number>();
	const violations: string[] = [];
	const alive = (id: ClaimId) => !dead.has(id.pid);
	let pids = 0;
	let entered = 0;
	let crashes = 0;
	const fresh = (): Proc => { pids++; return { id: claimId(pids, "1", (seed * 7919 + pids).toString(36)).text, pid: pids, phase: "idle", entered: 0 }; };
	const all: Proc[] = Array.from({ length: procs }, fresh);
	const apply = (op: SlotOp): unknown => {
		if (op.kind === "create") { if (files.has(op.name)) return false; files.add(op.name); return true; }
		if (op.kind === "remove") { files.delete(op.name); return undefined; }
		return undefined;
	};
	const advance = (proc: Proc) => {
		if (proc.listing) {
			const after = proc.listing.after;
			const following = [...files].sort((a, b) => place(a) - place(b)).find((name) => after === undefined || place(name) > place(after));
			if (following === undefined) { const out = proc.listing.out; proc.listing = undefined; proc.pendingInput = out; return; }
			proc.listing.after = following;
			proc.listing.out.push(following);
			return;
		}
		const result = proc.gen!.next(proc.pendingInput);
		proc.pendingInput = undefined;
		if (result.done) {
			if (proc.phase === "begin") { proc.ticket = result.value as number; proc.phase = "check"; proc.gen = protocol.check(proc.id, proc.ticket, slots, alive); }
			else if (proc.phase === "check") {
				if (result.value === true) { proc.phase = "held"; proc.entered++; entered++; }
				else proc.gen = protocol.check(proc.id, proc.ticket!, slots, alive);
			}
			return;
		}
		const op = result.value;
		if (op.kind === "list") proc.listing = { seen: [], after: undefined, out: [] };
		else proc.pendingInput = apply(op);
	};
	for (let step = 0; step < steps; step++) {
		const pick = Math.floor(next() * all.length);
		const proc = all[pick]!;
		const roll = next();
		// A crash leaves the process's files behind; a new process (a new pid) takes its place.
		if (roll < 0.002) { dead.add(proc.pid); all[pick] = fresh(); crashes++; continue; }
		// Idle processes come back now and then, so the line is often short and new claims race each other.
		if (proc.phase === "idle") { if (roll < 0.15) { proc.phase = "begin"; proc.gen = protocol.begin(proc.id); } continue; }
		if (proc.phase === "held") {
			if (roll < 0.25) { for (const op of protocol.release(proc.id, proc.ticket!)) apply(op); proc.phase = "idle"; proc.ticket = undefined; }
		} else advance(proc);
		const holders = all.filter((each) => each.phase === "held").length;
		if (holders > slots) violations.push(`seed ${seed} step ${step}: ${holders} hold a slot`);
	}
	return { violations, entered, crashes };
}

test("no interleaving of claims, releases and crashes lets more than the limit hold a slot (property)", () => {
	const violations: string[] = [];
	let entered = 0;
	let crashes = 0;
	for (let seed = 1; seed <= 400; seed++) {
		const run = simulate(seed, 2 + (seed % 4), 1 + (seed % 2), 3_000);
		violations.push(...run.violations);
		entered += run.entered;
		crashes += run.crashes;
	}
	assert.deepEqual(violations.slice(0, 5), []);
	// The walk must reach the slots often, crash often, and so test the protocol rather than an idle folder.
	assert.ok(entered > 10_000, `only ${entered} entries`);
	assert.ok(crashes > 1_000, `only ${crashes} crashes`);
});

/** Runs each step of `order`: a process name, which takes that process one folder operation further, its listing whole. */
function interleave(order: string, procs: Record<string, string>, slots: number): Record<string, boolean | undefined> {
	const files = new Set<string>();
	const state = Object.fromEntries(Object.entries(procs).map(([key, id]) => [key, { id, gen: protocol.begin(id) as Generator<SlotOp, unknown, unknown>, input: undefined as unknown, ticket: 0, held: undefined as boolean | undefined, checking: false }]));
	for (const key of order) {
		const proc = state[key]!;
		const step = proc.gen.next(proc.input);
		if (step.done) {
			if (!proc.checking) { proc.ticket = step.value as number; proc.checking = true; proc.gen = protocol.check(proc.id, proc.ticket, slots, () => true); proc.input = undefined; }
			else proc.held = step.value as boolean;
			continue;
		}
		const op = step.value;
		proc.input = op.kind === "list" ? [...files] : op.kind === "create" ? (files.has(op.name) ? false : (files.add(op.name), true)) : (files.delete(op.name), undefined);
	}
	return Object.fromEntries(Object.entries(state).map(([key, proc]) => [key, proc.held]));
}

test("a claim that is still choosing makes the others wait: it may get the same ticket (bakery)", () => {
	// b lists before a's ticket exists; a then takes its ticket and checks while b still chooses.
	const procs = { a: claimId(2, "1", "a").text, b: claimId(1, "1", "b").text };
	// b: create choosing, list. a: create choosing, list, create ticket 1, remove choosing, end begin, list, list, decide.
	const early = interleave("bb" + "a".repeat(8), procs, 1);
	assert.equal(early.a, false, "a must not decide while b chooses");
	// b then takes ticket 1 too (its listing saw no ticket), and wins the tie by its id.
	const after = interleave("bb" + "a".repeat(8) + "b".repeat(6), procs, 1);
	assert.equal(after.b, true);
	assert.equal(after.a, false, "never both");
});

/** One check of claim `id` with ticket `ticket`, fed the two listings it asks for. */
function checkWith(id: string, ticket: number, first: string[], second: string[]): boolean {
	const steps = protocol.check(id, ticket, 1, () => true);
	assert.deepEqual(steps.next().value, { kind: "list" });
	assert.deepEqual(steps.next(first).value, { kind: "list" });
	const end = steps.next(second);
	assert.equal(end.done, true);
	return end.value as boolean;
}

test("a check uses both listings: a name one listing missed while it changed shows in the other", () => {
	const a = claimId(2, "1", "a").text;
	const b = claimId(1, "1", "b").text;
	// b went from choosing to ticket 1 during the second listing, which missed both names.
	assert.equal(checkWith(a, 2, [`choosing-${b}`, `ticket-2-${a}`], [`ticket-2-${a}`]), false);
	// b's ticket came in behind the first listing's cursor.
	assert.equal(checkWith(a, 2, [`ticket-2-${a}`], [`ticket-1-${b}`, `ticket-2-${a}`]), false);
	assert.equal(checkWith(a, 2, [`ticket-2-${a}`], [`ticket-2-${a}`]), true);
	assert.equal(checkWith(a, 1, [`ticket-2-${b}`, `ticket-1-${a}`], [`ticket-2-${b}`, `ticket-1-${a}`]), true, "a ticket behind does not count");
});

test("the protocol lets every live process in over time: nobody waits forever behind a crash", () => {
	// No crashes here (rate set by the seeds whose first rolls stay above 0.01 is not enough), so check progress directly.
	const f = folder();
	try {
		const dead = new Set<number>();
		const procs = [1, 2, 3, 4, 5].map((pid) => new LocalSlots(f.dir, 2, { pid, start: "1", alive: (id) => !dead.has(id.pid) }));
		const held = procs.map((slots, index) => slots.ask(`k${index}`));
		assert.deepEqual(held, [true, true, false, false, false]);
		dead.add(1);
		dead.add(2);
		assert.equal(procs[2]!.ask("k2"), true);
		assert.equal(procs[3]!.ask("k3"), true);
		assert.equal(procs[4]!.ask("k4"), false);
		procs[2]!.release("k2");
		assert.equal(procs[4]!.ask("k4"), true);
	} finally { f.done(); }
});

test("real processes contending for the folder never hold more than two slots at once", { timeout: 60_000 }, async () => {
	const f = folder();
	try {
		const worker = join(import.meta.dirname, "support", "swarm-slot-contender.ts");
		const runs = await Promise.all([1, 2, 3, 4, 5].map((n) => new Promise<string>((resolve, reject) => {
			const child = spawn(process.execPath, [worker, f.dir, String(n), "15"], { stdio: ["ignore", "pipe", "inherit"] });
			let out = "";
			child.stdout.on("data", (chunk: Buffer) => { out += String(chunk); });
			child.on("error", reject);
			child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`contender ${n} exited ${code}`))));
		})));
		const events = runs.flatMap((out) => out.trim().split("\n").filter(Boolean).map((line) => line.split(" ")))
			.map(([kind, at]) => ({ kind, at: BigInt(at ?? "0") })).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.kind === "out" ? -1 : 1));
		let holding = 0;
		let most = 0;
		for (const event of events) {
			holding += event.kind === "in" ? 1 : -1;
			most = Math.max(most, holding);
		}
		assert.equal(events.filter((event) => event.kind === "in").length, 75, "every contender got in each time");
		assert.ok(most <= 2, `${most} held a slot at once`);
		assert.deepEqual(readdirSync(f.dir), []);
	} finally { f.done(); }
});

test("a run's machine slots take each local model's own line and limit, free a job's claim in its line, and give up the rest at the run's end (owner, 2026-12-17)", () => {
	const dir = mkdtempSync(join(tmpdir(), "swarm-lines-"));
	try {
		const lines = new Map<string, LocalSlots>();
		const asked: string[] = [];
		const slotsFor = (model: string, slots: number) => {
			asked.push(`${model}:${slots}`);
			if (!lines.has(model)) lines.set(model, new LocalSlots(join(dir, encodeURIComponent(model)), slots));
			return lines.get(model) as LocalSlots;
		};
		const run = machineSlots(slotsFor, "r1");
		assert.equal(run.ask(1, "local/a", 1), true);
		assert.equal(run.ask(2, "local/a", 1), false, "local/a holds one at a time");
		assert.equal(run.ask(3, "local/b", 2), true, "local/b has its own line");
		assert.deepEqual(asked, ["local/a:1", "local/a:1", "local/b:2"]);
		const files = (model: string) => readdirSync(join(dir, encodeURIComponent(model)));
		run.release(3);
		assert.deepEqual(files("local/b"), [], "the job's claim went from its own line");
		assert.ok(files("local/a").length > 0);
		run.end();
		assert.deepEqual(files("local/a"), [], "the run's end gives up its held and waiting claims");
		const broken = machineSlots(() => { throw new Error("no folder"); }, "r2");
		assert.match(String(broken.ask(1, "local/c", 1)), /local slot folder for local\/c can't be used: no folder/);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("each check uses the lowest limit that a live claim in the folder declared, so a lowered limit applies at once (review local, 4)", () => {
	const f = folder();
	try {
		const alive = () => true;
		const wide = new LocalSlots(f.dir, 4, { pid: 201, start: "1", alive });
		const narrow = new LocalSlots(f.dir, 2, { pid: 202, start: "1", alive });
		for (const job of [1, 2, 3]) assert.equal(wide.ask(`b:${job}`), true, "3 of 4 while no claim declares less");
		assert.equal(narrow.ask("a:1"), false, "3 ahead of a limit of 2");
		assert.equal(wide.ask("b:4"), false, "a live claim declared 2, so the wide run gets no fourth slot");
		for (const job of [1, 2, 3]) wide.release(`b:${job}`);
		wide.release("b:4");
		assert.equal(narrow.ask("a:1"), true);
		assert.equal(wide.ask("b:5"), true, "2 of 2: one ahead");
		assert.equal(wide.ask("b:6"), false, "the narrow claim still holds the limit at 2");
		narrow.releaseAll();
		assert.equal(wide.ask("b:6"), true, "with the narrow claim gone, the wide limit is back");
		wide.releaseAll();
		assert.deepEqual(readdirSync(f.dir), []);
	} finally { f.done(); }
});

test("a corrupt claim file with a .0 limit suffix is removed as malformed and does not block slots (review local recheck)", () => {
	const f = folder();
	try {
		writeFileSync(join(f.dir, "ticket-1-201.1.abc.0"), "");
		const slots = new LocalSlots(f.dir, 2, { pid: 202, start: "1", alive: () => true });
		assert.equal(slots.ask("r:1"), true);
		assert.ok(!readdirSync(f.dir).includes("ticket-1-201.1.abc.0"), "corrupt .0 claim must be removed");
		slots.releaseAll();
		assert.deepEqual(readdirSync(f.dir), []);
	} finally { f.done(); }
});
