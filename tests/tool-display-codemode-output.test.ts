import assert from "node:assert/strict";
import test from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, type MarkdownTheme } from "@earendil-works/pi-tui";
import {
	detectNestedDrillTarget,
	detectPayloadShape,
	extractCodemodeResult,
	formatCodemodeOutput,
	formatJsonValue,
	formatNestedCallDetail,
	markdownIsSafe,
	sanitizeTerminalText,
} from "../lib/tool-display/codemode-output.ts";
import { painter, type Kit } from "../lib/tool-display/kit.ts";
import { OMITTED_OUTPUT, type NestedCall } from "../lib/tool-display/nested.ts";
import { harness, theme } from "./support/tool-rows.ts";

initTheme("dark");

const paint = painter(theme);
const baseKit = (): Kit => harness().kit;
const plain = (lines: readonly string[]) => lines.map((line) => stripTerminalSequences(line).trimEnd());

const UNTRUSTED_ESCAPES = /\x1b\][^\x07\x1b]*|\x1b[PX^_]|[\u0000-\u0008\u000b-\u001a\u001c-\u001f\u007f-\u009f\u202e]/;

const assertSafeTerminalLines = (lines: readonly string[], width: number, label: string) => {
	for (const line of lines) {
		assert.doesNotMatch(line, UNTRUSTED_ESCAPES, `${label}: untrusted escape leaked in ${JSON.stringify(line)}`);
		assert.ok(visibleWidth(line) <= width, `${label}: line width ${visibleWidth(line)} > ${width}: ${JSON.stringify(stripTerminalSequences(line))}`);
	}
};

test("extractCodemodeResult preserves verbatim rawModelText while stripping only the codemode envelope", () => {
	const payload = "line 1\n\tindented\nline 3\n";
	const raw = `Script completed\nWall time 1.2 seconds\nOutput:\n${payload}`;
	const extracted = extractCodemodeResult({
		content: [{ type: "text", text: raw }],
		details: { fullOutputPath: "/tmp/pi-codemode-full.txt" },
	});
	assert.equal(extracted.rawModelText, raw);
	assert.equal(extracted.cleanOutput, payload);
	assert.equal(extracted.fullOutputPath, "/tmp/pi-codemode-full.txt");
	assert.equal(extracted.isError, false);
	assert.equal(extracted.scriptError, undefined);
	assert.equal(extracted.shape, "plain");
	assert.deepEqual(extracted.images, []);
});

test("extractCodemodeResult joins multiple text blocks verbatim and parses failed script errors", () => {
	const block1 = "Script failed\nWall time 0.3 seconds\nOutput:\nScript error:\nTypeError: Cannot read properties of undefined (reading 'x')\n    at <anonymous> (codemode.js:4:12)";
	const block2 = "\nTool calls made before the failure (they are not undone): bash";
	const extracted = extractCodemodeResult({
		content: [{ type: "text", text: block1 }, { type: "text", text: block2 }],
		isError: true,
	});
	assert.equal(extracted.rawModelText, `${block1}\n${block2}`);
	assert.equal(extracted.isError, true);
	assert.equal(extracted.shape, "error");
	assert.deepEqual(extracted.scriptError, {
		message: "TypeError: Cannot read properties of undefined (reading 'x')",
		detail: [],
		line: 4,
		column: 12,
	});
	assert.equal(extracted.scriptAfter, "Tool calls made before the failure (they are not undone): bash");
});

test("extractCodemodeResult handles empty, non-enveloped, and undefined results", () => {
	const empty = extractCodemodeResult(undefined);
	assert.equal(empty.rawModelText, "");
	assert.equal(empty.cleanOutput, "");
	assert.equal(empty.shape, "empty");
	assert.deepEqual(empty.images, []);

	const plainResult = extractCodemodeResult({ content: [{ type: "text", text: "plain text without envelope" }] });
	assert.equal(plainResult.rawModelText, "plain text without envelope");
	assert.equal(plainResult.cleanOutput, "plain text without envelope");
	assert.equal(plainResult.shape, "plain");
});

