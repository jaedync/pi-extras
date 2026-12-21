import assert from "node:assert/strict";
import test from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { axisEnd, barText, barWidth, featuredItems, listLines, type ItemState, type ListItem } from "../lib/tool-display/calls-view.ts";
import { codemodeRenderers } from "../lib/tool-display/codemode.ts";
import { argGist, failureOf, itemOf, scriptResult, shortName, targetOf } from "../lib/tool-display/codemode-view.ts";
import { NestedCalls, OMITTED_OUTPUT, type NestedCall } from "../lib/tool-display/nested.ts";
import { harness, row, text, theme } from "./support/tool-rows.ts";

const start = (id: string, name = "bash") => ({ type: "tool_execution_start", toolCallId: id, parentToolCallId: "script", toolName: name, args: { command: `sleep 1; echo ${id}` } });
const end = (id: string, error = false) => ({ type: "tool_execution_end", toolCallId: id, parentToolCallId: "script", toolName: "bash", result: text(error ? "exit 3" : "done"), isError: error });

const setup = (code = "await Promise.all(work);") => {
	const h = harness();
	const calls = new NestedCalls(h.now);
	const kit = { ...h.kit, nestedCalls: (id: string) => calls.get(id) };
	const script = row(codemodeRenderers(kit, { name: "codemode" }), { code }, "script");
	return { ...h, calls, script };
};

const plain = (lines: readonly string[]) => lines.map((line) => stripTerminalSequences(line).trimEnd());
const list = (items: readonly ListItem[], width: number, extra: Partial<Parameters<typeof listLines>[2]> = {}) =>
	plain(listLines(theme, items, { width, indent: 4, nowMs: 5_000, motion: "full", noun: ["call", "calls"], ...extra }));

/** Mulberry32: a small seeded generator, so a failing order can be run again. */
function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
}

test("a 12-call parallel script with one failure shows the earlier summary above the pinned failure, latest 6 calls, and the result's last lines", () => {
	const h = setup();
	for (let i = 1; i <= 12; i++) h.calls.observe(start(`script/${i}`));
	h.advance(2_500);
	for (let i = 1; i <= 12; i++) h.calls.observe(end(`script/${i}`, i === 9));
	const returned = Array.from({ length: 12 }, (_, i) => `${i}: ${i === 8 ? "rejected" : "fulfilled"}`).join("\n");
	h.script.update({ executionStarted: true, isPartial: false, isError: false, result: text(`Script completed\nWall time 2.5 seconds\nOutput:\n${returned}`) });
	for (const width of [44, 80, 120, 190]) {
		const lines = h.script.lines(width);
		const where = `${width}:\n${lines.join("\n")}`;
		assert.ok(lines.length <= 14, where);
		// Counts tool calls (12 calls: 11 succeeded, 1 failed), never shell &&/; sub-commands.
		assert.match(lines[0]!, width < 60 ? /^● Ran 11 commands/ : /^● Ran 11 commands, 1 command failed/, where);
		assert.match(lines[1]!, /⋯ 5 earlier · 5 ok/, `${where}: earlier summary sits above shown calls with state counts`);
		const failed = lines.findIndex((line) => /● bash.*failed/.test(line));
		assert.ok(failed >= 2, `${where}: pinned failure sits in chronological order`);
		assert.match(lines[failed]!, width < 60 ? /bash +sleep 1; echo/ : /bash +sleep 1; echo script\/9/, `${where}: the command, not its JSON`);
		assert.match(lines[failed]!, /failed/, `${where}: says it failed in words`);
		assert.match(lines[failed + 1]!, /╰ exit 3/, `${where}: why, without ctrl+o`);
		if (width >= 80) {
			assert.match(lines[failed + 2]!, /script\/10/, `${where}: calls stay in chronological order`);
			assert.match(lines[failed + 3]!, /script\/11/, `${where}: calls stay in chronological order`);
			assert.match(lines[failed + 4]!, /script\/12/, `${where}: calls stay in chronological order`);
		}
		assert.match(lines.at(-4)!, /… 9 earlier lines/, `${where}: how much more the result holds`);
		assert.match(lines.at(-1)!, /11: fulfilled/, `${where}: and its last lines`);
		assert.ok(h.script.raw(width).every((line) => visibleWidth(line) <= width), `${width}: fits`);
	}
	assert.ok(h.script.click());
	const popup = h.popups[0]!;
	assert.match(popup.outputLabel(popup.firstStep()), /ƒ9 bash/, "a tap opens the popup on the failed call");
	assert.match(stripTerminalSequences(popup.output(theme, 80, popup.firstStep()).join("\n")), /exit 3/);
	h.script.update({ executionStarted: true, isPartial: false, expanded: true, result: text("11 fulfilled, 1 rejected") });
	assert.equal(h.script.lines(120).filter((line) => /● bash/.test(line)).length, 12, "ctrl+o lists every call");
	assert.match(h.script.lines(120).join("\n"), /1  await Promise\.all\(work\);/, "and the script, numbered");
});

