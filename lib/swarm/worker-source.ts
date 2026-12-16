/**
 * The code of the swarm script's worker thread, as text for `new Worker(code,
 * { eval: true })`: the package is TypeScript that Pi loads, and a worker
 * file would need the same loader.
 *
 * The script runs in a vm context of its own with only the swarm API as
 * globals. Nothing of the worker's realm reaches it: the prelude keeps the
 * one host function (`send`) in a closure and passes only strings and
 * numbers across, and the context compiles no code from strings. Date.now(),
 * Math.random() and a Date of now throw, so a relaunched run (M3) repeats
 * the same agent() calls. Typed arrays and ArrayBuffer are gone, because
 * their memory is outside the heap limit; Intl is gone, because it formats
 * the time now. Log and phase text is cut and counted before it is sent.
 */

/** Calls the script may make in all, and have in flight at once; the largest call and result as JSON (review round 3, H1). */
export const MAX_CALLS = 10_000;
export const MAX_IN_FLIGHT = 128;
export const MAX_CALL_JSON = 100_000;
export const MAX_RESULT_JSON = 2_000_000;

/** Runs inside the script's context, before the script. Returns the control function the worker calls with primitives only. */
const PRELUDE = String.raw`"use strict";
(function (send, argsJson) {
	// Taken before the script runs: it may replace any built-in method, and the bridge must not call its versions (review round 3).
	const stringify = JSON.stringify, parse = JSON.parse, apply = Reflect.apply, promiseThen = Promise.prototype.then, slice = String.prototype.slice;
	const PromiseCtor = Promise, isArray = Array.isArray, RealDate = Date, RealString = String, mapCtor = Map, RealError = Error, define = Object.defineProperty;
	const pending = new mapCtor(), waiting = new mapCtor();
	const mapProto = mapCtor.prototype, mapGetFn = mapProto.get, mapSetFn = mapProto.set, mapDeleteFn = mapProto.delete;
	const mapGet = (map, key) => apply(mapGetFn, map, [key]), mapSet = (map, key, value) => apply(mapSetFn, map, [key, value]), mapDelete = (map, key) => apply(mapDeleteFn, map, [key]);
	const then = (promise, onValue, onError) => apply(promiseThen, promise, [onValue, onError]);
	const MAX_CALLS = ${MAX_CALLS}, MAX_IN_FLIGHT = ${MAX_IN_FLIGHT}, MAX_CALL_JSON = ${MAX_CALL_JSON}, MAX_JSON = ${MAX_RESULT_JSON};
	let seq = 0, calls = 0, live = 0, head = 0, tail = 0;
	const text = (value) => (typeof value === "string" ? value : stringify(value) ?? RealString(value));
	// send is the worker realm's function, so what it throws (a stack overflow inside it) is that realm's object: it never reaches the script (review round 3, C1).
	const post = (kind, id, json) => { try { send(kind, id, json); return true; } catch (ignored) { return false; } };
	const dispatch = (id) => {
		const entry = mapGet(pending, id);
		live++;
		if (post(entry.kind, id, entry.json)) { entry.json = undefined; return; }
		live--;
		mapDelete(pending, id);
		entry.reject(new RangeError(entry.kind + "(): the call could not be sent; the script's stack may be too deep."));
	};
	// At most MAX_IN_FLIGHT calls wait on Pi at once; the rest wait here, in the worker's own heap (review round 3, H1).
	const pump = () => {
		while (live < MAX_IN_FLIGHT && head < tail) {
			const id = mapGet(waiting, head);
			mapDelete(waiting, head++);
			dispatch(id);
		}
	};
	const call = (kind, payload) => new PromiseCtor((resolve, reject) => {
		let json;
		try { json = stringify(payload); } catch (error) { reject(new TypeError(kind + "(): its arguments must be plain JSON data: " + (error && error.message))); return; }
		if (json.length > MAX_CALL_JSON) { reject(new RangeError(kind + "(): its arguments are larger than " + MAX_CALL_JSON + " characters as JSON.")); return; }
		// The call past the limit goes to Pi, which stops the run; later calls stay here.
		if (++calls > MAX_CALLS + 1) { reject(new RangeError(kind + "(): the script made more than " + MAX_CALLS + " agent and vote calls.")); return; }
		const id = ++seq;
		mapSet(pending, id, { kind, json, resolve, reject });
		mapSet(waiting, tail++, id);
		pump();
	});
	const orNull = (value) => then(PromiseCtor.resolve(value), (result) => result, (error) => { note("an agent task failed, so its result is null: " + text(error && error.message || error)); return null; });
	const attempt = (fn, ...items) => { try { return orNull(fn(...items)); } catch (error) { return orNull(PromiseCtor.reject(error)); } };
	const blocked = (what) => function () { throw new Error(what + " is not available in a swarm script: a relaunched run must repeat the same agent() calls. Pass a timestamp or seed in args."); };
	const MAX_ITEMS = 4096, MAX_LOGS = 1000, MAX_PHASES = 200, MAX_PROMPT = 30000, MAX_ERROR = 10000;
	let logs = 0, phases = 0;
	// Cut here, before the host parses it: a flood of long lines must not load Pi's main thread.
	const cut = (value, max) => (typeof value !== "string" ? "" : value.length > max ? apply(slice, value, [0, max]) : value);
	const note = (line) => {
		logs++;
		if (logs < MAX_LOGS) post("log", 0, stringify(cut(line, 500)));
		else if (logs === MAX_LOGS) post("log", 0, stringify("log limit of " + MAX_LOGS + " lines reached; later lines are dropped."));
	};
	const fail = (error) => post("error", 0, stringify(cut(text(error && error.message || error), MAX_ERROR)));
	const tooLong = (name, prompt) => (prompt.length > MAX_PROMPT ? PromiseCtor.reject(new RangeError(name + "(): the prompt is longer than " + MAX_PROMPT + " characters. Give the worker a narrow task.")) : undefined);
	const list = (name, items) => {
		if (!isArray(items)) throw new TypeError(name + "() takes a list.");
		if (items.length > MAX_ITEMS) throw new RangeError(name + "() takes at most " + MAX_ITEMS + " items; this list has " + items.length + ".");
	};
	const api = {
		agent: (prompt, options) => {
			if (typeof prompt !== "string" || prompt.trim() === "") return PromiseCtor.reject(new TypeError("agent(prompt, options): prompt must be a non-empty string."));
			const long = tooLong("agent", prompt);
			if (long) return long;
			return call("agent", { prompt, options: options === undefined ? {} : options });
		},
		vote: (n, prompt, options) => {
			if (typeof n !== "number" || !(n >= 1 && n <= 9) || n !== Math.floor(n)) return PromiseCtor.reject(new TypeError("vote(n, prompt, options): n must be a whole number from 1 to 9."));
			if (typeof prompt !== "string" || prompt.trim() === "") return PromiseCtor.reject(new TypeError("vote(n, prompt, options): prompt must be a non-empty string."));
			const long = tooLong("vote", prompt);
			if (long) return long;
			return call("vote", { n, prompt, options: options === undefined ? {} : options });
		},
		parallel: (tasks) => { list("parallel", tasks); return PromiseCtor.all(tasks.map((task) => (typeof task === "function" ? attempt(task) : orNull(task)))); },
		pipeline: (items, fn) => {
			list("pipeline", items);
			if (typeof fn !== "function") throw new TypeError("pipeline(items, fn): fn must be a function.");
			return PromiseCtor.all(items.map((item, index) => attempt(fn, item, index)));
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
		if (kind === "settle") {
			const entry = mapGet(pending, id);
			if (!entry) return;
			mapDelete(pending, id);
			live--;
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

/** The worker's own code: it builds the context, runs the prelude and the script, and relays strings both ways. */
export const WORKER_SOURCE = `"use strict";
const { parentPort, workerData } = require("node:worker_threads");
const vm = require("node:vm");
const context = vm.createContext(Object.create(null), { name: "swarm script", codeGeneration: { strings: false, wasm: false } });
const send = (kind, id, json) => { parentPort.postMessage({ kind: String(kind), id: Number(id), json: typeof json === "string" ? json : undefined }); };
let control;
// A call can fail before the script awaits it; the script may still await it, so the run goes on (review round 2, M-c).
process.on("unhandledRejection", () => { if (control) control("note", 0, true, undefined); });
try {
	control = vm.runInContext(${JSON.stringify(PRELUDE)}, context, { filename: "swarm-prelude.js" })(send, workerData.args);
	const run = vm.runInContext("(async () => {\\n" + workerData.body + "\\n})", context, { filename: "swarm-script.js", lineOffset: -1 });
	parentPort.on("message", (message) => control("settle", Number(message.id), message.ok === true, typeof message.json === "string" ? message.json : undefined));
	control("start", run);
	// Defense in depth: an object of this realm that reached the script would give it no way to compile code here.
	const refuse = function () { throw new Error("Code from strings is not available to a swarm script."); };
	for (const sample of [function () {}, async function () {}, function* () {}, async function* () {}]) Object.defineProperty(Object.getPrototypeOf(sample), "constructor", { value: refuse });
} catch (error) {
	send("error", 0, JSON.stringify(String(error && error.message || error)));
}
`;