test("image extraction and anchor placement handle 0, 1, and 8 images with savedPath matching", () => {
	const kit = baseKit();

	// 0 images
	const zero = extractCodemodeResult({ content: [{ type: "text", text: "Script completed\nWall time 0.1s\nOutput:\nhello" }] });
	assert.equal(zero.images.length, 0);
	const zeroFmt = formatCodemodeOutput(zero, { theme, paint, kit, width: 80, mode: "formatted" });
	assert.deepEqual(zeroFmt.imageAnchors, []);

	// 1 image with savedPath hint
	const one = extractCodemodeResult({
		content: [
			{ type: "text", text: "Script completed\nWall time 0.5s\nOutput:\nCaptured chart:\n[Image saved to /tmp/charts/revenue.png (image/png, 200KB)]\nDone." },
			{ type: "image", data: "AAAA", mimeType: "image/png" },
		],
	});
	assert.equal(one.images.length, 1);
	assert.deepEqual(one.images[0], {
		index: 0,
		data: "AAAA",
		mimeType: "image/png",
		savedPath: "/tmp/charts/revenue.png",
		label: "revenue.png",
	});
	const oneFmt = formatCodemodeOutput(one, { theme, paint, kit, width: 80, mode: "formatted" });
	assert.equal(oneFmt.imageAnchors.length, 1);
	const anchor0 = oneFmt.imageAnchors[0];
	assert.ok(anchor0 !== undefined);
	assert.equal(anchor0.imageIndex, 0);
	assert.match(stripTerminalSequences(oneFmt.lines[anchor0.line] ?? ""), /revenue\.png/);

	// 8 images with interleaved text hints
	const eightBlocks: Array<Record<string, string>> = [
		{ type: "text", text: "Script completed\nWall time 2.0s\nOutput:\nBatch capture:" },
	];
	for (let i = 0; i < 8; i++) {
		eightBlocks.push({ type: "text", text: `[Image saved to /tmp/frames/frame-${i + 1}.webp (image/webp, ${100 + i}KB)]` });
		eightBlocks.push({ type: "image", data: `DATA000${i}`, mimeType: "image/webp" });
	}
	const eight = extractCodemodeResult({ content: eightBlocks });
	assert.equal(eight.images.length, 8);
	for (let i = 0; i < 8; i++) {
		assert.equal(eight.images[i]?.index, i);
		assert.equal(eight.images[i]?.savedPath, `/tmp/frames/frame-${i + 1}.webp`);
		assert.equal(eight.images[i]?.label, `frame-${i + 1}.webp`);
	}
	const eightFmt = formatCodemodeOutput(eight, { theme, paint, kit, width: 80, mode: "formatted" });
	assert.equal(eightFmt.imageAnchors.length, 8);
	for (let i = 0; i < 8; i++) {
		const anchor = eightFmt.imageAnchors[i];
		assert.ok(anchor !== undefined);
		assert.equal(anchor.imageIndex, i);
		assert.match(stripTerminalSequences(eightFmt.lines[anchor.line] ?? ""), new RegExp(`frame-${i + 1}\\.webp`));
		if (i > 0) {
			const prev = eightFmt.imageAnchors[i - 1];
			assert.ok(prev !== undefined && anchor.line > prev.line, "anchors advance monotonically");
		}
	}

	// Images with no text hints still get fallback labels and anchor lines
	const noHint = extractCodemodeResult({
		content: [
			{ type: "text", text: "Script completed\nWall time 0.1s\nOutput:\n" },
			{ type: "image", data: "BBBB", mimeType: "image/png" },
			{ type: "image", data: "CCCC", mimeType: "image/jpeg" },
		],
	});
	assert.equal(noHint.images[0]?.savedPath, undefined);
	assert.equal(noHint.images[0]?.label, "image 1 (image/png)");
	assert.equal(noHint.images[1]?.label, "image 2 (image/jpeg)");
	const noHintFmt = formatCodemodeOutput(noHint, { theme, paint, kit, width: 60, mode: "formatted" });
	assert.equal(noHintFmt.imageAnchors.length, 2);
	assert.equal(noHintFmt.imageAnchors[0]?.imageIndex, 0);
	assert.equal(noHintFmt.imageAnchors[1]?.imageIndex, 1);
	assertSafeTerminalLines(noHintFmt.lines, 60, "no-hint images");
});

