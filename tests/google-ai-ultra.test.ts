import { after, test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripAnsi } from "../lib/ansi.ts";
import {
	GOOGLE_AI_ULTRA_NOTE,
	GOOGLE_AI_ULTRA_PROVIDER,
	createGoogleAiUltraTracker,
	estimateGoogleAiUltraCost,
	formatGoogleAiUltraFooterNote,
	googleAiUltraListCost,
	parseGoogleAiUltraLine,
	summarizeGoogleAiUltra,
} from "../lib/google-ai-ultra.ts";
import { freeProviders } from "../lib/status-plus-logic.ts";
import { PROVIDERS, providerTag } from "../lib/status-plus-render.ts";
import { renderFooter, type FooterModel } from "../lib/status-plus-footer.ts";
import { DEFAULT_GUARD_CONFIG, unmeteredModel, unavailableLimits, usageReport } from "../lib/usage-guard-core.ts";
import { parseSpendLine } from "../lib/usage-dollars/ledger-parse.ts";
import { usageSpec } from "../lib/tool-display/usage.ts";
import type { View } from "../lib/tool-display/tool.ts";
import { harness, theme } from "./support/tool-rows.ts";

const made: string[] = [];
function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	made.push(dir);
	return dir;
}
after(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

const NOW = Date.UTC(2026, 11, 10, 15, 0, 0);
const DAY = 86_400_000;
const paint = { fg: (_tone: string, text: string) => text };

function ultraTurn(options: {
	ts?: number;
	model?: string;
	id?: string;
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	reasoning?: number;
	costTotal?: number;
} = {}): string {
	const ts = options.ts ?? NOW - 60_000;
	const input = options.input ?? 100_000;
	const output = options.output ?? 10_000;
	const cacheRead = options.cacheRead ?? 200_000;
	const cacheWrite = options.cacheWrite ?? 0;
	const reasoning = options.reasoning ?? 4_000;
	return JSON.stringify({
		type: "message",
		id: "e1",
		timestamp: new Date(ts).toISOString(),
		message: {
			role: "assistant",
			provider: GOOGLE_AI_ULTRA_PROVIDER,
			model: options.model ?? "gemini-4-neon",
			...(options.id ? { responseId: options.id } : {}),
			timestamp: ts,
			content: [{ type: "text", text: "ok" }],
			usage: {
				input,
				output,
				cacheRead,
				cacheWrite,
				reasoning,
				totalTokens: input + output + cacheRead + cacheWrite,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: options.costTotal ?? 0 },
			},
		},
	}) + "\n";
}

test("googleAiUltraListCost prefers registry google rates and falls back to built-in rates", () => {
	assert.deepEqual(googleAiUltraListCost("gemini-4-neon"), { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 });
	assert.deepEqual(googleAiUltraListCost("gemini-4-carbon"), { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 });
	assert.deepEqual(googleAiUltraListCost("gemini-4-hydrogen"), { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 });
	assert.deepEqual(googleAiUltraListCost("gemini-3.5-flash-lite"), { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0 });
	assert.equal(googleAiUltraListCost("unknown-model"), undefined);

	const customRegistry = {
		find: (provider: string, id: string) =>
			provider === "google" && id === "gemini-4-neon"
				? { cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 0 } }
				: undefined,
	};
	assert.deepEqual(googleAiUltraListCost("gemini-4-neon", customRegistry), { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 0 });
	// 100k input ($0.30) + 10k output ($0.15) + 200k cacheRead ($0.03) = $0.48 at built-in neon rates.
	assert.ok(Math.abs(estimateGoogleAiUltraCost("gemini-4-neon", { input: 100_000, output: 10_000, cacheRead: 200_000 }) - 0.48) < 1e-9);
});

test("parseGoogleAiUltraLine parses ultra assistant messages and ignores other providers", () => {
	const rec = parseGoogleAiUltraLine(ultraTurn({ id: "resp_1" }));
	assert.ok(rec);
	assert.equal(rec.model, "gemini-4-neon");
	assert.equal(rec.id, "google-ai-ultra:resp_1");
	assert.equal(rec.input, 100_000);
	assert.equal(rec.output, 10_000);
	assert.equal(rec.cacheRead, 200_000);
	assert.equal(rec.totalTokens, 310_000);
	assert.ok(Math.abs(rec.listUsd - 0.48) < 1e-9);

	const other = JSON.stringify({
		type: "message",
		timestamp: new Date(NOW).toISOString(),
		message: { role: "assistant", provider: "anthropic", model: "claude-opus-5-5", timestamp: NOW, usage: { input: 10, output: 5, cost: { total: 1 } } },
	});
	assert.equal(parseGoogleAiUltraLine(other), undefined);
});

