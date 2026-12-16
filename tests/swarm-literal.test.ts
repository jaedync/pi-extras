import { test } from "node:test";
import assert from "node:assert/strict";
import { parseLiteral } from "../lib/swarm/literal.ts";

test("plain literals are read as data", () => {
	assert.deepEqual(parseLiteral(` { a: 1, 'b': "two", c: [true, false, null, -0.5, 1e3, .25], d: {}, e: [], } `), { ok: true, value: { a: 1, b: "two", c: [true, false, null, -0.5, 1000, 0.25], d: {}, e: [] } });
	assert.deepEqual(parseLiteral(String.raw`"\n\t\r\b\f\v\0\'\"\\ \x41 \u00e9 \u{1F600}"`), { ok: true, value: "\n\t\r\b\f\v\0'\"\\ A é 😀" });
	assert.deepEqual(parseLiteral("/* c */ [1, // two\n 2]"), { ok: true, value: [1, 2] });
	const proto = parseLiteral('{ "__proto__": { "polluted": true } }');
	assert.ok(proto.ok);
	assert.equal(Object.getPrototypeOf(proto.value), Object.prototype);
	assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test("anything that is code, or not one whole value, is refused with where", () => {
	for (const [text, why] of [
		["{ a: b }", /the name b, which is code/],
		["{ a: 1 } x", /more text after the value/],
		["{ a 1 }", /a key without ": value"/],
		["[1 2]", /"2", where "," or "]" must be/],
		["'open", /does not close on its line/],
		["{ a: '\\q' }", /the escape \\q/],
		["{ a: '\\u{110000}' }", /above U\+10FFFF/],
		["/* open", /an unclosed comment/],
		["", /the end, where a value must be/],
		["{ 1: 2 }", /where a plain key must be/],
		["[".repeat(20) + "]".repeat(20), /nesting deeper than 16/],
	] as const) {
		const parsed = parseLiteral(text);
		assert.ok(!parsed.ok, text);
		assert.match(parsed.error, why, text);
	}
});
