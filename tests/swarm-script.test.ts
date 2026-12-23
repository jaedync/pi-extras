import { test } from "node:test";
import assert from "node:assert/strict";
import { parseScript } from "../lib/swarm/script.ts";

const AUDIT = `export const meta = {
  name: 'audit-routes',
  description: "Find missing auth checks",
  phases: ["Scout", "Audit", "Verify"],
}

phase("Scout")
const { files } = await agent("List every route file.", { schema: FILES, model: "flash" })
phase('Audit')
const found = await pipeline(files, (f) => agent("Audit " + f, { model: 'haiku', label: f }))
phase("Verify")
const checked = await vote(3, "Is this real?", { model: "flash" })
phase("Report")
return await agent("Write one report", { model: "synth" })
`;

test("meta, phases, models and the agent estimate come from the script", () => {
	const parsed = parseScript(AUDIT);
	assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
	const { script } = parsed;
	assert.equal(script.name, "audit-routes");
	assert.equal(script.description, "Find missing auth checks");
	assert.deepEqual(script.phases, ["Scout", "Audit", "Verify", "Report"]);
	assert.deepEqual(script.models, ["flash", "haiku", "synth"]);
	assert.deepEqual(script.estimate, { agents: 6, open: true });
	assert.ok(!script.body.includes("export const meta"));
	assert.ok(script.body.includes('phase("Scout")'));
});

test("a script without meta takes the name it is given", () => {
	const parsed = parseScript('return await agent("hi")', "quick-look");
	assert.ok(parsed.ok);
	assert.equal(parsed.script.name, "quick-look");
	assert.deepEqual(parsed.script.estimate, { agents: 1, open: false });
	assert.deepEqual(parsed.script.phases, []);
});

test("workers have the web tools unless meta says web: false", () => {
	const web = (meta: string) => {
		const parsed = parseScript(`${meta}return agent("Find the docs")`);
		assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
		return [parsed.script.web, parsed.script.webAsked];
	};
	assert.deepEqual(web(""), [true, false]);
	assert.deepEqual(web('export const meta = { name: "research" }\n'), [true, false]);
	assert.deepEqual(web("export const meta = { web: true }\n"), [true, true], "a journal's keys tell the two apart");
	assert.deepEqual(web("export const meta = { web: false }\n"), [false, false]);
	const bad = parseScript('export const meta = { web: "yes" }\nreturn 1');
	assert.ok(!bad.ok);
	assert.match(bad.error, /meta\.web must be true or false/);
});

test("a loop makes the estimate open", () => {
	const parsed = parseScript("for (const x of args.files) await agent(x)");
	assert.ok(parsed.ok && parsed.script.estimate.open);
});

test("imports, require and syntax errors are refused before the run starts", () => {
	for (const [source, why] of [
		["import fs from 'node:fs'\nreturn 1", /import/],
		["const m = await import('node:fs')", /import/],
		["const fs = require('fs')", /require/],
		["return await agent(", /Syntax error/],
		["export const meta = { name: 'x', run: go() }\nreturn 1", /plain object literal/],
		["export const meta = { name: 5 }\nreturn 1", /meta.name/],
		["", /empty/],
	] as const) {
		const parsed = parseScript(source);
		assert.ok(!parsed.ok, source);
		assert.match(parsed.error, why);
	}
});

test("words inside strings and comments are not code", () => {
	const parsed = parseScript('// we never require("x")\nreturn await agent("explain import(\\"x\\") and require(y)")');
	assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
});

test("a syntax error names its line in the script as written", () => {
	const parsed = parseScript("export const meta = { name: 'x' }\nconst a = 1\nconst = 2");
	assert.ok(!parsed.ok);
	assert.match(parsed.error, /line 3/);
});

test("a name must be short and plain", () => {
	const parsed = parseScript("export const meta = { name: 'Audit All The Things!!' }\nreturn 1");
	assert.ok(parsed.ok);
	assert.equal(parsed.script.name, "audit-all-the-things");
});

test("the meta block is read as data: code in it is refused and never runs (review H1)", () => {
	for (const meta of [
		'export const meta = { name: "x", k: Function`return 1``` }',
		'export const meta = { name: "x", toJSON: Function`return 1` }',
		'export const meta = { name: `x${1}` }',
		'export const meta = { name: "x", n: 1 + 2 }',
		'export const meta = { name: "x", g: globalThis }',
		'export const meta = { ["name"]: "x" }',
		'export const meta = { name: "x" "y" }',
		'export const meta = { name: "x", phases: ["a" "b"] }',
		'export const meta = { name: "x\ny" }',
	]) {
		const parsed = parseScript(`${meta}\nreturn 1`);
		assert.ok(!parsed.ok, meta);
		assert.match(parsed.error, /^meta must be a plain object literal/, meta);
	}
	const ok = parseScript(`export const meta = {
	// a comment
	name: 'audit', "description": "say \\"hi\\" \\u00e9", phases: ["A", 'B',], n: -1.5e2, t: true, f: false, z: null, nested: { a: [1, { b: 2 }] }, __proto__: "own",
};
return 1`);
	assert.ok(ok.ok, ok.ok ? "" : ok.error);
	assert.equal(ok.script.name, "audit");
	assert.equal(ok.script.description, 'say "hi" é');
	assert.deepEqual(ok.script.phases, ["A", "B"]);
	assert.equal(({} as Record<string, unknown>).own, undefined);
});

test("meta.caps may lower a run's caps; anything else in it is refused (M4)", () => {
	const ok = parseScript('export const meta = { name: "s", caps: { goUnits: 0.005, maxAgents: 6, maxConcurrent: 2, maxWallMinutes: 5 } }\nreturn 1');
	assert.ok(ok.ok, ok.ok ? "" : ok.error);
	assert.deepEqual(ok.script.caps, { goUnits: 0.005, maxAgents: 6, maxConcurrent: 2, maxWallMinutes: 5 });
	assert.equal((parseScript('export const meta = { name: "s" }\nreturn 1') as { script: { caps?: unknown } }).script.caps, undefined);
	for (const bad of ['caps: 3', 'caps: { goUnits: 0 }', 'caps: { maxAgents: 2.5 }', 'caps: { maxAgents: -1 }', 'caps: { maxTurns: 3 }', 'caps: { goUnits: "1" }', 'caps: [1]']) {
		const parsed = parseScript(`export const meta = { name: "s", ${bad} }\nreturn 1`);
		assert.ok(!parsed.ok, bad);
		assert.match(parsed.error, /meta\.caps/, bad);
	}
});

test("a meta.caps key is shown as plain text, and phases are cut as the run cuts them (review M4 round 2, L1 and L3)", () => {
	const bad = parseScript('export const meta = { name: "c", caps: { "bad\\x1b]52;c;aGVsbG8=\\x07key": 1 } }\nreturn 1');
	assert.ok(!bad.ok);
	assert.doesNotMatch(bad.error, /[\x1b\x07]/);
	assert.match(bad.error, /It has badkey\.$/);
	const titles = Array.from({ length: 60 }, (_, index) => `"${String(index).padStart(2, "0")}${"p".repeat(100)}"`);
	const many = parseScript(`export const meta = { name: "p", phases: [${titles.join(", ")}] }\nphase("extra")\nreturn 1`);
	assert.ok(many.ok);
	assert.equal(many.script.phases.length, 50);
	assert.ok(many.script.phases.every((phase) => phase.length === 80));
});
