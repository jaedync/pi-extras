import { after, test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evidenceFiles, evidenceJson, evidenceLines, type EvidenceBudget } from "../lib/status-plus-evidence.ts";

// Two tests write files over 50 MB; left in a tmpfs /tmp, each run's fixtures filled the user's quota.
const fixtures: string[] = [];
const fixture = () => {
	const dir = mkdtempSync(join(tmpdir(), "status-plus-evidence-"));
	fixtures.push(dir);
	return dir;
};
after(() => {
	for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

test("evidence cache reuses unchanged parses and invalidates appends and rewrites", () => {
	const file = join(fixture(), "session.jsonl");
	writeFileSync(file, '{"n":1}\n');
	const first = evidenceLines(file);
	assert.strictEqual(evidenceLines(file), first);
	appendFileSync(file, '{"n":');
	assert.deepEqual(evidenceLines(file), [{ n: 1 }]);
	appendFileSync(file, '2}\n');
	assert.deepEqual(evidenceLines(file), [{ n: 1 }, { n: 2 }]);
	writeFileSync(file, '{"n":3}\n');
	assert.deepEqual(evidenceLines(file), [{ n: 3 }]);
});

test("a JSON projection is kept, and an unchanged file is not parsed or projected again", () => {
	const file = join(fixture(), "index.json");
	writeFileSync(file, JSON.stringify({ records: [{ name: "a", task: "x".repeat(10_000) }] }));
	let projections = 0;
	const keep = (value: any) => { projections++; return value.records.map((r: any) => ({ name: r.name })); };
	const first = evidenceJson(file, undefined, keep);
	assert.deepEqual(first, [{ name: "a" }]);
	assert.strictEqual(evidenceJson(file, undefined, keep), first);
	assert.equal(projections, 1);
	writeFileSync(file, JSON.stringify({ records: [{ name: "b" }] }));
	assert.deepEqual(evidenceJson(file, undefined, keep), [{ name: "b" }]);
	assert.equal(projections, 2);
});

test("directory cache sees later publications and does not keep missing directories", () => {
	const dir = join(fixture(), "children");
	assert.deepEqual(evidenceFiles(dir), []);
	mkdirSync(dir);
	writeFileSync(join(dir, "first.json"), '{}');
	const first = evidenceFiles(dir);
	assert.strictEqual(evidenceFiles(dir), first);
	writeFileSync(join(dir, "second.json"), '{}');
	assert.deepEqual(evidenceFiles(dir), ["first.json", "second.json"]);
});

test("a changed file the walk cannot afford keeps what an earlier walk read, and says it waited", () => {
	const dir = fixture();
	const meta = join(dir, "meta.json");
	writeFileSync(meta, '{"usage":{"cost":1}}');
	assert.deepEqual(evidenceJson(meta, { bytes: 100 }), { usage: { cost: 1 } });
	writeFileSync(meta, '{"usage":{"cost":2.5}}');
	const poor: EvidenceBudget = { bytes: 1 };
	assert.deepEqual(evidenceJson(meta, poor), { usage: { cost: 1 } });
	assert.equal(poor.deferred, true);
	assert.deepEqual(evidenceJson(meta, { bytes: 100 }), { usage: { cost: 2.5 } });

	const session = join(dir, "session.jsonl");
	writeFileSync(session, '{"n":1}\n');
	assert.deepEqual(evidenceLines(session, { bytes: 100 }), [{ n: 1 }]);
	appendFileSync(session, '{"n":2}\n');
	const broke: EvidenceBudget = { bytes: 1 };
	assert.deepEqual(evidenceLines(session, broke), [{ n: 1 }]);
	assert.equal(broke.deferred, true);
	assert.deepEqual(evidenceLines(session, { bytes: 100 }), [{ n: 1 }, { n: 2 }]);
});

test("a transcript is read on from where the last read stopped, and from the start after a rewrite", () => {
	const file = join(fixture(), "session.jsonl");
	writeFileSync(file, `${JSON.stringify({ n: 1, pad: "x".repeat(1000) })}\n`);
	const first = evidenceLines(file, { bytes: 2000 }) as Array<{ n: number }>;
	appendFileSync(file, '{"n":2}\n');
	const budget: EvidenceBudget = { bytes: 100 };
	const next = evidenceLines(file, budget) as Array<{ n: number }>;
	assert.deepEqual(next.map((record) => record.n), [1, 2]);
	assert.equal(budget.bytes, 100 - 8);
	assert.strictEqual(next[0], first[0]);
	// Same file, longer, but not an append: the bytes before the old end changed.
	writeFileSync(file, `${JSON.stringify({ n: 3, pad: "y".repeat(1000) })}\n{"n":4}\n{"n":5}\n`);
	assert.deepEqual((evidenceLines(file) as Array<{ n: number }>).map((record) => record.n), [3, 4, 5]);
});

test("a last line with no newline yet counts once it parses, and only once", () => {
	const file = join(fixture(), "session.jsonl");
	writeFileSync(file, '{"n":1}');
	assert.deepEqual(evidenceLines(file), [{ n: 1 }]);
	appendFileSync(file, '\n{"n":2}\n');
	assert.deepEqual(evidenceLines(file), [{ n: 1 }, { n: 2 }]);
});

test("a rewrite in place that keeps the bytes before the old end is still read from the start", () => {
	const file = join(fixture(), "session.jsonl");
	const line = JSON.stringify({ n: 2, pad: "z".repeat(100) });
	writeFileSync(file, `{"type":"session","v":1}\n${line}\n`);
	const values = () => (evidenceLines(file) as Array<{ v?: number; n?: number }>).map((record) => record.v ?? record.n);
	assert.deepEqual(values(), [1, 2]);
	writeFileSync(file, `{"type":"session","v":9}\n${line}\n{"n":3}\n`);
	assert.deepEqual(values(), [9, 2, 3]);
});

test("what a new process cannot read is not read here either: deleted files", () => {
	const dir = fixture();
	const session = join(dir, "session.jsonl");
	writeFileSync(session, '{"n":1}\n');
	assert.deepEqual(evidenceLines(session), [{ n: 1 }]);
	unlinkSync(session);
	assert.equal(evidenceLines(session), undefined);

	const meta = join(dir, "meta.json");
	writeFileSync(meta, '{"usage":{"cost":1}}');
	assert.deepEqual(evidenceJson(meta), { usage: { cost: 1 } });
	// Caught mid-write: the earlier value stays.
	writeFileSync(meta, '{"usage":');
	assert.deepEqual(evidenceJson(meta), { usage: { cost: 1 } });
	unlinkSync(meta);
	assert.equal(evidenceJson(meta), undefined);

});

test("a transcript over 50 MB is read 50 MB a pass, and a line longer than a pass is skipped", () => {
	const file = join(fixture(), "child.jsonl");
	const big = (n: number) => `${JSON.stringify({ n, text: "x".repeat(26 * 1024 * 1024) })}\n`;
	writeFileSync(file, `{"n":1}\n`);
	appendFileSync(file, big(2));
	appendFileSync(file, big(3));
	appendFileSync(file, '{"n":4}\n');
	const keep = (record: unknown) => ({ n: (record as { n: number }).n });
	const first: EvidenceBudget = { bytes: 64 * 1024 * 1024 };
	assert.deepEqual(evidenceLines(file, first, keep), [{ n: 1 }, { n: 2 }]);
	assert.equal(first.deferred, true);
	assert.deepEqual(evidenceLines(file, { bytes: 64 * 1024 * 1024 }, keep), [{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }]);

	const huge = join(fixture(), "huge.jsonl");
	writeFileSync(huge, '{"n":1}\n');
	assert.deepEqual(evidenceLines(huge), [{ n: 1 }]);
	truncateSync(huge, 8 + 51 * 1024 * 1024);
	appendFileSync(huge, '\n{"n":2}\n');
	assert.deepEqual(evidenceLines(huge), [{ n: 1 }]);
	assert.deepEqual(evidenceLines(huge), [{ n: 1 }, { n: 2 }]);
});

test("evidence a walk still reads stays cached while newer entries push older ones out", () => {
	const dir = fixture();
	const hot = join(dir, "hot.json");
	writeFileSync(hot, '{"hot":true}');
	assert.deepEqual(evidenceJson(hot), { hot: true });
	for (let i = 0; i < 4200; i++) {
		const file = join(dir, `cold-${i}.json`);
		writeFileSync(file, "{}");
		evidenceJson(file);
		if (i % 1000 === 0) evidenceJson(hot);
	}
	assert.deepEqual(evidenceJson(hot, { bytes: 0 }), { hot: true });
});

test("a projection keeps only what its caller reads", () => {
	const file = join(fixture(), "session.jsonl");
	writeFileSync(file, '{"n":1,"text":"long"}\n{"n":2}\n');
	const keep = (record: unknown) => (record as { n: number }).n === 2 ? undefined : { n: (record as { n: number }).n };
	assert.deepEqual(evidenceLines(file, undefined, keep), [{ n: 1 }]);
});

test("I/O budget bounds new reads but allows cached evidence and later retries", () => {
	const file = join(fixture(), "meta.json");
	writeFileSync(file, '{"usage":{"cost":1}}');
	assert.equal(evidenceJson(file, { bytes: 1 }), undefined);
	assert.deepEqual(evidenceJson(file, { bytes: 100 }), { usage: { cost: 1 } });
	assert.deepEqual(evidenceJson(file, { bytes: 0 }), { usage: { cost: 1 } });
});

test("a line that a pass cuts after a skipped line is read whole at the next pass", () => {
	const file = join(fixture(), "cut.jsonl");
	const pass = 50 * 1024 * 1024;
	// Line 1 is longer than a pass and ends 200 bytes before the second pass does; line 2 crosses that end.
	const first = `{"n":1,"text":"${"x".repeat(2 * pass - 200 - 18)}"}\n`;
	const second = `{"n":2,"text":"${"y".repeat(400)}"}\n`;
	writeFileSync(file, first + second);
	let seen: unknown[] | undefined;
	for (let i = 0; i < 4; i++) seen = evidenceLines(file, undefined, (record) => (record as { n: number }).n);
	assert.deepEqual(seen, [2]);
});

test("evidence cache caps retained bytes at 16 MiB and pins current-walk entries against eviction", async () => {
	const { MAX_CACHE_BYTES, withPinnedEvidence } = await import("../lib/status-plus-evidence.ts");
	assert.equal(MAX_CACHE_BYTES, 16 * 1024 * 1024);
	const dir = fixture();
	const first = join(dir, "first.json");
	const payload = JSON.stringify({ data: "a".repeat(3 * 1024 * 1024) });
	writeFileSync(first, payload);
	const fillers = Array.from({ length: 6 }, (_, i) => {
		const f = join(dir, `filler-${i}.json`);
		writeFileSync(f, JSON.stringify({ data: String(i).repeat(3 * 1024 * 1024) }));
		return f;
	});
	// Outside a walk, reading 6 x 3 MiB fillers evicts first.json (cap is 16 MiB).
	evidenceJson(first);
	for (const f of fillers) evidenceJson(f);
	assert.equal(evidenceJson(first, { bytes: 0 }), undefined, "entries past 16 MiB are evicted");
	// Inside a walk, pinned entries stay cached until the walk ends.
	withPinnedEvidence(() => {
		const pinned = evidenceJson(first);
		assert.ok(pinned);
		for (const f of fillers) evidenceJson(f);
		assert.strictEqual(evidenceJson(first, { bytes: 0 }), pinned, "pinned current-walk entry survives eviction");
	});
});

test("ChildMerge keeps continuity by per-source (path, ino, offset) when a child file is evicted and re-read", async () => {
	const { ChildMerge } = await import("../lib/status-plus-merge.ts");
	const dir = fixture();
	const file = join(dir, "child.jsonl");
	const msg = (id: string, ts: number, cost: number) => ({
		type: "message", id, timestamp: new Date(ts).toISOString(),
		message: { role: "assistant", provider: "anthropic", model: "m", timestamp: ts, usage: { input: 100, output: 10, cost: { total: cost } }, content: [] },
	});
	const e1 = msg("m1", 1_750_000_001_000, 0.25);
	const e2 = msg("m2", 1_750_000_002_000, 0.50);
	writeFileSync(file, `${JSON.stringify(e1)}\n`);
	const merge = new ChildMerge();
	const source = { getBranch: () => [], getSessionDir: () => dir, costOf: (m: any) => m.usage.cost.total };
	const emptyStats = () => ({ prompts: 0, toolCalls: 0, compactions: 0, chains: new Map(), plans: new Map(), turns: 0, providers: new Map(), tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
	const lines1 = evidenceLines(file) as any[];
	const { evidenceLinesStamp } = await import("../lib/status-plus-evidence.ts");
	const stamp1 = evidenceLinesStamp(file)!;
	assert.ok(stamp1 && stamp1.path === file && stamp1.offset > 0);
	const child1: any = { key: "c1", index: 0, metadataPaths: new Set(), sessionFiles: new Set([file]), transcriptPaths: new Set(), entries: lines1, sources: [stamp1] };
	const stats1 = emptyStats();
	merge.add(stats1, [], [child1], source);
	assert.equal(stats1.providers.get("anthropic")?.cost, 0.25);
	// Evict child.jsonl by filling cache past 16 MiB, then append e2 and re-read (producing new JS object instances).
	for (let i = 0; i < 6; i++) {
		const f = join(dir, `evict-${i}.json`);
		writeFileSync(f, JSON.stringify({ pad: String(i).repeat(3 * 1024 * 1024) }));
		evidenceJson(f);
	}
	appendFileSync(file, `${JSON.stringify(e2)}\n`);
	const lines2 = evidenceLines(file) as any[];
	assert.notStrictEqual(lines2[0], lines1[0], "eviction produced fresh object references");
	const stamp2 = evidenceLinesStamp(file)!;
	// Spy on resets: ChildMerge must not reset when per-source (path, ino, offset) grew append-only.
	let resets = 0;
	const origReset = (merge as any).reset.bind(merge);
	(merge as any).reset = () => { resets++; origReset(); };
	const child2: any = { key: "c1", index: 0, metadataPaths: new Set(), sessionFiles: new Set([file]), transcriptPaths: new Set(), entries: lines2, sources: [stamp2] };
	const stats2 = emptyStats();
	merge.add(stats2, [], [child2], source);
	assert.equal(resets, 0, "ChildMerge preserved continuity across LRU eviction without resetting");
	assert.equal(stats2.providers.get("anthropic")?.cost, 0.75);

	// In-place rewrite keeping the same inode and 64-byte header but changing usage tokens/cost MUST reset and recompute.
	const header = JSON.stringify({ type: "session", id: "child-session-header-padding-for-64-bytes-check", timestamp: new Date(1_750_000_000_000).toISOString() });
	const comp1 = { type: "compaction", id: "cmp1", timestamp: new Date(1_750_000_003_000).toISOString(), usage: { input: 100, output: 10, cost: { total: 0.1 } } };
	const comp2 = { type: "compaction", id: "cmp1", timestamp: new Date(1_750_000_003_000).toISOString(), usage: { input: 100, output: 10, cost: { total: 0.9 } } };
	const rewriteFile = join(dir, "rewrite.jsonl");
	writeFileSync(rewriteFile, `${header}\n${JSON.stringify(e1)}\n${JSON.stringify(comp1)}\n`);
	const rMerge = new ChildMerge();
	const rLines1 = evidenceLines(rewriteFile) as any[];
	const rStamp1 = evidenceLinesStamp(rewriteFile)!;
	const rStats1 = emptyStats();
	rMerge.add(rStats1, [], [{ key: "r1", index: 0, metadataPaths: new Set(), sessionFiles: new Set([rewriteFile]), transcriptPaths: new Set(), entries: rLines1, sources: [rStamp1] } as any], source);
	assert.equal(rStats1.providers.get("anthropic")?.cost, 0.35);
	// Evict, then rewrite in place with modified compaction cost.
	for (let i = 0; i < 6; i++) {
		const f = join(dir, `evict-r-${i}.json`);
		writeFileSync(f, JSON.stringify({ pad: String(i).repeat(3 * 1024 * 1024) }));
		evidenceJson(f);
	}
	writeFileSync(rewriteFile, `${header}\n${JSON.stringify(e1)}\n${JSON.stringify(comp2)}\n`);
	const rLines2 = evidenceLines(rewriteFile) as any[];
	const rStamp2 = evidenceLinesStamp(rewriteFile)!;
	const rStats2 = emptyStats();
	rMerge.add(rStats2, [], [{ key: "r1", index: 0, metadataPaths: new Set(), sessionFiles: new Set([rewriteFile]), transcriptPaths: new Set(), entries: rLines2, sources: [rStamp2] } as any], source);
	assert.equal(rStats2.providers.get("anthropic")?.cost, 1.15, "in-place rewrite after eviction updates totals");
});
