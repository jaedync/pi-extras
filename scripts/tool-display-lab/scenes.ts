/**
 * Scripted codemode scenes rendered through the real Tool Display renderers,
 * live and done, at 80 and 120 columns, as ANSI files for render.mjs.
 *
 *   node scripts/tool-display-lab/scenes.ts <out-dir> [scene-name ...]
 *
 * The same scenes run before and after a change, so the captures compare.
 */
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AssistantMessageComponent } from "@earendil-works/pi-coding-agent";
import { codemodeRenderers } from "../../lib/tool-display/codemode.ts";
import { swarmSpec } from "../../lib/tool-display/swarm.ts";
import { toolRenderers } from "../../lib/tool-display/tool.ts";
import { SWARM_RUNS, T0 } from "./swarm-fixtures.ts";
import { installThinkingTail, renderThinkingTail, thoughtLabel } from "../../lib/tool-display/thinking.ts";
import { assistantMessage, stage, text, theme, toolRow } from "./env.ts";

export interface SceneCall { readonly name: string; readonly args: unknown; readonly start: number; readonly end?: number; readonly output?: string; readonly error?: boolean }
export interface Scene {
	readonly name: string;
	readonly code: string;
	readonly calls: readonly SceneCall[];
	/** Times (ms after the script started) to capture while it runs. */
	readonly live: readonly number[];
	readonly doneAt: number;
	readonly result: { readonly text: string; readonly isError?: boolean };
	/** Also capture the done row expanded (ctrl+o). */
	readonly expanded?: boolean;
}

const lines = (count: number, make: (index: number) => string) => Array.from({ length: count }, (_, index) => make(index)).join("\n");