test("while a script runs, up to 6 active calls show under the earlier summary", () => {
	const h = setup();
	for (let i = 1; i <= 8; i++) h.calls.observe(start(`script/${i}`));
	h.calls.observe(end("script/1"));
	h.advance(600);
	h.script.update({ executionStarted: true });
	const lines = h.script.lines(80);
	const running = lines.filter((line) => /[⠁-⣿] bash/.test(line));
	assert.equal(running.length, 6, lines.join("\n"));
	assert.match(lines[1]!, /⋯ 2 earlier · 1 ok, 1 running/, lines.join("\n"));
	assert.match(lines[2]!, /script\/3/);
	assert.match(lines[7]!, /script\/8/);
});

test("a script of six calls or fewer keeps a line per call and no summary", () => {
	const h = setup();
	for (let i = 1; i <= 6; i++) { h.calls.observe(start(`script/${i}`)); h.calls.observe(end(`script/${i}`)); }
	h.script.update({ executionStarted: true, isPartial: false, result: text("ok") });
	assert.equal(h.script.lines(80).filter((line) => /● bash/.test(line)).length, 6);
	assert.doesNotMatch(h.script.lines(80).join("\n"), /⋯/);
	for (const id of ["script/7", "script/8"]) { h.calls.observe(start(id)); h.calls.observe(end(id)); }
	h.script.update({ executionStarted: true, isPartial: false, result: text("ok") });
	const lines = h.script.lines(80);
	assert.match(lines[1]!, /⋯ 2 earlier · 2 ok/, "eight bash calls fold 2 earlier above");
	assert.match(lines[2]!, /script\/3/);
	assert.match(lines[7]!, /script\/8/);
});

test("every call that did not end well keeps a line with its word: failed, stopped, unfinished", () => {
	const items: ListItem[] = (["ok", "error", "cancelled", "unfinished", "ok"] as ItemState[]).map((state, index) => itemOf({ id: String(index), name: "bash", status: state as NestedCall["status"], args: JSON.stringify({ command: `step ${index}` }), durationMs: 100 } as NestedCall, undefined));
	const lines = list(items, 80, { compactAt: 3 });
	assert.match(lines[0]!, /⋯ 1 earlier · 1 ok/, lines.join("\n"));
	assert.match(lines.join("\n"), /step 1 +failed/);
	assert.match(lines.join("\n"), /step 2 +stopped/);
	assert.match(lines.join("\n"), /step 3 +unfinished/);
	assert.match(lines.at(-1)!, /step 4/);
	assert.deepEqual(featuredItems(items, 3), [false, true, true, true, true]);
	assert.deepEqual(featuredItems(items, 3, 0, "slowest"), [false, true, true, true, false]);
	assert.deepEqual(featuredItems(items, 5), [true, true, true, true, true], "at or under compactAt, every item");
});

