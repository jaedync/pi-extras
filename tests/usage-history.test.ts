/** What the usage tool, /usage and the usage row show of the limit history. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import usageGuard from "../extensions/usage-guard.ts";
import { limitHistoryFile, recordLimitReadings, type LimitReading } from "../lib/limit-history.ts";
import { createLimitStore } from "../lib/limit-store.ts";
import { toolRenderers } from "../lib/tool-display/tool.ts";
import { usageSpec } from "../lib/tool-display/usage.ts";
import { createDollarsCollector } from "../lib/usage-dollars/collect.ts";
import type { UsageReport } from "../lib/usage-guard-core.ts";
import { usageHistory } from "../lib/usage-history.ts";
import { harness, row, text, theme } from "./support/tool-rows.ts";

const made: string[] = [];
function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	made.push(dir);
	return dir;
}
after(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });
process.env.AGY_QUOTA_STATE_DIR = tempDir("usage-history-agy-");

const NOW = 1_800_000_000_000;
const NOW_S = NOW / 1000;
const DAY = 86_400;
const RESET = NOW + 3 * DAY * 1000;

type Tool = { execute: (id: string, params: unknown, signal: undefined, update: undefined, ctx: unknown) => Promise<{ content: Array<{ text: string }>; details: UsageReport }> };
type Command = { handler: (args: string, ctx: unknown) => Promise<void> };

function setup() {
	const agentDir = tempDir("usage-history-");
	const configFile = join(agentDir, "pi-extras.json");
	const file = limitHistoryFile(join(agentDir, "status-plus-limits"));
	const logFile = join(agentDir, "usage-guard.log");
	const store = createLimitStore();
	store.set("anthropic", { atMs: NOW - 5_000, source: "poll", entries: [
		{ label: "5h", key: "five_hour", usedPct: 5, resetMs: NOW + 3_600_000 },
		{ label: "7d", key: "seven_day", usedPct: 12, resetMs: RESET },
	] });
	const tools: Tool[] = [];
	const commands: Command[] = [];
	const sent: string[] = [];
	const notices: string[] = [];
	const pi = {
		on: () => undefined, appendEntry: () => undefined, sendMessage: (message: { content: string }) => sent.push(message.content),
		registerTool: (tool: Tool) => tools.push(tool), registerCommand: (_name: string, command: Command) => commands.push(command),
	};
	const dollars = createDollarsCollector({ agentDir, configFile, fetch: async () => { throw new TypeError("no network in tests"); } });
	Reflect.apply(usageGuard, undefined, [pi, { store, configFile, now: () => NOW, dollars, logFile }]);
	const ctx = { model: { provider: "anthropic", id: "claude-opus-5-6" }, isIdle: () => true, sessionManager: { getEntries: () => [] }, ui: { notify: (notice: string) => notices.push(notice) } };
	const call = async (params: object) => {
		const result = await tools[0]?.execute("t", params, undefined, undefined, ctx);
		assert.ok(result);
		return { report: JSON.parse(result.content[0]?.text ?? "{}") as UsageReport, details: result.details };
	};
	const seven = (ago: number, usedPct: number, resetAt = RESET / 1000): LimitReading => ({ provider: "anthropic", key: "seven_day", t: NOW_S - ago, usedPct, resetAt });
	return { logFile, file, call, seven, sent, notices, command: (args: string) => commands[0]?.handler(args, ctx) };
}

const WITH_RESET = (seven: (ago: number, usedPct: number) => LimitReading) => [seven(3 * DAY, 50), seven(2 * DAY + 300, 62), seven(2 * DAY, 0), seven(DAY / 2, 8), seven(60, 12)];

test("a report with no early reset says nothing about history", async () => {
	const { call, file, seven } = setup();
	const without = await call({});
	assert.equal("earlyResets" in without.report || "history" in without.report, false);
	recordLimitReadings(file, [seven(3600, 11), seven(60, 12)], NOW);
	const after = await call({});
	assert.equal("earlyResets" in after.report || "history" in after.report, false);
	assert.deepEqual(after.report.notes, without.report.notes);
});

test("a report names each early reset of the last 7 days in its windows", async () => {
	const { call, file, seven } = setup();
	recordLimitReadings(file, [
		seven(9 * DAY, 80), seven(9 * DAY - 300, 0), ...WITH_RESET(seven),
		// Another provider's reset, and a 5 hour window that ended on time.
		{ provider: "opencode-go", key: "weekly", t: NOW_S - 7200, usedPct: 53, resetAt: RESET / 1000 }, { provider: "opencode-go", key: "weekly", t: NOW_S - 6900, usedPct: 0, resetAt: RESET / 1000 },
		{ provider: "anthropic", key: "five_hour", t: NOW_S - 7200, usedPct: 60, resetAt: NOW_S - 7000 }, { provider: "anthropic", key: "five_hour", t: NOW_S - 6900, usedPct: 1, resetAt: NOW_S + 11_000 },
	], NOW);
	const { report } = await call({});
	assert.equal(report.earlyResets?.length, 1);
	const { atLocal, ...reset } = report.earlyResets?.[0] ?? {};
	assert.deepEqual(reset, { provider: "anthropic", window: "7d", at: new Date(NOW - 2 * DAY * 1000).toISOString(), fromPct: 62, toPct: 0 });
	assert.match(atLocal ?? "", /\d:\d\d/);
	assert.equal(report.history, undefined);
});

test("history: true adds the last 30 days of each window", async () => {
	const { call, file, seven } = setup();
	assert.deepEqual((await call({ history: true })).report.history, []);
	recordLimitReadings(file, [seven(40 * DAY, 99, NOW_S - 39 * DAY), ...WITH_RESET(seven)], NOW);
	const { report } = await call({ history: true });
	assert.deepEqual(report.history, [{ provider: "anthropic", window: "7d", since: new Date(NOW - 3 * DAY * 1000).toISOString(), peakPct: 62, last24hPct: 12 }]);
	assert.equal(report.earlyResets?.length, 1);
});

test("/usage history sends the same block; /usage alone leaves it out", async () => {
	const { command, file, seven, sent, notices } = setup();
	recordLimitReadings(file, [seven(3600, 11), seven(60, 12)], NOW);
	await command("");
	assert.doesNotMatch(sent.at(-1) ?? "", /"history"/);
	await command("history");
	assert.match(sent.at(-1) ?? "", /"peakPct": 12/);
	await command("history 7d");
	assert.match(notices.at(-1) ?? "", /\/usage history/);
	assert.equal(sent.length, 2);
});

test("a history that cannot be read costs the report nothing else", async () => {
	const { call, file, logFile } = setup();
	mkdirSync(file, { recursive: true });
	const { report } = await call({ history: true });
	assert.equal(report.limits.length, 2);
	assert.equal(report.history, undefined);
	assert.match(readFileSync(logFile, "utf8"), /limit history not read/);
});

test("a report with no windows does not read the history", () => {
	const { file } = setup();
	mkdirSync(file, { recursive: true });
	assert.deepEqual(usageHistory(file, [], NOW), {});
	assert.deepEqual(usageHistory(file, [{ provider: "openrouter", window: "credits", kind: "credits", applies: true, status: "ok" }], NOW, true), { history: [] });
});

test("the popup lists early resets and the history under the limits", async () => {
	const { call, file, seven } = setup();
	recordLimitReadings(file, WITH_RESET(seven), NOW);
	const { report, details } = await call({ history: true });
	const h = harness();
	const usage = row(toolRenderers(h.kit, usageSpec) as never, { history: true });
	usage.update({ isPartial: false, result: text(JSON.stringify(report), details) });
	usage.click();
	const output = h.popups.at(-1)?.output(theme, 200, 0).map((line) => stripTerminalSequences(line).trimEnd()) ?? [];
	assert.ok(output.some((line) => /^7d reset early on \w{3}, .*: 62% to 0%$/.test(line)), output.join("\n"));
	assert.ok(output.some((line) => /^7d since \w{3}, .*: peak 62%, 12% in the last 24h$/.test(line)), output.join("\n"));
});
