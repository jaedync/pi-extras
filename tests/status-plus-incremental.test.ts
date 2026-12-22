/** A collector that remembers its last walk must report what a walk from nothing reports, whatever happened in between. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHAIN_ENTRY } from "../lib/chain/run.ts";
import { CACHE_WARM_ENTRY } from "../lib/cache-warm-entry.ts";
import { runClockHead } from "../lib/subagents/format.ts";
import { BILLING_SOURCE_ENTRY, collect, TranscriptCollector, type AssistantLike, type BranchEntry, type SessionStats, type TranscriptSource } from "../lib/status-plus-transcript.ts";

const T0 = 1_750_000_000_000;
const iso = (ms: number) => new Date(ms).toISOString();
const root = mkdtempSync(join(tmpdir(), "status-plus-incremental-"));
after(() => rmSync(root, { recursive: true, force: true }));

/** A repeatable random source, so a failure names its seed. */
function random(seed: number) {
	let state = seed >>> 0;
	const next = () => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
	return { next, below: (n: number) => Math.floor(next() * n), pick: <V>(from: readonly V[]): V => from[Math.floor(next() * from.length)] as V };
}
type Random = ReturnType<typeof random>;
type Node = BranchEntry & { id: string; parentId: string | null };
interface Child { readonly name: string; readonly file: string; readonly run?: string; entries: unknown[] }

const PROVIDERS = ["anthropic", "openai-codex", "opencode-go", "opencode", "local"];
const uuid = (n: number) => `${String(n).padStart(8, "0")}-1111-4111-8111-111111111111`;

class Session {
	readonly entries: Node[] = [];
	leaf: string | null = null;
	readonly children: Child[] = [];
	readonly prices = new Map<string, number>();
	clock = T0;
	private ids = 0;
	private readonly dir: string;
	private readonly rand: Random;
	private readonly index: string;

	constructor(seed: number, rand: Random) {
		this.rand = rand;
		this.dir = join(root, `s${seed}`);
		mkdirSync(join(this.dir, "team"), { recursive: true });
		this.index = join(this.dir, "team", "index.json");
	}

	readonly source: TranscriptSource = {
		getBranch: () => this.branch(), getEntries: () => [...this.entries], getSessionDir: () => this.dir,
		getSessionFile: () => join(this.dir, "main.jsonl"), getChildIndex: () => this.index,
		costOf: (message) => message.usage.cost.total > 0 ? message.usage.cost.total : ((message.usage.input ?? 0) + (message.usage.output ?? 0)) * this.rate(message.provider) / 7,
		rateOf: (provider) => String(this.rate(provider)),
	};
	private rate(provider: string): number { return this.prices.get(provider) ?? 0; }

	branch(): Node[] {
		const byId = new Map(this.entries.map((entry) => [entry.id, entry]));
		const path: Node[] = [];
		for (let at = this.leaf ? byId.get(this.leaf) : undefined; at; at = at.parentId ? byId.get(at.parentId) : undefined) path.unshift(at);
		return path;
	}
	add(entry: Record<string, unknown>): Node {
		this.clock += 1000 + this.rand.below(5000);
		const node = { id: `e${this.ids++}`, parentId: this.leaf, timestamp: iso(this.clock), ...entry } as unknown as Node;
		this.entries.push(node);
		this.leaf = node.id;
		return node;
	}
	reply(calls: unknown[] = []): AssistantLike {
		const { pick, below, next } = this.rand;
		return {
			role: "assistant", provider: pick(PROVIDERS), model: pick(["a", "b"]), timestamp: this.clock + 100, content: [{ type: "text", text: `t${this.clock}` }, ...calls] as AssistantLike["content"],
			usage: { input: below(900), output: below(90), cacheRead: below(3) * 1000, cacheWrite: below(2) * 100, ...(next() < 0.3 ? { cacheWrite1h: below(2) * 50 } : {}), cost: { total: next() < 0.6 ? next() : 0 } },
			stopReason: pick(["stop", "toolUse", "toolUse", "toolUse", "error", "aborted", "length"]),
		};
	}
	message(message: unknown): Node { return this.add({ type: "message", message }); }
	/** Child transcripts are records of their own, on the same clock. */
	private record(message: unknown, extra: object = {}): unknown { this.clock += 500; return { type: "message", id: `c${this.ids++}`, timestamp: iso(this.clock), message, ...extra }; }
	private write(child: Child): void { writeFileSync(child.file, child.entries.map((entry) => `${JSON.stringify(entry)}\n`).join("")); }
	private saveIndex(): void {
		writeFileSync(this.index, JSON.stringify({ version: 1, records: this.children.filter((child) => !child.run).map((child, i) => ({ name: child.name, parent: "main", createdAt: T0 + i, state: "running", sessionFile: child.file })) }));
	}