test("detectPayloadShape classifies empty, json, diff, markdown, and plain deterministically", () => {
	assert.equal(detectPayloadShape(""), "empty");
	assert.equal(detectPayloadShape("   \n\t  \n"), "empty");

	assert.equal(detectPayloadShape('{"ok":true,"items":[1,2,3]}'), "json");
	assert.equal(detectPayloadShape('  [{"id":1},{"id":2}]  '), "json");
	assert.equal(detectPayloadShape('{"truncated": [1, 2'), "plain");
	assert.equal(detectPayloadShape(`{"blob":"${"a".repeat(210_000)}"}`), "plain");

	assert.equal(detectPayloadShape("diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new"), "diff");
	assert.equal(detectPayloadShape("--- a/file.txt\n+++ b/file.txt\n@@ -1,2 +1,2 @@\n keep\n-bad\n+good"), "diff");
	assert.equal(detectPayloadShape("---\nJust a horizontal rule\n---"), "plain");

	assert.equal(detectPayloadShape("## Summary\n\nAll checks passed."), "markdown");
	assert.equal(detectPayloadShape("| Tool | Calls |\n| --- | ---: |\n| read | 42 |"), "markdown");
	assert.equal(detectPayloadShape("Example:\n```ts\nconst x = 1;\n```"), "markdown");
	assert.equal(detectPayloadShape("- **status**: ok\n- ran `npm test`"), "markdown");
	assert.equal(detectPayloadShape("1. Open [guide](https://example.com/guide)"), "markdown");

	assert.equal(detectPayloadShape("#!/bin/bash\necho hello"), "plain");
	assert.equal(detectPayloadShape("- plain dash line without inline markdown\n- second line"), "plain");
	assert.equal(detectPayloadShape("INFO 2026-12-17 server started on port 3000"), "plain");
});

test("formatCodemodeOutput renders raw mode with dim header and exact wrapped text", () => {
	const kit = baseKit();
	const raw = "Script completed\nWall time 0.4s\nOutput:\nHello from raw payload";
	const extracted = extractCodemodeResult({
		content: [
			{ type: "text", text: raw },
			{ type: "image", data: "AAAA", mimeType: "image/png" },
		],
	});
	const formatted = formatCodemodeOutput(extracted, { theme, paint, kit, width: 80, mode: "raw" });
	const lines = plain(formatted.lines);
	assert.equal(lines[0], `Raw model payload · ${raw.length} chars · 1 image · press r for formatted`);
	assert.ok(lines.some((line) => line.includes("Script completed")));
	assert.ok(lines.some((line) => line.includes("Hello from raw payload")));
	assert.equal(formatted.imageAnchors.length, 1);
	assertSafeTerminalLines(formatted.lines, 80, "raw mode");
});

test("formatCodemodeOutput renders Markdown tables, headings, code, and safe visible link URLs", () => {
	const kit = baseKit();
	const md = [
		"## Report",
		"",
		"| Name | Value |",
		"| --- | ---: |",
		"| alpha | 10 |",
		"",
		"See [docs](https://example.com/docs) and [same](https://example.com/same).",
	].join("\n");
	const extracted = extractCodemodeResult({ content: [{ type: "text", text: `Script completed\nWall time 0.2s\nOutput:\n${md}` }] });
	assert.equal(extracted.shape, "markdown");
	const formatted = formatCodemodeOutput(extracted, { theme, paint, kit, width: 70, mode: "formatted" });
	const joined = plain(formatted.lines).join("\n");
	assert.match(joined, /Report/);
	assert.match(joined, /┌.*┐/);
	assert.match(joined, /alpha/);
	assert.match(joined, /docs\s+\(https:\/\/example\.com\/docs\)/);
	assert.match(joined, /same\s+\(https:\/\/example\.com\/same\)/);
	assertSafeTerminalLines(formatted.lines, 70, "markdown");
});

test("formatCodemodeOutput pretty-prints JSON with highlighting, lossless wrapping, and 2000-line cap", () => {
	const highlightCalls: string[] = [];
	const kit: Kit = {
		...baseKit(),
		highlight: (code, lang) => {
			highlightCalls.push(lang);
			return code.split("\n").map((line) => `\x1b[38;2;120;180;220m${line}\x1b[39m`);
		},
	};
	const longToken = "token_" + "abcdefghij".repeat(6);
	const payload = JSON.stringify({ message: "hello", longToken, nested: { count: 3 } });
	const extracted = extractCodemodeResult({ content: [{ type: "text", text: `Script completed\nWall time 0.1s\nOutput:\n${payload}` }] });
	assert.equal(extracted.shape, "json");
	const formatted = formatCodemodeOutput(extracted, { theme, paint, kit, width: 32, mode: "formatted" });
	assert.deepEqual(highlightCalls, ["json"]);
	const reconstructed = plain(formatted.lines).join("").replace(/\s+/g, "");
	assert.ok(reconstructed.includes(longToken), "wrapping JSON must not drop characters");
	assertSafeTerminalLines(formatted.lines, 32, "json narrow");

	// Cap > 2,000 pretty-printed lines with clear truncation notice + fullOutputPath
	const manyItems = Array.from({ length: 1_200 }, (_, i) => ({ id: i }));
	const hugeJson = JSON.stringify(manyItems);
	const capped = formatJsonValue(manyItems, { paint, kit: baseKit(), width: 80, fullOutputPath: "/tmp/big.json" });
	assert.ok(capped.length <= 2_005, `expected <= 2005 lines, got ${capped.length}`);
	const tail = plain(capped.slice(-3)).join("\n");
	assert.match(tail, /truncated/i);
	assert.match(tail, /\/tmp\/big\.json/);
	assert.ok(hugeJson.length < 200_000);
});

