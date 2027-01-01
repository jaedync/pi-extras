/**
 * A subagent's report that comes while Pi restarts for an update, with Pi's
 * own session, its session file, and the restart intent that auto-update
 * sets. In use (2026-12-31) a report came 0.6 s after the decision: it went
 * into the session of the Pi that ended, and the next Pi took it as read.
 */
import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { clearRestart, markRestart } from "../lib/restart-intent.ts";
import { extrasConfig, type Parent, parent, removeScratch, until, waitingInBash } from "./support/reload-harness.mts";

const root = fileURLToPath(new URL("..", import.meta.url));
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const open = new Set<Parent>();
afterEach(async () => {
	clearRestart();
	for (const p of open) await quit(p);
});
after(removeScratch);

/** A Pi that ends with the test, also when the test fails. */
async function start(sessionFile?: string): Promise<Parent> {
	const p = await parent(root, { mode: "rpc", ...(sessionFile ? { sessionFile } : {}) });
	open.add(p);
	return p;
}

async function quit(p: Parent): Promise<void> {
	open.delete(p);
	await p.close();
}

/** What main's session says after the report with `text`: the roles of the messages that follow it. */
function said(p: Parent, text: string): string[] {
	const messages = p.session.messages as Array<{ role: string; customType?: string; details?: unknown; stopReason?: string }>;
	const at = messages.findIndex((message) => message.customType === "subagent-report" && JSON.stringify(message.details).includes(text));
	return at < 0 ? [] : messages.slice(at + 1).filter((message) => message.stopReason !== "aborted").map((message) => message.role);
}

for (const when of ["before Pi's shutdown event", "with the shutdown event"] as const) {
	test(`a report that comes ${when} of a restart gets its turn in the next Pi, once`, async () => {
		// A report waits this long for others to go with it: the longer time still runs when Pi closes.
		const batchMs = when === "with the shutdown event" ? 30_000 : 20;
		extrasConfig({ batchMs });
		const old = await start();
		const file = old.session.sessionManager.getSessionFile() as string;
		// A session file exists from the first reply on.
		await old.session.prompt("Hello");
		await old.spawn("worker", "Wait for the flag.");
		await waitingInBash(old, "worker");
		markRestart(file);
		old.release("worker");
		await until("the worker ends", () => old.record("worker")?.state === "idle");
		if (when === "before Pi's shutdown event") await pause(batchMs + 100);
		assert.equal(old.session.isIdle, true, "the Pi that ends starts no run");
		await quit(old);
		assert.equal(old.reports("worker done"), 1, "the session has the report");
		assert.deepEqual(said(old, "worker done"), []);
		clearRestart();

		const next = await start(file);
		await until("main replies to the report", () => said(next, "worker done").includes("assistant"));
		assert.equal(next.reports("worker done"), 1);
		await quit(next);

		const third = await start(file);
		await third.session.prompt("Next");
		assert.equal(third.reports("worker done"), 1, "the report is not sent again");
		await quit(third);
	});
}

test("a plain quit still leaves a late report in the session, with no turn", async () => {
	extrasConfig({ batchMs: 30_000 });
	const old = await start();
	const file = old.session.sessionManager.getSessionFile() as string;
	await old.session.prompt("Hello");
	await old.spawn("worker", "Wait for the flag.");
	await waitingInBash(old, "worker");
	old.release("worker");
	await until("the worker ends", () => old.record("worker")?.state === "idle");
	await quit(old);
	const next = await start(file);
	await next.session.prompt("Next");
	assert.equal(next.reports("worker done"), 1);
	assert.deepEqual(said(next, "worker done"), ["user", "assistant"], "no reply before the user's message");
	await quit(next);
});