	turn(): void {
		const { below, next, pick } = this.rand;
		this.message({ role: "user", content: `p${this.clock}`, timestamp: this.clock });
		for (let step = below(4); step >= 0; step--) {
			const id = `call${this.ids}`;
			const name = pick(["bash", "read", "codemode", "bash"]);
			const reply = this.reply([{ type: "toolCall", id, name, arguments: { command: pick(["ls", "a; b; c", "cd x && y && z"]) } }]);
			this.message(reply);
			if (reply.provider === "opencode-go" && next() < 0.5) this.add({ type: "custom", customType: BILLING_SOURCE_ENTRY, data: { provider: "opencode", messageTimestampMs: reply.timestamp } });
			if (next() < 0.15) continue;
			const nestedCalls = name === "codemode" ? { calls: [{ id: `${id}/0`, name: pick(["bash", "subagent", "message"]), status: "ok", arguments: { command: "x; y", to: this.children[0]?.name } }], complete: next() < 0.8 } : undefined;
			this.message({ role: "toolResult", toolCallId: id, toolName: name, content: [], ...(nestedCalls ? { nestedCalls } : {}) });
			if (next() < 0.3) this.add({ type: "custom", customType: CHAIN_ENTRY, data: { v: 1, toolCallId: id, steps: [{ at: 1 }, { at: 2 }, {}] } });
		}
	}
	/** The subagents extension's child (a session file in the team folder), or an older one found by its run id. */
	spawn(): void {
		const { next } = this.rand;
		const n = this.children.length;
		const run = next() < 0.4 ? uuid(this.ids++) : undefined;
		const file = run ? join(this.dir, "main", run, "run-0", "session.jsonl") : join(this.dir, "team", `child-${n}_0a1b2c3d.jsonl`);
		if (run) mkdirSync(join(this.dir, "main", run, "run-0"), { recursive: true });
		const child: Child = { name: `child-${n}`, file, ...(run ? { run } : {}), entries: [{ type: "session", timestamp: iso(this.clock) }, this.record({ role: "user", content: "task", timestamp: this.clock }), this.record(this.reply())] };
		this.children.push(child);
		this.write(child);
		this.saveIndex();
		const id = `call${this.ids}`;
		this.message({ ...this.reply([{ type: "toolCall", id, name: "subagent", arguments: {} }]), stopReason: "toolUse" });
		this.message({ role: "toolResult", toolCallId: id, toolName: "subagent", content: [{ type: "text", text: run ? `Child run: ${run}` : "started" }], details: run ? { runId: run, results: [{ agent: "w", index: 0, usage: { input: 5, output: 5, turns: 1, cost: 0.01 }, model: "anthropic/a" }] } : { name: child.name, sessionFile: file } });
	}
	childStep(): void {
		const { pick, next } = this.rand;
		if (this.children.length === 0) return;
		const child = pick(this.children);
		const roll = next();
		const add = (...records: unknown[]) => { child.entries.push(...records); appendFileSync(child.file, records.map((entry) => `${JSON.stringify(entry)}\n`).join("")); };
		if (roll < 0.7) add(this.record(this.reply([{ type: "toolCall", id: `k${this.ids}`, name: "bash", arguments: { command: "a; b" } }])));
		else if (roll < 0.8) {
			// Main sends more work to a child that had ended.
			const id = `call${this.ids}`;
			this.message({ ...this.reply([{ type: "toolCall", id, name: "message", arguments: { to: child.name } }]), stopReason: "toolUse" });
			this.message({ role: "toolResult", toolCallId: id, toolName: "message", content: [], details: { delivered: "resumed", to: child.name } });
			add(this.record({ role: "user", content: [{ type: "text", text: `${runClockHead({ now: this.clock, minutes: 30 })}\nmore` }], timestamp: this.clock }), this.record(this.reply()));
		} else if (roll < 0.86) add(...child.entries.slice(-1));
		else if (roll < 0.9) add(...pick(this.children).entries.slice(1, 3));
		else if (roll < 0.93) add(...this.branch().slice(-2));
		else if (roll < 0.96) { child.entries = child.entries.slice(0, 2); this.write(child); }
		else { rmSync(child.file, { force: true }); if (next() < 0.7) this.write(child); }
	}
	step(): void {
		const { next, below, pick } = this.rand;
		const roll = next();
		if (roll < 0.45) this.turn();
		else if (roll < 0.52) this.spawn();
		else if (roll < 0.72) this.childStep();
		else if (roll < 0.78) this.add({ type: "compaction", usage: { input: 10, output: 10, cost: { total: next() < 0.5 ? 0.2 : 0 } } });
		else if (roll < 0.81) this.add({ type: "model_change", provider: pick(PROVIDERS), modelId: "a" });
		else if (roll < 0.84) this.add({ type: "custom", customType: CACHE_WARM_ENTRY, data: { provider: "anthropic", model: "a", usage: { cacheRead: 100, cost: { total: 0.01 } } } });
		else if (roll < 0.87) this.add({ type: "context_edit", targetId: this.leaf, content: "x" });
		else if (roll < 0.9) this.prices.set(pick(PROVIDERS), below(3));
		else if (roll < 0.93) { const go = this.branch().filter((entry) => (entry.message as AssistantLike | undefined)?.provider === "opencode-go"); if (go.length) this.add({ type: "custom", customType: BILLING_SOURCE_ENTRY, data: { provider: "opencode", messageTimestampMs: (pick(go).message as AssistantLike).timestamp } }); }
		else if (this.entries.length > 0) {
			// Undo a little, or go to any entry of the tree; a branch summary may follow.
			const branch = this.branch();
			this.leaf = next() < 0.5 ? branch[Math.max(0, branch.length - 1 - below(6))]?.id ?? null : pick(this.entries).id;
			if (next() < 0.4) this.add({ type: "branch_summary", summary: "s", usage: { input: 3, output: 3, cost: { total: 0 } } });
		}
	}
}
/** Map order too: it decides the order of the footer's providers. */
const flat = (stats: SessionStats) => ({ ...stats, chains: [...stats.chains], plans: [...stats.plans], providers: [...stats.providers] });

