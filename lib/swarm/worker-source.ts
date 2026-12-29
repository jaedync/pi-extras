/**
 * The code of the swarm script's process, as text for `node -e`: the package
 * is TypeScript that Pi loads, and a script file would need the same loader.
 *
 * The script runs in a vm context of its own with only the swarm API as
 * globals. Nothing of the process's own realm reaches it: the prelude keeps the
 * one host function (`send`) in a closure and passes only strings and
 * numbers across, and the context compiles no code from strings. Date.now(),
 * Math.random() and a Date of now throw, so a relaunched run (M3) repeats
 * the same agent() calls. Typed arrays and ArrayBuffer are gone, because
 * their memory is outside the heap limit; Intl is gone, because it formats
 * the time now. Log and phase text is cut and counted before it is sent.
 */

/** Calls that may wait on Pi at once, and with MAX_LIVE_JSON what bounds Pi's memory: agents in line for a model that turns them away must not keep back a call to another model. */
export const MAX_IN_FLIGHT = 10_000;
/** The longest list of parallel() and pipeline(). */
export const MAX_LIST = 100_000;
/**
 * The largest call and result as JSON: about a million tokens, more than a
 * worker's model reads, so no script meets it with a prompt that could run.
 * What protects Pi's memory is the bound on all the calls that wait on it.
 * A vote counts once for each voter it can have, since each holds the prompt.
 */
export const MAX_CALL_JSON = 4_000_000;
export const MAX_RESULT_JSON = 4_000_000;
export const MAX_LIVE_JSON = 64_000_000;
export const MAX_VOTERS = 9;
/** Log lines (and the one that says the limit was met) and phases the script may send. */
export const MAX_LOGS = 1000;
export const MAX_PHASES = 200;

