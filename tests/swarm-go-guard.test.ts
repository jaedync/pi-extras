/**
 * The Go window guard (M4): the measured OpenCode reading plus the swarm
 * units the machine's ledger has since it, or the ledger alone, against the
 * limit; and a run's gate, which fails closed when the ledger can't be read.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GoLedger, LEDGER_WINDOW_MS } from "../lib/swarm/go-ledger.ts";
import { fileReading, freshest, goUse, guardRefusal, RunGoGate, storeReading, useText, wouldPassPct } from "../lib/swarm/go-guard.ts";

const T0 = Date.UTC(2026, 11, 17, 5, 0, 0);
const MIN = 60_000;
const GUARD = { windowUnits: 12, maxPct: 90, perAgent: 0.12 };

function folder() {
	const dir = mkdtempSync(join(tmpdir(), "swarm-go-guard-"));
	return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("the store's reading is OpenCode's rolling window at its own time; exhausted reads 100", () => {
	const snapshot = { atMs: T0, source: "poll" as const, entries: [
		{ key: "weekly", label: "wk", usedPct: 50, windowSeconds: 7 * 86400 },
		{ key: "rolling", label: "5h", usedPct: 34, windowSeconds: 5 * 3600, resetMs: T0 + 3_600_000, sampledMs: T0 - MIN },
	] };
	assert.deepEqual(storeReading(snapshot as never), { pct: 34, atMs: T0 - MIN, resetMs: T0 + 3_600_000, source: "OpenCode's usage reading" });
	const out = { ...snapshot, entries: [{ key: "rolling", label: "5h", exhausted: true, windowSeconds: 5 * 3600 }] };
	assert.equal(storeReading(out as never)?.pct, 100);
	assert.equal(storeReading(undefined), undefined);
	assert.equal(storeReading({ atMs: T0, source: "poll", entries: [] } as never), undefined);
});

test("the usage tool's file gives its Go rolling reading; a missing or broken file gives none", () => {
	const dir = mkdtempSync(join(tmpdir(), "swarm-go-file-"));
	try {
		const file = join(dir, "window-readings.json");
		assert.equal(fileReading(file), undefined);
		writeFileSync(file, "{ not json");
		assert.equal(fileReading(file), undefined);
		writeFileSync(file, JSON.stringify({ "opencode-go|rolling": { pct: 12, resetMs: T0 + MIN, atMs: T0 - MIN }, "anthropic|five_hour": { pct: 80, resetMs: T0, atMs: T0 } }));
		assert.deepEqual(fileReading(file), { pct: 12, atMs: T0 - MIN, resetMs: T0 + MIN, source: "the usage tool's last reading" });
		writeFileSync(file, JSON.stringify({ "opencode-go|rolling": { pct: "12", resetMs: T0, atMs: T0 } }));
		assert.equal(fileReading(file), undefined);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the freshest reading wins, unless its window has reset or it is from the future", () => {
	const a = { pct: 10, atMs: T0 - 10 * MIN, resetMs: T0 + MIN, source: "a" };
	const b = { pct: 20, atMs: T0 - MIN, resetMs: T0 + MIN, source: "b" };
	assert.equal(freshest(T0, [a, b, undefined])?.source, "b");
	assert.equal(freshest(T0, [a, { ...b, resetMs: T0 - 1 }])?.source, "a");
	assert.equal(freshest(T0, [{ ...b, atMs: T0 + 10 * MIN }]), undefined);
	// With no reset time, a reading holds for one window.
	assert.equal(freshest(T0, [{ pct: 5, atMs: T0 - LEDGER_WINDOW_MS - 1, source: "c" }]), undefined);
	assert.equal(freshest(T0, [{ pct: 5, atMs: T0 - MIN, source: "c" }])?.source, "c");
});

test("use is the reading plus swarm units since it, or the swarm units of the last 5 hours, whichever is higher", () => {
	const f = folder();
	try {
		const ledger = new GoLedger(f.dir, { pid: 1, alive: () => true });
		ledger.spend("r1", 1.2, T0 - 2 * 3_600_000);
		ledger.spend("r1", 0.6, T0 - 5 * MIN);
		ledger.reserve("r1", 0.24, T0 - 5 * MIN);
		const reading = { pct: 30, atMs: T0 - 10 * MIN, resetMs: T0 + 3_600_000, source: "OpenCode's usage reading" };
		const use = goUse(ledger, reading, 12, T0);
		assert.equal(use.sinceUnits, 0.6);
		assert.ok(Math.abs(use.windowSwarmUnits - 1.8) < 1e-9);
		assert.equal(use.usedPct, 35);
		assert.equal(use.reserved, 0.24);
		// No reading: the swarm's own 5 hours (1.8 units of 12 = 15%).
		assert.ok(Math.abs(goUse(ledger, undefined, 12, T0).usedPct - 15) < 1e-9);
		// A low reading taken before most of the swarm's spend: the ledger's 5 hours wins.
		assert.ok(Math.abs(goUse(ledger, { ...reading, pct: 1, atMs: T0 - MIN }, 12, T0).usedPct - 15) < 1e-9);
	} finally { f.done(); }
});

test("a Go agent may start only while the use, what live agents hold back and its own estimate stay within the limit", () => {
	const use = { usedPct: 87, sinceUnits: 0, windowSwarmUnits: 0, reserved: 0.12 };
	// 87 + 1 (held) + 1 (this agent) = 89: within 90.
	assert.equal(wouldPassPct(use, GUARD), 89);
	assert.equal(guardRefusal(use, GUARD, T0), undefined);
	const over = { ...use, usedPct: 88.5, reading: { pct: 88, atMs: T0 - 2 * MIN, resetMs: Date.UTC(2026, 11, 17, 9, 12), source: "OpenCode's usage reading" } };
	const why = guardRefusal(over, GUARD, T0) ?? "";
	assert.match(why, /^the OpenCode Go 5-hour window would pass 90%: 88\.5% used/);
	assert.match(why, /0\.12 units held for live swarm agents/);
	assert.match(why, /resets at 09:12 UTC/);
});

test("the plan's line names the reading and its age, or says the guard counts only swarm runs", () => {
	const reading = { pct: 34, atMs: T0 - 2 * MIN, resetMs: T0 + 3_600_000, source: "OpenCode's usage reading" };
	const line = useText({ usedPct: 34.5, sinceUnits: 0.06, windowSwarmUnits: 0.3, reserved: 0, reading }, GUARD, T0);
	assert.match(line, /^34\.5% used \(OpenCode's usage reading of 34%, 2 min old, plus 0\.06 swarm units since\)/);
	assert.match(line, /no Go agent starts once one would pass 90%/);
	const bare = useText({ usedPct: 2.5, sinceUnits: 0, windowSwarmUnits: 0.3, reserved: 0 }, GUARD, T0);
	assert.match(bare, /no OpenCode reading/);
	assert.match(bare, /0\.30 units/);
});

test("a run's gate writes its units and live reserve to the ledger, and frees the reserve at its end", () => {
	const f = folder();
	try {
		let now = T0;
		const ledger = new GoLedger(f.dir, { pid: 1, alive: () => true });
		const other = new GoLedger(f.dir, { pid: 2, alive: () => true });
		const gate = new RunGoGate({ run: "r1", ledger, reading: () => undefined, ...GUARD, now: () => now, warn: () => undefined });
		gate.live(3);
		gate.spent(0.5);
		assert.deepEqual(other.totals(T0 - 1, T0), { units: 0.5, reserved: 0.36, runs: 1 });
		now += MIN;
		gate.close();
		assert.deepEqual(other.totals(T0 - 1, now), { units: 0.5, reserved: 0, runs: 1 });
	} finally { f.done(); }
});

test("a gate refuses while the ledger can't be read, and warns once when it can't write", () => {
	const f = folder();
	try {
		const blocked = join(f.dir, "file");
		writeFileSync(blocked, "a file where the folder should be");
		const warnings: string[] = [];
		const gate = new RunGoGate({ run: "r1", ledger: new GoLedger(blocked, { pid: 1, alive: () => true }), reading: () => undefined, ...GUARD, now: () => T0, warn: (text) => warnings.push(text) });
		assert.match(gate.refusal(T0) ?? "", /the Go ledger in .* can't be read/);
		gate.spent(0.1);
		gate.live(1);
		gate.spent(0.1);
		assert.equal(warnings.length, 1);
		assert.match(warnings[0] ?? "", /could not write the Go ledger/);
	} finally { f.done(); }
});

test("a gate with room says nothing; one past the limit says why", () => {
	const f = folder();
	try {
		const ledger = new GoLedger(f.dir, { pid: 1, alive: () => true });
		let pct = 50;
		const gate = new RunGoGate({ run: "r1", ledger, reading: () => ({ pct, atMs: T0 - MIN, resetMs: T0 + 3_600_000, source: "OpenCode's usage reading" }), ...GUARD, now: () => T0, warn: () => undefined });
		assert.equal(gate.refusal(T0), undefined);
		// 89% and one agent's 1% reach the limit, which is still allowed; 90% and 1% pass it.
		pct = 89;
		assert.equal(gate.refusal(T0), undefined);
		pct = 90;
		assert.match(gate.refusal(T0) ?? "", /would pass 90%/);
	} finally { f.done(); }
});

test("the gate holds back one agent's estimate at the peak factor of the time it asks or writes (review M4 round 1, L3)", () => {
	const f = folder();
	try {
		let now = T0;
		const ledger = new GoLedger(f.dir, { pid: 1, alive: () => true });
		const factor = () => (now >= T0 + 10 * MIN ? 2 : 1);
		const reading = () => ({ pct: 85, atMs: T0 - MIN, resetMs: T0 + 3_600_000, source: "OpenCode's usage reading" });
		const gate = new RunGoGate({ run: "r1", ledger, reading, ...GUARD, perAgentAt: (at) => 0.12 * (at >= T0 + 10 * MIN ? 2 : 1), now: () => now, warn: () => undefined });
		gate.live(3);
		assert.ok(Math.abs(ledger.totals(now - LEDGER_WINDOW_MS, now).reserved - 0.36) < 1e-9);
		assert.equal(gate.refusal(now), undefined, "85% + 4% is under 90%");
		now = T0 + 10 * MIN;
		assert.equal(factor(), 2);
		gate.live(3);
		assert.ok(Math.abs(ledger.totals(now - LEDGER_WINDOW_MS, now).reserved - 0.72) < 1e-9);
		assert.match(gate.refusal(now) ?? "", /0\.72 units held for live swarm agents, and 0\.24 for the next agent/, "85% + 8% passes 90%");
	} finally { f.done(); }
});
