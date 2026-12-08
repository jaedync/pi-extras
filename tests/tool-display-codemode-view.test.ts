import assert from "node:assert/strict";
import test from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { codemodeRenderers } from "../lib/tool-display/codemode.ts";
import { argGist, CELL, cellLines, failureGist, planCalls } from "../lib/tool-display/codemode-view.ts";
import { OMITTED_OUTPUT } from "../lib/tool-display/nested.ts";
import { NestedCalls, type NestedCall } from "../lib/tool-display/nested.ts";
import { harness, row, text, theme } from "./support/tool-rows.ts";

const paint = { fg: (_key: string, value: string) => value, bold: (value: string) => value };
const start = (id: string, name = "bash") => ({ type: "tool_execution_start", toolCallId: id, parentToolCallId: "script", toolName: name, args: { command: `sleep 1; echo ${id}` } });
const end = (id: string, error = false) => ({ type: "tool_execution_end", toolCallId: id, parentToolCallId: "script", toolName: "bash", result: text(error ? "exit 3" : "done"), isError: error });

const setup = () => {
	const h = harness();
	const calls = new NestedCalls(h.now);
	const kit = { ...h.kit, nestedCalls: (id: string) => calls.get(id) };
	const script = row(codemodeRenderers(kit, { name: "codemode" }), { code: "await Promise.all(work);" }, "script");
	return { ...h, calls, script };
};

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

test("a 12-call parallel script with one failure reads in 8 lines or fewer at phone width, the failure shown collapsed", () => {
	const h = setup();
	for (let i = 1; i <= 12; i++) h.calls.observe(start(`script/${i}`));
	h.advance(2_500);
	for (let i = 1; i <= 12; i++) h.calls.observe(end(`script/${i}`, i === 9));
	// A script result as long as Promise.allSettled's usual dump.
	h.script.update({ executionStarted: true, isPartial: false, isError: false, result: text(Array.from({ length: 12 }, (_, i) => `${i}: ${i === 8 ? "rejected" : "fulfilled"}`).join("\n")) });
	for (const width of [44, 120, 190]) {
		const at = h.script.lines(width);
		const failed = at.findIndex((line) => /ƒ9 /.test(line));
		assert.match(at[failed]!, /ƒ9 +bash sleep 1; echo/, `${width}: the command, not its JSON`);
		assert.doesNotMatch(width < 100 ? at[failed]! : "", /overlap/, `${width}: no overlap word on a narrow screen`);
		assert.match(at[failed + 1]!, /exit 3/, `${width}: the failure's first line, without ctrl+o`);
		assert.match(at.join("\n"), /0: fulfilled\n.*1: fulfilled\n.*2: fulfilled\n.*… 9 more lines/, `${width}: the result preview gives up one line, and counts the rest`);
		const lines = h.script.lines(width);
		assert.ok(lines.length <= 8, `${width}: ${lines.length} lines\n${lines.join("\n")}`);
		const all = lines.join("\n");
		assert.match(all, /▮▮▮▮▮ ▮▮▮✕▮ ▮▮ +11 ok, 1 failed/, `${width}: cells and count`);
		assert.match(all, /ƒ9 +bash.*failed/, `${width}: the failed call has its own line`);
		assert.ok(h.script.raw(width).every((line) => visibleWidth(line) <= width), `${width}: fits`);
	}
	assert.ok(h.script.click());
	const popup = h.popups[0]!;
	assert.match(popup.outputLabel(popup.firstStep()), /ƒ9 bash/, "a tap opens the popup on the failed call");
	assert.match(stripTerminalSequences(popup.output(theme, 80, popup.firstStep()).join("\n")), /exit 3/);
	h.script.update({ executionStarted: true, isPartial: false, expanded: true, result: text("11 fulfilled, 1 rejected") });
	assert.equal(h.script.lines(120).filter((line) => /ƒ\d+ +bash/.test(line)).length, 12, "ctrl+o lists every call");
	assert.doesNotMatch(h.script.lines(120).join("\n"), /╰ exit 3/, "with ctrl+o the popup and the full result say it");
});