/** Runs inside the script's context, before the script. Returns the control function the worker calls with primitives only. */
const PRELUDE = String.raw`"use strict";
(function (send, argsJson, enter, where) {
	// Taken before the script runs: it may replace any built-in method, and the bridge must not call its versions (review round 3).
	const stringify = JSON.stringify, parse = JSON.parse, apply = Reflect.apply, promiseThen = Promise.prototype.then, slice = String.prototype.slice;
	const PromiseCtor = Promise, isArray = Array.isArray, RealDate = Date, RealString = String, mapCtor = Map, RealError = Error, define = Object.defineProperty;
	const pending = new mapCtor(), waiting = new mapCtor();
	const mapProto = mapCtor.prototype, mapGetFn = mapProto.get, mapSetFn = mapProto.set, mapDeleteFn = mapProto.delete;
	const mapGet = (map, key) => apply(mapGetFn, map, [key]), mapSet = (map, key, value) => apply(mapSetFn, map, [key, value]), mapDelete = (map, key) => apply(mapDeleteFn, map, [key]);
	const then = (promise, onValue, onError) => apply(promiseThen, promise, [onValue, onError]);
	const MAX_IN_FLIGHT = ${MAX_IN_FLIGHT}, MAX_CALL_JSON = ${MAX_CALL_JSON}, MAX_LIVE_JSON = ${MAX_LIVE_JSON}, MAX_VOTERS = ${MAX_VOTERS}, MAX_JSON = ${MAX_RESULT_JSON};
	let seq = 0, live = 0, liveJson = 0, head = 0, tail = 0;
	const text = (value) => (typeof value === "string" ? value : stringify(value) ?? RealString(value));
	// send is the worker realm's function, so what it throws (a stack overflow inside it) is that realm's object: it never reaches the script (review round 3, C1).
	const post = (kind, id, json) => { try { send(kind, id, json); return true; } catch (ignored) { return false; } };
	const dispatch = (id) => {
		const entry = mapGet(pending, id);
		live++;
		liveJson += entry.size;
		if (post(entry.kind, id, entry.json)) { entry.json = undefined; return; }
		live--;
		liveJson -= entry.size;
		mapDelete(pending, id);
		entry.reject(new RangeError(entry.kind + "(): the call could not be sent; the script's stack may be too deep."));
	};
	// At most MAX_IN_FLIGHT calls, with MAX_LIVE_JSON of text, wait on Pi at once; the rest wait here, in the worker's own heap (review round 3, H1).
	const pump = () => {
		while (live < MAX_IN_FLIGHT && head < tail) {
			const id = mapGet(waiting, head);
			if (liveJson + mapGet(pending, id).size > MAX_LIVE_JSON) return;
			mapDelete(waiting, head++);
			dispatch(id);
		}
	};
	const call = (kind, payload) => new PromiseCtor((resolve, reject) => {
		let json;
		try { json = stringify(payload); } catch (error) { reject(new TypeError(kind + "(): its arguments must be plain JSON data: " + (error && error.message))); return; }
		if (json.length > MAX_CALL_JSON) { reject(new RangeError(kind + "(): its arguments are larger than " + MAX_CALL_JSON + " characters as JSON.")); return; }
		const id = ++seq;
		mapSet(pending, id, { kind, json, size: json.length * (kind === "vote" ? MAX_VOTERS : 1), resolve, reject });
		mapSet(waiting, tail++, id);
		pump();
	});
	// Each call's seq (M3): its count inside its parallel() or pipeline() task, whose path the process's AsyncLocalStorage carries across awaits,
	// so workers that end in another order leave every seq as it was. enter and where are the process's functions: what they throw stays here.
	const counts = new mapCtor(), MAX_SITE = 400;
	const here = () => { try { const path = where(); return typeof path === "string" ? path : ""; } catch (ignored) { return undefined; } };
	const site = () => {
		const path = here();
		if (path === undefined) return undefined;
		const n = (mapGet(counts, path) || 0) + 1;
		mapSet(counts, path, n);
		const value = path + n;
		return value.length > MAX_SITE ? undefined : value;
	};
	const orNull = (value) => then(PromiseCtor.resolve(value), (result) => result, (error) => { note("an agent task failed, so its result is null: " + text(error && error.message || error)); return null; });
	const attempt = (fn, ...items) => { try { return orNull(fn(...items)); } catch (error) { return orNull(PromiseCtor.reject(error)); } };
	// One task of a fan-out, under its path: path + "." + index + "/".
	const within = (path, fn, items) => {
		if (path === undefined) return attempt(fn, ...items);
		let out;
		try { enter(path, () => { out = attempt(fn, ...items); }); } catch (ignored) { out = undefined; }
		return out === undefined ? orNull(PromiseCtor.reject(new RangeError("a parallel() or pipeline() task could not start; the script's stack may be too deep."))) : out;
	};
	const fanOut = () => { const at = site(); return (index) => (at === undefined ? undefined : at + "." + index + "/"); };
	const blocked = (what) => function () { throw new Error(what + " is not available in a swarm script: a relaunched run must repeat the same agent() calls. Pass a timestamp or seed in args."); };
	const MAX_ITEMS = ${MAX_LIST}, MAX_LOGS = ${MAX_LOGS}, MAX_PHASES = ${MAX_PHASES}, MAX_ERROR = 10000;
	let logs = 0, phases = 0;
	// Cut here, before the host parses it: a flood of long lines must not load Pi's main thread.
	const cut = (value, max) => (typeof value !== "string" ? "" : value.length > max ? apply(slice, value, [0, max]) : value);
	const note = (line) => {
		logs++;
		if (logs < MAX_LOGS) post("log", 0, stringify(cut(line, 500)));
		else if (logs === MAX_LOGS) post("log", 0, stringify("log limit of " + MAX_LOGS + " lines reached; later lines are dropped."));
	};
	const fail = (error) => post("error", 0, stringify(cut(text(error && error.message || error), MAX_ERROR)));
	const list = (name, items) => {
		if (!isArray(items)) throw new TypeError(name + "() takes a list.");
		if (items.length > MAX_ITEMS) throw new RangeError(name + "() takes at most " + MAX_ITEMS + " items; this list has " + items.length + ".");
	};
	// Each board's posts so far, as Pi sends them: a resumed run can bring an older post after a newer one.
	const boards = new mapCtor();
	const posted = (item) => {
		const all = mapGet(boards, item.board) ?? [];
		let at = all.length;
		for (; at > 0 && all[at - 1].n > item.n; at--) all[at] = all[at - 1];
		all[at] = item;
		mapSet(boards, item.board, all);
	};
	const api = {
		posts: (board) => {
			if (typeof board !== "string") throw new TypeError("posts(board): board must be a string, the name that the agent() calls gave.");
			const all = mapGet(boards, board) ?? [], copies = [];
			for (let at = 0; at < all.length; at++) copies[at] = { from: all[at].from, to: all[at].to, text: all[at].text };
			return copies;
		},
		agent: (prompt, options) => {
			if (typeof prompt !== "string" || prompt.trim() === "") return PromiseCtor.reject(new TypeError("agent(prompt, options): prompt must be a non-empty string."));
			// A payload with no prototype: a toJSON on the script's Object.prototype can't rewrite it after these checks (review M3 round 1, H1).
			return call("agent", { __proto__: null, prompt, options: options === undefined ? { __proto__: null } : options, site: site() });
		},
		vote: (n, prompt, options) => {
			if (typeof n !== "number" || !(n >= 1 && n <= MAX_VOTERS) || n !== Math.floor(n)) return PromiseCtor.reject(new TypeError("vote(n, prompt, options): n must be a whole number from 1 to 9."));
			if (typeof prompt !== "string" || prompt.trim() === "") return PromiseCtor.reject(new TypeError("vote(n, prompt, options): prompt must be a non-empty string."));
			return call("vote", { __proto__: null, n, prompt, options: options === undefined ? { __proto__: null } : options, site: site() });
		},
		parallel: (tasks) => {
			list("parallel", tasks);
			const path = fanOut();
			return PromiseCtor.all(tasks.map((task, index) => (typeof task === "function" ? within(path(index), task, []) : orNull(task))));
		},
		pipeline: (items, fn) => {
			list("pipeline", items);
			if (typeof fn !== "function") throw new TypeError("pipeline(items, fn): fn must be a function.");
			const path = fanOut();
			return PromiseCtor.all(items.map((item, index) => within(path(index), fn, [item, index])));
		},
		phase: (title) => { if (phases++ < MAX_PHASES) post("phase", 0, stringify(cut(text(title), 80))); },
		log: (...parts) => note(parts.map(text).join(" ")),
	};
	function SwarmDate(...values) {
		if (!new.target || values.length === 0) throw new Error("Date() and new Date() with no argument are not available in a swarm script: a relaunched run must repeat the same agent() calls. Pass a timestamp in args.");
		return new RealDate(...values);
	}
	SwarmDate.prototype = RealDate.prototype;
	SwarmDate.UTC = RealDate.UTC;
	SwarmDate.parse = RealDate.parse;
	SwarmDate.now = blocked("Date.now()");
	Object.defineProperty(RealDate.prototype, "constructor", { value: SwarmDate });
	Math.random = blocked("Math.random()");
	const g = globalThis;
	// A script that sets Error.prepareStackTrace, or a global Error with one, gets stack frames, and a frame can hold a function of the worker's realm (review round 3, C1).
	define(RealError, "prepareStackTrace", { value: undefined, writable: false, configurable: false });
	define(g, "Error", { value: RealError, writable: false, configurable: false });
	if (g.Temporal) Reflect.deleteProperty(g.Temporal, "Now");
	// Off-heap memory, which the worker's heap limit does not count (review H2), shared-memory sleeps, and Intl, which formats the time now (review M3).
	for (const name of ["ArrayBuffer", "SharedArrayBuffer", "DataView", "Atomics", "WebAssembly", "Intl", "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array",
		"Int32Array", "Uint32Array", "Float16Array", "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array"]) Reflect.deleteProperty(g, name);
	g.Date = SwarmDate;
	for (const name of Object.keys(api)) g[name] = api[name];
	g.console = { log: api.log, info: api.log, warn: api.log, error: api.log };
	g.args = argsJson === undefined ? undefined : parse(argsJson);
	return function control(kind, id, ok, json) {
		if (kind === "settle" && id === 0) return posted(parse(json));
		if (kind === "settle") {
			const entry = mapGet(pending, id);
			if (!entry) return;
			mapDelete(pending, id);
			live--;
			liveJson -= entry.size;
			if (ok) entry.resolve(json === undefined ? undefined : parse(json));
			else entry.reject(new RealError(json));
			pump();
			return;
		}
		if (kind === "note") return note("a call failed and the script has not awaited it yet; it can still await it");
		if (kind === "start") {
			const run = id;
			let promise;
			if (typeof run !== "function") return;
			try { promise = run(); } catch (error) { fail(error); return; }
			then(promise, (value) => {
				let json;
				try { json = value === undefined ? undefined : stringify(value); } catch (error) { fail("The script's result is not plain JSON data: " + text(error && error.message)); return; }
				if (json !== undefined && json.length > MAX_JSON) { fail("The script's result is larger than " + MAX_JSON + " characters as JSON."); return; }
				post("done", 0, json);
			}, fail);
		}
	};
})`;

