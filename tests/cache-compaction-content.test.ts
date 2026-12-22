import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { contentMemo, copyJson, hashedItems, sameJson, type View } from "../lib/cache-compaction/content.ts";
import { payloadHashes } from "../lib/cache-compaction/core.ts";

/** A repeatable random source, so a failure names its seed. */
function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const LEAVES: readonly unknown[] = ["", "a", "é", "漢字", "\ud800", "x".repeat(300), 0, -0, 1, 1.5, NaN, Infinity, null, true, false, undefined, () => 1, Symbol("s"), new Date(0), new Date(NaN), new Map([[1, 2]]), new Uint8Array([1, 2]), { toJSON: () => "a" }, { toJSON: () => undefined }, new Array(2)];
const NAMES = ["type", "text", "content", "cache_control", "2", "1", "__proto__", "toString"];
function value(next: () => number, depth: number): unknown {
	const roll = next();
	if (depth === 0 || roll < 0.4) return LEAVES[Math.floor(next() * LEAVES.length)];
	if (roll < 0.65) return Array.from({ length: Math.floor(next() * 4) }, () => value(next, depth - 1));
	return Object.fromEntries(Array.from({ length: Math.floor(next() * 4) }, () => [NAMES[Math.floor(next() * NAMES.length)], value(next, depth - 1)]));
}
const json = (item: unknown, view?: View): string | undefined => JSON.stringify(item, view ? (name, field: unknown) => view(name, field) : undefined);
const noMarks: View = (name, field) => name === "cache_control" ? undefined : field;

test("sameJson says what comparing the two JSON texts says", () => {
	let equal = 0;
	for (let seed = 0; seed < 6000; seed++) {
		const next = random(seed);
		const a = value(next, 3);
		// Half of the pairs differ in one random part at most.
		const b = seed % 2 ? value(random(seed), 3) : value(next, 2);
		for (const view of [undefined, noMarks]) {
			const copy = copyJson(b, view);
			assert.equal(json(copy), json(b, view), `copy, seed ${seed}`);
			const expected = json(a, view) === json(b, view);
			assert.equal(sameJson(a, copy, view), expected, `compare, seed ${seed}: ${json(a, view)} and ${json(b, view)}`);
			if (expected) equal++;
		}
	}
	assert.ok(equal > 2000 && equal < 11000, `both answers were tried (${equal})`);
});

test("sameJson sees one changed, added, removed, moved or renamed part", () => {
	const base = { role: "assistant", content: [{ type: "text", text: "one" }, { type: "toolCall", id: "c", arguments: { path: "a", n: 1 } }], timestamp: 5 };
	const changed: unknown[] = [
		{ ...base, timestamp: 6 }, { ...base, extra: null }, { role: base.role, content: base.content },
		{ content: base.content, role: base.role, timestamp: 5 }, { ...base, content: [...base.content].reverse() }, { ...base, content: base.content.slice(1) },
		{ ...base, content: [base.content[0], { type: "toolCall", id: "c", arguments: { path: "a", m: 1 } }] }, { ...base, content: [base.content[0], { type: "toolCall", id: "c", arguments: { path: "a", n: "1" } }] },
	];
	assert.equal(sameJson(structuredClone(base), base), true);
	assert.equal(sameJson({ ...base, gone: undefined }, base), true, "JSON drops an undefined field");
	for (const other of changed) { assert.equal(sameJson(other, base), false, JSON.stringify(other)); assert.equal(sameJson(base, other), false, JSON.stringify(other)); }
});

test("a copy is private: a later change of the original, at any depth, does not reach it", () => {
	const original = { role: "user", content: [{ type: "text", text: "sent" }], details: { list: [1] } };
	const copy = copyJson(original) as typeof original;
	original.content[0]!.text = "changed";
	original.details.list.push(2);
	assert.deepEqual(copy, { role: "user", content: [{ type: "text", text: "sent" }], details: { list: [1] } });
});

const message = (text: string, timestamp: number) => ({ role: "user", content: [{ type: "text", text }], timestamp });
const sha = (item: unknown) => createHash("sha256").update(JSON.stringify(item)).digest("hex");

test("the memo gives every message its own hash, and hashes only content it has not seen", () => {
	const hashed: unknown[] = [];
	const memo = contentMemo<ReturnType<typeof message>>((item) => { hashed.push(item); return sha(item); });
	const first = [message("a", 1), message("b", 2), message("c", 2)];
	const one = memo.turn();
	assert.deepEqual(first.map((item) => one.of(item).hash), first.map(sha));
	// The request's own copies have no identity in common with the session's.
	assert.deepEqual(structuredClone(first).map((item) => one.of(item).hash), first.map(sha));
	assert.equal(hashed.length, 3);
	const two = memo.turn();
	const grown = [...structuredClone(first), message("d", 3)];
	assert.deepEqual(grown.map((item) => two.of(item).hash), grown.map(sha));
	assert.equal(hashed.length, 4);
	assert.equal(two.of(grown[0]!).copy, one.of(first[0]!).copy, "a kept message keeps its one copy");
});