test("property: list lines fit, keep one column for names and times, and the live row never shrinks", () => {
	const states: NestedCall["status"][] = ["ok", "error", "cancelled"];
	for (let seed = 1; seed <= 50; seed++) {
		const next = random(seed);
		const width = 30 + Math.floor(next() * 170);
		const total = 1 + Math.floor(next() * 40);
		const h = setup();
		let started = 0;
		let tallest = 0;
		const open: string[] = [];
		for (let step = 0; step < total * 2; step++) {
			if (started < total && (open.length === 0 || next() < 0.5)) {
				const id = `script/${++started}`;
				h.calls.observe(start(id, next() < 0.5 ? "bash" : "read"));
				open.push(id);
			} else if (open.length > 0) {
				const id = open.splice(Math.floor(next() * open.length), 1)[0]!;
				const status = states[Math.floor(next() * states.length)]!;
				h.calls.observe({ ...end(id, status === "error"), ...(status === "cancelled" ? { result: text("Operation aborted"), isError: true } : {}) });
			}
			h.advance(Math.floor(next() * 900));
			h.script.update({ executionStarted: true });
			const where = `seed ${seed} width ${width} step ${step}`;
			const raw = h.script.raw(width);
			assert.ok(raw.every((line) => visibleWidth(line) <= width), `${where}: fits`);
			const lines = h.script.lines(width);
			assert.ok(raw.length >= tallest, `${where}: the live row shrank from ${tallest} to ${raw.length}\n${lines.join("\n")}`);
			tallest = raw.length;
			const calls = lines.filter((line) => /^ {4}[●⠁-⣿] (bash|read) /.test(line));
			assert.ok(new Set(calls.map((line) => line.search(/ (bash|read) /))).size <= 1, `${where}: names in one column`);
			const timed = calls.filter((line) => /\d(ms|s)$/.test(line));
			assert.ok(new Set(timed.map((line) => line.length)).size <= 1, `${where}: times end in one column\n${timed.join("\n")}`);
		}
		h.script.update({ executionStarted: true, isPartial: false, result: text("Script completed\nWall time 1 seconds\nOutput:\ndone") });
		assert.ok(h.script.raw(width).length >= tallest, `seed ${seed}: done is not shorter than live`);
	}
});

test("bars: half-cell steps on one axis, a running axis that ends at a round time, and widths by screen", () => {
	assert.deepEqual(barText(0, 1_000, 1_000, 10), { track: "─", bar: "━━━━━━━━━━", from: 0, to: 10 });
	assert.equal(barText(500, 1_000, 1_000, 10).bar, "━━━━━");
	assert.equal(barText(500, 1_000, 1_000, 10).from, 5);
	assert.equal(barText(50, 100, 1_000, 10).bar, "╺", "a short call keeps a half cell");
	assert.equal(barText(0, 50, 1_000, 10).bar, "╸");
	assert.equal(barText(0, 1, 1_000_000, 10).bar.length, 1, "never empty");
	assert.deepEqual([400, 1_000, 1_001, 4_000, 61_000, 7_200_001].map(axisEnd), [1_000, 1_000, 2_000, 5_000, 120_000, 10_800_000]);
	assert.deepEqual([60, 70, 89, 90, 109, 110, 200].map(barWidth), [0, 10, 10, 16, 16, 20, 20]);
});

test("a list without start times shows times but never guesses a bar", () => {
	const lines = list([{ key: "1", state: "ok", name: "read", target: "a.ts", durationMs: 35 }, { key: "2", state: "ok", name: "bash", target: "ls", durationMs: 1_200 }], 120);
	assert.match(lines[0]!, /read +a\.ts +35ms$/);
	assert.match(lines[1]!, /bash +ls +1\.2s$/);
	assert.doesNotMatch(lines.join("\n"), /[━╸╺─]/);
});

test("narrow lists give the bar's room to the target; a path keeps its file name", () => {
	const items: ListItem[] = [
		{ key: "1", state: "ok", name: "read", target: "/home/user/dev/project/lib/tool-display/codemode-view.ts", cutStart: true, startMs: 0, endMs: 40 },
		{ key: "2", state: "ok", name: "read", target: "/home/user/dev/project/lib/tool-display/codemode.ts", cutStart: true, startMs: 10, endMs: 60 },
	];
	const narrow = list(items, 50);
	assert.doesNotMatch(narrow[0]!, /━/);
	assert.match(narrow[0]!, /….*codemode-view\.ts +40ms$/);
	const wide = list(items, 120);
	assert.match(wide[0]!, /━/);
});

test("failures: a shell call's exit code or timeout before the bar, and the line that names the error under it", () => {
	const call = (error: string, status: NestedCall["status"] = "error") => ({ id: "1", name: "bash", status, error }) as NestedCall;
	assert.deepEqual(failureOf(call("src/a.ts(3,1): error TS2304: Cannot find name 'x'.\nFound 1 error.\n\nCommand exited with code 2")), { tag: { text: "failed · exit 2", color: "error" }, note: { text: "Found 1 error.", color: "error" } });
	assert.deepEqual(failureOf(call("building…\nstill building\nCommand timed out after 30 seconds")).tag, { text: "failed · timed out", color: "warning" });
	assert.deepEqual(failureOf(call("ENOENT: no such file\nat read")).note, { text: "ENOENT: no such file", color: "error" });
	assert.deepEqual(failureOf(call("main 4f2a\n0\n\nCommand exited with code 1")).note, { text: "main 4f2a", color: "error" }, "a bare number is no reason");
	assert.deepEqual(failureOf(call("0\n---\n\nCommand exited with code 1")), { tag: { text: "failed · exit 1", color: "error" } });
	assert.deepEqual(failureOf(call(OMITTED_OUTPUT)), {}, "the live cache's note says nothing about the failure");
	assert.deepEqual(failureOf(call("x", "ok")), {});
});