test("formatCodemodeOutput colors diff, script errors, and plain output with edge blank compression", () => {
	const kit = baseKit();

	// Diff
	const diffText = "diff --git a/app.ts b/app.ts\n--- a/app.ts\n+++ b/app.ts\n@@ -1,2 +1,2 @@\n const a = 1;\n-const b = 2;\n+const b = 3;";
	const diffRes = extractCodemodeResult({ content: [{ type: "text", text: `Script completed\nWall time 0.1s\nOutput:\n${diffText}` }] });
	assert.equal(diffRes.shape, "diff");
	const diffFmt = formatCodemodeOutput(diffRes, { theme, paint, kit, width: 80, mode: "formatted" });
	const addedLine = diffFmt.lines.find((line) => stripTerminalSequences(line).startsWith("+const b"));
	const removedLine = diffFmt.lines.find((line) => stripTerminalSequences(line).startsWith("-const b"));
	const hunkLine = diffFmt.lines.find((line) => stripTerminalSequences(line).startsWith("@@"));
	assert.ok(addedLine && addedLine.includes(paint.fg("success", "+const b = 3;").slice(0, 10)));
	assert.ok(removedLine && removedLine.includes(paint.fg("error", "-const b = 2;").slice(0, 10)));
	assert.ok(hunkLine && hunkLine.includes(paint.fg("accent", "@@").slice(0, 10)));
	assertSafeTerminalLines(diffFmt.lines, 80, "diff");

	// Error
	const errRes = extractCodemodeResult({
		content: [{ type: "text", text: "Script failed\nWall time 0.2s\nOutput:\nScript error:\nReferenceError: nope is not defined\n    at codemode.js:7:3\n\nTool calls made before the failure (they are not undone): read" }],
		isError: true,
	});
	const errFmt = formatCodemodeOutput(errRes, { theme, paint, kit, width: 80, mode: "formatted" });
	const errPlain = plain(errFmt.lines).join("\n");
	assert.match(errPlain, /ReferenceError: nope is not defined/);
	assert.match(errPlain, /at codemode\.js:7:3/);
	assert.match(errPlain, /Tool calls made before the failure/);
	assertSafeTerminalLines(errFmt.lines, 80, "error");

	// Plain with edge blank lines + fullOutputPath footer
	const plainRes = extractCodemodeResult({
		content: [{ type: "text", text: "Script completed\nWall time 0.1s\nOutput:\n\n\nfirst line\n\nsecond line\n\n\n" }],
		details: { fullOutputPath: "/tmp/out.log" },
	});
	const plainFmt = formatCodemodeOutput(plainRes, { theme, paint, kit, width: 80, mode: "formatted" });
	const plainOut = plain(plainFmt.lines);
	assert.equal(plainOut[0], "first line");
	assert.equal(plainOut[1], "");
	assert.equal(plainOut[2], "second line");
	assert.match(plainOut.at(-1) ?? "", /Full output:.*\/tmp\/out\.log/);
	assertSafeTerminalLines(plainFmt.lines, 80, "plain");
});

