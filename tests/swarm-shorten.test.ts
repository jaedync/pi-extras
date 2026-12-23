/**
 * A swarm result that is too long for its report (lib/swarm/shorten.ts):
 * long strings get shorter before anything is left out, voter reasons first,
 * and the note says what was cut.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileText, fitResult } from "../lib/swarm/shorten.ts";

const MAX = 12_000;
/** The shortest a string is ever cut to. */
const MIN = 40;
const words = (seed: string, length: number) => `${seed} ${"lorem ipsum ".repeat(Math.ceil(length / 12))}`.slice(0, length);
const finding = (n: number) => ({ title: `Finding ${n} about a race`, file: `src/file-${n}.js`, line: n * 10, quote: words(`q${n}`, 90), trigger: words(`t${n}`, 285), wrong_result: words(`w${n}`, 190), severity: "high", confidence: 80 });
const voted = (n: number, reason: number) => ({ ...finding(n), vote: { verdict: true, unverified: 0, votes: [1, 2, 3].map((v) => ({ verdict: true, reason: words(`reason ${n}.${v}`, reason) })) } });
const range = (count: number) => Array.from({ length: count }, (_, index) => index + 1);

test("a result that fits is shown whole, indented, with no note", () => {
	assert.deepEqual(fitResult({ findings: [] }, MAX), { text: '{\n  "findings": []\n}' });
	assert.deepEqual(fitResult("plain", MAX), { text: "plain" });
	assert.deepEqual(fitResult(undefined, MAX), { text: "(The script returned nothing.)" });
});

test("a result that fits without its indents loses only those", () => {
	const value = range(900).map((n) => ({ n }));
	assert.ok(JSON.stringify(value, null, 2).length > MAX);
	assert.deepEqual(fitResult(value, MAX), { text: JSON.stringify(value) });
});

test("voter reasons are shortened first, and as little as the room asks", () => {
	const value = { checked: range(8).map((n) => voted(n, 1_000)) };
	const { text, note } = fitResult(value, MAX);
	assert.ok(text.length <= MAX && text.length > MAX - 400, `it uses its room: ${text.length}`);
	const shown = JSON.parse(text) as typeof value;
	assert.deepEqual(shown.checked.map(({ vote: _vote, ...rest }) => rest), value.checked.map(({ vote: _vote, ...rest }) => rest), "the findings themselves are whole");
	assert.match(shown.checked[7]?.vote.votes[2]?.reason ?? "", /^reason 8\.3 lorem .*…$/);
	assert.match(note ?? "", /^24 voter reasons cut to \d+ characters$/);
});

test("then other long strings, before any finding is left out", () => {
	const value = { commit: "a6cedd1", checked: range(14).map((n) => voted(n, 1_000)), unchecked: range(15).map((n) => finding(100 + n)) };
	const { text, note } = fitResult(value, MAX);
	assert.ok(text.length <= MAX, String(text.length));
	const shown = JSON.parse(text) as typeof value;
	assert.deepEqual([...shown.checked, ...shown.unchecked].map((item) => [item.title, item.file, item.line]), [...value.checked, ...value.unchecked].map((item) => [item.title, item.file, item.line]));
	assert.deepEqual(shown.checked[0]?.vote.votes[0], { verdict: true, reason: "…" }, "each verdict stays");
	assert.match(note ?? "", /^42 voter reasons left out, \d+ other strings cut to \d+ characters$/);
});

test("then the ends of long lists, with the count of what is left out", () => {
	const value = { findings: range(400).map(finding), kept: [1, 2, 3] };
	const { text, note } = fitResult(value, MAX);
	assert.ok(text.length <= MAX, String(text.length));
	const shown = JSON.parse(text) as { findings: Array<{ title: string } | string>; kept: number[] };
	const left = shown.findings.length - 1;
	assert.ok(left >= 20, `${left} findings are shown`);
	assert.deepEqual(shown.findings.at(-1), `(${400 - left} more items left out)`);
	assert.equal((shown.findings[left - 1] as { title: string }).title, `Finding ${left} about a race`, "the first ones stay, in their order");
	assert.deepEqual(shown.kept, [1, 2, 3]);
	assert.match(note ?? "", new RegExp(`\\d+ strings cut to \\d+ characters, ${400 - left} items left out of 1 list, which keeps its first ${left}$`));
});

test("then the ends of wide objects, so a map by file stays JSON", () => {
	const files = (count: number) => Object.fromEntries(range(count).map((n) => [`src/file-${n}.js`, { clean: true, checked: n, note: words(`n${n}`, 60) }]));
	const { text, note } = fitResult(files(400), MAX);
	assert.ok(text.length <= MAX && text.length > MAX - 400, String(text.length));
	const shown = JSON.parse(text) as Record<string, unknown>;
	const left = Object.keys(shown).length - 1;
	assert.deepEqual(Object.keys(shown).slice(0, 2), ["src/file-1.js", "src/file-2.js"]);
	assert.deepEqual(Object.keys(shown["src/file-1.js"] as object), ["clean", "checked", "note"], "a small object keeps its keys");
	assert.equal(shown["…"], `(${400 - left} more keys left out)`);
	assert.match(note ?? "", new RegExp(`${400 - left} keys left out of 1 object, which keeps its first ${left}$`));
	const long = fitResult({ [`a${"k".repeat(20_000)}`]: 1, [`a${"k".repeat(20_001)}`]: 2 }, MAX);
	assert.deepEqual(Object.values(JSON.parse(long.text) as object), [1, 2], "keys that start the same stay apart");
	assert.match(long.note ?? "", /^2 long keys cut$/);
});