test("targets: what each tool worked on, in words", () => {
	assert.deepEqual(targetOf("read", JSON.stringify({ path: "lib/a.ts" })), { text: "lib/a.ts", cutStart: true });
	assert.deepEqual(targetOf("bash", JSON.stringify({ command: "ls   -la" })), { text: "ls -la", cutStart: false });
	assert.equal(targetOf("grep", JSON.stringify({ pattern: "TODO", path: "lib" })).text, "TODO in lib");
	assert.equal(targetOf("subagent", JSON.stringify({ action: "start", name: "scout", wait: true })).text, "scout · awaited");
	assert.equal(targetOf("subagent", JSON.stringify({ action: "status", id: "a1" })).text, "status a1");
	assert.equal(targetOf("message", JSON.stringify({ to: "main", text: "hi  there" })).text, "main · hi there", "who, then what: the words stay on the line, cut at its end");
	assert.equal(targetOf("subagent", JSON.stringify({ name: "review-diff", task: "Review the diff", wait: true })).text, "review-diff · awaited · Review the diff");
	assert.equal(targetOf("message", JSON.stringify({ to: "main" })).text, "main");
	assert.equal(targetOf("fetch_content", JSON.stringify({ urls: ["https://a", "https://b"] })).text, "https://a +1");
	assert.equal(targetOf("mcp__playwright__browser_navigate", JSON.stringify({ url: "https://x" })).text, "https://x");
	assert.equal(targetOf("odd_tool", JSON.stringify({ n: 1 })).text, '{"n":1}', "no argument in words: the JSON as given");
	assert.equal(targetOf("odd_tool", "{cut").text, "{cut");
	assert.equal(shortName("mcp__playwright__browser_navigate"), "browser_navigate");
});

test("script results: codemode's envelope goes, an error keeps its message, its script position and the calls made before it", () => {
	assert.deepEqual(scriptResult("Script completed\nWall time 0.3 seconds\nOutput:\nhello\nworld"), { output: "hello\nworld", wallMs: 300 });
	const failed = scriptResult("Script failed\nWall time 0.1 seconds\nOutput:\nScript error:\nTypeError: Cannot read properties of undefined (reading 'x')\n    at <anonymous> (codemode.js:3:14)\n    at run (codemode.js:9:1)\n\nTool calls made before the failure (they are not undone): read");
	assert.equal(failed?.error?.message, "TypeError: Cannot read properties of undefined (reading 'x')");
	assert.equal(failed?.error?.line, 3);
	assert.equal(failed?.error?.column, 14);
	assert.match(failed?.after ?? "", /^Tool calls made before the failure/);
	assert.equal(scriptResult("plain text"), undefined, "another tool's shape is not parsed");
});

test("a script error shows its message, the script line it points at, numbered, and a caret under the column", () => {
	const h = setup("const a = await tools.read({ path: 'x' });\nconst b = undefined;\nreturn b.length;");
	h.calls.observe(start("script/1", "read")); h.calls.observe(end("script/1"));
	h.script.update({ executionStarted: true, isPartial: false, isError: true, result: text("Script failed\nWall time 0.1 seconds\nOutput:\nScript error:\nTypeError: Cannot read properties of undefined (reading 'length')\n    at <anonymous> (codemode.js:3:10)") });
	const lines = h.script.lines(80);
	const at = lines.findIndex((line) => line.includes("TypeError"));
	assert.ok(at > 0, lines.join("\n"));
	assert.match(lines[at + 1]!, /^ {4}at codemode\.js:3:10$/);
	assert.match(lines[at + 2]!, /^ {4}3  return b\.length;$/);
	assert.equal(lines[at + 3]!.indexOf("^"), "    3  ".length + 9, "the caret is under column 10");
});

test("argument gists: the command or path of a call, and odd shapes as given", () => {
	assert.equal(argGist(JSON.stringify({ command: "ls -la" })), "ls -la");
	assert.equal(argGist(JSON.stringify({ path: "/etc/hostname" })), "/etc/hostname");
	assert.equal(argGist(' {"command":"pwd"}'), "pwd");
	for (const odd of ["[1,2]", '{"command":"cut', "null", "plain text"]) assert.equal(argGist(odd), odd);
});

