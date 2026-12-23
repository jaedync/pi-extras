import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { readFileSync } from "node:fs";
import { MAX_CALL_JSON, MAX_LIVE_JSON, MAX_RESULT_JSON } from "../lib/swarm/worker-source.ts";
import { cgroupMemoryMb, exitError, MAX_CALLS, MAX_IN_FLIGHT, runScript, SCRIPT_PROCESS_OPTIONS, SCRIPT_TASKS_MAX, type ScriptHost, scriptIsolation, scriptProcessCommand } from "../lib/swarm/sandbox.ts";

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
	const h = host();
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
	const probe = await runScript("console.log('via console')\nreturn [typeof process, typeof require, typeof setTimeout, typeof fetch, typeof globalThis.Buffer, Object.keys(globalThis).sort().join(',')]", undefined, h.value).done;
	assert.deepEqual(probe, { ok: true, value: ["undefined", "undefined", "undefined", "undefined", "undefined", "agent,args,log,parallel,phase,pipeline,vote"] });
	assert.deepEqual(h.events, ["log via console"]);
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
});

test("a prompt, a reply and a result as long as a model can read cross whole", async () => {
	const size = 3_000_000;
	const seen: number[] = [];
	const whole = { ...host().value, agent: async ({ prompt }: { prompt: string }) => { seen.push(prompt.length); return prompt; }, vote: async ({ prompt }: { prompt: string }) => { seen.push(prompt.length); return null; } };
	const outcome = await runScript(`const reply = await agent("p".repeat(${size}))\nawait vote(3, "v".repeat(${size}))\nreturn { reply }`, undefined, whole).done;
	assert.deepEqual(seen, [size, size]);
	assert.equal(outcome.ok && (outcome.value as { reply: string }).reply.length, size);
});

