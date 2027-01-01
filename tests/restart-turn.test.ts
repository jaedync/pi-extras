/** Messages that come while Pi restarts (lib/restart-turn.ts), with Pi's own session tree and a Pi that only keeps what it is sent. */
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, mock, test } from "node:test";
import { parseSessionEntries, SessionManager } from "@earendil-works/pi-coding-agent";
import { clearRestart, markRestart, RESTART_INTENT_MS, restartPending } from "../lib/restart-intent.ts";
import { keepInSession, keepWaiting, startWaitingTurn, WAITS_MS } from "../lib/restart-turn.ts";

/** What one process keeps of the turns that it started. */
const STARTED = Symbol.for("pi-extras.restart-turn.started.v1");
let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "restart-turn-"));
	mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse("2027-01-01T00:00:00Z") });
});
afterEach(() => {
	mock.timers.reset();
	clearRestart();
	Reflect.deleteProperty(globalThis, STARTED);
	rmSync(dir, { recursive: true });
});

/** A session that goes on over each Pi of a test: `turns` has the content of each message that started a run. */
function session(talked = true) {
	const manager = SessionManager.create(dir, dir), file = manager.getSessionFile()!;
	const turns: string[] = [];
	/** `holds`: Pi takes a turn for later, and says that it is idle. */
	const state = { idle: true, holds: false };
	const reply = (stopReason = "stop") => {
		state.idle = true;
		return manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Done." }], stopReason } as never);
	};
	const pi = { sendMessage(message: { customType: string; content: unknown; display?: boolean; details?: unknown }, options?: { triggerTurn?: boolean }) {
		if (options?.triggerTurn) turns.push(String(message.content));
		if (options?.triggerTurn && state.holds) return;
		manager.appendCustomMessageEntry(message.customType, message.content as string, message.display ?? false, message.details);
		if (options?.triggerTurn) state.idle = false;
	}, appendEntry: (customType: string, data: unknown) => { manager.appendCustomEntry(customType, data); } };
	const ctx = { isIdle: () => state.idle, sessionManager: manager };
	const restart = () => markRestart(file);
	const send = (content: string, wakes = true) => {
		assert.ok(restartPending(file), "a sender asks first");
		return keepInSession(pi as never, ctx, { customType: "ours", content, display: true, details: { id: content } }, wakes);
	};
	/** What the next Pi reads. */
	const inFile = () => parseSessionEntries(readFileSync(file, "utf8")).flatMap((entry) => entry.type === "custom_message" ? [entry.content] : []);
	/** Pi's end, as each sender hears of it. */
	const end = () => { for (let sender = 0; sender < 2; sender++) keepWaiting(pi as never, ctx); };
	/** The next Pi, in which each sender looks. */
	const start = (reason = "startup") => { clearRestart(); Reflect.deleteProperty(globalThis, STARTED); for (let sender = 0; sender < 2; sender++) startWaitingTurn(pi as never, ctx, reason); };
	if (talked) {
		manager.appendMessage({ role: "user", content: "Hello", timestamp: Date.now() });
		reply();
	}
	return { pi, ctx, manager, file, turns, state, reply, restart, send, inFile, end, start };
}

test("messages that wake main in a restart wait in the session, and the next Pi starts one turn for all of them", () => {
	const { manager, turns, reply, restart, send, start } = session();
	restart();
	assert.deepEqual([send("A report"), send("A job ended"), send("A quiet note", false)], [true, true, true]);
	assert.equal(turns.length, 0);
	assert.deepEqual(manager.getBranch().slice(-3).map((entry) => entry.type === "custom_message" && entry.content), ["A report", "A job ended", "A quiet note"]);
	assert.deepEqual(manager.getBranch().slice(-3).map((entry) => entry.type === "custom_message" && entry.details), [{ id: "A report", waitsForTurn: true }, { id: "A job ended", waitsForTurn: true }, { id: "A quiet note" }]);
	start();
	assert.equal(turns.length, 1);
	assert.doesNotMatch(turns[0]!, /A report|A job ended/, "main has them above");
	reply();
	start();
	mock.timers.tick(5_000);
	assert.equal(turns.length, 1, "answered");
});