test("summarizeGoogleAiUltra deduplicates forked copies and groups by model", () => {
	const r1 = parseGoogleAiUltraLine(ultraTurn({ id: "dup", model: "gemini-4-neon", ts: NOW - 1000 }));
	const r1Fork = parseGoogleAiUltraLine(ultraTurn({ id: "dup", model: "gemini-4-neon", ts: NOW - 1000 }));
	const r2 = parseGoogleAiUltraLine(ultraTurn({ id: "m2", model: "gemini-4-carbon", input: 50_000, output: 5_000, cacheRead: 0, ts: NOW - 2000 }));
	const old = parseGoogleAiUltraLine(ultraTurn({ id: "old", model: "gemini-4-neon", ts: NOW - 40 * DAY }));
	assert.ok(r1 && r1Fork && r2 && old);

	const summary = summarizeGoogleAiUltra([r1, r1Fork, r2, old], NOW - 30 * DAY, NOW);
	assert.equal(summary.requests, 2);
	assert.equal(summary.tokens.input, 150_000);
	assert.equal(summary.tokens.output, 15_000);
	assert.equal(summary.tokens.cacheRead, 200_000);
	assert.equal(summary.tokens.total, 365_000);
	// neon $0.48 + carbon (50k*$4/M = $0.20 + 5k*$20/M = $0.10 => $0.30) = $0.78
	assert.ok(Math.abs(summary.estimatedListUsd - 0.78) < 1e-9);
	assert.equal(summary.byModel["gemini-4-neon"]?.requests, 1);
	assert.equal(summary.byModel["gemini-4-carbon"]?.requests, 1);
});

test("createGoogleAiUltraTracker indexes incrementally and reuses cached offsets across instances", async () => {
	const dir = tempDir("ultra-tracker-");
	const sessions = join(dir, "sessions", "--dev--");
	mkdirSync(sessions, { recursive: true });
	const indexFile = join(dir, "usage-dollars", "google-ai-ultra-v1.json");
	const file = join(sessions, "s1.jsonl");
	writeFileSync(file, ultraTurn({ id: "u1", ts: NOW - 10_000 }));

	const first = createGoogleAiUltraTracker({ sessionsDir: join(dir, "sessions"), indexFile, minRefreshMs: 0 });
	const s1 = await first.summary(NOW);
	assert.equal(s1.requests, 1);
	assert.equal(s1.tokens.total, 310_000);
	assert.equal(first.stats().filesOpened, 1);

	// A second instance reads the shared index and opens zero session files.
	const second = createGoogleAiUltraTracker({ sessionsDir: join(dir, "sessions"), indexFile, minRefreshMs: 0 });
	const s2 = await second.summary(NOW);
	assert.equal(s2.requests, 1);
	assert.equal(second.stats().filesOpened, 0);

	// Appending a second turn reads only the new bytes.
	const added = ultraTurn({ id: "u2", model: "gemini-4-hydrogen", input: 200_000, output: 10_000, cacheRead: 0, ts: NOW - 1_000 });
	appendFileSync(file, added);
	const third = createGoogleAiUltraTracker({ sessionsDir: join(dir, "sessions"), indexFile, minRefreshMs: 0 });
	const s3 = await third.summary(NOW);
	assert.equal(s3.requests, 2);
	assert.equal(third.stats().bytesRead, Buffer.byteLength(added));
	assert.equal(s3.tokens.total, 520_000);

	// A corrupt index file rebuilds cleanly on the next scan.
	writeFileSync(indexFile, "{not valid json");
	const fourth = createGoogleAiUltraTracker({ sessionsDir: join(dir, "sessions"), indexFile, minRefreshMs: 0 });
	const s4 = await fourth.summary(NOW);
	assert.equal(s4.requests, 2);
	assert.equal(s4.tokens.total, 520_000);
});

test("formatGoogleAiUltraFooterNote shows tracked 30d tokens and list-price dollars, or fallback note", () => {
	assert.equal(formatGoogleAiUltraFooterNote(undefined), GOOGLE_AI_ULTRA_NOTE);
	assert.equal(formatGoogleAiUltraFooterNote(summarizeGoogleAiUltra([], NOW - 30 * DAY, NOW)), GOOGLE_AI_ULTRA_NOTE);
	const parsed = parseGoogleAiUltraLine(ultraTurn({ id: "u1" }));
	assert.ok(parsed);
	const summary = summarizeGoogleAiUltra([parsed], NOW - 30 * DAY, NOW);
	assert.equal(formatGoogleAiUltraFooterNote(summary), "30d 310k tok (~$0.48) · no meter");
});

