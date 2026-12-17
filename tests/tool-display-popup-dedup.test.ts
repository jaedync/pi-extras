import assert from "node:assert/strict";
import { homedir } from "node:os";
import test from "node:test";
import { stripTerminalSequences, Text } from "@earendil-works/pi-tui";
import { PopupView, type PopupSource } from "../lib/band/popup.ts";
import { codemodeRenderers } from "../lib/tool-display/codemode.ts";
import { NestedCalls } from "../lib/tool-display/nested.ts";
import { editRenderers, readRenderers, writeRenderers } from "../lib/tool-display/files.ts";
import { foreignRenderers, type ForeignTool } from "../lib/tool-display/foreign.ts";
import { linkSpec } from "../lib/tool-display/link.ts";
import { searchRenderers } from "../lib/tool-display/search.ts";
import { bashRenderers } from "../lib/tool-display/shell.ts";
import { toolRenderers } from "../lib/tool-display/tool.ts";
import { webSearchSpec } from "../lib/tool-display/web.ts";
import { quiet } from "./support/quiet-theme.ts";
import { harness, row, text } from "./support/tool-rows.ts";

const strip = (lines: readonly string[]) => lines.map((line) => stripTerminalSequences(line).trim());

function lastPopup(popups: readonly PopupSource[]): PopupSource {
	const popup = popups.at(-1);
	assert.ok(popup, "expected popup to open");
	return popup;
}

function popupHead(source: PopupSource, width = 90): { band: string; head: string[] } {
	const view = new PopupView(quiet(), source);
	const band = stripTerminalSequences(view.band(width + 2)).trim();
	const head = strip(view.head(width, 12));
	return { band, head };
}

test("bash popup never repeats single-line untruncated commands, but keeps truncated or multi-line commands", () => {
	const h = harness();
	const single = row(bashRenderers(h.kit), { command: "git status -s" });
	single.update({ executionStarted: true, isPartial: false, result: text("M a.ts") });
	single.click();
	const p1 = popupHead(lastPopup(h.popups));
	assert.ok(p1.band.includes("git status -s"));
	assert.ok(!p1.head.some((l) => l.includes("git status -s")), `single-line command repeated in head: ${JSON.stringify(p1.head)}`);

	const multi = row(bashRenderers(h.kit), { command: "npm ci\nnpm test" });
	multi.update({ executionStarted: true, isPartial: false, result: text("ok") });
	multi.click();
	const p2 = popupHead(lastPopup(h.popups));
	assert.ok(p2.head.some((l) => l.includes("npm test")), "multi-line command stays in head");

	const longCmd = `echo ${"x".repeat(120)}`;
	const longRow = row(bashRenderers(h.kit), { command: longCmd });
	longRow.update({ executionStarted: true, isPartial: false, result: text("ok") });
	longRow.click();
	const p3 = popupHead(lastPopup(h.popups), 50);
	assert.ok(p3.head.join("").includes("x".repeat(100)), "truncated command stays in head");

	// bash whose command mentions cwd still keeps 'in /work' in details
	const mentionsCwd = row(bashRenderers(h.kit), { command: "ls /work" });
	mentionsCwd.update({ executionStarted: true, isPartial: false, result: text("a.ts") });
	mentionsCwd.click();
	const p4 = popupHead(lastPopup(h.popups));
	assert.ok(p4.head.some((l) => l.includes("in /work")), "bash cwd stays in details even when command mentions /work");
});