test("a message that the session file does not have stays with its sender, and starts no turn", () => {
	const empty = session(false);
	empty.restart();
	assert.equal(empty.send("Before the first reply"), false);
	assert.equal(empty.manager.getEntries().length, 0, "nor is it in the memory of this Pi alone");

	const { manager, file, turns, state, restart, send, inFile, start } = session();
	restart();
	state.idle = false;
	assert.equal(send("In a run"), false);
	state.idle = true;
	const disk = manager as unknown as { _persist(entry: unknown): void }, persist = disk._persist.bind(manager);
	// Pi tells its user of a failed write, and not the sender.
	disk._persist = () => {};
	assert.equal(send("Not written"), false);
	disk._persist = (entry) => appendFileSync(file, JSON.stringify(entry).slice(0, -9));
	assert.equal(send("Cut off"), false);
	disk._persist = persist;
	assert.equal(send("On the line of the one before"), false);
	assert.deepEqual(inFile(), []);
	assert.equal(send("Written"), true);
	assert.deepEqual(inFile(), ["Written"]);
	start();
	assert.equal(turns.length, 1);
});

test("one turn for a message in a process, also when Pi holds it back and a second copy of the module asks", async () => {
	const { pi, ctx, turns, state, restart, send, start } = session();
	restart();
	send("A report");
	state.holds = true;
	start();
	const copy: typeof import("../lib/restart-turn.ts") = await import(`../lib/restart-turn.ts?${"copy"}`);
	assert.notEqual(copy.startWaitingTurn, startWaitingTurn);
	copy.startWaitingTurn(pi as never, ctx, "reload");
	mock.timers.tick(60_000);
	assert.equal(turns.length, 1);
});

test("a Pi whose restart does not come starts the turn itself", () => {
	const { turns, reply, restart, send } = session();
	restart();
	send("A report");
	send("A job ended");
	mock.timers.tick(RESTART_INTENT_MS);
	assert.equal(turns.length, 0);
	mock.timers.tick(2_000);
	assert.equal(turns.length, 1);
	reply();
	mock.timers.tick(10_000);
	assert.equal(turns.length, 1);
});

test("a turn starts soon after the restart only", () => {
	for (const [after, count] of [[WAITS_MS - 1_000, 1], [WAITS_MS, 0]] as const) {
		const { turns, restart, send, start } = session();
		restart();
		send("A report");
		clearRestart();
		mock.timers.setTime(Date.now() + after);
		start();
		assert.equal(turns.length, count, `after ${after} ms`);
	}
});

test("a turn that the user stopped counts, and one that a crash cut off does not", () => {
	const { turns, state, reply, restart, send, start } = session();
	restart();
	send("A report");
	start();
	state.idle = true;
	start();
	assert.equal(turns.length, 2, "nothing followed the first one");
	reply("aborted");
	start();
	assert.equal(turns.length, 2);
});

test("a run that something else started has the messages too: no second turn follows it", () => {
	const { manager, turns, state, reply, restart, send, start } = session();
	restart();
	send("A report");
	// Postbox or the user is first.
	state.idle = false;
	manager.appendMessage({ role: "user", content: "Go on", timestamp: Date.now() });
	start();
	mock.timers.tick(5_000);
	reply();
	mock.timers.tick(5_000);
	assert.equal(turns.length, 0);
});

test("a run of something else that the restart cut off was no turn, and one that the user stopped was", () => {
	const { manager, turns, reply, restart, send, end, start } = session();
	restart();
	send("A report");
	mock.timers.tick(1_000);
	reply("aborted");
	end();
	assert.equal(manager.getEntries().filter(({ type }) => type === "custom").length, 1, "said once");
	start();
	assert.equal(turns.length, 1);
	reply("aborted");
	mock.timers.tick(1_000);
	restart();
	end();
	start();
	assert.equal(turns.length, 1, "stopped before the second restart was decided");
});

test("messages on a branch that the user left go along with the turn, once", () => {
	const { manager, turns, reply, restart, send, start } = session();
	const before = manager.getLeafId()!;
	restart();
	send("A report");
	const report = manager.getLeafId()!;
	manager.branch(before);
	start();
	assert.match(turns[0]!, /A report$/);
	reply();
	start();
	manager.branch(report);
	start();
	assert.equal(turns.length, 1);
});

test("a fork starts nothing: it has the messages without the replies that came after them", () => {
	const { turns, restart, send, start } = session();
	restart();
	send("A report");
	start("fork");
	assert.equal(turns.length, 0);
});