test("a message changed in place gets its new hash on the next turn, and the kept copy stays as it was sent", () => {
	const memo = contentMemo<ReturnType<typeof message>>(sha);
	const live = message("sent", 1);
	const sent = memo.turn().of(live);
	live.content[0]!.text = "edited";
	const now = memo.turn().of(live);
	assert.equal(now.hash, sha(live));
	assert.notEqual(now.hash, sent.hash);
	assert.deepEqual(sent.copy, message("sent", 1));
});

test("the memo keeps the last turn only", () => {
	const hashed: unknown[] = [];
	const memo = contentMemo<ReturnType<typeof message>>((item) => { hashed.push(item); return sha(item); });
	memo.turn().of(message("a", 1));
	memo.turn().of(message("b", 2));
	memo.turn().of(message("a", 1));
	assert.equal(hashed.length, 3);
	memo.clear();
	memo.turn().of(message("a", 1));
	assert.equal(hashed.length, 4);
});

/** A random item JSON can write: a provider sends no other. */
const item = (next: () => number): unknown => { const made = value(next, 3); return json(made, noMarks) === undefined ? null : made; };
test("the memo's hashes are exact while a conversation grows, folds, loses, repeats and changes messages", () => {
	for (let seed = 0; seed < 150; seed++) {
		const next = random(seed);
		const memo = contentMemo<ReturnType<typeof message>>(sha);
		let session = [message("start", 0)];
		for (let turn = 1; turn < 25; turn++) {
			const roll = next();
			const at = Math.floor(next() * session.length);
			if (roll < 0.1) session = session.slice(0, at + 1);
			else if (roll < 0.2) session = session.filter((_, i) => i !== at || session.length === 1);
			else if (roll < 0.3) session[at]!.content[0]!.text += "!";
			else if (roll < 0.4) session = [...session, structuredClone(session[at]!)];
			// Few stamps, so that many messages share one.
			session = [...session, message(`m${Math.floor(next() * 6)}`, Math.floor(next() * 3)), message(`turn ${turn}`, turn)];
			const known = memo.turn();
			assert.deepEqual(session.map((item) => known.of(item).hash), session.map(sha), `session, seed ${seed}, turn ${turn}`);
			const request = structuredClone(session).filter(() => next() > 0.1);
			if (next() < 0.2) request.unshift(message("folded", 99));
			const sent = request.map((item) => known.of(item));
			assert.deepEqual(sent.map((content) => content.hash), request.map(sha), `request, seed ${seed}, turn ${turn}`);
			assert.deepEqual(sent.map((content) => content.copy), request);
		}
	}
});
const APIS = ["anthropic-messages", "openai-completions", "openai-responses", "google-generative-ai"] as const;
const keyOf = (api: string) => api === "openai-responses" ? "input" : api === "google-generative-ai" ? "contents" : "messages";

test("payload hashes with a memo equal the ones without, as the request grows, changes and moves its cache marks", () => {
	for (const api of APIS) for (let seed = 0; seed < 40; seed++) {
		const next = random(seed);
		const memo = hashedItems(sha);
		let items: unknown[] = [];
		for (let turn = 0; turn < 12; turn++) {
			const roll = next();
			if (roll < 0.1) items = items.slice(0, Math.floor(next() * items.length));
			if (roll > 0.8 && items.length > 0) items = items.with(Math.floor(next() * items.length), item(next));
			items = [...items, { role: "user", content: [{ type: "text", text: `turn ${turn}` }] }, item(next)];
			const marked = items.map((item, i) => i === items.length - 2 ? { role: "user", content: [{ type: "text", text: `turn ${turn}`, cache_control: { type: "ephemeral" } }] } : item);
			const payload = { model: "m", [keyOf(api)]: rebuilt(marked) };
			assert.deepEqual(payloadHashes(api, payload, memo), payloadHashes(api, payload), `${api}, seed ${seed}, turn ${turn}`);
		}
	}
});
/** New containers each turn, as a provider builds them; the odd leaves stay, since a clone refuses functions. */
const rebuilt = (items: readonly unknown[]): unknown[] => items.map((item) => Array.isArray(item) ? [...item] : item && typeof item === "object" && Object.getPrototypeOf(item) === Object.prototype && !("toJSON" in item && typeof item.toJSON === "function") ? { ...item } : item);

test("payload hashes with a memo hash only the items that changed", () => {
	const hashed: unknown[] = [];
	const memo = hashedItems((item) => { hashed.push(item); return sha(item); });
	const part = (i: number, mark = false) => ({ role: "user", content: [{ type: "text", text: `m${i}`, ...(mark ? { cache_control: { type: "ephemeral" } } : {}) }] });
	const turn = (count: number) => payloadHashes("anthropic-messages", { messages: Array.from({ length: count }, (_, i) => part(i, i === count - 1)) }, memo);
	turn(20);
	assert.equal(hashed.length, 20);
	turn(22);
	assert.equal(hashed.length, 22);
});