test("while a script runs, the cells count running calls and one line shows the newest running call", () => {
	const h = setup();
	for (let i = 1; i <= 8; i++) h.calls.observe(start(`script/${i}`));
	h.calls.observe(end("script/1"));
	h.script.update({ executionStarted: true });
	const all = h.script.lines(80).join("\n");
	assert.match(all, /▮▯▯▯▯ ▯▯▯ +7 running, 1 ok/);
	assert.match(all, /ƒ8 +bash.*running/);
	assert.equal(h.script.lines(80).filter((line) => /ƒ\d/.test(line)).length, 1);
});

test("a script of four calls or fewer keeps a line per call and no cells", () => {
	const h = setup();
	for (let i = 1; i <= 4; i++) { h.calls.observe(start(`script/${i}`)); h.calls.observe(end(`script/${i}`)); }
	h.script.update({ executionStarted: true, isPartial: false, result: text("ok") });
	assert.equal(h.script.lines(80).filter((line) => /ƒ\d/.test(line)).length, 4);
	assert.doesNotMatch(h.script.lines(80).join("\n"), /▮/);
	h.script.update({ executionStarted: true, isPartial: false, expanded: true, result: text("ok") });
	assert.doesNotMatch(h.script.lines(80).join("\n"), /▮/, "nor with ctrl+o");
	h.calls.observe(start("script/5")); h.calls.observe(end("script/5"));
	h.script.update({ executionStarted: true, isPartial: false, expanded: false, result: text("ok") });
	assert.match(h.script.lines(80).join("\n"), /▮▮▮▮▮ +5 ok/, "a fifth call starts the strip");
});

test("past three calls that did not end well, the rest are counted", () => {
	const h = setup();
	for (let i = 1; i <= 10; i++) { h.calls.observe(start(`script/${i}`)); h.calls.observe(end(`script/${i}`, i % 2 === 0)); }
	h.script.update({ executionStarted: true, isPartial: false, isError: true, result: text("failed") });
	const all = h.script.lines(80).join("\n");
	assert.equal(h.script.lines(80).filter((line) => /ƒ\d+ +bash.*failed/.test(line)).length, 3);
	assert.match(all, /2 more failed or stopped calls/);
});

test("property: every cell shows in call order, keeps its place until rows drop, and the strip fits", () => {
	const states: NestedCall["status"][] = ["running", "ok", "error", "cancelled", "unfinished"];
	const glyphs = new Set(Object.values(CELL));
	for (let seed = 1; seed <= 200; seed++) {
		const next = random(seed);
		const width = 12 + Math.floor(next() * 190);
		const total = 1 + Math.floor(next() * 300);
		const calls: NestedCall[] = [];
		let before: { first: number; cells: string[] } | undefined;
		for (let step = 0; step < total * 2; step++) {
			if (calls.length < total && (next() < 0.5 || calls.every((call) => call.status !== "running"))) {
				calls.push({ id: String(calls.length), name: "bash", status: "running", overlapping: false } as NestedCall);
			} else {
				const running = calls.flatMap((call, index) => (call.status === "running" ? [index] : []));
				if (running.length === 0) continue;
				const index = running[Math.floor(next() * running.length)]!;
				calls[index] = { ...calls[index]!, status: states[1 + Math.floor(next() * 4)]! };
			}
			const lines = cellLines(calls, paint, width, 4);
			const where = `seed ${seed} width ${width} calls ${calls.length}`;
			assert.ok(lines.every((line) => visibleWidth(line) <= width), `${where}: fits`);
			// A cell row is what is left of a line once the count after it goes.
			const cells = lines.map((line) => line.replace(/ {2}[+\d].*$/, "")).filter((line) => line.trim().length > 0);
			assert.ok(cells.length <= 2, `${where}: ${cells.length} rows of cells`);
			const read = cells.join("").replace(/ /g, "");
			const first = calls.length - read.length;
			assert.equal(read, calls.slice(first).map((call) => CELL[call.status]).join(""), `${where}: the cells are the newest calls, each one, in order`);
			if (first > 0) assert.match(lines.join("\n"), new RegExp(`\\+${first}( |…|$)`, "m"), `${where}: the count says how many left`);
			// While no row has dropped, each cell drawn before is at the same row and column.
			if (before && before.first === first) {
				before.cells.forEach((line, row) => [...line].forEach((ch, x) => {
					if (glyphs.has(ch) && !glyphs.has([...(cells[row] ?? "")][x] ?? "")) assert.fail(`${where}: the cell at row ${row} column ${x} moved`);
				}));
			}
			before = { first, cells };
		}
	}
});

