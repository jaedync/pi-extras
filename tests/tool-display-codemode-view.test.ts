import assert from "node:assert/strict";
import test from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { codemodeRenderers } from "../lib/tool-display/codemode.ts";
import { CELL_ROWS, cellLines, callsToShow, LIST_MAX } from "../lib/tool-display/codemode-view.ts";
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
		assert.match(all, /■■■■■ ■■■✕■ ■■ +11 ok, 1 failed/, `${width}: cells and count`);
		assert.match(all, /ƒ9 +bash.*failed/, `${width}: the failed call has its own line`);
		assert.ok(h.script.raw(width).every((line) => visibleWidth(line) <= width), `${width}: fits`);
	}
	assert.ok(h.script.click());
	const popup = h.popups[0]!;
	assert.match(popup.outputLabel(popup.firstStep()), /ƒ9 bash/, "a tap opens the popup on the failed call");
	assert.match(stripTerminalSequences(popup.output(theme, 80, popup.firstStep()).join("\n")), /exit 3/);
	h.script.update({ executionStarted: true, isPartial: false, expanded: true, result: text("11 fulfilled, 1 rejected") });
	assert.equal(h.script.lines(120).filter((line) => /ƒ\d+ +bash/.test(line)).length, 12, "ctrl+o lists every call");
});

test("while a script runs, the cells count running calls and one line shows the newest running call", () => {
	const h = setup();
	for (let i = 1; i <= 8; i++) h.calls.observe(start(`script/${i}`));
	h.calls.observe(end("script/1"));
	h.script.update({ executionStarted: true });
	const all = h.script.lines(80).join("\n");
	assert.match(all, /■▫▫▫▫ ▫▫▫ +7 running, 1 ok/);
	assert.match(all, /ƒ8 +bash.*running/);
	assert.equal(h.script.lines(80).filter((line) => /ƒ\d/.test(line)).length, 1);
});

test("a script of four calls or fewer keeps a line per call and no cells", () => {
	const h = setup();
	for (let i = 1; i <= LIST_MAX; i++) { h.calls.observe(start(`script/${i}`)); h.calls.observe(end(`script/${i}`)); }
	h.script.update({ executionStarted: true, isPartial: false, result: text("ok") });
	const lines = h.script.lines(80);
	assert.equal(lines.filter((line) => /ƒ\d/.test(line)).length, LIST_MAX);
	assert.doesNotMatch(lines.join("\n"), /■/);
});

test("past three calls that did not end well, the rest are counted", () => {
	const h = setup();
	for (let i = 1; i <= 10; i++) { h.calls.observe(start(`script/${i}`)); h.calls.observe(end(`script/${i}`, i % 2 === 0)); }
	h.script.update({ executionStarted: true, isPartial: false, isError: true, result: text("failed") });
	const all = h.script.lines(80).join("\n");
	assert.equal(h.script.lines(80).filter((line) => /ƒ\d+ +bash.*failed/.test(line)).length, 3);
	assert.match(all, /2 more failed or stopped calls/);
});

test("property: cells never move, never pass two rows plus the count, and fit every width", () => {
	const states: NestedCall["status"][] = ["running", "ok", "error", "cancelled", "unfinished"];
	for (let seed = 1; seed <= 200; seed++) {
		const next = random(seed);
		const width = 12 + Math.floor(next() * 190);
		const total = 1 + Math.floor(next() * 300);
		const calls: NestedCall[] = [];
		let before: string[] = [];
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
			assert.ok(lines.length <= CELL_ROWS + 1, `${where}: ${lines.length} lines`);
			const cells = lines.map((line) => line.replace(/ {2}\d.*$/, "")).filter((line) => /[■✕▫□?]/.test(line));
			const dropped = /^ +\+\d+/.test(cells[0] ?? "");
			// A cell keeps its column and row until whole rows of the oldest calls drop.
			if (!dropped && before.length > 0 && width >= 20) {
				before.forEach((line, row) => {
					const now = cells[row] ?? "";
					for (let x = 0; x < line.length; x++) {
						if (/[■✕▫□?]/.test(line[x]!) && !/[■✕▫□?]/.test(now[x] ?? "")) assert.fail(`${where}: the cell at row ${row} column ${x} moved`);
					}
				});
			}
			before = dropped ? [] : cells;
		}
	}
});

test("calls to show: everything when expanded or short, else failures first then the newest running", () => {
	const make = (statuses: NestedCall["status"][]) => statuses.map((status, i) => ({ id: String(i), name: "bash", status, overlapping: false }) as NestedCall);
	assert.deepEqual(callsToShow(make(["ok", "error", "ok"]), false, 3), [0, 1, 2]);
	assert.deepEqual(callsToShow(make(["running", "ok", "error", "running", "ok", "unfinished"]), false, 3), [2, 5, 3]);
	assert.deepEqual(callsToShow(make(["ok", "ok", "ok", "ok", "ok"]), false, 3), []);
	assert.deepEqual(callsToShow(make(["ok", "ok", "ok", "ok", "ok"]), true, 3), [0, 1, 2, 3, 4]);
});
