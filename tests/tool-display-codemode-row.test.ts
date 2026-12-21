/**
 * How a codemode row reads: a script that made one call reads as that call's
 * own row, one that made several as an aligned list, and a script with no
 * call yet (or none at all) says what it is doing.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { listLines, type ListItem } from "../lib/tool-display/calls-view.ts";
import { codemodeRenderers } from "../lib/tool-display/codemode.ts";
import { itemOf, scriptResult } from "../lib/tool-display/codemode-view.ts";
import { cutStrings, previewRows, readableOutput } from "../lib/tool-display/codemode-text.ts";
import { NestedCalls, type NestedCall } from "../lib/tool-display/nested.ts";
import { harness, row, text, theme } from "./support/tool-rows.ts";

const done = (output: string, seconds = "0.3") => text(`Script completed\nWall time ${seconds} seconds\nOutput:\n${output}`);
const failed = (output: string) => text(`Script failed\nWall time 0.1 seconds\nOutput:\n${output}`);
const numbered = (count: number, word = "line") => Array.from({ length: count }, (_, index) => `${word} ${index + 1}`).join("\n");

function setup(code = "return 1;") {
	const h = harness();
	const calls = new NestedCalls(h.now);
	const kit = { ...h.kit, nestedCalls: (id: string) => calls.get(id) };
	const script = row(codemodeRenderers(kit, { name: "codemode" }), { code }, "script");
	const begin = (index: number, name: string, args: object) => calls.observe({ type: "tool_execution_start", toolCallId: `script/${index}`, parentToolCallId: "script", toolName: name, args });
	const partial = (index: number, name: string, output: string) => calls.observe({ type: "tool_execution_update", toolCallId: `script/${index}`, parentToolCallId: "script", toolName: name, partialResult: text(output) });
	const finish = (index: number, name: string, output = "ok", isError = false) => calls.observe({ type: "tool_execution_end", toolCallId: `script/${index}`, parentToolCallId: "script", toolName: name, result: text(output), isError });
	return { ...h, calls, script, begin, partial, finish };
}

/** A script saved in an earlier session: no clock of its own, no call start times. */
function resumed(calls: readonly object[], result: ReturnType<typeof text>, over: { isError?: boolean; expanded?: boolean } = {}, code?: string) {
	const h = setup(code);
	h.script.update({ isPartial: false, executionStarted: true, ...over, result: { ...result, nestedCalls: { complete: true, calls } } });
	return h;
}

test("one bash call reads as a bash row: the command as the title, its last lines under it, no list and no bar", () => {
	const h = resumed([{ id: "1", name: "bash", status: "ok", durationMs: 56, arguments: { command: "git status --short" } }], done(numbered(9), "0.1"));
	for (const width of [60, 80, 130]) {
		const lines = h.script.lines(width);
		assert.match(lines[0]!, /^● \$ git status --short +\{\}.* 56ms$/, `${width}: ${lines[0]}`);
		assert.doesNotMatch(lines.join("\n"), /Ran 1 command|[━╸╺─]|● bash/);
		assert.match(lines[1]!, /^ {4}… 5 earlier lines/, "as a bash row says it");
		assert.deepEqual(lines.slice(2), ["    line 6", "    line 7", "    line 8", "    line 9"]);
		assert.ok(h.script.raw(width).every((line) => visibleWidth(line) <= width));
	}
});