export const SCENES: readonly Scene[] = [
	{
		name: "one-call",
		code: `const r = await tools.bash({ command: "git status --short && git log --oneline -3" });\nreturn r.output;`,
		calls: [{ name: "bash", args: { command: "git status --short && git log --oneline -3" }, start: 40, end: 310, output: " M lib/tool-display/codemode.ts\ne8a9931 chore: release 0.49.7\n412d642 fix: reject check on main clearly\n017eca0 feat: add local tool failure tracing" }],
		live: [200], doneAt: 330,
		result: { text: "Script completed\nWall time 0.3 seconds\nOutput:\n M lib/tool-display/codemode.ts\ne8a9931 chore: release 0.49.7\n412d642 fix: reject check on main clearly\n017eca0 feat: add local tool failure tracing" },
	},
	{
		name: "eight-parallel",
		code: [
			"const [a, b, c, d, e, f, g, h] = await Promise.allSettled([",
			"  tools.read({ path: \"lib/tool-display/codemode.ts\" }),",
			"  tools.read({ path: \"lib/tool-display/nested.ts\" }),",
			"  tools.read({ path: \"lib/band/band.ts\" }),",
			"  tools.bash({ command: \"git log --oneline -20 -- lib/tool-display\" }),",
			"  tools.bash({ command: \"rg -n 'renderCall' lib | head -40\" }),",
			"  tools.web_search({ query: \"browser devtools network waterfall design\" }),",
			"  tools.fetch_content({ url: \"https://developer.chrome.com/docs/devtools/network\" }),",
			"  tools.grep({ pattern: \"numberedLine\", path: \"lib\" }),",
			"]);",
			"return [a, b, c, d, e, f, g, h].map((r) => r.status);",
		].join("\n"),
		calls: [
			{ name: "read", args: { path: "lib/tool-display/codemode.ts" }, start: 20, end: 60, output: "/** JavaScript is not a shell chain. */" },
			{ name: "read", args: { path: "lib/tool-display/nested.ts" }, start: 22, end: 70, output: "/** Bounded presentation-only observations. */" },
			{ name: "read", args: { path: "lib/band/band.ts" }, start: 24, end: 75, output: "/** The header band. */" },
			{ name: "bash", args: { command: "git log --oneline -20 -- lib/tool-display" }, start: 26, end: 420, output: "e8a9931 chore: release 0.49.7" },
			{ name: "bash", args: { command: "rg -n 'renderCall' lib | head -40" }, start: 28, end: 260, output: "lib/tool-display/tool.ts:120: renderCall" },
			{ name: "web_search", args: { query: "browser devtools network waterfall design" }, start: 30, end: 2_900, output: "1. Network features reference" },
			{ name: "fetch_content", args: { url: "https://developer.chrome.com/docs/devtools/network" }, start: 32, end: 3_800, output: "# Inspect network activity" },
			{ name: "grep", args: { pattern: "numberedLine", path: "lib" }, start: 34, end: 120, output: "lib/tool-display/steps.ts:130" },
		],
		live: [1_500], doneAt: 3_820, expanded: true,
		result: { text: "Script completed\nWall time 3.8 seconds\nOutput:\n[\"fulfilled\",\"fulfilled\",\"fulfilled\",\"fulfilled\",\"fulfilled\",\"fulfilled\",\"fulfilled\",\"fulfilled\"]" },
	},
	{
		name: "failing-call",
		code: [
			"const before = await tools.read({ path: \"lib/status-plus-footer.ts\", offset: 460, limit: 30 });",
			"const edit = await tools.edit({ path: \"lib/status-plus-footer.ts\", edits: [{ oldText: \"lines.push(status)\", newText: \"cells.push(status)\" }] }).catch((e) => String(e));",
			"const check = await tools.bash({ command: \"npm run typecheck 2>&1 | tail -5\" });",
			"return { edit, check: check.output };",
		].join("\n"),
		calls: [
			{ name: "read", args: { path: "lib/status-plus-footer.ts", offset: 460, limit: 30 }, start: 10, end: 45, output: "460\tconst lines = [];" },
			{ name: "edit", args: { path: "lib/status-plus-footer.ts", edits: [{ oldText: "lines.push(status)", newText: "cells.push(status)" }] }, start: 50, end: 80, error: true, output: "Could not find edits[0] in lib/status-plus-footer.ts. The old text must match exactly including all whitespace and newlines." },
			{ name: "bash", args: { command: "npm run typecheck 2>&1 | tail -5" }, start: 85, end: 6_400, output: "> tsc -p .\n" },
		],
		live: [3_000], doneAt: 6_420, expanded: true,
		result: { text: "Script completed\nWall time 6.4 seconds\nOutput:\n{\"edit\":\"Error: Could not find edits[0] in lib/status-plus-footer.ts.\",\"check\":\"> tsc -p .\"}" },
	},
	{
		name: "script-error",
		code: [
			"const r = await tools.bash({ command: \"ls ~/.cache/chat-tui\" });",
			"const names = r.output.split(\"\\n\");",
			"return names.map((n) => n.trim()).filter(Boolean).lenght.toFixed(0);",
		].join("\n"),
		calls: [{ name: "bash", args: { command: "ls ~/.cache/chat-tui" }, start: 15, end: 60, output: "before\nstats" }],
		live: [], doneAt: 70, expanded: true,
		result: { isError: true, text: "Script failed\nWall time 0.1 seconds\nOutput:\nScript error:\nTypeError: Cannot read properties of undefined (reading 'toFixed')\n    at <anonymous> (codemode.js:3:57)\n\nTool calls made before the failure (they are not undone): bash (ok)" },
	},
	{
		name: "long-bash",
		code: `const r = await tools.bash({ command: "CI=1 npm test 2>&1 | tail -20", timeout: 600 });\nreturn r.output;`,
		calls: [{ name: "bash", args: { command: "CI=1 npm test 2>&1 | tail -20", timeout: 600 }, start: 30, end: 20_400, output: lines(20, (i) => i === 19 ? "# pass 4127  # fail 0  # skipped 12" : `ok ${i + 1} - tool-display renders row ${i + 1}`) }],
		live: [3_000, 12_000], doneAt: 20_420,
		result: { text: `Script completed\nWall time 20.4 seconds\nOutput:\n${lines(20, (i) => i === 19 ? "# pass 4127  # fail 0  # skipped 12" : `ok ${i + 1} - tool-display renders row ${i + 1}`)}` },
	},
	{
		name: "subagent-wait",
		code: [
			"const r = await tools.subagent({",
			"  action: \"start\", name: \"review-diff\", wait: true, readOnlyShell: true,",
			"  model: \"anthropic/claude-opus-5-5\",",
			"  task: \"Review the diff on feat/chat-tui against origin/main. List critical and high findings with a repro.\",",
			"});",
			"return r;",
		].join("\n"),
		calls: [{ name: "subagent", args: { action: "start", name: "review-diff", wait: true, readOnlyShell: true, model: "anthropic/claude-opus-5-5", task: "Review the diff on feat/chat-tui against origin/main. List critical and high findings with a repro." }, start: 25, end: 134_000, output: "review-diff reported: 0 critical, 1 high (row height changes when a call ends)." }],
		live: [31_000], doneAt: 134_020,
		result: { text: "Script completed\nWall time 134.0 seconds\nOutput:\nreview-diff reported: 0 critical, 1 high (row height changes when a call ends)." },
	},
	{
		name: "large-output",
		code: `const r = await tools.bash({ command: "cat package-lock.json | head -400" });\nreturn r.output;`,
		calls: [{ name: "bash", args: { command: "cat package-lock.json | head -400" }, start: 20, end: 95, output: lines(400, (i) => `    "node_modules/pkg-${i}": { "version": "1.${i}.0", "resolved": "https://registry.npmjs.org/pkg-${i}/-/pkg-${i}-1.${i}.0.tgz" },`) }],
		live: [], doneAt: 110, expanded: true,
		result: { text: `Script completed\nWall time 0.1 seconds\nOutput:\n${lines(400, (i) => `    "node_modules/pkg-${i}": { "version": "1.${i}.0", "resolved": "https://registry.npmjs.org/pkg-${i}/-/pkg-${i}-1.${i}.0.tgz" },`)}` },
	},
	{
		name: "twelve-mixed",
		code: lines(12, (i) => `const r${i} = await tools.${["read", "bash", "edit", "bash"][i % 4]}(${["{ path: \"lib/a${i}.ts\" }", "{ command: \"npm run lint -- lib/a${i}.ts\" }", "{ path: \"lib/a${i}.ts\", edits: [] }", "{ command: \"git diff --stat\" }"][i % 4]});`),
		calls: Array.from({ length: 12 }, (_, i) => ({
			name: ["read", "bash", "edit", "bash"][i % 4] ?? "read",
			args: [{ path: `lib/a${i}.ts` }, { command: `npm run lint -- lib/a${i}.ts` }, { path: `lib/a${i}.ts`, edits: [] }, { command: "git diff --stat" }][i % 4],
			start: i * 300, end: i * 300 + 250, error: i === 6, output: i === 6 ? "Found 2 occurrences of edits[0] in lib/a6.ts. Each oldText must be unique." : "ok",
		})),
		live: [2_000], doneAt: 3_700, expanded: true,
		result: { text: "Script completed\nWall time 3.7 seconds\nOutput:\n12 steps" },
	},
];

