import { test } from "node:test";
import assert from "node:assert/strict";
import { checkSchema, extractJson, schemaProblem, validate } from "../lib/swarm/schema.ts";

const FINDINGS = {
	type: "object", required: ["file", "findings"], additionalProperties: false,
	properties: {
		file: { type: "string", minLength: 1 },
		findings: { type: "array", maxItems: 3, items: { type: "object", required: ["line"], properties: { line: { type: "integer", minimum: 1 }, severity: { enum: ["high", "low"] } } } },
	},
};

test("a value that matches the schema passes", () => {
	assert.deepEqual(validate({ file: "a.ts", findings: [{ line: 3, severity: "high" }] }, FINDINGS), []);
	assert.deepEqual(validate(null, { type: ["object", "null"] }), []);
	assert.deepEqual(validate(2, { anyOf: [{ type: "string" }, { type: "integer" }] }), []);
});

test("each mismatch is named by its path", () => {
	const errors = validate({ file: "", findings: [{ line: 0, severity: "mid" }, {}, {}, {}], extra: 1 }, FINDINGS);
	assert.deepEqual(errors, [
		"$.file: shorter than 1 characters",
		"$.findings: more than 3 items",
		"$.findings[0].line: less than 1",
		"$.findings[0].severity: not one of \"high\", \"low\"",
		"$.findings[1]: missing required line",
		"$.findings[2]: missing required line",
		"$.findings[3]: missing required line",
		"$: unexpected property extra",
	]);
	assert.deepEqual(validate("x", { type: "integer" }), ["$: expected integer, got string"]);
	assert.deepEqual(validate(1.5, { type: "integer" }), ["$: expected integer, got number"]);
});

test("a schema with an unknown keyword or a contradiction is refused before any agent starts", () => {
	assert.equal(schemaProblem(FINDINGS), undefined);
	assert.match(schemaProblem({ type: "object", patternProperties: {} }) ?? "", /patternProperties is not supported/);
	assert.match(schemaProblem({ type: "object", required: ["a"], properties: {}, additionalProperties: false }) ?? "", /requires a, which additionalProperties: false rules out/);
	assert.match(schemaProblem({ type: "strng" }) ?? "", /unknown type strng/);
	assert.match(schemaProblem("not a schema") ?? "", /must be an object/);
	assert.equal(schemaProblem({ title: "t", description: "d", type: "string", $schema: "x" }), undefined);
});

test("JSON comes out of plain replies, fenced blocks and surrounding prose", () => {
	assert.deepEqual(extractJson('{"a":1}'), { ok: true, value: { a: 1 } });
	assert.deepEqual(extractJson("Here you go:\n```json\n[1, 2]\n```\nDone."), { ok: true, value: [1, 2] });
	assert.deepEqual(extractJson('The result is {"verdict": true, "reason": "a } in text"} as asked.'), { ok: true, value: { verdict: true, reason: "a } in text" } });
	assert.equal(extractJson("no json here").ok, false);
	assert.equal(extractJson("").ok, false);
});

test("checkSchema returns the parsed value or every problem", () => {
	assert.deepEqual(checkSchema('{"file":"a","findings":[]}', FINDINGS), { ok: true, value: { file: "a", findings: [] } });
	const bad = checkSchema('{"file":"a"}', FINDINGS);
	assert.ok(!bad.ok);
	assert.match(bad.error, /missing required findings/);
	const none = checkSchema("I could not do it.", FINDINGS);
	assert.ok(!none.ok && /no JSON value/.test(none.error));
});

test("a long reply is refused before any scan, and unclosed openers are read in one pass (review round 2, H-B)", () => {
	assert.match((checkSchema("x".repeat(4_000_001), { type: "object" }) as { error: string }).error, /longer than 4000000 characters/);
	assert.deepEqual(checkSchema(JSON.stringify({ text: "x".repeat(1_500_000) }), { type: "object" }).ok, true, "as long as a model can write");
	assert.equal(extractJson("{".repeat(60_000)).ok, false);
	assert.equal(extractJson('{"b": ['.repeat(20_000)).ok, false);
	assert.deepEqual(extractJson('noise { not json } then {"a": [1, "}"]} and [2]'), { ok: true, value: { a: [1, "}"] } });
	assert.deepEqual(extractJson('[1, {"x": "]"}] tail'), { ok: true, value: [1, { x: "]" }] });
	assert.deepEqual(extractJson('an opener { that never closes, then {"a": 1}'), { ok: true, value: { a: 1 } });
});