test("one read, edit, search or other call takes its own words, and content the title names stays out", () => {
	const title = (name: string, args: object, output: string) => resumed([{ id: "1", name, status: "ok", durationMs: 9, arguments: args }], done(output)).script.lines(100);
	assert.match(title("read", { path: "lib/a.ts", offset: 5, limit: 6 }, numbered(40))[0]!, /^● read lib\/a\.ts:5-10 +\{\}/);
	assert.equal(title("read", { path: "lib/a.ts" }, numbered(40)).length, 1, "a read shows no content");
	assert.match(title("edit", { path: "lib/a.ts", edits: [] }, "Successfully replaced 1 block(s) in lib/a.ts.")[0]!, /^● edit lib\/a\.ts +\{\}/);
	assert.equal(title("edit", { path: "lib/a.ts", edits: [] }, "Successfully replaced 1 block(s) in lib/a.ts.").length, 1, "the title already says it");
	assert.match(title("grep", { pattern: "TODO", path: "lib" }, "lib/a.ts:1: TODO")[0]!, /^● grep \/TODO\/ in lib +\{\}/);
	const job = title("shell_job_start", { title: "Install torch", command: "uv pip install torch" }, "Started install-torch (pid 5)\nlog: /tmp/x.log");
	assert.match(job[0]!, /^● shell_job_start Install torch +\{\}/);
	assert.deepEqual(job.slice(1), ["    Started install-torch (pid 5)", "    log: /tmp/x.log"]);
});

test("a long folder a command first goes to leaves room for the command in the title too", () => {
	const h = resumed([{ id: "1", name: "bash", status: "ok", durationMs: 9, arguments: { command: "cd /home/me/dev/a-long-project-name.worktrees/perf-lookup && ninja -C build\necho done" } }], done("ok"));
	assert.match(h.script.lines(80)[0]!, /^● \$ cd …\/perf-lookup && ninja -C build {2}\+1 line +\{\}/);
	assert.match(stripTerminalSequences((h.script.click(), h.popups[0]!.output(theme, 200, 2).join("\n"))), /a-long-project-name\.worktrees\/perf-lookup/, "the popup has all of it");
});

test("under a list, lines that only confirm an edit or a write are left out", () => {
	const edits = ["a.ts", "b.ts"].map((path, index) => ({ id: `${index}`, name: "edit", status: "ok", durationMs: 9, arguments: { path, edits: [] } }));
	const confirm = "Successfully replaced 1 block(s) in a.ts.\nSuccessfully wrote to b.ts";
	assert.equal(resumed(edits, done(confirm)).script.lines(80).length, 3);
	assert.deepEqual(resumed(edits, done(`${confirm}\n12 left`)).script.lines(80).slice(3), ["    12 left"]);
	assert.match(resumed(edits, done(confirm), { expanded: true }).script.lines(80).join("\n"), /Successfully wrote to b\.ts/);
});

test("a failed only call makes the row that call's failure, also when the script caught it", () => {
	const saved = (error: string, output: string) => resumed([{ id: "1", name: "bash", status: "error", error, durationMs: 200, arguments: { command: "npm test" } }], done(output)).script.lines(100);
	const caught = saved("2 tests failed\n\nCommand exited with code 3", "ERR 2 tests failed");
	assert.match(caught[0]!, /^● \$ npm test +\{\} +exit 3 +200ms$/);
	assert.match(caught.join("\n"), /2 tests failed/);
	assert.doesNotMatch(caught.join("\n"), /Command exited/, "the header says the code");
	assert.match(saved("building\n\nCommand timed out after 80 seconds", "building")[0]!, /\{\} +timed out/);
	// Pi saves the first 500 characters of an error: the exit code comes from the result the script returned.
	const cut = saved(numbered(80).slice(0, 500), JSON.stringify({ output: `${numbered(120)}\nregex parse error`, truncated: false, exit_code: 2 }));
	assert.match(cut[0]!, /exit 2/);
	assert.match(cut.at(-1)!, /regex parse error/);
});

test("a shell error saved without its exit line gives a reason only when a line names one", () => {
	const note = (error: string) => itemOf({ id: "1", name: "bash", status: "error", error } as NestedCall, undefined).note?.text;
	assert.equal(note("/home/me/dev\n## main\nabc1234 feat: x\nREADME.md"), undefined, "its first lines are only output");
	assert.equal(note("/home/me/dev\ncc: fatal error: no input files\nREADME.md"), "cc: fatal error: no input files");
	assert.equal(note("boom"), "boom");
});