test("security: ANSI, OSC 52, C1, DCS, APC, and bidi escapes are neutralized across every mode", () => {
	const kit = baseKit();
	const attack = "ok \x1b]52;c;YWRtaW4=\x07 \x1b]52;c;YWRtaW4=\x1b\\ \x1b[31mred\x1b[0m \u009b31mC1\u009b0m \u009d52;c;evil\u009c \x1bP1$r\x1b\\ \x1b_Ga=T;AAAA\x1b\\ \u202ebidi \x1b]52;c;unterminated";

	// Direct sanitizer
	const clean = sanitizeTerminalText(attack);
	assert.doesNotMatch(clean, UNTRUSTED_ESCAPES);
	assert.ok(clean.includes("ok"));
	assert.ok(clean.includes("red"));
	assert.ok(clean.includes("C1"));

	// Plain + raw
	const plainEx = extractCodemodeResult({ content: [{ type: "text", text: `Script completed\nWall time 0.1s\nOutput:\n${attack}` }] });
	assertSafeTerminalLines(formatCodemodeOutput(plainEx, { theme, paint, kit, width: 80, mode: "formatted" }).lines, 80, "attack plain");
	assertSafeTerminalLines(formatCodemodeOutput(plainEx, { theme, paint, kit, width: 80, mode: "raw" }).lines, 80, "attack raw");

	// JSON (including JSON-escaped C1 and ESC)
	const jsonPayload = JSON.stringify({ raw: attack, c1: "\u009d52;c;secret\u009c", esc: "\x1b]52;c;secret\x07" });
	const jsonEx = extractCodemodeResult({ content: [{ type: "text", text: `Script completed\nWall time 0.1s\nOutput:\n${jsonPayload}` }] });
	assert.equal(jsonEx.shape, "json");
	assertSafeTerminalLines(formatCodemodeOutput(jsonEx, { theme, paint, kit, width: 80, mode: "formatted" }).lines, 80, "attack json");

	// Markdown (including attack inside heading & link href)
	const mdAttack = `## Title ${attack}\n\nSee [link](https://example.com/${attack}) and **bold**`;
	const mdEx = extractCodemodeResult({ content: [{ type: "text", text: `Script completed\nWall time 0.1s\nOutput:\n${mdAttack}` }] });
	assert.equal(mdEx.shape, "markdown");
	assertSafeTerminalLines(formatCodemodeOutput(mdEx, { theme, paint, kit, width: 80, mode: "formatted" }).lines, 80, "attack markdown");

	// Diff
	const diffAttack = `diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-${attack}\n+${attack}`;
	const diffEx = extractCodemodeResult({ content: [{ type: "text", text: `Script completed\nWall time 0.1s\nOutput:\n${diffAttack}` }] });
	assert.equal(diffEx.shape, "diff");
	assertSafeTerminalLines(formatCodemodeOutput(diffEx, { theme, paint, kit, width: 80, mode: "formatted" }).lines, 80, "attack diff");
});

test("security: Markdown DoS guards reject deep blockquotes, long prefixes, dense markers, huge text, and narrow widths", () => {
	const kit = baseKit();
	const forbiddenTheme: MarkdownTheme = {
		heading: () => { throw new Error("Markdown parser must not run on unsafe input"); },
		link: () => { throw new Error("Markdown parser must not run"); },
		linkUrl: () => { throw new Error("Markdown parser must not run"); },
		code: () => { throw new Error("Markdown parser must not run"); },
		codeBlock: () => { throw new Error("Markdown parser must not run"); },
		codeBlockBorder: () => { throw new Error("Markdown parser must not run"); },
		quote: () => { throw new Error("Markdown parser must not run"); },
		quoteBorder: () => { throw new Error("Markdown parser must not run"); },
		hr: () => { throw new Error("Markdown parser must not run"); },
		listBullet: () => { throw new Error("Markdown parser must not run"); },
		bold: () => { throw new Error("Markdown parser must not run"); },
		italic: () => { throw new Error("Markdown parser must not run"); },
		strikethrough: () => { throw new Error("Markdown parser must not run"); },
		underline: () => { throw new Error("Markdown parser must not run"); },
	};

	const deepContiguous = `## Attack\n\n${">".repeat(64)} deep quote`;
	const deepSpaced = `## Attack\n\n${"> ".repeat(64)}deep quote`;
	const longPrefix = `## Attack\n\n${" ".repeat(65)}- deep list`;
	const denseMarkers = `## Attack\n\n${"*".repeat(81)} boom`;
	const over32k = `## Big\n\n${"word ".repeat(7_000)}`;

	assert.equal(markdownIsSafe(deepContiguous, 80), false);
	assert.equal(markdownIsSafe(deepSpaced, 80), false);
	assert.equal(markdownIsSafe(longPrefix, 80), false);
	assert.equal(markdownIsSafe(denseMarkers, 80), false);
	assert.equal(markdownIsSafe(over32k, 80), false);
	assert.equal(markdownIsSafe("## Safe\n\nHello", 7), false);
	assert.equal(markdownIsSafe("## Safe\n\nHello", 8), true);

	for (const payload of [deepContiguous, deepSpaced, longPrefix, denseMarkers, over32k]) {
		const ex = extractCodemodeResult({ content: [{ type: "text", text: `Script completed\nWall time 0.1s\nOutput:\n${payload}` }] });
		assert.equal(ex.shape, "markdown");
		const out = formatCodemodeOutput(ex, { theme, paint, kit, width: 80, mode: "formatted", markdownTheme: forbiddenTheme });
		assert.ok(out.lines.length > 0);
		assertSafeTerminalLines(out.lines, 80, "markdown dos fallback");
	}
});

