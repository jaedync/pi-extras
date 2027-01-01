/** The turn that a restart owes (owed-turn.ts), and when the next Pi starts it (session.ts). */
import assert from "node:assert/strict";
import test from "node:test";
import { type SessionEntry, turnOwed } from "../lib/auto-update/owed-turn.ts";

const STARTED = Date.parse("2026-12-31T21:51:54.000Z");
const at = (seconds: number) => new Date(STARTED + seconds * 1000).toISOString();
const move = (phase: "start" | "done", seconds: number): SessionEntry => ({ type: "custom", customType: "update", timestamp: at(seconds), data: { phase } });
const report = (seconds: number): SessionEntry => ({ type: "custom_message", customType: "subagent-report", timestamp: at(seconds) });
const said = (role: string, seconds: number, stopReason?: string): SessionEntry => ({ type: "message", timestamp: at(seconds), message: { role, stopReason } });
const other = (seconds: number): SessionEntry => ({ type: "custom", customType: "postbox-subscription", timestamp: at(seconds), data: {} });

for (const [what, entries, owed] of [
	["the incident: a report after the decision, and other entries", [said("assistant", -60, "stop"), move("start", -8), report(-7), other(-6)], true],
	["a prompt of the user", [move("start", -8), said("user", -7)], true],
	["a run that the quit stopped", [move("start", -8), report(-7), said("assistant", -6, "aborted")], true],
	["a run that the quit stopped in its tools", [move("start", -8), report(-7), said("assistant", -6, "toolUse"), said("toolResult", -5)], true],
	["a restart in two steps: the message came in the first", [move("start", -20), report(-19), move("start", -8)], true],
	["nothing came", [said("user", -90), said("assistant", -60, "stop"), move("start", -8), other(-6)], false],
	["a message from before the decision has its reply, or the user stopped it", [report(-90), said("assistant", -60, "aborted"), move("start", -8)], false],
	["a reply came", [move("start", -8), report(-7), said("assistant", -6, "stop")], false],
	["a message that this process added is not owed: its own run follows", [move("start", -8), report(1)], false],
	["a run of this process replied already", [move("start", -8), report(-7), report(1), said("assistant", 2, "stop")], false],
	["a restart that is over", [move("start", -90), report(-89), move("done", -80)], false],
	["a `!` command", [move("start", -8), said("bashExecution", -7)], false],
	["no restart", [report(-7)], false],
	["an empty session", [], false],
] as const) {
	test(`a turn is ${owed ? "" : "not "}owed: ${what}`, () => assert.equal(turnOwed(entries, "update", STARTED), owed));
}
