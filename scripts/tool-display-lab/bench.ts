/**
 * Render cost of a transcript: 200 mixed rows (codemode blocks with nested
 * calls, replies with thinking, bash and read rows) in Pi's container at 120
 * columns, through the real renderers, and one live codemode row ticking.
 *
 *   node scripts/tool-display-lab/bench.ts [--json]
 *
 * full:  every row drawn from scratch (a resize or theme change).
 * frame: one animation tick: the live row redraws, then Pi's container draws
 *        the transcript (folded mode draws every row on every frame).
 */
import { renameSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector";
import { AssistantMessageComponent } from "@earendil-works/pi-coding-agent";
import { Container, type Component } from "@earendil-works/pi-tui";
import { codemodeRenderers } from "../../lib/tool-display/codemode.ts";
import { readRenderers } from "../../lib/tool-display/files.ts";
import { bashRenderers } from "../../lib/tool-display/shell.ts";
import { installThinkingTail, thoughtLabel } from "../../lib/tool-display/thinking.ts";
import { stage, text, theme, toolRow, assistantMessage } from "./env.ts";

const WIDTH = 120;
const s = stage();
const undo = installThinkingTail({ mode: () => "tail", hiddenAtStart: () => true, theme: () => theme, gutter: () => true, summary: () => thoughtLabel(2_400) });
const TOOLS = ["bash", "read", "edit", "bash", "write", "read", "bash", "web_search", "fetch_content"];
// Nested calls per script, drawn from the owner's measured spread (p50 2, p90 5, p99 9).
const SPREAD = [1, 1, 2, 2, 2, 2, 3, 3, 4, 5, 6, 9];
const rows: Component[] = [];
const code = (n: number) => Array.from({ length: n }, (_, i) => `const r${i} = await tools.${TOOLS[i % TOOLS.length]}({ command: "git log --oneline -${i + 1} -- lib/tool-display" });`).join("\n");

let seq = 0;
function codemodeRow(calls: number, live = false): ReturnType<typeof toolRow> {
	const id = `bench-${seq++}`;
	const row = toolRow(codemodeRenderers(s.kit, { name: "codemode" }), { code: code(calls) }, id);
	const base = s.now();
	row.update({ executionStarted: true });
	for (let i = 0; i < calls; i++) {
		const name = TOOLS[i % TOOLS.length] ?? "read";
		s.start(id, `${id}/${i}`, name, { command: `git log --oneline -${i + 1} -- lib/tool-display`, path: `lib/file-${i}.ts` }, base - 1_000_000 + i * 50);
		if (!live || i < calls - 2) s.end(id, `${id}/${i}`, name, base - 1_000_000 + i * 50 + 120 + i * 40, `output of call ${i}\nsecond line`, i === 3);
	}
	s.at(base - 1_000_000 + 2_000);
	if (!live) {
		s.nested.finish(id);
		row.update({ executionStarted: true, isPartial: false, result: text(`Script completed\nWall time 0.6 seconds\nOutput:\n${"result line\n".repeat(6)}`) });
	} else row.update({ executionStarted: true });
	return row;
}

function reply(index: number): Component {
	const thinking = "Check the nested calls and the footer. ".repeat(4 + (index % 20));
	return new AssistantMessageComponent(assistantMessage([{ type: "thinking", thinking }, { type: "text", text: `Reply ${index}: the rows line up and the footer keeps its height.` }], 200), true);
}

function bashRow(index: number) {
	const row = toolRow(bashRenderers(s.kit), { command: `npm run lint -- lib/file-${index}.ts && git diff --stat` }, `bash-${index}`);
	row.update({ executionStarted: true });
	s.advance(300);
	row.update({ executionStarted: true, isPartial: false, result: text("lib/a.ts | 3 ++-\n1 file changed") });
	return row.component;
}

function readRow(index: number) {
	const row = toolRow(readRenderers(s.kit), { path: `lib/tool-display/file-${index}.ts` }, `read-${index}`);
	row.update({ executionStarted: true });
	s.advance(20);
	row.update({ executionStarted: true, isPartial: false, result: text("export const a = 1;\nexport const b = 2;\n".repeat(20)) });
	return row.component;
}

for (let i = 0; i < 200; i++) {
	const kind = i % 5;
	if (kind === 0 || kind === 2) rows.push(codemodeRow(SPREAD[i % SPREAD.length] ?? 1).component);
	else if (kind === 1 || kind === 4) rows.push(reply(i));
	else rows.push(i % 2 ? bashRow(i) : readRow(i));
}
const live = codemodeRow(5, true);
rows.push(live.component);
const chat = new Container();
chat.children = rows;

/** Bytes one run of `fn` allocates, from V8's sampling heap profiler with collected objects kept. */
async function allocatedPer(fn: () => void, runs: number): Promise<number> {
	const session = new Session();
	session.connect();
	const post = (method: string, params?: object) => new Promise<unknown>((resolve, reject) => session.post(method, params, (error, value) => (error ? reject(error) : resolve(value))));
	await post("HeapProfiler.enable");
	await post("HeapProfiler.startSampling", { samplingInterval: 512, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
	for (let i = 0; i < runs; i++) fn();
	const { profile } = await post("HeapProfiler.stopSampling") as { profile: { head: HeapNode } };
	session.disconnect();
	const out = process.env.BENCH_HEAP;
	if (out) {
		writeFileSync(`${out}.tmp`, JSON.stringify(profile));
		renameSync(`${out}.tmp`, out);
	}
	const sum = (node: HeapNode): number => node.selfSize + node.children.reduce((total, child) => total + sum(child), 0);
	return sum(profile.head) / runs;
}
interface HeapNode { selfSize: number; children: HeapNode[] }

/** The value at fraction `at` of the sorted values (0.5: the median). */
const rank = (values: readonly number[], at: number) => values.toSorted((a, b) => a - b)[Math.floor(values.length * at)] ?? Number.NaN;
const time = (fn: () => void, runs: number) => {
	for (let i = 0; i < 5; i++) fn();
	const out: number[] = [];
	for (let i = 0; i < runs; i++) {
		const t = performance.now();
		fn();
		out.push(performance.now() - t);
	}
	return { median: rank(out, 0.5), p90: rank(out, 0.9) };
};

const full = time(() => { chat.invalidate(); chat.render(WIDTH); }, 40);
const frame = time(() => { s.advance(120); s.tick(); chat.render(WIDTH); }, 200);
const liveRow = time(() => { s.advance(120); live.update({ executionStarted: true }); live.render(WIDTH); }, 400);
const frameBytes = await allocatedPer(() => { s.advance(120); s.tick(); chat.render(WIDTH); }, 400);
const lines = chat.render(WIDTH).length;
undo();
const result = { rows: rows.length, lines, fullMs: full, frameMs: frame, liveRowMs: liveRow, frameBytes };
if (process.argv.includes("--json")) console.log(JSON.stringify(result));
else {
	console.log(`transcript: ${result.rows} rows, ${lines} lines at ${WIDTH} columns`);
	console.log(`full render   median ${full.median.toFixed(2)} ms  p90 ${full.p90.toFixed(2)} ms`);
	console.log(`live frame    median ${frame.median.toFixed(3)} ms  p90 ${frame.p90.toFixed(3)} ms`);
	console.log(`live row only median ${liveRow.median.toFixed(3)} ms  p90 ${liveRow.p90.toFixed(3)} ms`);
	console.log(`live frame    allocates ${(frameBytes / 1024).toFixed(1)} KiB (sampled, collected objects included)`);
}