test("plan: every call when short or expanded; else the strip, the calls that did not end well first, then the newest running", () => {
	const make = (statuses: NestedCall["status"][]) => statuses.map((status, i) => ({ id: String(i), name: "bash", status, overlapping: false }) as NestedCall);
	assert.deepEqual(planCalls(make(["ok", "error", "ok", "ok"]), false), { strip: false, shown: [0, 1, 2, 3], hidden: 0 });
	assert.deepEqual(planCalls(make(["running", "ok", "error", "running", "ok", "unfinished"]), false), { strip: true, shown: [2, 5, 3], hidden: 0 });
	assert.deepEqual(planCalls(make(["ok", "ok", "ok", "ok", "ok"]), false), { strip: true, shown: [], hidden: 0 });
	assert.deepEqual(planCalls(make(["ok", "ok", "ok", "ok", "ok"]), true), { strip: true, shown: [0, 1, 2, 3, 4], hidden: 0 });
	assert.deepEqual(planCalls(make(["error", "cancelled", "unfinished", "error", "error"]), false), { strip: true, shown: [0, 1, 2], hidden: 2 });
});

test("unfinished calls are counted apart from stopped ones", () => {
	const make = (statuses: NestedCall["status"][]) => statuses.map((status, i) => ({ id: String(i), name: "bash", status, overlapping: false }) as NestedCall);
	assert.match(cellLines(make(["ok", "ok", "ok", "cancelled", "unfinished", "unfinished"]), paint, 80, 4).join("\n"), /▮▮▮-\? \? +3 ok, 1 stopped, 2 unfinished/);
});

test("a tap on a script still running opens its source, even with a call already failed", () => {
	const h = setup();
	for (let i = 1; i <= 6; i++) h.calls.observe(start(`script/${i}`));
	h.calls.observe(end("script/2", true));
	h.script.update({ executionStarted: true, isPartial: true });
	assert.ok(h.script.click());
	const popup = h.popups[0]!;
	assert.match(popup.outputLabel(popup.firstStep()), /script source/);
});

test("a failure line says what failed, never the live cache's note", () => {
	const call = (output: string) => ({ id: "1", name: "read", status: "error", output, overlapping: false }) as NestedCall;
	assert.equal(failureGist(call("\n  ENOENT: no such file\nat read")), "ENOENT: no such file");
	assert.equal(failureGist(call(OMITTED_OUTPUT)), undefined);
	assert.equal(failureGist({ ...call("x"), status: "ok" }), undefined);
});

test("argument gists: the command or path of a call, and odd shapes as given", () => {
	assert.equal(argGist(JSON.stringify({ command: "ls -la" })), "ls -la");
	assert.equal(argGist(JSON.stringify({ path: "/etc/hostname" })), "/etc/hostname");
	assert.equal(argGist(' {"command":"pwd"}'), "pwd");
	for (const odd of ["[1,2]", '{"command":"cut', "null", "plain text"]) assert.equal(argGist(odd), odd);
});