/**
 * The script process's own code (`node -e`): it reads the script and its args
 * from the first line on stdin, builds the context, runs the prelude and the
 * script, and relays one line for each message both ways. A message line is
 * the kind, the id and the JSON text, which has no raw line break. Writes to
 * the pipe block, so Pi's reading sets the pace.
 */
export const SCRIPT_PROCESS_SOURCE = `"use strict";
const vm = require("node:vm");
const fs = require("node:fs");
const { AsyncLocalStorage } = require("node:async_hooks");
// The path of the parallel() or pipeline() task that a call comes from, across awaits (M3). The prelude gets only enter and where.
const tasks = new AsyncLocalStorage();
const enter = (path, fn) => { tasks.run(String(path), fn); };
const where = () => tasks.getStore();
// Code that escapes the script's context reaches this realm (review round 4: import() and stack formatting throw this realm's errors).
// The permission model refuses files, processes, workers, addons and the network; these would still signal other processes or load modules.
for (const name of ["kill", "_kill", "_debugProcess", "_debugEnd", "getBuiltinModule", "binding", "_linkedBinding", "dlopen", "execve", "loadEnvFile", "chdir",
	"setuid", "seteuid", "setgid", "setegid", "setgroups", "initgroups", "mainModule"]) Reflect.deleteProperty(process, name);
for (const name of ["require", "module", "exports", "__filename", "__dirname"]) Reflect.deleteProperty(globalThis, name);
// Defense in depth, beside --disallow-code-generation-from-strings: an object of this realm that reaches the script compiles no code here.
const refuse = function () { throw new Error("Code from strings is not available to a swarm script."); };
for (const sample of [function () {}, async function () {}, function* () {}, async function* () {}]) Object.defineProperty(Object.getPrototypeOf(sample), "constructor", { value: refuse });
// One write call on the inherited descriptor, no stream: a stack overflow in the middle of a stream's code would leave it stuck.
const writeAll = (text) => {
	const bytes = Buffer.from(text, "utf8");
	for (let at = 0; at < bytes.length;) {
		try { at += fs.writeSync(1, bytes, at, bytes.length - at); } catch (error) { if (!error || error.code !== "EAGAIN") throw error; }
	}
};
const send = (kind, id, json) => { writeAll(String(kind) + " " + Number(id) + " " + (typeof json === "string" ? json : "") + "\\n"); };
let control;
let started = false;
let buffer = "";
// A call can fail before the script awaits it; the script may still await it, so the run goes on (review round 2, M-c).
process.on("unhandledRejection", () => { if (control) control("note", 0, true, undefined); });
// Pi closed the pipe: it ended or stopped the run.
process.stdin.on("end", () => process.exit(0));
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	for (let index = buffer.indexOf("\\n"); index >= 0; index = buffer.indexOf("\\n")) {
		const line = buffer.slice(0, index);
		buffer = buffer.slice(index + 1);
		if (!started) { started = true; begin(JSON.parse(line)); continue; }
		const first = line.indexOf(" "), second = line.indexOf(" ", first + 1);
		const ok = line.slice(first + 1, second) === "1", rest = line.slice(second + 1);
		if (control) control("settle", Number(line.slice(0, first)), ok, ok ? (rest === "" ? undefined : rest) : String(JSON.parse(rest)));
	}
});
function begin(start) {
	try {
		// No contextified sandbox object, which a setter on globalThis would hand to the script (review round 4, L1).
		const context = vm.createContext(vm.constants.DONT_CONTEXTIFY, { name: "swarm script", codeGeneration: { strings: false, wasm: false } });
		control = vm.runInContext(${JSON.stringify(PRELUDE)}, context, { filename: "swarm-prelude.js" })(send, typeof start.args === "string" ? start.args : undefined, enter, where);
		const run = vm.runInContext("(async () => {\\n" + String(start.body) + "\\n})", context, { filename: "swarm-script.js", lineOffset: -1 });
		control("start", run);
	} catch (error) {
		send("error", 0, JSON.stringify(String(error && error.message || error)));
	}
}
`;
