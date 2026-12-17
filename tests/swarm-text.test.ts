/**
 * Text that a script or a worker wrote, made safe to draw (lib/swarm/text.ts).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { oneLine, plainText } from "../lib/swarm/text.ts";

test("plain text drops terminal escapes, control characters, bidi controls and invisible marks, and keeps line breaks (review M4 round 2, L2)", () => {
	assert.equal(plainText("a\x1b[31mb\x1b]8;;https://x\x07c\x1b]8;;\x07\x9bd"), "abcd");
	assert.equal(plainText("left\u202Ethgir\u202C \u2066iso\u2069 \u200Fmark\u200E \u061C \uFEFFz\u200B\u2060w"), "leftthgir iso mark  zw");
	assert.equal(plainText("one\ntwo\tthree"), "one\ntwo  three");
	assert.equal(plainText("sep\u2028line\u2029para"), "seplinepara");
	assert.equal(plainText("family \u{1F468}\u200D\u{1F469}"), "family \u{1F468}\u200D\u{1F469}", "a joiner in an emoji stays");
	assert.equal(oneLine("  a\n\u202E b  "), "a b");
});