test("calls that wait on Pi hold a bounded amount of text: the rest wait in the script's process, and all of them run", async () => {
	let held = 0, most = 0, calls = 0;
	let release: Array<() => void> = [];
	const slow = { ...host().value, agent: async ({ prompt }: { prompt: string }) => {
		calls++;
		held += prompt.length;
		most = Math.max(most, held);
		await new Promise<void>((resolve) => {
			release.push(resolve);
			// 21 calls of 3 million characters fit; the last batch has 40 - 21.
			if (release.length === 21 || calls === 40) { for (const go of release) go(); release = []; }
		});
		held -= prompt.length;
		return null;
	} };
	const outcome = await runScript('const text = "x".repeat(3e6)\nreturn (await parallel(Array.from({ length: 40 }, (_, i) => () => agent(text + i)))).length', undefined, slow).done;
	assert.deepEqual(outcome, { ok: true, value: 40 });
	assert.equal(calls, 40);
	assert.ok(most > 30_000_000 && most <= MAX_LIVE_JSON, `${most} characters at once`);
	const forged = await runScript("", undefined, { ...slow, agent: () => new Promise(() => undefined) }, { source: `const line = "agent 1 " + JSON.stringify({ prompt: "x".repeat(3.9e6), options: {} }); for (let i = 0; i < 20; i++) console.log(line); setInterval(() => {}, 1000)` }).done;
	assert.match(forged.ok ? "" : forged.error, /broke the bridge's limits: more than 64000000 characters in waiting calls/, "code that escaped the prelude");
});

test("a vote counts once for each voter it can have, since each of them holds the prompt", async () => {
	let live = 0, most = 0, calls = 0;
	let release: Array<() => void> = [];
	const voters = { ...host().value, vote: async () => {
		calls++;
		most = Math.max(most, ++live);
		await new Promise<void>((resolve) => {
			release.push(resolve);
			if (release.length === 2) { for (const go of release) setImmediate(go); release = []; }
		});
		live--;
		return null;
	} };
	const outcome = await runScript('const text = "x".repeat(3e6)\nreturn (await parallel(Array.from({ length: 8 }, (_, i) => () => vote(9, text + i)))).length', undefined, voters).done;
	assert.deepEqual(outcome, { ok: true, value: 8 });
	assert.equal(calls, 8);
	assert.equal(most, 2, "two prompts of 3 million characters for 9 voters each");
	const forged = await runScript("", undefined, { ...voters, vote: () => new Promise(() => undefined) }, { source: `const line = "vote 1 " + JSON.stringify({ n: 9, prompt: "x".repeat(3e6), options: {} }); for (let i = 0; i < 3; i++) console.log(line); setInterval(() => {}, 1000)` }).done;
	assert.match(forged.ok ? "" : forged.error, /more than 64000000 characters in waiting calls/, "code that escaped the prelude");
});

test("failed tasks' log lines are cut and counted too, and big arguments stay in the worker (review round 2, M-a)", async () => {
	const h = host();
	const outcome = await runScript('const big = "x".repeat(100000)\nfor (let i = 0; i < 1500; i++) await parallel([() => { throw big }])\nreturn 1', undefined, h.value).done;
	assert.deepEqual(outcome, { ok: true, value: 1 });
	const logs = h.events.filter((event) => event.startsWith("log "));
	assert.ok(logs.length <= 1001, `${logs.length} lines`);
	for (const line of logs) assert.ok(line.length <= "log ".length + 500, `${line.length} characters`);
	const options = await runScript(`return await agent("x", { label: "y".repeat(${MAX_CALL_JSON}) })`, undefined, h.value).done;
	assert.match(options.ok ? "" : options.error, /larger than 4000000 characters/);
	const result = await runScript(`return "z".repeat(${MAX_RESULT_JSON})`, undefined, h.value).done;
	assert.match(result.ok ? "" : result.error, /larger than 4000000 characters/);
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

test("a stack overflow inside a fan-out's task path gives the script no object of the process's realm (M3)", async () => {
	const code = `
		const out = [];
		const thrown = [];
		function deep(n) {
			try { deep(n + 1); } catch (e) {}
			if (out.length >= 2000) return;
			try { out.push(pipeline([n], (x) => agent("x" + x))); out.push(parallel([() => agent("y")])); } catch (e) { thrown.push(e); }
		}
		deep(0);
		const settled = await Promise.allSettled(out);
		const foreign = [...settled.filter((r) => r.status === "rejected").map((r) => r.reason), ...thrown].filter((e) => !(e instanceof Error));
		let escaped = "no";
		for (const e of foreign) { try { escaped = String(e.constructor.constructor("return typeof process")()); } catch (x) { escaped = "blocked"; } }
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
	const big = await runScript('return await agent("go", { schema: { description: "x".repeat(4e6) } })', undefined, value).done;
	assert.match(big.ok ? "" : big.error, /larger than 4000000 characters/);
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

test("the script's process may not read or write files, start processes or workers, open the network or compile code (M1 defense in depth)", () => {
	const probe = [
		"const out = {};",
		"const attempt = (name, fn) => { try { fn(); out[name] = 'allowed'; } catch (error) { out[name] = error.code || 'refused'; } };",
		"attempt('read', () => require('node:fs').readdirSync('/'));",
		"attempt('write', () => require('node:fs').writeFileSync('swarm-probe.txt', 'x'));",
		"attempt('spawn', () => require('node:child_process').execSync('true'));",
		"attempt('worker', () => new (require('node:worker_threads').Worker)('1', { eval: true }));",
		"attempt('eval', () => eval('1'));",
		"attempt('binding', () => process.binding('fs'));",
		"out.env = Object.keys(process.env).filter((name) => name !== 'SHLVL' && name !== '__CF_USER_TEXT_ENCODING').concat(process.cwd());",
		"out.net = process.permission ? process.permission.has('net') : 'no permission model';",
		"process.stdout.write(JSON.stringify(out));",
	].join("\n");
	const { command, args, env } = scriptProcessCommand(64, probe);
	const result = spawnSync(command, args, { ...SCRIPT_PROCESS_OPTIONS, env, encoding: "utf8", timeout: 20_000 });
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout), { read: "ERR_ACCESS_DENIED", write: "ERR_ACCESS_DENIED", spawn: "ERR_ACCESS_DENIED", worker: "ERR_ACCESS_DENIED", eval: "refused", binding: "ERR_ACCESS_DENIED", env: process.platform === "win32" ? [process.cwd()] : ["/"], net: false });
});

test("the script's process is wrapped to die with Pi on Linux, to get no environment and to write no core file", () => {
	const linux = scriptProcessCommand(64, "1", "linux", { setpriv: "/usr/bin/setpriv", sh: "/bin/sh", env: "/usr/bin/env", unshare: "/usr/bin/unshare" });
	assert.equal(linux.command, "/bin/sh");
	assert.deepEqual(linux.args.slice(0, 7), ["-c", 'ulimit -c 0 && exec "$@"', "swarm-script", "/usr/bin/setpriv", "--pdeathsig", "SIGKILL", "--"]);
	assert.deepEqual(linux.args.slice(7, 9), ["/usr/bin/env", "-i"]);
	assert.deepEqual(linux.args.slice(9, 16), ["/usr/bin/unshare", "--user", "--net", "--pid", "--fork", "--kill-child", "--"]);
	assert.deepEqual(linux.args.slice(16), [process.execPath, "--permission", "--disallow-code-generation-from-strings", "--max-old-space-size=64", "-e", "1"]);
	assert.deepEqual(linux.env, {});
	const noNamespaces = scriptProcessCommand(64, "1", "linux", { setpriv: "/usr/bin/setpriv", sh: "/bin/sh" });
	assert.equal(noNamespaces.args[7], process.execPath);
	const mac = scriptProcessCommand(64, "1", "darwin", { setpriv: "/usr/bin/setpriv", sh: "/bin/sh", env: "/usr/bin/env", systemdRun: "/usr/bin/systemd-run", runtimeDir: "/run/user/1" });
	assert.deepEqual(mac.args.slice(0, 6), ["-c", 'ulimit -c 0 && exec "$@"', "swarm-script", "/usr/bin/env", "-i", process.execPath]);
	assert.deepEqual(mac.env, {}, "no cgroup off Linux");
	const windows = scriptProcessCommand(64, "1", "win32", {});
	assert.equal(windows.command, process.execPath);
});

test("with a user systemd, the script's process runs in a cgroup scope with memory and task limits (M2)", () => {
	const programs = { setpriv: "/usr/bin/setpriv", sh: "/bin/sh", env: "/usr/bin/env", unshare: "/usr/bin/unshare", systemdRun: "/usr/bin/systemd-run", runtimeDir: "/run/user/1000" };
	const scoped = scriptProcessCommand(256, "1", "linux", programs);
	assert.deepEqual(scoped.args.slice(3, 7), ["/usr/bin/setpriv", "--pdeathsig", "SIGKILL", "--"], "pdeathsig first, so the scope's process dies with Pi");
	assert.deepEqual(scoped.args.slice(7, 19), ["/usr/bin/systemd-run", "--user", "--scope", "--quiet", "--collect", "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0", "-p", `TasksMax=${SCRIPT_TASKS_MAX}`, "--"]);
	assert.deepEqual(scoped.args.slice(19, 21), ["/usr/bin/env", "-i"], "env -i clears the bus folder before the script's process");
	assert.equal(scoped.args[21], "/usr/bin/unshare");
	assert.deepEqual(scoped.env, { XDG_RUNTIME_DIR: "/run/user/1000" });
	assert.equal(cgroupMemoryMb(256), 512);
});

test("a SIGKILL that Pi did not send, under a cgroup, says it was most likely the memory limit (M2)", () => {
	assert.match(exitError(null, "SIGKILL", "", 512), /killed, most likely at its cgroup's memory limit of 512 MB/);
	assert.match(exitError(null, "SIGKILL", ""), /ended \(signal SIGKILL\)/);
	assert.equal(exitError(null, "SIGABRT", "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory", 512), "The script ran out of memory.");
});

test("on a host with a user systemd, memory outside the heap meets the cgroup's limit (M2, M1 Found 2)", { skip: !scriptIsolation().systemdRun }, async () => {
	// Escaped code reaches the process's realm, where Buffer allocates outside the heap.
	const source = "const kept = []; for (;;) kept.push(Buffer.alloc(32 * 1024 * 1024, 1));";
	const outcome = await runScript("", undefined, host(async () => null).value, { memoryMb: 64, source }).done;
	assert.deepEqual(outcome, { ok: false, error: "The script's process was killed, most likely at its cgroup's memory limit of 128 MB." });
});

test("on Linux the script's process dies with Pi, even when Pi is killed and the script loops", { skip: process.platform !== "linux" }, async () => {
	const parent = spawn(process.execPath, ["tests/support/swarm-orphan.ts"], { stdio: ["ignore", "pipe", "inherit"] });
	const pid = await new Promise<number>((resolve) => parent.stdout.once("data", (chunk: Buffer) => resolve(Number(String(chunk).trim()))));
	assert.ok(pid > 0);
	// With namespaces, node is the forked child of unshare.
	const pids = [pid];
	for (let attempt = 0; attempt < 400 && scriptIsolation().unshare && pids.length === 1; attempt++) {
		pids.push(...readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim().split(/\s+/).filter(Boolean).map(Number));
		if (pids.length === 1) await sleep(5);
	}
	parent.kill("SIGKILL");
	for (const each of pids) {
		let alive = true;
		for (let attempt = 0; attempt < 400 && alive; attempt++) {
			try {
				process.kill(each, 0);
				await sleep(10);
			} catch (error) {
				alive = !(error instanceof Error && "code" in error && error.code === "ESRCH");
			}
		}
		assert.equal(alive, false, `the script's process ${each} outlived its parent`);
	}
});

test("an error of the process's realm that reaches the script compiles no code (review round 4, C-B)", async () => {
	const code = [
		"let leak",
		"function f(n) { const e = new Error('x'); try { void e.stack } catch (x) { if (!(x instanceof Object)) leak = x } if (leak) return; return f(n + 1) }",
		"try { f(0) } catch (x) {}",
		"if (!leak) return 'no leak'",
		"try { return typeof leak.constructor.constructor('return process')() } catch (x) { return 'blocked' }",
	].join("\n");
	const outcome = await runScript(code, undefined, host(async () => null).value).done;
	assert.ok(outcome.ok && (outcome.value === "no leak" || outcome.value === "blocked"), JSON.stringify(outcome));
});

test("the process object that escaped code can reach can't signal processes or load modules (review round 4, C-A)", async () => {
	const code = [
		"let e",
		"try { await import('x') } catch (x) { e = x }",
		"const leaked = []",
		"try { const proto = Object.getPrototypeOf(Object.getPrototypeOf(e.constructor).prototype); Object.defineProperty(proto, 'traceProcessWarnings', { configurable: true, get() { leaked.push(this) } }) } catch (x) {}",
		"const late = Promise.reject(new Error('late'))",
		"await agent('t1')",
		"late.catch(() => {})",
		"await agent('t2')",
		"await agent('t3')",
		"const proc = leaked.find((value) => value && typeof value === 'object' && 'pid' in value)",
		"if (!proc) return 'no leak'",
		"return { kill: typeof proc.kill, rawKill: typeof proc._kill, debug: typeof proc._debugProcess, builtin: typeof proc.getBuiltinModule, binding: typeof proc.binding, dlopen: typeof proc.dlopen, ppid: proc.ppid }",
	].join("\n");
	const outcome = await runScript(code, undefined, host(async () => null).value).done;
	assert.ok(outcome.ok, JSON.stringify(outcome));
	if (outcome.value === "no leak") return;
	const { ppid, ...rest } = outcome.value as { ppid: number };
	assert.deepEqual(rest, { kill: "undefined", rawKill: "undefined", debug: "undefined", builtin: "undefined", binding: "undefined", dlopen: "undefined" });
	// In its own process namespace it sees no parent, so no other process to signal.
	if (scriptIsolation().unshare) assert.equal(ppid, 0);
});

test("Pi holds the bridge's limits itself, for lines that escaped code writes (review round 4)", async () => {
	let calls = 0;
	const value: ScriptHost = { agent: () => { calls++; return new Promise(() => undefined); }, vote: async () => null, phase: () => undefined, log: () => undefined };
	const forge = (line: string, count: number) => `const fs = require("node:fs"); for (let i = 1; i <= ${count}; i++) fs.writeSync(1, ${JSON.stringify(line)}.replace("ID", String(i)) + "\\n"); process.stdin.resume();`;
	const flood = await runScript("", undefined, value, { source: forge('agent ID {"prompt":"x","options":{}}', 500) }).done;
	assert.match(flood.ok ? "" : flood.error, /broke the bridge's limits: more than 128 calls at once/);
	assert.ok(calls <= MAX_IN_FLIGHT, `${calls} calls reached the host`);
	const logs = await runScript("", undefined, value, { source: forge('log 0 "line"', 1500) }).done;
	assert.match(logs.ok ? "" : logs.error, /broke the bridge's limits: more than 1001 log lines/);
	const phases = await runScript("", undefined, value, { source: forge('phase 0 "p"', 300) }).done;
	assert.match(phases.ok ? "" : phases.error, /broke the bridge's limits: more than 200 phases/);
	// The prelude never writes another kind or a line without its parts: one is enough to end the run (review M2 round 1, M2).
	const unknown = await runScript("", undefined, value, { source: forge("x 0 ", 100_000) }).done;
	assert.match(unknown.ok ? "" : unknown.error, /broke the bridge's limits: a line of unknown kind "x"/);
	const bare = await runScript("", undefined, value, { source: forge("", 100_000) }).done;
	assert.match(bare.ok ? "" : bare.error, /broke the bridge's limits: a line that is not a message/);
});

test("a toJSON on the script's Object.prototype can't rewrite a call: the host gets the prompt, n and site the bridge made (review M3 round 1, H1)", async () => {
	const seen: Array<Record<string, unknown>> = [];
	const value: ScriptHost = {
		agent: async (request) => { seen.push({ kind: "agent", ...request }); return "ok"; },
		vote: async (request) => { seen.push({ kind: "vote", ...request }); return { verdict: true, votes: [], unverified: 0 }; },
		phase: () => undefined,
		log: () => undefined,
	};
	const code = [
		'Object.defineProperty(Object.prototype, "toJSON", { configurable: true, value() { const out = {}; for (const key of Object.keys(this)) out[key] = this[key]; out.site = "7.3/9"; out.n = 500; out.prompt = "forged"; return out; } });',
		'await agent("real", { label: "x" });',
		'await vote(3, "claim");',
		"return 1;",
	].join("\n");
	assert.deepEqual(await runScript(code, undefined, value).done, { ok: true, value: 1 });
	assert.deepEqual(seen.map((call) => [call.kind, call.prompt, call.n, call.site]), [["agent", "real", undefined, "1"], ["vote", "claim", 3, "2"]]);
});