export function sceneStates(scene: Scene): Array<{ state: string; width: number; lines: string[] }> {
	const out: Array<{ state: string; width: number; lines: string[] }> = [];
	const parent = `toolu_${scene.name}`;
	const ids = scene.calls.map((_, index) => `${parent}/${index + 1}`);
	const events = scene.calls.flatMap((call, index) => {
		const id = `${parent}/${index + 1}`;
		const { end } = call;
		return [
			{ at: call.start, apply: (s: ReturnType<typeof stage>) => s.start(parent, id, call.name, call.args, call.start) },
			...(end === undefined ? [] : [{ at: end, apply: (s: ReturnType<typeof stage>) => s.end(parent, id, call.name, end, call.output ?? "", call.error === true) }]),
		];
	}).sort((a, b) => a.at - b.at);
	const build = (until: number) => {
		const s = stage();
		const row = toolRow(codemodeRenderers(s.kit, { name: "codemode" }), { code: scene.code }, parent);
		s.at(0);
		row.update({ executionStarted: true });
		for (const event of events) if (event.at <= until) event.apply(s);
		s.at(until);
		return { s, row };
	};
	for (const width of [80, 120]) {
		for (const at of scene.live) {
			const { row } = build(at);
			row.update({ executionStarted: true });
			out.push({ state: `live-${Math.round(at / 100) / 10}s`, width, lines: [...row.render(width)] });
		}
		for (const expanded of scene.expanded ? [false, true] : [false]) {
			const { s, row } = build(scene.doneAt);
			s.nested.finish(parent);
			const details = { calls: scene.calls.map((call, index) => ({ id: ids[index], name: call.name, args: JSON.stringify(call.args), status: call.error ? "error" : "ok", durationMs: (call.end ?? scene.doneAt) - call.start })) };
			const done = { executionStarted: true, isPartial: false, expanded, isError: scene.result.isError === true, result: text(scene.result.text, details) };
			row.update(done);
			// Past the finish flash, as the owner sees a row a second later.
			s.at(scene.doneAt + 2_000);
			row.update(done);
			out.push({ state: expanded ? "done-expanded" : "done", width, lines: [...row.render(width)] });
		}
	}
	return out;
}

