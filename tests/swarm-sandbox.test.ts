import { test } from "node:test";
import assert from "node:assert/strict";
import { runScript, type ScriptHost } from "../lib/swarm/sandbox.ts";

function host(answer: (prompt: string, options: Record<string, unknown>) => Promise<unknown> = async (prompt) => `did: ${prompt}`) {
	const events: string[] = [];
	const calls: Array<{ prompt: string; options: Record<string, unknown> }> = [];
	const value: ScriptHost = {
		agent: async (request) => { calls.push(request); return answer(request.prompt, request.options); },
		vote: async (request) => ({ verdict: true, votes: [], unverified: 0, n: request.n }),
		phase: (title) => events.push(`phase ${title}`),
		log: (text) => events.push(`log ${text}`),
	};
	return { value, events, calls };
}

test("a script calls agents, reads args, names phases and returns a value", async () => {
	const h = host();
	const run = runScript('phase("Scout")\nlog("files", args.files.length)\nconst out = await pipeline(args.files, (f) => agent("read " + f, { model: "flash" }))\nreturn { out }', { files: ["a", "b"] }, h.value);
	assert.deepEqual(await run.done, { ok: true, value: { out: ["did: read a", "did: read b"] } });
	assert.deepEqual(h.events, ["phase Scout", "log files 2"]);
	assert.deepEqual(h.calls.map((call) => call.options), [{ model: "flash" }, { model: "flash" }]);
});

test("time, randomness and a Date of now throw; a Date of a given time works", async () => {
	for (const code of ["return Date.now()", "return Math.random()", "return new Date()", "return Date()", "return Temporal.Now.instant()"]) {
		const outcome = await runScript(code, undefined, host().value).done;
		assert.equal(outcome.ok, false, code);
	}
	assert.deepEqual(await runScript("return new Date(0).toISOString()", undefined, host().value).done, { ok: true, value: "1970-01-01T00:00:00.000Z" });
	assert.deepEqual(await runScript("return new Date(0) instanceof Date", undefined, host().value).done, { ok: true, value: true });
});

test("the script has no modules, process, timers, eval or way out to the worker's realm", async () => {
	const attempts = [
		"return require('fs')",
		"return process.env",
		"return await import('node:fs')",
		"return setTimeout",
		"return eval('1')",
		"return new Function('return 1')()",
		"return agent.constructor.constructor('return process')()",
		"return (async () => 1).constructor('return process')()",
		"return log.constructor('return globalThis')()",
	];
	for (const code of attempts) {
		const outcome = await runScript(code, undefined, host().value).done;
		assert.equal(outcome.ok, false, code);
	}
	const probe = await runScript("return [typeof process, typeof require, typeof setTimeout, typeof fetch, typeof globalThis.Buffer, Object.keys(globalThis).sort().join(',')]", undefined, host().value).done;
	assert.deepEqual(probe, { ok: true, value: ["undefined", "undefined", "undefined", "undefined", "undefined", "Date,agent,args,console,log,parallel,phase,pipeline,vote"] });
});

test("a promise method the script replaces never receives a worker function", async () => {
	const code = `
		const seen = [];
		Promise.prototype.then = function (a, b) { seen.push(typeof a); return seen; };
		JSON.stringify = () => { throw new Error("hijacked"); };
		return 1`;
	const outcome = await runScript(code, undefined, host().value).done;
	assert.deepEqual(outcome, { ok: true, value: 1 });
});

test("an endless loop costs only the worker, and a stop ends it", async () => {
	const run = runScript("while (true) {}", undefined, host().value);
	await run.stop("stopped by the test");
	assert.deepEqual(await run.done, { ok: false, error: "stopped by the test" });
});

test("a failed agent call is null inside parallel and pipeline, and an error when awaited alone", async () => {
	const h = host(async (prompt) => { if (prompt === "bad") throw new Error("refused"); return prompt; });
	const fan = await runScript('return await parallel([() => agent("ok"), () => agent("bad"), agent("ok2")])', undefined, h.value).done;
	assert.deepEqual(fan, { ok: true, value: ["ok", null, "ok2"] });
	const piped = await runScript('return await pipeline(["ok", "bad"], (p) => { if (p === "bad") throw new Error("sync"); return agent(p) })', undefined, h.value).done;
	assert.deepEqual(piped, { ok: true, value: ["ok", null] });
	const alone = await runScript('return await agent("bad")', undefined, h.value).done;
	assert.deepEqual(alone, { ok: false, error: "refused" });
});

test("bad arguments are refused with what is wrong", async () => {
	const h = host();
	for (const [code, why] of [
		['return await agent("")', /prompt must be a non-empty string/],
		['return await agent("x", { schema: { a: 1n } })', /plain JSON data/],
		['return await vote(0, "x")', /whole number from 1 to 9/],
		["return await pipeline('abc', (x) => x)", /takes a list/],
		["return await parallel(new Array(5000).fill(0))", /at most 4096/],
		["return () => 1", /plain JSON data|undefined/],
	] as const) {
		const outcome = await runScript(code, undefined, h.value).done;
		if (outcome.ok) assert.equal(outcome.value, undefined, code);
		else assert.match(outcome.error, why, code);
	}
});

test("a script that throws ends with its error, and a syntax error is reported", async () => {
	assert.deepEqual(await runScript("throw new Error('nope')", undefined, host().value).done, { ok: false, error: "nope" });
	const outcome = await runScript("return (", undefined, host().value).done;
	assert.equal(outcome.ok, false);
});

test("a script that eats its memory ends, and Pi does not", async () => {
	const outcome = await runScript("const a = []; while (true) a.push(new Array(1e6).fill(1))", undefined, host().value, { memoryMb: 32 }).done;
	assert.equal(outcome.ok, false);
});

test("vote goes to the host", async () => {
	assert.deepEqual(await runScript('return await vote(3, "real?")', undefined, host().value).done, { ok: true, value: { verdict: true, votes: [], unverified: 0, n: 3 } });
});