test("a script error after one good call names the script, not the command, as what failed", () => {
	const h = resumed([{ id: "1", name: "bash", status: "ok", durationMs: 45, arguments: { command: "ls" } }],
		failed("\nScript error:\nTypeError: x is undefined\n    at <anonymous> (codemode.js:1:8)\n\nTool calls made before the failure (they are not undone): bash (ok)"), { isError: true }, "return x.y;");
	const lines = h.script.lines(80);
	assert.match(lines[0]!, /^● \$ ls +\{\} +script error/);
	assert.equal(lines[1], "    TypeError: x is undefined");
	assert.match(lines.join("\n"), /1 {2}return x\.y;\n +\^/);
});

test("scriptResult finds an error after a blank line or after text the script had already returned", () => {
	const plain = scriptResult("Script failed\nWall time 0.0 seconds\nOutput:\n\nScript error:\nSyntaxError: expecting ';'\n    at codemode.js:607:24\n\nNo tool calls were made.");
	assert.equal(plain?.error?.message, "SyntaxError: expecting ';'");
	assert.equal(plain?.error?.line, 607);
	const after = scriptResult("Script failed\nWall time 80.3 seconds\nOutput:\n\n{\"a\":1}\nScript error:\nError: stopping\n    at <anonymous> (<input>:1:288)\n\nTool calls made before the failure (they are not undone): edit (error)");
	assert.equal(after?.error?.message, "Error: stopping");
	assert.equal(after?.output, '{"a":1}');
	assert.equal(after?.wallMs, 80_300);
});

test("several calls: a plain title, one line each, bars only for calls that waited together", () => {
	const h = resumed([
		{ id: "1", name: "bash", status: "ok", durationMs: 2_000, arguments: { command: "cd /home/me/dev/a-long-project-name/site && python3 build.py" } },
		{ id: "2", name: "read", status: "ok", durationMs: 122, arguments: { path: "site/sheet.png" } },
	], done(numbered(8), "2.2"));
	const lines = h.script.lines(100);
	assert.match(lines[0]!, /^● Ran 1 command, read 1 file +\{\} .*2\.2s$/, "the total time comes back after a resume");
	assert.match(lines[1]!, /^ {4}● bash {2}cd …\/site && python3 build\.py +2\.0s$/, "a long folder gives its room to the command");
	assert.match(lines[2]!, /^ {4}● read {2}site\/sheet\.png +122ms$/);
	assert.equal(lines[0]!.length, lines[1]!.length, "the calls' times end under the script's");
	assert.doesNotMatch(lines.join("\n"), /[━╸╺─╭│╰↳]/);
	assert.match(lines[3]!, /^ {4}… 5 earlier lines/);
	assert.deepEqual(lines.slice(4), ["    line 6", "    line 7", "    line 8"]);
});

test("quiet bars: only for a second or more in which calls really ran at once", () => {
	const draw = (spans: ReadonlyArray<readonly [number, number]>) => listLines(theme, spans.map(([startMs, endMs], index): ListItem => ({ key: String(index), state: "ok", name: "bash", target: "x", startMs, endMs })),
		{ width: 120, indent: 4, nowMs: 9_000, motion: "full", quietBars: true }).map(stripTerminalSequences).join("\n");
	assert.match(draw([[0, 3_000], [10, 2_000]]), /━/);
	assert.doesNotMatch(draw([[0, 3_000], [3_000, 5_000]]), /━/, "one after the other");
	assert.doesNotMatch(draw([[0, 300], [10, 250]]), /━/, "over before anyone waited");
	assert.doesNotMatch(draw([[0, 3_000], [10, 40]]), /━/, "a read beside a build overlaps for an instant");
});

test("a longer list folds two calls or more, never one, and a burst without start times claims only its longest", () => {
	const bash = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `${index}`, name: "bash", status: "ok", durationMs: index === 0 ? 56_700 : 400, arguments: { command: `step ${index + 1}` } }));
	const seven = resumed(bash(7), done("ok", "57.0")).script.lines(100).join("\n");
	assert.match(seven, /step 1 +56\.7s/);
	assert.doesNotMatch(seven, /⋯/);
	assert.match(resumed(bash(8), done("ok", "57.0")).script.lines(100)[1]!, /⋯ 2 earlier · 2 ok · slowest bash step 1 +56\.7s/);
	const reads = Array.from({ length: 9 }, (_, index) => ({ id: `${index}`, name: "read", status: "ok", durationMs: 60 + index, arguments: { path: `${index}.ts` } }));
	assert.match(resumed([...reads, ...bash(1)], done("ok", "0.3")).script.lines(100)[1]!, /read ×9 .* 68ms/);
});