test("read, edit, and write popups never repeat untruncated file paths from band, but keep resolved relative paths and extra facts", () => {
	const h = harness();

	// read with absolute path shown whole in band -> zero head/details lines
	const rAbs = row(readRenderers(h.kit), { path: "/work/src/app.ts" });
	rAbs.update({ isPartial: false, result: text("const x = 1;\n") });
	rAbs.click();
	const prAbs = popupHead(lastPopup(h.popups));
	assert.ok(prAbs.band.includes("/work/src/app.ts"));
	assert.deepEqual(prAbs.head, [], "untruncated path in band is not repeated in details/head");

	// read with offset/limit range suffix in band still omits duplicate path
	const rRange = row(readRenderers(h.kit), { path: "/work/src/app.ts", offset: 1, limit: 20 });
	rRange.update({ isPartial: false, result: text("const x = 1;\n") });
	rRange.click();
	assert.deepEqual(popupHead(lastPopup(h.popups)).head, [], "path with :1-20 suffix in band is not repeated");

	// read with relative path -> resolved full path adds new info so it stays
	const rRel = row(readRenderers(h.kit), { path: "src/app.ts" });
	rRel.update({ isPartial: false, result: text("const x = 1;\n") });
	rRel.click();
	const prRel = popupHead(lastPopup(h.popups));
	assert.deepEqual(prRel.head, ["/work/src/app.ts"], "resolved full path stays when band only shows relative path");

	// read with very long path truncated in band -> full path stays in details
	const longPath = `/work/${"nested/".repeat(12)}file.ts`;
	const rLong = row(readRenderers(h.kit), { path: longPath });
	rLong.update({ isPartial: false, result: text("x\n") });
	rLong.click();
	const prLong = popupHead(lastPopup(h.popups), 40);
	assert.ok(prLong.head.some((l) => l.includes(longPath)), "truncated path stays in details");

	// edit with absolute path and 1 edit -> zero head lines
	const e1 = row(editRenderers(h.kit), { path: "/work/src/app.ts", edits: [{ oldText: "a", newText: "b" }] });
	e1.update({ isPartial: false, result: text("ok", { diff: "-a\n+b" }) });
	e1.click();
	assert.deepEqual(popupHead(lastPopup(h.popups)).head, []);

	// edit with absolute path and 3 edits -> path omitted, "3 edits" kept
	const e3 = row(editRenderers(h.kit), { path: "/work/src/app.ts", edits: [{ oldText: "a", newText: "b" }, { oldText: "c", newText: "d" }, { oldText: "e", newText: "f" }] });
	e3.update({ isPartial: false, result: text("ok", { diff: "-a\n+b" }) });
	e3.click();
	const pe3 = popupHead(lastPopup(h.popups));
	assert.deepEqual(pe3.head, ["3 edits"], "only non-duplicate edit count remains");

	// write with absolute path -> zero head lines
	const wAbs = row(writeRenderers(h.kit), { path: "/work/out.ts", content: "export const a = 1;" });
	wAbs.update({ isPartial: false, result: text("ok") });
	wAbs.click();
	assert.deepEqual(popupHead(lastPopup(h.popups)).head, []);
});

test("grep, find, and ls popups never repeat untruncated paths from band, but keep resolved relative paths", () => {
	const h = harness();

	const gAbs = row(searchRenderers(h.kit, "grep"), { pattern: "foo", path: "/work/lib" });
	gAbs.update({ isPartial: false, result: text("a.ts:1: foo") });
	gAbs.click();
	assert.deepEqual(popupHead(lastPopup(h.popups)).head, [], "grep omits 'in /work/lib' already in band");

	const gRel = row(searchRenderers(h.kit, "grep"), { pattern: "foo", path: "lib" });
	gRel.update({ isPartial: false, result: text("a.ts:1: foo") });
	gRel.click();
	assert.deepEqual(popupHead(lastPopup(h.popups)).head, ["in /work/lib"], "grep keeps resolved path when band has relative path");

	const fAbs = row(searchRenderers(h.kit, "find"), { pattern: "*.ts", path: "/work/lib" });
	fAbs.update({ isPartial: false, result: text("a.ts") });
	fAbs.click();
	assert.deepEqual(popupHead(lastPopup(h.popups)).head, [], "find omits 'in /work/lib' already in band");

	const lAbs = row(searchRenderers(h.kit, "ls"), { path: "/work/lib" });
	lAbs.update({ isPartial: false, result: text("a.ts\nb.ts") });
	lAbs.click();
	assert.deepEqual(popupHead(lastPopup(h.popups)).head, [], "ls omits 'in /work/lib' when '/work/lib' is already in band");

	const lRel = row(searchRenderers(h.kit, "ls"), {});
	lRel.update({ isPartial: false, result: text("a.ts") });
	lRel.click();
	assert.deepEqual(popupHead(lastPopup(h.popups)).head, ["in /work"], "ls keeps resolved cwd when band shows '.'");

	// grep with home-prefixed path shows ~/... in band and omits duplicate in details
	const home = homedir();
	if (home) {
		const gHome = row(searchRenderers(h.kit, "grep"), { pattern: "foo", path: `${home}/proj` });
		gHome.update({ isPartial: false, result: text("a.ts:1: foo") });
		gHome.click();
		const ph = popupHead(lastPopup(h.popups));
		assert.ok(ph.band.includes("~/proj"));
		assert.deepEqual(ph.head, [], "grep omits duplicate home-shortened path");
	}
});