test("a tap on a script still running with nested calls opens the live Waterfall/Calls tab", () => {
	const h = setup();
	for (let i = 1; i <= 6; i++) h.calls.observe(start(`script/${i}`));
	h.calls.observe(end("script/2", true));
	h.script.update({ executionStarted: true, isPartial: true });
	assert.ok(h.script.click());
	const popup = h.popups[0];
	assert.ok(popup);
	assert.equal(popup.firstStep(), 2);
	assert.match(popup.outputLabel(popup.firstStep()), /calls/);
});

test("live, the list is the only record of the calls: Pi's own renderer does not list them again below it", () => {
	const h = harness();
	const calls = new NestedCalls(h.now);
	const kit = { ...h.kit, nestedCalls: (id: string) => calls.get(id) };
	// Pi's codemode renderer lists the calls from the result's details, as the script runs and once it ends.
	const builtin = (...args: unknown[]) => {
		const result = args[0] as { details?: { calls?: Array<{ name: string; status: string }> } };
		return { render: () => (result.details?.calls ?? []).map((call) => `${call.status === "running" ? "…" : "✓"} ${call.name} {"command":"x"}`), invalidate() {} };
	};
	const script = row(codemodeRenderers(kit, { name: "codemode", renderResult: builtin }), { code: "await Promise.all(work);" }, "script");
	calls.observe(start("script/1"));
	calls.observe(start("script/2"));
	calls.observe(end("script/2"));
	const details = { calls: [{ id: "script/1", name: "bash", status: "running" }, { id: "script/2", name: "bash", status: "ok" }] };
	h.advance(1_500);
	script.update({ executionStarted: true, isPartial: true, result: { content: [], details } });
	assert.ok(!plain(script.lines(120)).some((line) => /^\s*[…✓] bash \{/.test(line)), plain(script.lines(120)).join("\n"));
});

test("live, Pi's renderer is asked again only when the result changes or its refresh is due, not on every frame", () => {
	const h = harness();
	const calls = new NestedCalls(h.now);
	const kit = { ...h.kit, nestedCalls: (id: string) => calls.get(id) };
	let asked = 0;
	const builtin = () => {
		asked++;
		return { render: () => [], invalidate() {} };
	};
	const script = row(codemodeRenderers(kit, { name: "codemode", renderResult: builtin }), { code: "await Promise.all(work);" }, "script");
	calls.observe(start("script/1"));
	script.update({ executionStarted: true, isPartial: true, result: { content: [], details: { calls: [{ id: "script/1", name: "bash", status: "running" }] } } });
	script.lines(120);
	const first = asked;
	for (let frame = 0; frame < 6; frame++) {
		h.advance(40);
		h.tick();
		script.lines(120);
	}
	assert.ok(first > 0, "the renderer is asked");
	assert.ok(asked - first <= 1, `asked ${asked} times in 6 frames over 240ms`);
});

test("a codemode header states failures explicitly and stays consistent across widths", () => {
	const h = setup();
	const call = (id: string, toolName: string, args: object) => h.calls.observe({ type: "tool_execution_start", toolCallId: id, parentToolCallId: "script", toolName, args });
	const done = (id: string, toolName: string, isError = false) => h.calls.observe({ type: "tool_execution_end", toolCallId: id, parentToolCallId: "script", toolName, result: text(isError ? "Could not find edits[0]" : "ok"), isError });
	call("script/1", "read", { path: "lib/status-plus-footer.ts" });
	done("script/1", "read");
	call("script/2", "edit", { path: "lib/status-plus-footer.ts" });
	done("script/2", "edit", true);
	call("script/3", "bash", { command: "npm run typecheck" });
	done("script/3", "bash");
	h.advance(6_400);
	h.script.update({ executionStarted: true, isPartial: false, isError: false, result: text("Script completed\nWall time 6.4 seconds\nOutput:\n{}") });
	assert.match(plain(h.script.lines(120))[0]!, /Read 1 file, 1 edit failed, ran 1 command/, "wide: states failed edit explicitly");
	assert.match(plain(h.script.lines(80))[0]!, /Read 1 file, 1 edit failed, ran 1 command /, `narrow: same truthful wording:\n${plain(h.script.lines(80))[0]}`);
});