test("google-ai-ultra has its own provider tag, is never free or unmetered, and shows when selected", () => {
	assert.ok(PROVIDERS[GOOGLE_AI_ULTRA_PROVIDER]);
	assert.equal(stripAnsi(providerTag(paint, GOOGLE_AI_ULTRA_PROVIDER)), "Ultra");

	const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const free = freeProviders([
		{ provider: GOOGLE_AI_ULTRA_PROVIDER, cost: zero },
		{ provider: "lan-box", cost: zero },
	]);
	assert.equal(free.has(GOOGLE_AI_ULTRA_PROVIDER), false);
	assert.equal(free.has("lan-box"), true);

	assert.equal(unmeteredModel({ provider: GOOGLE_AI_ULTRA_PROVIDER, cost: zero }, new Set()), false);
	assert.equal(unmeteredModel({ provider: "lan-box", cost: zero }, new Set()), true);

	// Footer shows selected google-ai-ultra row even before the first turn, using its note.
	const model: FooterModel = {
		nowMs: NOW,
		cache: { kind: "none", tone: "dim", label: "no calls yet" },
		context: { usedTokens: 0, limitTokens: 1_048_576, percent: 0 },
		modelName: "gemini-4-neon",
		providerId: GOOGLE_AI_ULTRA_PROVIDER,
		counters: { prompts: 0, turns: 0, toolCalls: 0 },
		cwd: "~/dev",
		tokens: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 },
		rows: [{
			id: GOOGLE_AI_ULTRA_PROVIDER,
			cost: 0,
			airtimeMs: 0,
			tokens: { input: 0, output: 0 },
			entries: [],
			note: GOOGLE_AI_ULTRA_NOTE,
			selected: true,
		}],
		extensionStatuses: [],
	};
	const lines = renderFooter(model, 140, paint).map(stripAnsi);
	const ultraRow = lines.find((line) => line.startsWith("Ultra"));
	assert.ok(ultraRow, lines.join("\n"));
	assert.match(ultraRow, /monthly quota not exposed by Google/);
});

test("ledger parseSpendLine estimates list-price cost for zero-cost google-ai-ultra replies", () => {
	const parsed = parseSpendLine(ultraTurn({ id: "u1" }).trim());
	assert.ok(parsed?.record);
	assert.equal(parsed.record.provider, GOOGLE_AI_ULTRA_PROVIDER);
	assert.ok(Math.abs(parsed.record.cost - 0.48) < 1e-9);
});

test("usageReport includes googleAiUltra 30-day usage block and accurate non-unmetered note", () => {
	const parsed = parseGoogleAiUltraLine(ultraTurn({ id: "u1" }));
	assert.ok(parsed);
	const summary = summarizeGoogleAiUltra([parsed], NOW - 30 * DAY, NOW);
	const report = usageReport(
		[],
		{ provider: GOOGLE_AI_ULTRA_PROVIDER, id: "gemini-4-neon" },
		{ ...DEFAULT_GUARD_CONFIG, enabled: true },
		undefined,
		NOW,
		true,
		undefined,
		undefined,
		[],
		unavailableLimits([{ provider: GOOGLE_AI_ULTRA_PROVIDER }], []),
		summary,
	);
	assert.equal(report.model.unmetered, undefined);
	assert.doesNotMatch(report.notes.join(" "), /zero token cost and reports no usage limits/);
	assert.match(report.notes.join(" "), /monthly allowance/i);
	assert.ok(report.googleAiUltra);
	assert.equal(report.googleAiUltra.requests, 1);
	assert.equal(report.googleAiUltra.tokens.total, 310_000);
	assert.ok(Math.abs(report.googleAiUltra.estimatedListUsd - 0.48) < 1e-9);
	assert.ok(report.limitsUnavailable?.[GOOGLE_AI_ULTRA_PROVIDER]);

	// Tool display renders the tracked 30d usage in title and output.
	const h = harness();
	const view: View = {
		kit: h.kit,
		row: { toolCallId: "c1", phase: "done", startedMs: NOW, endedMs: NOW, expanded: false },
		theme,
		paint: { fg: (_k, text) => text, bold: (text) => text },
		now: NOW,
		context: {
			args: {}, isPartial: false, isError: false, expanded: false,
			cwd: "~/dev", executionStarted: true, argsComplete: true,
			toolCallId: "c1", lastComponent: undefined, state: {},
			invalidate() {},
		},
		result: { details: report, content: [{ type: "text", text: JSON.stringify(report) }] },
	};
	const titleText = usageSpec.title(view).map((seg) => seg.text).join("");
	assert.match(titleText, /30d 310k tok/);
	assert.match(titleText, /~\$0\.48/);
	const outLines = usageSpec.output(view, 120, 0).join("\n");
	assert.match(outLines, /Google AI Ultra \(30d local\)/);
	assert.match(outLines, /gemini-4-neon/);
});