test("a list is shortened only when that makes it shorter", () => {
	const value = { all: range(10_000), ...Object.fromEntries(range(400).map((n) => [`b${n}`, [1, 2]])) };
	const { text, note } = fitResult(value, MAX);
	const shown = JSON.parse(text) as Record<string, unknown[]>;
	assert.deepEqual([shown.b1, shown.b400], [[1, 2], [1, 2]]);
	assert.ok((shown.all?.length ?? 0) > 500 && text.length > MAX - 100, `${shown.all?.length} numbers in ${text.length} characters`);
	assert.match(note ?? "", /^\d+ items left out of 1 list, which keeps its first \d+$/);
	const heavy = Object.fromEntries(range(60).map((n) => [`field${n}`, words(`f${n}`, 40)]));
	const few = fitResult({ heavy: range(30).map(() => heavy), small: [1, 2, 3, 4, 5, 6] }, MAX);
	const kept = JSON.parse(few.text) as { heavy: unknown[]; small: number[] };
	assert.ok(kept.heavy.length < 6, `${kept.heavy.length - 1} heavy items`);
	assert.deepEqual(kept.small, [1, 2, 3, 4, 5, 6], "its last items take less room than a line that says they are gone");
});

test("only what vote() gives counts as a voter's reason: a worker's own verdict and reason are its finding", () => {
	const value = range(60).map((n) => ({ verdict: true, reason: words(`why ${n}`, 400) }));
	const { text, note } = fitResult(value, MAX);
	assert.match((JSON.parse(text) as typeof value)[59]?.reason ?? "", /^why 60 lorem/);
	assert.match(note ?? "", /^60 strings cut to \d+ characters$/);
});

test("a try that can't fit stops at the limit: a large result is read whole only to see that it is too long", () => {
	const size = 200_000;
	let reads = 0;
	let listed = 0;
	const counted = <T extends object>(value: T): T => new Proxy(value, { ownKeys: (target) => { listed++; return Reflect.ownKeys(target); }, get: (target, key, self) => { if (typeof key === "string" && key !== "toJSON") reads++; return Reflect.get(target, key, self) as unknown; } });
	const wide = Object.fromEntries(range(size).map((n) => [`k${n}`, n]));
	for (const value of [counted(range(size)), counted(wide)]) {
		reads = 0;
		assert.ok(fitResult(value, MAX).text.length <= MAX);
		// Once as JSON, and then a few thousand for each try.
		assert.ok(reads < 1.7 * size, `${reads / size} times`);
	}
	assert.equal(listed, 2, "its keys too: once as JSON, and once for all the tries");
});

test("a shape that nothing can shorten enough is cut at the limit", () => {
	let nested: unknown = 1;
	for (let i = 0; i < 200; i++) nested = { [`a long key of level ${i} ${"k".repeat(60)}`]: nested };
	const { text, note } = fitResult(nested, MAX);
	assert.equal(text.length, MAX);
	assert.match(note ?? "", /^cut to the first 12000 of its \d+ characters$/);
});

test("text and a deep value are cut at the limit, and the note says of how much", () => {
	const plain = fitResult("x".repeat(MAX + 5), MAX);
	assert.deepEqual(plain, { text: "x".repeat(MAX), note: "cut to the first 12000 of its 12005 characters" });
	let deep: unknown = 0;
	for (let i = 0; i < 20_000; i++) deep = [deep];
	assert.ok(fitResult(deep, MAX).text.length <= MAX, "deeper than the bridge lets through, and still no throw");
});

test("a cut never splits a character, and a string within the limit stays whole", () => {
	const value = range(60).map((n) => `${n % 2 ? "x" : ""}${"😀".repeat(200)}`);
	const { text } = fitResult(value, MAX);
	assert.ok(text.length <= MAX);
	assert.doesNotMatch(text, /\\ud83d/i);
	const near = fitResult([...range(60).map(() => "y".repeat(400)), "z".repeat(MIN)], MAX);
	assert.ok(near.text.includes(`"${"z".repeat(MIN)}"`));
});

test("a file is indented for a person to read, unless its lists are nested so deep that the indents would fill it", () => {
	const value = { a: [1, { b: "x\"},[\\" }], empty: [[], {}], text: "a: b, c" };
	assert.equal(fileText(value), JSON.stringify(value, null, 2));
	const deep = Array.from({ length: 60 }, () => { let nest: unknown = []; for (let depth = 0; depth < 1_000; depth++) nest = [nest]; return nest; });
	assert.ok(JSON.stringify(deep, null, 2).length > 100_000_000);
	assert.equal(fileText(deep), JSON.stringify(deep));
	assert.equal(fitResult(deep, 200_000).text, JSON.stringify(deep), "nor does a report build the indented text to find that it is too long");
});

test("the length with indents is known without building the text", () => {
	const values = [{}, [], [[]], { a: {} }, { a: [1, 2, { b: null, "c,{": "]:\\\"" }] }, [["a", ["b"]], { c: { d: [true] } }], "plain, text"];
	for (const value of values) {
		const whole = JSON.stringify(value, null, 2);
		assert.equal(fitResult({ value }, JSON.stringify({ value }, null, 2).length).text, JSON.stringify({ value }, null, 2), whole);
		assert.equal(fitResult({ value }, JSON.stringify({ value }, null, 2).length - 1).text === JSON.stringify({ value }, null, 2), false, whole);
	}
});