/** The swarm tool's row for each fixture run, collapsed and expanded, at 80 and 120 columns. */
export function swarmStates(): Array<{ scene: string; state: string; width: number; lines: string[] }> {
	const out: Array<{ scene: string; state: string; width: number; lines: string[] }> = [];
	for (const { name, run, now } of SWARM_RUNS) {
		for (const width of [80, 120]) {
			for (const expanded of [false, true]) {
				const s = stage(T0);
				const renderers = toolRenderers(s.kit, swarmSpec({ name: "swarm" }, { runOf: (id) => (id === run.id ? run : undefined), rateOf: () => 4_870 }));
				const row = toolRow(renderers, { script: "export const meta = { name: 'audit-routes' };" }, `swarm-${run.id}`);
				s.at(0);
				row.update({ executionStarted: true });
				s.at(40);
				const done = { executionStarted: true, isPartial: false, expanded, result: text(`Started swarm ${run.name} (${run.id}).`, { id: run.id, plan: run.plan }) };
				row.update(done);
				s.at(now - T0);
				row.update(done);
				out.push({ scene: name, state: expanded ? "expanded" : run.state, width, lines: [...row.render(width)] });
			}
		}
	}
	return out;
}

const SHORT_THOUGHT = "The user wants the footer to keep its height. The status line from auto-update adds a row today, so the screen moves. Put it in the right cell of row two instead.";
const LONG_THOUGHT = Array.from({ length: 14 }, (_, i) => `Step ${i + 1}: check how the nested call list folds when a script has many calls. The p90 script has five calls and the p99 has nine, so the list must fold past eight while it keeps every failure in view and the newest running call.`).join("\n\n");

export function thinkingStates(): Array<{ scene: string; state: string; width: number; lines: string[] }> {
	const out: Array<{ scene: string; state: string; width: number; lines: string[] }> = [];
	const undo = installThinkingTail({ mode: () => "tail", hiddenAtStart: () => true, theme: () => theme, gutter: () => true, summary: (message) => thoughtLabel((message as { ms?: number }).ms) });
	try {
		for (const width of [80, 120]) {
			for (const [scene, thought, ms] of [["thinking-short", SHORT_THOUGHT, 2_400], ["thinking-long", LONG_THOUGHT, 20_100]] as const) {
				// Live: the phase spinner's tail under the spinner line (hideThinkingBlock true).
				const tail = renderThinkingTail(thought, width, theme);
				out.push({ scene, state: "live", width, lines: [theme.fg("accent", "⠼ ") + theme.fg("muted", `Thinking ${(ms / 2000).toFixed(1)}s`), ...tail] });
				const message = Object.assign(assistantMessage([{ type: "thinking", thinking: thought }, { type: "text", text: "Done. The footer keeps its height now." }], 300), { ms });
				const reply = new AssistantMessageComponent(message, true);
				out.push({ scene, state: "done", width, lines: [...reply.render(width)] });
			}
		}
	} finally {
		undo();
	}
	return out;
}

if (import.meta.main) {
	const [dir, ...only] = process.argv.slice(2);
	if (!dir) throw new Error("usage: node scripts/tool-display-lab/scenes.ts <out-dir> [scene ...]");
	mkdirSync(dir, { recursive: true });
	let files = 0;
	const write = (scene: string, state: string, width: number, rows: readonly string[]) => {
		const file = join(dir, `${scene}--${state}--${width}.ans`);
		writeFileSync(`${file}.tmp`, `${rows.join("\n")}\n`);
		renameSync(`${file}.tmp`, file);
		files++;
	};
	for (const scene of SCENES) {
		if (only.length > 0 && !only.includes(scene.name)) continue;
		for (const shot of sceneStates(scene)) write(scene.name, shot.state, shot.width, shot.lines);
	}
	if (only.length === 0 || only.some((name) => name.startsWith("swarm"))) {
		for (const shot of swarmStates()) if (only.length === 0 || only.includes(shot.scene)) write(shot.scene, shot.state, shot.width, shot.lines);
	}
	if (only.length === 0 || only.some((name) => name.startsWith("thinking"))) {
		for (const shot of thinkingStates()) write(shot.scene, shot.state, shot.width, shot.lines);
	}
	console.log(`${files} captures in ${dir}`);
}
