import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createEventBus, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createExtensionRuntime, loadExtensionFromFactory, loadExtensions } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js";
import { ExtensionRunner } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/runner.js";
import { onTurnEnd } from "../lib/turn-end.ts";

const TURN_END = { type: "turn_end", turnIndex: 0, message: { role: "assistant" }, toolResults: [], messageEntryId: "m", toolResultEntryIds: [], outcome: "completed" };

type Factory = (pi: ExtensionAPI) => void;

/** Pi's own loader and runner, so that the count of context builds is Pi's. */
async function load(factories: Factory[], bus = createEventBus()) {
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
	const runner = new ExtensionRunner(extensions, runtime, "/tmp", {} as never, {} as never);
	const errors: string[] = [];
	runner.onError((error: { error: string }) => errors.push(error.error));
	const turnEnd = async () => {
		let builds = 0;
		await runner.emitBoundary(TURN_END as never, (() => { builds++; return { canContinue: true }; }) as never);
		return builds;
	};
	return { runtime, extensions, failed, errors, turnEnd };
}

test("watchers of several extensions cost Pi one context build, in the order they registered", async () => {
	const ran: string[] = [];
	const watcher = (name: string): Factory => (pi) => { onTurnEnd(pi, async (event, ctx) => { await null; ran.push(`${name} ${event.messageEntryId} ${typeof ctx}`); }); };
	const pi = await load([watcher("a"), watcher("b"), (api) => { watcher("c")(api); watcher("d")(api); }]);
	assert.equal(await pi.turnEnd(), 2, "one build before the handlers and one after ours");
	assert.deepEqual(ran, ["a m object", "b m object", "c m object", "d m object"]);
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
	assert.equal(pi.errors.length, 1);
	assert.match(pi.errors[0]!, /first broke/);
	assert.match(pi.errors[0]!, /second broke/);
});

test("an extension that fails to load takes only its own watcher along", async () => {
	const ran: string[] = [];
	const pi = await load([
		(api) => { onTurnEnd(api, () => { ran.push("broken"); }); throw new Error("no config"); },
		(api) => onTurnEnd(api, () => { ran.push("b"); }),
		(api) => onTurnEnd(api, () => { ran.push("c"); }),
	]);
	assert.equal(pi.failed.length, 1);
	assert.equal(await pi.turnEnd(), 2);
	assert.deepEqual(ran, ["b", "c"]);
});

test("a reload starts over: the old watchers are gone and the new ones run", async () => {
	const bus = createEventBus();
	const ran: string[] = [];
	const watcher = (name: string): Factory => (pi) => onTurnEnd(pi, () => { ran.push(name); });
	const before = await load([watcher("old a"), watcher("old b")], bus);
	before.runtime.invalidate();
	const after = await load([watcher("new a"), watcher("new b")], bus);
	assert.equal(await after.turnEnd(), 2);
	assert.deepEqual(ran, ["new a", "new b"]);
});

test("two sessions in one process keep their watchers apart", async () => {
	const ran: string[] = [];
	const watcher = (name: string): Factory => (pi) => onTurnEnd(pi, () => { ran.push(name); });
	const main = await load([watcher("main a"), watcher("main b")]);
	await load([watcher("child a"), watcher("child b")]);
	await main.turnEnd();
	assert.deepEqual(ran, ["main a", "main b"]);
});

test("the package registers two turn_end handlers: the shared one and rate limit recovery, which can change the turn", async () => {
	const root = fileURLToPath(new URL("..", import.meta.url));
	const { pi } = JSON.parse(await (await import("node:fs/promises")).readFile(`${root}package.json`, "utf8")) as { pi: { extensions: string[] } };
	const { extensions, errors } = await loadExtensions(pi.extensions.map((path) => `${root}${path}`), root);
	assert.deepEqual(errors, []);
	const counts = extensions.flatMap(({ path, handlers }: { path: string; handlers: Map<string, unknown[]> }) => {
		const count = handlers.get("turn_end")?.length ?? 0;
		return count ? [`${path.slice(root.length)} ${count}`] : [];
	});
	assert.deepEqual(counts, ["extensions/status-plus.ts 1", "extensions/rate-limit-recovery.ts 1"]);
});
