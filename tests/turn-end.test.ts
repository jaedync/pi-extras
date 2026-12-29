import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createEventBus, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createExtensionRuntime, loadExtensionFromFactory } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js";
import { ExtensionRunner } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/runner.js";
import { onTurnEnd } from "../lib/turn-end.ts";

const TURN_END = { type: "turn_end", turnIndex: 0, message: { role: "assistant" }, toolResults: [], messageEntryId: "m", toolResultEntryIds: [], outcome: "completed" };

type Factory = (pi: ExtensionAPI) => void;

/** Pi's own loader and runner, so that the count of context builds is Pi's. */
async function load(factories: Factory[], bus = createEventBus(), active = (_path: string) => true) {
	const runtime = createExtensionRuntime();
	const extensions = [];
	const failed: string[] = [];
	for (const [index, factory] of factories.entries()) {
		try {
			extensions.push(await loadExtensionFromFactory(factory, "/tmp", bus, runtime, `ext-${index}`));
		} catch (error) {
			failed.push(String(error));
		}
	}
	const runner = new ExtensionRunner(extensions.filter(({ path }) => active(path)), runtime, "/tmp", {} as never, {} as never);
	const errors: string[] = [];
	runner.onError((error: { error: string }) => errors.push(error.error));
	const turnEnd = async () => {
		let builds = 0;
		await runner.emitBoundary(TURN_END as never, (() => { builds++; return { canContinue: true }; }) as never);
		return builds;
	};
	return { runtime, failed, errors, turnEnd };
}

test("watchers of several extensions cost Pi one context build, in the order they registered", async () => {
	const ran: string[] = [];
	const watcher = (name: string): Factory => (pi) => { onTurnEnd(pi, async (event, ctx) => { await null; ran.push(`${name} ${event.messageEntryId} ${typeof ctx}`); }); };
	const pi = await load([watcher("a"), watcher("b"), (api) => { watcher("c")(api); watcher("d")(api); }]);
	const all = ["a m object", "b m object", "c m object", "d m object"];
	assert.equal(await pi.turnEnd(), 5, "at the first turn end each still has its own handler");
	assert.deepEqual(ran, all);
	for (let turn = 2; turn < 5; turn++) {
		ran.length = 0;
		assert.equal(await pi.turnEnd(), 2, "one build before the handlers and one after ours");
		assert.deepEqual(ran, all);
	}
});

test("a watcher that throws is reported and does not stop the others", async () => {
	const ran: string[] = [];
	const pi = await load([
		(api) => onTurnEnd(api, () => { throw new Error("first broke"); }),
		(api) => onTurnEnd(api, async () => { throw new Error("second broke"); }),
		(api) => onTurnEnd(api, () => { ran.push("third"); }),
	]);
	await pi.turnEnd();
	assert.deepEqual(ran, ["third"]);
	assert.deepEqual(pi.errors, ["first broke", "second broke"]);
	await pi.turnEnd();
	assert.deepEqual(ran, ["third", "third"]);
	assert.deepEqual(pi.errors.slice(2), ["first broke; second broke"]);
});

test("an extension that fails to load takes only its own watcher along", async () => {
	const ran: string[] = [];
	const pi = await load([
		(api) => { onTurnEnd(api, () => { ran.push("broken"); }); throw new Error("no config"); },
		(api) => onTurnEnd(api, () => { ran.push("b"); }),
		(api) => onTurnEnd(api, () => { ran.push("c"); }),
	]);
	assert.equal(pi.failed.length, 1);
	await pi.turnEnd();
	assert.equal(await pi.turnEnd(), 2);
	assert.deepEqual(ran, ["b", "c", "b", "c"]);
});

// Pi loads the extensions of the user's settings before a trusted project's filter takes some out.
for (const out of ["ext-0", "ext-1"]) test(`an extension that is loaded but filtered out does not run or take others along (${out})`, async () => {
	const ran: string[] = [];
	const watcher = (name: string): Factory => (pi) => onTurnEnd(pi, () => { ran.push(name); });
	const pi = await load([watcher("ext-0"), watcher("ext-1"), watcher("ext-2")], createEventBus(), (path) => path !== out);
	await pi.turnEnd();
	assert.equal(await pi.turnEnd(), 2);
	const left = ["ext-0", "ext-1", "ext-2"].filter((name) => name !== out);
	assert.deepEqual(ran, [...left, ...left]);
});

test("a reload starts over: the old watchers are gone and the new ones run", async () => {
	const bus = createEventBus();
	const ran: string[] = [];
	const watcher = (name: string): Factory => (pi) => onTurnEnd(pi, () => { ran.push(name); });
	const before = await load([watcher("old a"), watcher("old b")], bus);
	await before.turnEnd();
	before.runtime.invalidate();
	ran.length = 0;
	const after = await load([watcher("new a"), watcher("new b")], bus);
	await after.turnEnd();
	assert.equal(await after.turnEnd(), 2);
	assert.deepEqual(ran, ["new a", "new b", "new a", "new b"]);
});

test("two sessions in one process keep their watchers apart", async () => {
	const ran: string[] = [];
	const watcher = (name: string): Factory => (pi) => onTurnEnd(pi, () => { ran.push(name); });
	const main = await load([watcher("main a"), watcher("main b")]);
	const child = await load([watcher("child a"), watcher("child b")]);
	await main.turnEnd();
	await child.turnEnd();
	ran.length = 0;
	await main.turnEnd();
	assert.deepEqual(ran, ["main a", "main b"]);
});

test("a handler that needs its own turn_end says so here", () => {
	const root = fileURLToPath(new URL("..", import.meta.url));
	const own = ["lib", "extensions"].flatMap((folder) => readdirSync(root + folder, { recursive: true, encoding: "utf8" }).map((file) => `${folder}/${file}`))
		.filter((file) => file.endsWith(".ts") && /\bon\(\s*["']turn_end["']/.test(readFileSync(root + file, "utf8")));
	assert.deepEqual(own.sort(), [
		// Can return entries or continue the run.
		"lib/rate-limit-recovery/child.ts", "lib/rate-limit-recovery/controller.ts",
		// Alone in a subagent's session.
		"lib/subagents/limit-telemetry.ts",
		"lib/turn-end.ts",
	]);
});
