import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_CALLS, MAX_IN_FLIGHT, runScript, type ScriptHost } from "../lib/swarm/sandbox.ts";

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

test("memory outside the heap and the clock are out of reach: no typed arrays, Atomics or Intl (review H2, M3)", async () => {
	const names = ["ArrayBuffer", "SharedArrayBuffer", "Uint8Array", "Int8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array", "Uint32Array", "Float16Array", "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array", "DataView", "Atomics", "WebAssembly", "Intl"];
	const outcome = await runScript(`return ${JSON.stringify(names)}.filter((name) => typeof globalThis[name] !== "undefined")`, undefined, host().value).done;
	assert.deepEqual(outcome, { ok: true, value: [] });
	const big = await runScript("const a = []; for (let i = 0; i < 6; i++) a.push(new Uint8Array(2e8)); return a.length", undefined, host().value).done;
	assert.equal(big.ok, false);
	assert.match(big.ok ? "" : big.error, /Uint8Array is not defined/);
	assert.deepEqual(await runScript("return (1234.5).toLocaleString('en-US') + ' ' + 'b'.localeCompare('a')", undefined, host().value).done, { ok: true, value: "1,234.5 1" });
});

test("log and phase text is cut, and a flood stops at a limit, inside the worker (review M1)", async () => {
	const h = host();
	const outcome = await runScript('log("x".repeat(100000))\nphase("p".repeat(1000))\nfor (let i = 0; i < 5000; i++) log("line " + i)\nreturn 1', undefined, h.value).done;
	assert.deepEqual(outcome, { ok: true, value: 1 });
	const logs = h.events.filter((event) => event.startsWith("log "));
	assert.equal(logs[0]?.length, "log ".length + 500);
	assert.equal(h.events.find((event) => event.startsWith("phase "))?.length, "phase ".length + 80);
	assert.ok(logs.length <= 1001, `${logs.length} log lines reached the host`);
	assert.match(logs.at(-1) ?? "", /log limit/);
	const long = await runScript('return await agent("x".repeat(30001))', undefined, h.value).done;
	assert.match(long.ok ? "" : long.error, /longer than 30000 characters/);
	assert.equal(h.calls.length, 0, "refused in the worker, never sent");
});

test("failed tasks' log lines are cut and counted too, and big arguments stay in the worker (review round 2, M-a)", async () => {
	const h = host();
	const outcome = await runScript('const big = "x".repeat(100000)\nfor (let i = 0; i < 1500; i++) await parallel([() => { throw big }])\nreturn 1', undefined, h.value).done;
	assert.deepEqual(outcome, { ok: true, value: 1 });
	const logs = h.events.filter((event) => event.startsWith("log "));
	assert.ok(logs.length <= 1001, `${logs.length} lines`);
	for (const line of logs) assert.ok(line.length <= "log ".length + 500, `${line.length} characters`);
	const vote = await runScript('return await vote(3, "x".repeat(30001))', undefined, h.value).done;
	assert.match(vote.ok ? "" : vote.error, /longer than 30000 characters/);
	const options = await runScript('return await agent("x", { label: "y".repeat(3e6) })', undefined, h.value).done;
	assert.match(options.ok ? "" : options.error, /larger than 100000 characters/);
	const result = await runScript('return "z".repeat(3e6)', undefined, h.value).done;
	assert.match(result.ok ? "" : result.error, /larger than 2000000 characters/);
	const thrown = await runScript('throw new Error("e".repeat(50000))', undefined, h.value).done;
	assert.ok(!thrown.ok && thrown.error.length <= 10_000, "the error is cut in the worker");
	assert.equal(h.calls.length, 0);
});

test("a failed call that the script awaits later does not end the run (review round 2, M-c)", async () => {
	const h = host(async (prompt) => { if (prompt === "bad") throw new Error("refused option"); return `did: ${prompt}`; });
	const outcome = await runScript('const a = agent("bad")\nconst b = await agent("good")\ntry { await a } catch (error) { return "caught " + error.message + ", " + b }', undefined, h.value).done;
	assert.deepEqual(outcome, { ok: true, value: "caught refused option, did: good" });
});

test("a nested value too deep for the host is refused in the bridge (review round 2, H-A)", async () => {
	const outcome = await runScript("let v = 0\nfor (let i = 0; i < 300; i++) v = [v]\nreturn v", undefined, host().value).done;
	assert.match(outcome.ok ? "" : outcome.error, /nested deeper than 256 levels/);
	const fine = await runScript("let v = 0\nfor (let i = 0; i < 200; i++) v = [v]\nreturn 1", undefined, host().value).done;
	assert.deepEqual(fine, { ok: true, value: 1 });
});