test("security: huge 500 KB payloads stay bounded in both formatted and raw modes", () => {
	const kit = baseKit();
	const halfMbLine = "x".repeat(512 * 1024);
	const extracted = extractCodemodeResult({
		content: [{ type: "text", text: `Script completed\nWall time 1.0s\nOutput:\n${halfMbLine}` }],
		details: { fullOutputPath: "/tmp/half-mb.txt" },
	});
	assert.equal(extracted.shape, "plain");
	const fmt = formatCodemodeOutput(extracted, { theme, paint, kit, width: 80, mode: "formatted" });
	assert.ok(fmt.lines.length <= 2_010, `formatted lines bounded, got ${fmt.lines.length}`);
	assert.match(plain(fmt.lines.slice(-3)).join("\n"), /truncated/i);
	assertSafeTerminalLines(fmt.lines, 80, "500KB formatted");

	const rawFmt = formatCodemodeOutput(extracted, { theme, paint, kit, width: 80, mode: "raw" });
	assert.ok(rawFmt.lines.length <= 2_010, `raw lines bounded, got ${rawFmt.lines.length}`);
	assert.match(plain(rawFmt.lines.slice(-3)).join("\n"), /truncated/i);
	assertSafeTerminalLines(rawFmt.lines, 80, "500KB raw");
});

test("formatNestedCallDetail formats arguments once without duplication and handles reload/omitted output", () => {
	const kit = baseKit();
	const call: NestedCall = {
		id: "c1",
		name: "bash",
		args: JSON.stringify({ command: "echo UNIQUE_ARG_TOKEN_42\nwc -l", timeout: 30 }),
		status: "ok",
		durationMs: 420,
		output: "UNIQUE_OUTPUT_99",
	};
	const lines = formatNestedCallDetail(call, 80, paint, kit);
	const text = plain(lines).join("\n");
	const matches = text.match(/UNIQUE_ARG_TOKEN_42/g) ?? [];
	assert.equal(matches.length, 1, `args must appear exactly once, got:\n${text}`);
	assert.match(text, /command:/);
	assert.match(text, /timeout: 30/);
	assert.match(text, /UNIQUE_OUTPUT_99/);
	assertSafeTerminalLines(lines, 80, "nested call ok");

	// Reloaded call with no retained output
	const reloaded: NestedCall = { id: "c2", name: "read", args: JSON.stringify({ path: "README.md" }), status: "ok", durationMs: 12 };
	const reloadedText = plain(formatNestedCallDetail(reloaded, 80, paint, kit)).join("\n");
	assert.match(reloadedText, /not retained|not saved/i);

	// Omitted output from live cache
	const omitted: NestedCall = { id: "c3", name: "bash", args: JSON.stringify({ command: "ls" }), status: "ok", output: OMITTED_OUTPUT };
	const omittedText = plain(formatNestedCallDetail(omitted, 80, paint, kit)).join("\n");
	assert.match(omittedText, /omitted from live cache/i);

	// Running call
	const running: NestedCall = { id: "c4", name: "bash", args: JSON.stringify({ command: "sleep 5" }), status: "running" };
	const runningText = plain(formatNestedCallDetail(running, 80, paint, kit)).join("\n");
	assert.match(runningText, /no output yet/i);

	// Escapes inside nested call are sanitized
	const hostile: NestedCall = {
		id: "c5",
		name: "bash\x1b]52;c;evil\x07",
		args: JSON.stringify({ command: "echo \x1b]52;c;evil\x07" }),
		status: "error",
		error: "boom \u009d52;c;bad\u009c",
	};
	assertSafeTerminalLines(formatNestedCallDetail(hostile, 80, paint, kit), 80, "nested call hostile");
});

