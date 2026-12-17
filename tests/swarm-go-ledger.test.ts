/**
 * The machine's ledger of swarm Go units (M4): runs in several processes
 * write their own files in one folder, and every reader sums them, with the
 * reserves of live runs whose owner still runs.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GoLedger, goLedgerDir, LEDGER_WINDOW_MS } from "../lib/swarm/go-ledger.ts";

function folder() {
	const dir = mkdtempSync(join(tmpdir(), "swarm-go-ledger-"));
	return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const T0 = Date.UTC(2026, 11, 17, 5, 0, 0);
const MIN = 60_000;

test("the ledger folder is the machine's state folder", () => {
	assert.equal(goLedgerDir({ XDG_STATE_HOME: "/s" }, "/h"), "/s/pi-extras/swarm/go-ledger");
	assert.equal(goLedgerDir({}, "/h"), "/h/.local/state/pi-extras/swarm/go-ledger");
});

test("two processes' runs add up in one folder, each in its own file", () => {
	const f = folder();
	try {
		const a = new GoLedger(f.dir, { pid: 101, start: "1", alive: () => true });
		const b = new GoLedger(f.dir, { pid: 202, start: "2", alive: () => true });
		a.spend("audit-1a2b", 0.25, T0);
		a.spend("audit-1a2b", 0.25, T0 + 30_000);
		b.spend("scan-3c4d", 1, T0 + MIN);
		b.spend("scan-5e6f", 0.5, T0 + 2 * MIN);
		assert.equal(readdirSync(f.dir).filter((name) => name.endsWith(".json")).length, 3);
		const seenByA = a.totals(T0 - LEDGER_WINDOW_MS, T0 + 3 * MIN);
		const seenByB = b.totals(T0 - LEDGER_WINDOW_MS, T0 + 3 * MIN);
		assert.deepEqual(seenByA, { units: 2, reserved: 0, runs: 3 });
		assert.deepEqual(seenByB, seenByA);
		// A third process that wrote nothing sees the same sum.
		assert.deepEqual(new GoLedger(f.dir, { pid: 303, alive: () => true }).totals(T0 - LEDGER_WINDOW_MS, T0 + 3 * MIN), { units: 2, reserved: 0, runs: 3 });
	} finally { f.done(); }
});

test("units count from the minute that holds the time asked for, never less", () => {
	const f = folder();
	try {
		const a = new GoLedger(f.dir, { pid: 101, alive: () => true });
		const b = new GoLedger(f.dir, { pid: 202, alive: () => true });
		a.spend("r1", 1, T0);
		a.spend("r1", 2, T0 + 10 * MIN + 5_000);
		// From inside the second minute bucket: the bucket counts whole, the earlier one not.
		assert.equal(b.totals(T0 + 10 * MIN + 30_000, T0 + 11 * MIN).units, 2);
		assert.equal(b.totals(T0 + 11 * MIN, T0 + 11 * MIN).units, 0);
		assert.equal(b.totals(T0, T0 + 11 * MIN).units, 3);
	} finally { f.done(); }
});

test("only a live run whose owner still runs holds back units; its units count either way", () => {
	const f = folder();
	try {
		const dead = new Set<number>();
		const alive = (owner: { pid: number }) => !dead.has(owner.pid);
		const a = new GoLedger(f.dir, { pid: 101, alive });
		const b = new GoLedger(f.dir, { pid: 202, alive });
		const reader = new GoLedger(f.dir, { pid: 303, alive });
		a.spend("r1", 0.5, T0);
		a.reserve("r1", 0.1, T0);
		b.reserve("r2", 0.2, T0);
		const both = reader.totals(T0 - 1, T0 + MIN);
		assert.equal(both.units, 0.5);
		assert.ok(Math.abs(both.reserved - 0.3) < 1e-12, String(both.reserved));
		b.close("r2", T0 + MIN);
		assert.equal(reader.totals(T0 - 1, T0 + MIN).reserved, 0.1);
		dead.add(101);
		assert.deepEqual(reader.totals(T0 - 1, T0 + MIN), { units: 0.5, reserved: 0, runs: 2 });
	} finally { f.done(); }
});

test("a reader removes run files and temporary files that no window needs, and skips what is not a run file", () => {
	const f = folder();
	try {
		const a = new GoLedger(f.dir, { pid: 101, alive: () => false });
		a.spend("old", 5, T0);
		const reader = new GoLedger(f.dir, { pid: 202, alive: () => true });
		const later = T0 + LEDGER_WINDOW_MS + 11 * MIN;
		writeFileSync(join(f.dir, ".x.tmp"), "{");
		const old = new Date(T0 - 2 * 3_600_000);
		utimesSync(join(f.dir, ".x.tmp"), old, old);
		writeFileSync(join(f.dir, "junk.1.2.ab.json"), "not json");
		writeFileSync(join(f.dir, "shape.1.2.ab.json"), JSON.stringify({ v: 1, buckets: [[T0, -1]], reserve: 0, closed: false, updatedAt: later }));
		writeFileSync(join(f.dir, "notes.txt"), "hello");
		mkdirSync(join(f.dir, "sub.1.2.ab.json"));
		symlinkSync(join(f.dir, "notes.txt"), join(f.dir, "link.1.2.ab.json"));
		assert.deepEqual(reader.totals(later - LEDGER_WINDOW_MS, later), { units: 0, reserved: 0, runs: 0 });
		const left = readdirSync(f.dir).sort();
		assert.ok(!left.some((name) => name.startsWith("old.")), "the stale run file is gone");
		assert.ok(!left.includes(".x.tmp"), "the stale temporary file is gone");
		assert.ok(left.includes("notes.txt") && left.includes("link.1.2.ab.json"));
	} finally { f.done(); }
});

test("a run whose file can't be written still counts in its own process, and a folder that can't be listed throws", () => {
	const f = folder();
	try {
		const a = new GoLedger(f.dir, { pid: 101, alive: () => true });
		chmodSync(f.dir, 0o500);
		assert.throws(() => a.spend("r1", 0.75, T0), /EACCES/);
		assert.throws(() => a.reserve("r1", 0.25, T0), /EACCES/);
		assert.deepEqual(a.totals(T0 - 1, T0), { units: 0.75, reserved: 0.25, runs: 1 });
		chmodSync(f.dir, 0o700);
		const blocked = join(f.dir, "file");
		writeFileSync(blocked, "a file where the folder should be");
		assert.throws(() => new GoLedger(blocked, { pid: 101, alive: () => true }).totals(T0 - 1, T0), /ENOTDIR/);
	} finally { chmodSync(f.dir, 0o700); f.done(); }
});

test("own runs count from memory, and buckets that left the window are dropped on the next write", () => {
	const f = folder();
	try {
		const a = new GoLedger(f.dir, { pid: 101, alive: () => true });
		a.spend("r1", 1, T0);
		a.spend("r1", 2, T0 + LEDGER_WINDOW_MS + 5 * MIN);
		const now = T0 + LEDGER_WINDOW_MS + 5 * MIN;
		assert.equal(a.totals(now - LEDGER_WINDOW_MS, now).units, 2);
		assert.equal(new GoLedger(f.dir, { pid: 202, alive: () => true }).totals(0, now).units, 2);
	} finally { f.done(); }
});

test("a long-lived Pi forgets its own closed runs once no window needs them", () => {
	const f = folder();
	try {
		const a = new GoLedger(f.dir, { pid: 101, alive: () => true });
		a.spend("r1", 1, T0);
		a.close("r1", T0 + MIN);
		const later = T0 + LEDGER_WINDOW_MS + 20 * MIN;
		assert.deepEqual(a.totals(later - LEDGER_WINDOW_MS, later), { units: 0, reserved: 0, runs: 0 });
		assert.equal(readdirSync(f.dir).filter((name) => name.endsWith(".json")).length, 0, "its file went too");
	} finally { f.done(); }
});
