import assert from "node:assert/strict";
import test from "node:test";
import { fitRows as fit, MAX_CHARS, plainValue, type Table } from "../lib/session-log/rows.ts";

const fitRows = ({ rows, ...table }: Omit<Table, "rows"> & { rows: readonly unknown[][] }) => fit({ ...table, rows: rows.map((row) => row.map(plainValue)) });

test("rows are one JSON array a line under the column names, so newlines and quotes cost no ambiguity", () => {
	const fitted = fitRows({ columns: ["time", "text", "n"], rows: [["2026-01-01", 'a "b"\nc', 3], ["2026-01-02", null, 0.5]], more: false });
	assert.equal(fitted.text, '["time","text","n"]\n["2026-01-01","a \\"b\\"\\nc",3]\n["2026-01-02",null,0.5]');
	assert.deepEqual(fitted.rows, [{ time: "2026-01-01", text: 'a "b"\nc', n: 3 }, { time: "2026-01-02", text: null, n: 0.5 }]);
	assert.equal(fitted.note, undefined);
});

test("no rows say so", () => {
	const fitted = fitRows({ columns: ["a"], rows: [], more: false });
	assert.equal(fitted.text, "No rows.");
	assert.deepEqual(fitted.rows, []);
});

test("columns with the same name both reach a script", () => {
	assert.deepEqual(fitRows({ columns: ["a", "a", "a_2"], rows: [[1, 2, 3]], more: false }).rows, [{ a: 1, a_2: 2, a_2_2: 3 }]);
});

test("one long cell gets the whole limit, many rows share it, and the note says how to read on", () => {
	const long = "x".repeat(MAX_CHARS * 3);
	const one = fitRows({ columns: ["text"], rows: [[long]], more: false });
	assert.ok(one.text.length <= MAX_CHARS, String(one.text.length));
	assert.ok(one.text.length > MAX_CHARS / 2, "one cell is not cut to a small share");
	assert.match(one.text, /…\[\+44000 characters\]/, "counted from the whole text");
	assert.match(one.note ?? "", /cut at (\d+) characters.*substr\(text, \1 \+ 1\)/);
	const many = fitRows({ columns: ["id", "text"], rows: Array.from({ length: 20 }, (_, id) => [id, long]), more: false });
	assert.equal(many.rows.length, 20, "cells are cut before rows are dropped");
	assert.ok(many.text.length <= MAX_CHARS);
});

test("short cells stay whole beside long ones", () => {
	const session = "01a2a5e1-77de-7528-95ec-2882b5ed4ee7";
	const fitted = fitRows({ columns: ["session", "text"], rows: Array.from({ length: 30 }, () => [session, "y".repeat(5_000)]), more: false });
	assert.ok(fitted.rows.every((row) => row.session === session));
});

test("rows that do not fit even with short cells are left out and counted", () => {
	const fitted = fitRows({ columns: ["text"], rows: Array.from({ length: 900 }, () => ["z".repeat(200)]), more: false });
	assert.ok(fitted.text.length <= MAX_CHARS);
	assert.ok(fitted.rows.length > 50 && fitted.rows.length < 900);
	assert.match(fitted.note ?? "", new RegExp(`The first ${fitted.rows.length} of 900 rows`));
	const more = fitRows({ columns: ["a"], rows: [[1], [2]], more: true });
	assert.match(more.note ?? "", /The first 2 rows; there are more\. Add a WHERE, a LIMIT or an OFFSET\./);
});

test("a row that does not fit even with short cells is a mistake in the query", () => {
	const wide = { columns: Array.from({ length: 1_900 }, () => "text"), rows: [Array.from({ length: 1_900 }, () => "z".repeat(400))], more: false };
	assert.throws(() => fitRows(wide), /does not fit in 20,000 characters.*fewer columns/);
	assert.throws(() => fitRows({ columns: ["c".repeat(30_000)], rows: [[1]], more: false }), /does not fit/);
});

test("a cut never splits a character, and odd values stay readable", () => {
	const fitted = fitRows({ columns: ["text"], rows: Array.from({ length: 40 }, (_, i) => ["😀".repeat(3_000 + i)]), more: false });
	assert.ok(fitted.rows.every((row) => typeof row.text === "string" && Buffer.from(row.text).toString() === row.text));
	assert.equal(plainValue(12n), 12);
	assert.equal(plainValue(2n ** 60n), "1152921504606846976");
	assert.equal(plainValue(new Uint8Array(5)), "<5 bytes>");
	assert.equal(plainValue(null), null);
	assert.equal(plainValue(Number.POSITIVE_INFINITY), "Infinity", "JSON has no infinity");
});