test("detectNestedDrillTarget resolves subagent, message, and swarm targets from args and outputs", () => {
	assert.deepEqual(
		detectNestedDrillTarget({ id: "1", name: "subagent", args: JSON.stringify({ name: "scout", task: "inspect" }), status: "ok" }),
		{ kind: "subagent", name: "scout" },
	);
	assert.deepEqual(
		detectNestedDrillTarget({
			id: "2",
			name: "tools.subagent",
			args: JSON.stringify({ name: "scout", task: "inspect" }),
			status: "ok",
			output: "Started scout-2 on anthropic/claude. The name scout was taken; this agent is scout-2.",
		}),
		{ kind: "subagent", name: "scout-2" },
	);
	assert.deepEqual(
		detectNestedDrillTarget({
			id: "3",
			name: "subagent",
			args: JSON.stringify({ task: "auto named" }),
			status: "ok",
			output: "Started auto-worker on flash. It is running in the background.",
		}),
		{ kind: "subagent", name: "auto-worker" },
	);
	assert.deepEqual(
		detectNestedDrillTarget({
			id: "4",
			name: "subagent",
			args: JSON.stringify({ task: "awaited" }),
			status: "ok",
			output: "reviewer-1 (anthropic/claude, $0.02) finished after 12s.\n\nLooks good.",
		}),
		{ kind: "subagent", name: "reviewer-1" },
	);
	assert.deepEqual(
		detectNestedDrillTarget({ id: "5", name: "tools.message", args: JSON.stringify({ to: "worker-1", text: "status?" }), status: "ok" }),
		{ kind: "subagent", name: "worker-1" },
	);
	assert.equal(
		detectNestedDrillTarget({ id: "6", name: "message", args: JSON.stringify({ to: "all", text: "stop" }), status: "ok" }),
		undefined,
	);
	assert.equal(
		detectNestedDrillTarget({ id: "7", name: "message", args: JSON.stringify({ to: "main", text: "done" }), status: "ok" }),
		undefined,
	);
	assert.deepEqual(
		detectNestedDrillTarget({ id: "8", name: "tools.swarm", args: JSON.stringify({ action: "status", id: "sw-7" }), status: "ok" }),
		{ kind: "swarm", id: "sw-7" },
	);
	assert.deepEqual(
		detectNestedDrillTarget({
			id: "9",
			name: "swarm",
			args: JSON.stringify({ script: "return 1;" }),
			status: "ok",
			output: "Started swarm sw-42. It runs in the background.",
		}),
		{ kind: "swarm", id: "sw-42" },
	);
	assert.deepEqual(
		detectNestedDrillTarget({
			id: "10",
			name: "swarm",
			args: JSON.stringify({ script: "return 1;" }),
			status: "ok",
			output: "Started swarm audit-routes (s9).",
		}),
		{ kind: "swarm", id: "s9" },
	);
	assert.equal(
		detectNestedDrillTarget({ id: "11", name: "bash", args: JSON.stringify({ command: "ls" }), status: "ok" }),
		undefined,
	);
});

test("formatJsonValue clamps huge strings when requested and falls back when highlight throws", () => {
	const throwingKit: Kit = {
		...baseKit(),
		highlight: () => { throw new Error("highlighter failed"); },
	};
	const lines = formatJsonValue(
		{ small: "ok", huge: "z".repeat(5_000) },
		{ paint, kit: throwingKit, width: 60, maxStringChars: 40, fullOutputPath: "/tmp/clamped.json" },
	);
	const out = plain(lines).join("\n");
	assert.match(out, /"small": "ok"/);
	assert.match(out, /4960\s+more chars/);
	assert.match(out, /Full output:.*\/tmp\/clamped\.json/);
	assertSafeTerminalLines(lines, 60, "json clamped fallback");
});

test("markdown link flattening preserves code spans and handles images and identical urls safely", () => {
	const kit = baseKit();
	const md = [
		"## Links",
		"",
		"Keep `[code](https://a.test)` and [https://same.test](https://same.test) and ![chart](https://img.test/c.png).",
		"",
		"```md",
		"[fenced](https://fenced.test)",
		"```",
	].join("\n");
	const ex = extractCodemodeResult({ content: [{ type: "text", text: `Script completed\nWall time 0.1s\nOutput:\n${md}` }] });
	const fmt = formatCodemodeOutput(ex, { theme, paint, kit, width: 90, mode: "formatted" });
	const out = plain(fmt.lines).join("\n");
	assert.ok(out.includes("[code](https://a.test)"), `inline code link preserved:\n${out}`);
	assert.ok(out.includes("[fenced](https://fenced.test)"), `fenced code link preserved:\n${out}`);
	assert.ok(out.includes("chart (https://img.test/c.png)"), `image link flattened cleanly:\n${out}`);
	assert.equal((out.match(/https:\/\/same\.test/g) ?? []).length, 1, "identical label/href not duplicated");
	assertSafeTerminalLines(fmt.lines, 90, "markdown links edge");
});