test("web_search popup never repeats untruncated query, but keeps truncated long query", () => {
	const h = harness();
	const shortQ = row(toolRenderers(h.kit, webSearchSpec("web_search")), { query: "rust async", limit: 5 });
	shortQ.update({ isPartial: false, result: text("ok", { resultCount: 2, results: [] }) });
	shortQ.click();
	const p1 = popupHead(lastPopup(h.popups));
	assert.ok(p1.band.includes("rust async"));
	assert.ok(!p1.head.some((l) => l.includes("rust async")), `query repeated in head: ${JSON.stringify(p1.head)}`);

	const longQuery = "how does kitty graphics protocol handle unicode placeholder cells in tmux and ghostty terminals";
	const longQ = row(toolRenderers(h.kit, webSearchSpec("web_search")), { query: longQuery });
	longQ.update({ isPartial: false, result: text("ok", { resultCount: 1, results: [] }) });
	longQ.click();
	const p2 = popupHead(lastPopup(h.popups), 45);
	assert.ok(p2.head.join(" ").includes("ghostty terminals"), "truncated query stays in head");
});

test("fetch_content (foreign) popup never repeats untruncated url or tool label from band, while keeping extra args", () => {
	const h = harness();
	const fetchTool: ForeignTool = {
		name: "fetch_content",
		label: "Fetch Content",
		renderCall: (args) => new Text(`fetch ${(args as { url?: string }).url ?? ""}`, 0, 0),
	};

	// Single url arg shown whole in band -> zero head lines
	const single = row(foreignRenderers(h.kit, fetchTool), { url: "https://example.test/page" });
	single.update({ isPartial: false, result: text("Hello page") });
	single.click();
	const p1 = popupHead(lastPopup(h.popups));
	assert.ok(p1.band.includes("https://example.test/page"));
	assert.deepEqual(p1.head, [], `expected zero duplication for fetch_content, got: ${JSON.stringify(p1.head)}`);

	// url + extra args -> url omitted, extra args kept
	const multi = row(foreignRenderers(h.kit, fetchTool), { url: "https://example.test/page", mode: "raw", prompt: "line 1\nline 2" });
	multi.update({ isPartial: false, result: text("Hello page") });
	multi.click();
	const p2 = popupHead(lastPopup(h.popups));
	assert.ok(!p2.head.some((l) => l.includes("https://example.test/page")), "duplicate url omitted");
	assert.ok(p2.head.some((l) => l.includes("mode") && l.includes("raw")), "extra single-line arg kept");
	assert.ok(p2.head.some((l) => l.includes("line 2")), "multi-line arg kept");

	// Very long url truncated in band -> url kept in full
	const longUrl = `https://example.test/${"segment/".repeat(12)}end`;
	const longRow = row(foreignRenderers(h.kit, fetchTool), { url: longUrl });
	longRow.update({ isPartial: false, result: text("Hello") });
	longRow.click();
	const p3 = popupHead(lastPopup(h.popups), 45);
	assert.ok(p3.head.join("").includes("segment/end"), "truncated url kept in full");
});

