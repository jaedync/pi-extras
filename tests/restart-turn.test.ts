/** Messages that come while Pi restarts (lib/restart-turn.ts), with Pi's own session tree and a Pi that only keeps what it is sent. */
import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { clearRestart, markRestart, RESTART_INTENT_MS } from "../lib/restart-intent.ts";
import { keepWaiting, sendOverRestart, startWaitingTurn, WAITS_MS } from "../lib/restart-turn.ts";

const FILE = "/sessions/one.jsonl";

beforeEach(() => { mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse("2027-01-01T00:00:00Z") }); });
afterEach(() => { mock.timers.reset(); clearRestart(); });

/** A session that goes on over each Pi of a test: `turns` has the content of each message that started a run. */
function session() {
	const manager = SessionManager.inMemory();
	const turns: string[] = [];
	const state = { idle: true };
	const reply = (stopReason = "stop") => {
		state.idle = true;
		return manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Done." }], stopReason } as never);
	};
	const pi = { sendMessage(message: { customType: string; content: unknown; display?: boolean; details?: unknown }, options?: { triggerTurn?: boolean }) {
		manager.appendCustomMessageEntry(message.customType, message.content as string, message.display ?? false, message.details);
		if (!options?.triggerTurn) return;
		turns.push(String(message.content));
		state.idle = false;
	}, appendEntry: (customType: string, data: unknown) => { manager.appendCustomEntry(customType, data); } };
	const ctx = { isIdle: () => state.idle, sessionManager: new Proxy(manager, { get: (target, key) => key === "getSessionFile" ? () => FILE : (target[key as keyof SessionManager] as () => unknown).bind(target) }) };
	const send = (content: string, wakes = true) => sendOverRestart(pi as never, ctx, { customType: "ours", content, display: true, details: { id: content } }, { triggerTurn: wakes });
	/** Pi's end, as each sender hears of it. */
	const end = () => { for (let sender = 0; sender < 2; sender++) keepWaiting(pi as never, ctx); };
	/** The next Pi, in which each sender looks. */
	const start = (reason = "startup") => { clearRestart(); for (let sender = 0; sender < 2; sender++) startWaitingTurn(pi as never, ctx, reason); };
	manager.appendMessage({ role: "user", content: "Hello", timestamp: Date.now() });
	reply();
	return { manager, turns, state, reply, send, end, start };
}

test("messages that wake main in a restart wait in the session, and the next Pi starts one turn for all of them", () => {
	const { manager, turns, reply, send, start } = session();
	markRestart(FILE);
	assert.deepEqual([send("A report"), send("A job ended"), send("A quiet note", false)], [true, true, false]);
	assert.equal(turns.length, 0);
	assert.deepEqual(manager.getBranch().slice(-3).map((entry) => entry.type === "custom_message" && entry.content), ["A report", "A job ended", "A quiet note"]);
	start();
	assert.equal(turns.length, 1);
	assert.doesNotMatch(turns[0]!, /A report|A job ended/, "main has them above");
	reply();
	start();
	mock.timers.tick(5_000);
	assert.equal(turns.length, 1, "answered");
});

test("with no restart a message goes as it is", () => {
	const { manager, turns, send } = session();
	assert.equal(send("A report"), false);
	assert.deepEqual(turns, ["A report"]);
	assert.equal(JSON.stringify(manager.getEntries()).includes("waitsForTurn"), false);
});

test("a Pi whose restart does not come starts the turn itself", () => {
	const { turns, reply, send } = session();
	markRestart(FILE);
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
		const { turns, send, start } = session();
		markRestart(FILE);
		send("A report");
		clearRestart();
		mock.timers.setTime(Date.now() + after);
		start();
		assert.equal(turns.length, count, `after ${after} ms`);
	}
});

test("a turn that the user stopped counts, and one that a crash cut off does not", () => {
	const { turns, state, reply, send, start } = session();
	markRestart(FILE);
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
	const { manager, turns, state, reply, send, start } = session();
	markRestart(FILE);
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
	const { manager, turns, reply, send, end, start } = session();
	markRestart(FILE);
	send("A report");
	mock.timers.tick(1_000);
	reply("aborted");
	end();
	assert.equal(manager.getEntries().filter(({ type }) => type === "custom").length, 1, "said once");
	start();
	assert.equal(turns.length, 1);
	reply("aborted");
	mock.timers.tick(1_000);
	markRestart(FILE);
	end();
	start();
	assert.equal(turns.length, 1, "stopped before the second restart was decided");
});

test("messages on a branch that the user left go along with the turn, once", () => {
	const { manager, turns, reply, send, start } = session();
	const before = manager.getLeafId()!;
	markRestart(FILE);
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
	const { turns, send, start } = session();
	markRestart(FILE);
	send("A report");
	start("fork");
	assert.equal(turns.length, 0);
});
