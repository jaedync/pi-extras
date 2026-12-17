import assert from "node:assert/strict";
import test from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { hasOverlap, listLines, QUEUED_GLYPH, type ListItem } from "../lib/tool-display/calls-view.ts";
import { theme } from "./support/tool-rows.ts";

const plain = (lines: readonly string[]) => lines.map((line) => stripTerminalSequences(line).trimEnd());
const colored = { fg: (tone: string, text: string) => tone === "mdHeading" ? `\x1b[33m${text}\x1b[39m` : text, bg: (_k: string, t: string) => t, bold: (t: string) => t, getFgAnsi: () => "", getBgAnsi: () => "", getColorMode: () => "truecolor" as const };

test("timing bars hide for single calls and non-overlapping sequential calls, and show when calls overlap", () => {
	const one: ListItem[] = [{ key: "1", state: "ok", name: "bash", target: "git status", startMs: 0, endMs: 300 }];
	const seq: ListItem[] = [
		{ key: "1", state: "ok", name: "read", target: "a.ts", startMs: 0, endMs: 100 },
		{ key: "2", state: "ok", name: "edit", target: "a.ts", startMs: 100, endMs: 250 },
		{ key: "3", state: "ok", name: "bash", target: "npm test", startMs: 300, endMs: 800 },
	];
	const par: ListItem[] = [
		{ key: "1", state: "ok", name: "read", target: "a.ts", startMs: 0, endMs: 200 },
		{ key: "2", state: "ok", name: "bash", target: "npm test", startMs: 50, endMs: 800 },
	];
	assert.equal(hasOverlap(one, 1_000), false);
	assert.equal(hasOverlap(seq, 1_000), false);
	assert.equal(hasOverlap(par, 1_000), true);
	assert.doesNotMatch(plain(listLines(theme, one, { width: 120, indent: 4, nowMs: 1_000, motion: "full" })).join("\n"), /[━╸╺─]/);
	assert.doesNotMatch(plain(listLines(theme, seq, { width: 120, indent: 4, nowMs: 1_000, motion: "full" })).join("\n"), /[━╸╺─]/);
	assert.match(plain(listLines(theme, par, { width: 120, indent: 4, nowMs: 1_000, motion: "full" })).join("\n"), /[━╸╺]/);
});

test("compact rolling-latest tail shows the latest compactAt calls plus pinned failures in chronological order with earlier summary above", () => {
	const items: ListItem[] = Array.from({ length: 12 }, (_, i) => ({
		key: String(i),
		state: i === 6 ? "error" : "ok",
		name: i % 2 === 0 ? "read" : "bash",
		target: `lib/a${i}.ts`,
		startMs: i * 300,
		endMs: i * 300 + (i === 2 ? 900 : i === 8 ? 600 : 250),
		...(i === 6 ? { tag: { text: "failed", color: "error" }, note: { text: "boom", color: "error" } } : {}),
	}));
	const lines = plain(listLines(theme, items, { width: 80, indent: 4, nowMs: 4_000, motion: "full", compactAt: 3, noun: ["call", "calls"] }));
	// Summary line sits ABOVE the shown calls, counting the 8 earlier ok calls and showing slowest hidden duration (900ms, NOT group span).
	const summary = lines[0]!;
	assert.match(summary, /⋯ 8 earlier · 8 ok/, summary);
	assert.match(summary, /900ms$/, summary);
	assert.doesNotMatch(summary, /3\.\ds/, summary);
	// Pinned failure (a6 + note) followed chronologically by latest 3 calls (a9, a10, a11).
	assert.match(lines[1]!, /lib\/a6\.ts.*failed/, lines.join("\n"));
	assert.match(lines[2]!, /╰ boom/, lines.join("\n"));
	assert.match(lines[3]!, /lib\/a9\.ts/, lines.join("\n"));
	assert.match(lines[4]!, /lib\/a10\.ts/, lines.join("\n"));
	assert.match(lines[5]!, /lib\/a11\.ts/, lines.join("\n"));
	assert.equal(lines.length, 6);
});

test("compact slowest mode features the 2 longest calls plus failures with summary below", () => {
	const items: ListItem[] = Array.from({ length: 12 }, (_, i) => ({
		key: String(i),
		state: i === 6 ? "error" : "ok",
		name: i % 2 === 0 ? "read" : "bash",
		target: `lib/a${i}.ts`,
		startMs: i * 300,
		endMs: i * 300 + (i === 2 ? 900 : i === 9 ? 600 : 250),
		...(i === 6 ? { tag: { text: "failed", color: "error" }, note: { text: "boom", color: "error" } } : {}),
	}));
	const lines = plain(listLines(theme, items, { width: 80, indent: 4, nowMs: 4_000, motion: "full", compactAt: 3, compactMode: "slowest", noun: ["call", "calls"] }));
	const text = lines.join("\n");
	// Failed call + 2 longest ok calls (a2 at 900ms, a9 at 600ms) shown before fold.
	assert.match(text, /lib\/a2\.ts.*900ms/);
	assert.match(text, /lib\/a6\.ts.*failed/);
	assert.match(text, /lib\/a9\.ts.*600ms/);
	// Summary line: 9 hidden ok calls, and the time shown is the slowest hidden call (250ms), NOT the group span (3.5s).
	const summary = lines.at(-1)!;
	assert.match(summary, /⋯ 9 more · 9 ok/, summary);
	assert.match(summary, /250ms$/, summary);
	assert.doesNotMatch(summary, /3\.\ds/, summary);
});