test("pull_link popup never repeats untruncated URL or platform already shown in band", () => {
	const h = harness();
	const url = "https://news.ycombinator.com/item?id=8863";
	const pull = row(toolRenderers(h.kit, linkSpec), { url, comments: 5 });
	pull.update({
		isPartial: false,
		result: text("body", { platform: "hackernews", url, chars: 1380, durationMs: 700, title: "YC" }),
	});
	pull.click();
	const p1 = popupHead(lastPopup(h.popups), 100);
	assert.ok(p1.band.includes("news.ycombinator.com/item?id=8863"));
	assert.ok(p1.band.includes("Hacker News"));
	assert.ok(!p1.head.some((l) => l.includes("news.ycombinator.com")), `URL repeated in head: ${JSON.stringify(p1.head)}`);
	assert.ok(!p1.head.some((l) => l.includes("Hacker News")), `platform repeated in details: ${JSON.stringify(p1.head)}`);
	assert.ok(p1.head.some((l) => l.includes("1,380 chars")), "non-duplicate char count kept");

	// Long URL truncated in band -> full URL kept in head
	const longUrl = `https://example.test/${"article-part/".repeat(8)}story`;
	const pullLong = row(toolRenderers(h.kit, linkSpec), { url: longUrl });
	pullLong.update({ isPartial: false, result: text("body", { platform: "web", url: longUrl, chars: 200 }) });
	pullLong.click();
	const p2 = popupHead(lastPopup(h.popups), 45);
	assert.ok(p2.head.join("").includes("article-part/story"), "truncated link URL kept in head");
});

test("codemode popup has zero redundant header lines, zero duplicated call list in Output, and zero duplicated args in Calls", () => {
	const h = harness();
	const calls = new NestedCalls(h.now);
	const kit = { ...h.kit, nestedCalls: (id: string) => calls.get(id) };
	let builtinCalls = 0;
	const builtin = () => {
		builtinCalls++;
		return { render: () => ["DUPLICATE BUILTIN CALL LIST"], invalidate() {} };
	};
	const script = row(codemodeRenderers(kit, { name: "codemode", renderResult: builtin }), { code: 'return await tools.bash({ command: "echo unique-cmd-token" });' }, "cm-dedup");
	calls.observe({ type: "tool_execution_start", parentToolCallId: "cm-dedup", toolCallId: "cm-dedup/1", toolName: "bash", args: { command: "echo unique-cmd-token" } });
	calls.observe({ type: "tool_execution_end", parentToolCallId: "cm-dedup", toolCallId: "cm-dedup/1", toolName: "bash", result: text("hello world"), isError: false });
	script.update({
		executionStarted: true,
		isPartial: false,
		result: text("Script completed\nWall time 0.2 seconds\nOutput:\nhello world", { calls: [{ id: "cm-dedup/1", name: "bash", status: "ok" }] }),
	});
	script.click();
	const source = lastPopup(h.popups);
	const view = new PopupView(quiet(), source);
	assert.deepEqual(strip(view.head(90, 12)), [], "complete codemode popup omits redundant JavaScript/header lines");
	const outputText = strip(view.body(90)).join("\n");
	assert.ok(outputText.includes("hello world"));
	assert.ok(!outputText.includes("DUPLICATE BUILTIN CALL LIST"), "Output tab must not render built-in duplicate call list");
	assert.equal(builtinCalls, 0, "Output tab must not invoke built-in codemode renderResult");
	assert.ok(view.pickTab(2));
	const callsBody = strip(view.body(90));
	const detailIdx = callsBody.findIndex((line) => line.startsWith("─"));
	assert.ok(detailIdx > 0, `expected separator before detail:\n${callsBody.join("\n")}`);
	const detailSection = callsBody.slice(detailIdx + 1).join("\n");
	assert.equal((detailSection.match(/unique-cmd-token/g) ?? []).length, 1, `args duplicated in detail:\n${detailSection}`);
	assert.ok(!detailSection.includes('{"command":'), `raw JSON must not duplicate formatted args:\n${detailSection}`);

	calls.restore("cm-dedup", { complete: false, calls: [{ id: "cm-dedup/1", name: "bash", status: "ok" }] });
	script.update({ executionStarted: true, isPartial: false, result: text("Script completed\nWall time 0.2 seconds\nOutput:\nhello world") });
	const headIncomplete = strip(view.head(90, 12));
	assert.deepEqual(headIncomplete, ["nested call record incomplete"]);
});