test("a script with no calls says so in words with its own first words, and an error keeps its line", () => {
	const h = setup("// Keep the report for later\nstore('report', `long text`);");
	h.script.update({ isPartial: false, executionStarted: true, result: done("\n4247", "0.0") });
	assert.match(h.script.lines(80)[0]!, /^● Ran a script {2}Keep the report for later +\{\}/);
	assert.equal(h.script.lines(80)[1], "    4247");
	const bad = setup("const a = 'x;\nreturn a;");
	bad.script.update({ isPartial: false, executionStarted: true, isError: true, result: failed("\nScript error:\nSyntaxError: unexpected end of string\n    at codemode.js:1:11\n\nNo tool calls were made.") });
	const lines = bad.script.lines(80);
	assert.match(lines[0]!, /^● Script {2}const a = 'x; +\{\} +script error/, "it never ran");
	assert.equal(lines[1], "    SyntaxError: unexpected end of string");
	assert.match(lines.join("\n"), /1 {2}const a = 'x;/);
});

test("a script says it is being written, then runs, then becomes its call, and never loses height", () => {
	const code = `const r = await tools.bash({ command: ${JSON.stringify(`npm test ${"--flag ".repeat(40)}`)} }); return r.output;`;
	const h = setup(code);
	h.script.update({ argsComplete: false });
	const writing = h.script.lines(80);
	assert.match(writing[0]!, /^\S Writing a script/);
	assert.equal(writing.length, 3);
	assert.match(writing[2]!, /return r\.output;▍$/, "the preview ends where the model writes");
	h.script.update({ executionStarted: true });
	assert.match(h.script.lines(80)[0]!, /^\S Running a script/);
	assert.equal(h.script.lines(80).length, 3);
	h.begin(1, "bash", { command: "npm test", timeout: 600 });
	h.advance(1_000);
	h.script.update({ executionStarted: true });
	assert.match(h.script.lines(80)[0]!, /^\S \$ npm test .*\/ 10m/, "the call's own timeout");
	assert.equal(h.script.lines(80).length, 3);
	h.partial(1, "bash", numbered(7));
	h.script.update({ executionStarted: true });
	const live = h.script.lines(80);
	assert.equal(live.at(-1), "    line 7", "its output streams in, as a bash row's does");
	assert.equal(live.length, 6);
	h.finish(1, "bash", numbered(7));
	h.script.update({ isPartial: false, executionStarted: true, result: done(numbered(7), "1.0") });
	assert.deepEqual(h.script.lines(80).slice(1), live.slice(1), "ending changes the header alone");
});

test("one call becoming several only adds lines", () => {
	const h = setup();
	h.begin(1, "bash", { command: "one" });
	h.script.update({ executionStarted: true });
	const alone = h.script.lines(80);
	assert.match(alone[0]!, /\$ one/);
	h.finish(1, "bash");
	h.begin(2, "bash", { command: "two" });
	h.script.update({ executionStarted: true });
	const both = h.script.lines(80);
	assert.match(both[0]!, /Running 2 commands/);
	assert.ok(both.length > alone.length);
	assert.match(both[1]!, /● bash {2}one/);
});

test("room a live row held is filled with the result's first lines, not left blank", () => {
	const h = setup(`const r = await tools.read({ path: "a.ts" }); ${"// padding words ".repeat(12)}`);
	h.script.update({ argsComplete: false });
	const held = h.script.lines(80).length;
	h.begin(1, "read", { path: "a.ts" });
	h.script.update({ executionStarted: true });
	h.finish(1, "read", numbered(30));
	h.script.update({ isPartial: false, executionStarted: true, result: done(numbered(30)) });
	const lines = h.script.lines(80);
	assert.equal(lines.length, held);
	assert.equal(lines[1], "    line 1");
});

test("readable output: a tool's result object shows its text, other JSON stays as it is", () => {
	assert.deepEqual(readableOutput('{"output":"a\\nb\\n","truncated":false,"exit_code":2,"wall_time_seconds":0.1}'), { text: "a\nb", exit: 2 });
	assert.deepEqual(readableOutput('{"status":"fulfilled","value":{"output":"x"}}\n\n{"status":"rejected","reason":"no"}'), { text: "x\n\nno" });
	assert.deepEqual(readableOutput('[{"output":"one"},{"output":"two"}]'), { text: "one\ntwo" });
	assert.deepEqual(readableOutput('{"output":"cut in the midd'), { text: "cut in the midd" }, "a result cut to size");
	for (const kept of ['{"rows":49}', '["a","b"]', "[1,2]", "[Image saved to /tmp/a.png]", '{"output":3}', "plain"]) assert.deepEqual(readableOutput(kept), { text: kept });
});

test("escapes that JSON hid never reach the terminal, whole or cut, in output or title", () => {
	const hostile = "a\u001b]52;c;cHduZWQ=\u0007b\u001b[31mred\u001b[0m\u009b2J\u202e\r\nlast";
	for (const output of [JSON.stringify({ output: hostile }), JSON.stringify([{ status: "rejected", reason: hostile }]), JSON.stringify({ output: hostile }).slice(0, -3)]) {
		assert.doesNotMatch(readableOutput(output).text, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202e]/, JSON.stringify(output));
	}
	for (const [name, args] of [["bash", { command: hostile }], ["odd_tool", { name: hostile }], ["read", { path: hostile }]] as const) {
		const h = resumed([{ id: "1", name, status: "ok", durationMs: 1, arguments: args }], done(JSON.stringify({ output: hostile })));
		assert.doesNotMatch(h.script.raw(100).join("\n"), /\u001b\]52|\u009b|\u202e|\u0007|\u001b\[31m/, name);
	}
});

test("arguments cut to the cache's size still give their command", () => {
	assert.deepEqual(cutStrings('{"command":"cat > a <<\\"EOF\\"\\nbody'), { command: 'cat > a <<"EOF"\nbody' });
	assert.deepEqual(cutStrings('{"path":"a.ts","content":"x\\'), { path: "a.ts", content: "x" });
	for (const odd of ["{cut", "[1", '{"n":1,"path":"a"', "text"]) assert.equal(cutStrings(odd), undefined, odd);
	assert.equal(itemOf({ id: "1", name: "bash", status: "ok", args: '{"command":"npm test && cut' } as NestedCall, undefined).target, "npm test && cut");
});

test("preview rows: each line one row, the last ones under a count, a long single line from its start", () => {
	const hint = (hidden: number) => `… ${hidden} earlier`;
	assert.deepEqual(previewRows("a\n\nb\n", 4, 20, hint), ["a", "b"]);
	assert.deepEqual(previewRows(numbered(5), 4, 20, hint), numbered(5).split("\n"), "a hint never stands for one line");
	assert.deepEqual(previewRows(numbered(6), 4, 20, hint), ["… 2 earlier", "line 3", "line 4", "line 5", "line 6"]);
	assert.deepEqual(previewRows(`${numbered(6)}\n  }\n]);\n`, 4, 20, hint).at(-1), "line 6", "closing brackets say nothing");
	assert.deepEqual(previewRows("made it\n [exit 0]", 4, 20, hint), ["made it"]);
	assert.deepEqual(previewRows("no\n [exit 1]", 4, 20, hint), ["no", " [exit 1]"]);
	const long = previewRows("word ".repeat(60), 3, 20, hint);
	assert.equal(long.length, 3);
	assert.ok(long[0]!.startsWith("word word") && long[2]!.endsWith("…"));
	assert.ok(previewRows("界".repeat(90), 3, 7, hint).every((line) => visibleWidth(line) <= 7));
});