test("foldLine includes per-state counts including not run", () => {
	const items: ListItem[] = Array.from({ length: 12 }, (_, i) => ({
		key: String(i),
		state: i >= 5 && i <= 6 ? "queued" : "ok",
		name: "flash",
		target: `route-${i}`,
		startMs: i * 100,
		endMs: i * 100 + 200,
		...(i >= 5 && i <= 6 ? { tag: { text: "not run", color: "dim" } } : {}),
	}));
	const lines = plain(listLines(theme, items, { width: 100, indent: 4, nowMs: 3_000, motion: "full", foldAt: 8, noun: ["agent", "agents"] }));
	const fold = lines.find((line) => line.includes("⋯"))!;
	assert.match(fold, /⋯ 4 more · 2 ok, 2 not run/, fold);
});

test("running rows share one synced spinner frame and queued rows use a distinct hollow glyph", () => {
	const items: ListItem[] = [
		{ key: "1", state: "running", name: "bash", target: "one", startMs: 100 },
		{ key: "2", state: "running", name: "subagent", target: "two", startMs: 430 },
		{ key: "3", state: "running", name: "web_search", target: "three", startMs: 910 },
		{ key: "4", state: "queued", name: "flash", target: "four" },
	];
	const lines = plain(listLines(theme, items, { width: 100, indent: 4, nowMs: 2_000, motion: "full" }));
	const glyphs = lines.slice(0, 3).map((line) => line.trimStart()[0]);
	assert.equal(new Set(glyphs).size, 1, `all running rows share one spinner frame: ${JSON.stringify(glyphs)}`);
	assert.notEqual(glyphs[0], "●");
	assert.equal(lines[3]!.trimStart()[0], QUEUED_GLYPH);
});

test("amber duration highlights only outliers or the slowest slow call, and is consistent between live and done", () => {
	// 20 swarm-like calls between 12s and 24s (none is 2x median 18s; max 24s < 1.5*18s = 27s): NONE amber!
	const uniform: ListItem[] = Array.from({ length: 20 }, (_, i) => ({
		key: String(i), state: "ok", name: "flash", target: `t${i}`, startMs: 0, endMs: 12_000 + i * 600,
	}));
	const uniformOut = listLines(colored, uniform, { width: 100, indent: 4, nowMs: 30_000, motion: "full" }).join("\n");
	assert.doesNotMatch(uniformOut, /\x1b\[33m/, `uniform slow list should not paint all rows amber:\n${uniformOut}`);

	// One real outlier (35s vs 5s median): only the outlier is amber.
	const withOutlier: ListItem[] = [
		{ key: "1", state: "ok", name: "bash", target: "fast", startMs: 0, endMs: 3_000 },
		{ key: "2", state: "ok", name: "bash", target: "med", startMs: 0, endMs: 5_000 },
		{ key: "3", state: "ok", name: "bash", target: "slow", startMs: 0, endMs: 35_000 },
	];
	const outlierLines = listLines(colored, withOutlier, { width: 100, indent: 4, nowMs: 40_000, motion: "full" });
	assert.doesNotMatch(outlierLines[0]!, /\x1b\[33m/);
	assert.doesNotMatch(outlierLines[1]!, /\x1b\[33m/);
	assert.match(outlierLines[2]!, /\x1b\[33m35\.0s\x1b\[39m/);

	// Single long call: amber both while live (12s) and when done (20s).
	const liveSingle: ListItem[] = [{ key: "1", state: "running", name: "bash", target: "test", startMs: 0 }];
	const doneSingle: ListItem[] = [{ key: "1", state: "ok", name: "bash", target: "test", startMs: 0, endMs: 20_000 }];
	assert.match(listLines(colored, liveSingle, { width: 100, indent: 4, nowMs: 12_000, motion: "full" })[0]!, /\x1b\[33m12\.0s\x1b\[39m/);
	assert.match(listLines(colored, doneSingle, { width: 100, indent: 4, nowMs: 25_000, motion: "full" })[0]!, /\x1b\[33m20\.0s\x1b\[39m/);
});

test("wrapNotes wraps full error messages across multiple lines when expanded, and truncates to one line when folded", () => {
	const longError = "Could not find edits[0] in lib/status-plus-footer.ts. The old text must match exactly including all whitespace and newlines.";
	const items: ListItem[] = [{ key: "1", state: "error", name: "edit", target: "lib/status-plus-footer.ts", startMs: 0, endMs: 30, tag: { text: "failed", color: "error" }, note: { text: longError, color: "error" } }];
	const folded = plain(listLines(theme, items, { width: 80, indent: 4, nowMs: 100, motion: "full", wrapNotes: false }));
	assert.equal(folded.length, 2);
	assert.match(folded[1]!, /…$/);

	const expanded = plain(listLines(theme, items, { width: 80, indent: 4, nowMs: 100, motion: "full", wrapNotes: true }));
	assert.ok(expanded.length >= 3, expanded.join("\n"));
	assert.ok(expanded.every((line) => visibleWidth(line) <= 80));
	const joined = expanded.slice(1).map((line) => line.replace(/^\s*╰?\s*/, "")).join(" ");
	assert.equal(joined, longError);
});

test("failure tag has at least 2 columns of gap before the timing bar", () => {
	const items: ListItem[] = [
		{ key: "1", state: "ok", name: "bash", target: "sleep 3", startMs: 0, endMs: 3_000 },
		{ key: "2", state: "error", name: "bash", target: "ls /missing", startMs: 10, endMs: 50, tag: { text: "failed · exit 2", color: "error" } },
	];
	const lines = plain(listLines(theme, items, { width: 80, indent: 4, nowMs: 4_000, motion: "full" }));
	assert.match(lines[1]!, /failed · exit 2  [━╸╺─]/, lines[1]);
});