test("random sessions: every walk of one collector equals a walk from nothing", () => {
	let withChildren = 0;
	for (let seed = 0; seed < 60; seed++) {
		const rand = random(seed);
		const session = new Session(seed, rand);
		const collector = new TranscriptCollector();
		for (let step = 0; step < 90; step++) {
			session.step();
			// Several things can happen between two walks.
			if (rand.next() < 0.3) continue;
			const stats = flat(collector.collect(session.source));
			assert.deepStrictEqual(stats, flat(collect(session.source)), `seed ${seed}, step ${step}`);
			if (stats.turns > session.branch().filter((entry) => entry.message?.role === "assistant").length) withChildren++;
		}
	}
	assert.ok(withChildren > 1000, `children were counted in ${withChildren} walks`);
});

test("the caller may change the totals it got", () => {
	const session = new Session(1000, random(1000));
	for (let step = 0; step < 40; step++) session.step();
	const collector = new TranscriptCollector();
	const first = collector.collect(session.source);
	const expected = structuredClone(flat(first));
	first.tokens.input = -1;
	first.providers.clear();
	first.plans.clear();
	first.chains.clear();
	assert.deepStrictEqual(flat(collector.collect(session.source)), expected);
});

test("a walk that throws leaves nothing half counted", () => {
	const session = new Session(1001, random(1001));
	for (let step = 0; step < 30; step++) session.step();
	const collector = new TranscriptCollector();
	collector.collect(session.source);
	for (let step = 0; step < 30; step++) session.step();
	let left = 5;
	assert.throws(() => collector.collect({ ...session.source, costOf: (message) => { if (left-- === 0) throw new Error("no price"); return session.source.costOf(message); } }), /no price/);
	assert.deepStrictEqual(flat(collector.collect(session.source)), flat(collect(session.source)));
});

test("a walk after one more turn reads the entries of that turn, not the session's", () => {
	const session = new Session(1002, random(1002));
	for (let turn = 0; turn < 300; turn++) session.turn();
	const collector = new TranscriptCollector();
	collector.collect(session.source);
	session.message(session.reply());
	let reads = 0;
	const watched = session.branch().map((entry) => new Proxy(entry, { get(target, name) { reads++; return Reflect.get(target, name); } }));
	const proxied = new TranscriptCollector();
	proxied.collect({ ...session.source, getBranch: () => watched.slice(0, -1) });
	reads = 0;
	const stats = proxied.collect({ ...session.source, getBranch: () => watched });
	assert.ok(reads < 200 * 12, `${reads} reads of ${watched.length} entries`);
	assert.deepStrictEqual(flat(stats), flat(collect(session.source)));
});