test("a stack overflow inside the bridge gives the script no object of the worker's realm (review round 3, C1)", async () => {
	const code = `
		const calls = [];
		function deep(n) { try { deep(n + 1); } catch (e) {} if (calls.length < 3000) calls.push(agent("x")); }
		deep(0);
		const settled = await Promise.allSettled(calls);
		const foreign = settled.filter((r) => r.status === "rejected" && !(r.reason instanceof Error));
		let escaped = "no";
		for (const r of foreign) { try { escaped = String(r.reason.constructor.constructor("return typeof process")()); } catch (e) { escaped = "blocked"; } }
		return { foreign: foreign.length, escaped };`;
	for (let round = 0; round < 3; round++) {
		const outcome = await runScript(code, undefined, host(async () => null).value).done;
		assert.deepEqual(outcome, { ok: true, value: { foreign: 0, escaped: "no" } });
	}
});

test("a script can't get stack frames, so no function of the worker's realm (review round 3, C1)", async () => {
	const code = `
		const E = Error;
		Error.prepareStackTrace = (e, frames) => frames;
		try { globalThis.Error = { prepareStackTrace: (e, frames) => frames }; } catch (e) {}
		try { Object.defineProperty(globalThis, "Error", { value: { prepareStackTrace: (e, frames) => frames } }); } catch (e) {}
		return typeof new E("x").stack;`;
	assert.deepEqual(await runScript(code, undefined, host().value).done, { ok: true, value: "string" });
});

test("a flood of calls stays in the worker: a few in flight, each small, none past the call limit (review round 3, H1)", async () => {
	let live = 0;
	let most = 0;
	let calls = 0;
	const value: ScriptHost = {
		agent: async () => {
			calls++;
			most = Math.max(most, ++live);
			await new Promise((resolve) => setImmediate(resolve));
			live--;
			return null;
		},
		vote: async () => null,
		phase: () => undefined,
		log: () => undefined,
	};
	const big = await runScript('return await agent("go", { schema: { description: "x".repeat(200000) } })', undefined, value).done;
	assert.match(big.ok ? "" : big.error, /larger than 100000 characters/);
	assert.equal(calls, 0);
	const flood = await runScript('const all = []\nfor (let i = 0; i < 12000; i++) all.push(agent("go " + i))\nconst settled = await Promise.allSettled(all)\nreturn settled.filter((r) => r.status === "rejected").length', undefined, value).done;
	assert.deepEqual(flood, { ok: true, value: 12000 - (MAX_CALLS + 1) });
	assert.equal(calls, MAX_CALLS + 1, "the call that crosses the limit reaches the host, which stops the run; none after it");
	assert.ok(most <= MAX_IN_FLIGHT, `${most} calls were in flight`);
});

test("after a stop the host handles no message still in the queue, and many stops end the worker once (review round 3, H1)", async () => {
	let calls = 0;
	const warnings: string[] = [];
	const onWarning = (warning: Error) => warnings.push(warning.name);
	process.on("warning", onWarning);
	let run: ReturnType<typeof runScript> | undefined;
	const value: ScriptHost = {
		agent: async () => {
			calls++;
			for (let index = 0; index < 20; index++) void run?.stop("enough");
			return null;
		},
		vote: async () => null,
		phase: () => undefined,
		log: () => undefined,
	};
	run = runScript('for (;;) agent("x".repeat(29000))', undefined, value);
	assert.deepEqual(await run.done, { ok: false, error: "enough" });
	await new Promise((resolve) => setImmediate(resolve));
	process.off("warning", onWarning);
	assert.equal(calls, 1);
	assert.deepEqual(warnings.filter((name) => name === "MaxListenersExceededWarning"), []);
});

test("a script that replaces built-in methods can't send long text or reach the bridge's state (review round 3, H1)", async () => {
	const h = host();
	const code = [
		'String.prototype.slice = function () { return "y".repeat(100000) }',
		'Array.prototype.join = function () { return "z".repeat(100000) }',
		"const realCall = Function.prototype.call",
		"let seen = 0",
		"Function.prototype.call = function (...items) { seen++; return Reflect.apply(this, items[0], items.slice(1)) }",
		'log("a", "b")',
		'phase("p")',
		'const answer = await agent("go")',
		"Function.prototype.call = realCall",
		"return { answer, seen }",
	].join("\n");
	const outcome = await runScript(code, undefined, h.value).done;
	assert.deepEqual(outcome, { ok: true, value: { answer: "did: go", seen: 0 } });
	for (const event of h.events) assert.ok(event.length <= 600, `${event.length} characters reached the host`);
});
