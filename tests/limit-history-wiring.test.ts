/** Where readings enter the history: each write of the shared limit files, and header readings that no file shares. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyLimitHeaders, recordPlanLimitExhaustion } from "../lib/limit-headers.ts";
import { limitHistoryFile, readLimitHistory } from "../lib/limit-history.ts";
import { detectLimitResets } from "../lib/limit-history-resets.ts";
import { claimSharedPoll, readShared, updateShared, type SharedPoll } from "../lib/limit-share.ts";
import { createLimitStore } from "../lib/limit-store.ts";
import type { LimitEntry } from "../lib/status-plus-logic.ts";

const made: string[] = [];
after(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

const NOW = 1_800_000_000_000;
const RESET = NOW + 86_400_000;

function place() {
	const agentDir = mkdtempSync(join(tmpdir(), "limit-history-wiring-"));
	made.push(agentDir);
	const shareDir = join(agentDir, "status-plus-limits");
	const file = limitHistoryFile(shareDir);
	const rows = (now = NOW + 3_600_000) => readLimitHistory(file, { now }).map(({ provider, key, t, usedPct, source }) => [provider, key, t - NOW / 1000, usedPct, source ?? "poll"]);
	return { agentDir, shareDir, file, rows };
}

const poll = (atMs: number, ...entries: LimitEntry[]): SharedPoll => ({ atMs, triedAtMs: atMs, failures: 0, entries: entries.map((entry) => ({ sampledMs: atMs, ...entry })) });
const window = (key: string, usedPct: number, more: Partial<LimitEntry> = {}): LimitEntry => ({ label: key, key, usedPct, resetMs: RESET, ...more });

test("a shared poll puts each measured window into the history, and nothing else", () => {
	const { shareDir, rows } = place();
	updateShared(shareDir, "anthropic", () => poll(NOW,
		window("five_hour", 12), window("seven_day", 40, { kind: "window" }),
		window("seven_day_fable", 96, { approximate: true }), window("seven_day_opus", 100, { approximate: true, noPercent: true }),
		window("plan", 100, { exhausted: true }), window("requests", 3, { kind: "rate" }),
		{ label: "", kind: "budget", usedPct: 50, remainingText: "$1" }, { label: "", kind: "credits", balanceUsd: 4 },
	), NOW);
	assert.deepEqual(rows(), [["anthropic", "five_hour", 0, 12, "poll"], ["anthropic", "seven_day", 0, 40, "poll"]]);
});

test("a kept window, a failed poll and a claim add no reading", () => {
	const { shareDir, rows } = place();
	updateShared(shareDir, "opencode-go", () => poll(NOW, window("rolling", 5), window("weekly", 50)), NOW);
	updateShared(shareDir, "opencode-go", (previous) => previous && { ...previous, triedAtMs: NOW + 60_000, failures: 1 }, NOW + 60_000);
	assert.equal(claimSharedPoll(shareDir, "opencode-go", 0, 1, NOW + 120_000).claimed, true);
	assert.equal(rows().length, 2);
	updateShared(shareDir, "opencode-go", () => poll(NOW + 180_000, window("rolling", 6), window("weekly", 50, { sampledMs: NOW })), NOW + 180_000);
	assert.deepEqual(rows(), [["opencode-go", "rolling", 0, 5, "poll"], ["opencode-go", "weekly", 0, 50, "poll"], ["opencode-go", "rolling", 180, 6, "poll"]]);
});

const codex = (used: number) => ({ "x-codex-primary-used-percent": String(used), "x-codex-primary-window-minutes": "10080", "x-codex-primary-reset-after-seconds": "86400" });

test("a reply's headers go into the history one time, however many processes adopt them", () => {
	const { shareDir, rows } = place();
	const stores = [createLimitStore(), createLimitStore()];
	for (const store of stores) applyLimitHeaders({ member: "openai-codex", headers: codex(30), store, shareDir, sharedOnly: true, complete: true, now: NOW });
	assert.deepEqual(rows(), [["openai-codex", "seven_day", 0, 30, "headers"]]);
});

test("a refusal is no measured 100%, so it can show no false reset", () => {
	for (const sharedOnly of [true, false]) {
		const { shareDir, file, rows } = place();
		const store = createLimitStore();
		const headers = (after: number) => applyLimitHeaders({ member: "openai-codex", headers: codex(60), store, shareDir, sharedOnly, now: NOW + after });
		headers(0);
		const refused = recordPlanLimitExhaustion({ member: "openai-codex", window: "7d", resetAtMs: RESET, store, shareDir, sharedOnly, now: NOW + 60_000 });
		assert.equal(refused?.entries[0]?.usedPct, 100);
		headers(120_000);
		assert.deepEqual(rows().map((row) => row[3]), [60, 60]);
		assert.deepEqual(detectLimitResets(readLimitHistory(file, { now: NOW + 180_000 })), []);
	}
});

test("a header reading that stays in this process goes into the history too", () => {
	const { shareDir, rows } = place();
	const store = createLimitStore();
	const headers = { "anthropic-ratelimit-unified-5h-utilization": "0.57", "anthropic-ratelimit-unified-5h-reset": String(RESET / 1000) };
	applyLimitHeaders({ member: "anthropic", headers, store, shareDir, sharedOnly: false, now: NOW });
	assert.deepEqual(rows(), [["anthropic", "five_hour", 0, 57, "headers"]]);
	assert.equal(existsSync(shareDir), false, "the reading is still not shared");
	// A fresh poll outranks the headers, so they are no reading of their own.
	store.set("anthropic", { entries: [window("five_hour", 58)], atMs: NOW + 1000, source: "poll" });
	applyLimitHeaders({ member: "anthropic", headers, store, shareDir, sharedOnly: false, now: NOW + 2000 });
	assert.equal(rows().length, 1);
});

test("a history that cannot be written is logged, and the shared poll is saved all the same", () => {
	const { agentDir, shareDir, file } = place();
	mkdirSync(file, { recursive: true });
	const next = updateShared(shareDir, "opencode-go", () => poll(NOW, window("rolling", 5)), NOW);
	assert.equal(next?.entries?.[0]?.usedPct, 5);
	assert.deepEqual(readShared(shareDir, "opencode-go", NOW), next);
	assert.match(readFileSync(join(agentDir, "status-plus.log"), "utf8"), /\[limit-history\] .* opencode-go reading not recorded: /);
});