test("all shapes and nested call details fit narrow terminal widths cleanly", () => {
	const kit = baseKit();
	const samples = [
		extractCodemodeResult({ content: [{ type: "text", text: "Script completed\nWall time 0.1s\nOutput:\n" }] }),
		extractCodemodeResult({ content: [{ type: "text", text: "Script completed\nWall time 0.1s\nOutput:\nhello wide world" }] }),
		extractCodemodeResult({ content: [{ type: "text", text: 'Script completed\nWall time 0.1s\nOutput:\n{"key":"value","list":[1,2]}' }] }),
		extractCodemodeResult({ content: [{ type: "text", text: "Script completed\nWall time 0.1s\nOutput:\n## Head\n\n- **item** one" }] }),
		extractCodemodeResult({ content: [{ type: "text", text: "Script completed\nWall time 0.1s\nOutput:\ndiff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new" }] }),
		extractCodemodeResult({ content: [{ type: "text", text: "Script failed\nWall time 0.1s\nOutput:\nScript error:\nError: bad\n    at codemode.js:2:1" }], isError: true }),
	];
	const call: NestedCall = {
		id: "narrow",
		name: "web_search",
		args: JSON.stringify({ query: "pi terminal ui", nested: { limit: 5 } }),
		status: "ok",
		durationMs: 1_500,
		output: JSON.stringify({ hits: 2 }),
	};
	for (const width of [4, 8, 20]) {
		for (const sample of samples) {
			assertSafeTerminalLines(formatCodemodeOutput(sample, { theme, paint, kit, width, mode: "formatted" }).lines, width, `narrow ${sample.shape} w=${width}`);
			assertSafeTerminalLines(formatCodemodeOutput(sample, { theme, paint, kit, width, mode: "raw" }).lines, width, `narrow raw w=${width}`);
		}
		assertSafeTerminalLines(formatNestedCallDetail(call, width, paint, kit), width, `narrow nested w=${width}`);
	}
});

test("security: hostile image savedPath hints are sanitized", () => {
	const extracted = extractCodemodeResult({
		content: [
			{ type: "text", text: "Script completed\nWall time 0.1s\nOutput:\n[Image saved to /tmp/\x1b]52;c;evil\x07shot.png (image/png, 10KB)]" },
			{ type: "image", data: "AAAA", mimeType: "image/png\x1b]52;c;bad\x07" },
		],
	});
	assert.equal(extracted.images.length, 1);
	assert.doesNotMatch(extracted.images[0]?.savedPath ?? "", UNTRUSTED_ESCAPES);
	assert.doesNotMatch(extracted.images[0]?.label ?? "", UNTRUSTED_ESCAPES);
	assert.doesNotMatch(extracted.images[0]?.mimeType ?? "", UNTRUSTED_ESCAPES);
	assert.equal(extracted.images[0]?.label, "shot.png");
});

test("security: invalid base64 image blocks are dropped and 5000-deep JSON falls back without RangeError", () => {
	const badImg = extractCodemodeResult({
		content: [
			{ type: "text", text: "Script completed\nWall time 0.1s\nOutput:\nok" },
			{ type: "image", data: "AAAA\x1b\\\x1b]52;c;evil\x07", mimeType: "image/png" },
		],
	});
	assert.equal(badImg.images.length, 0, "invalid base64 image payload must be rejected");

	const deepJson = "[".repeat(5000) + "1" + "]".repeat(5000);
	const extracted = extractCodemodeResult({ content: [{ type: "text", text: deepJson }] });
	const rendered = formatCodemodeOutput(extracted, { theme, paint, kit: baseKit(), width: 80, mode: "formatted" });
	assert.ok(rendered.lines.length > 0, "deeply nested JSON falls back cleanly instead of throwing RangeError");
	assertSafeTerminalLines(rendered.lines, 80, "deeply nested JSON fallback");
});
