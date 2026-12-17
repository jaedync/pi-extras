import assert from "node:assert/strict";
import { test } from "node:test";
import { ToolExecutionComponent, type MessageRenderer, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, stripTerminalSequences, truncateToWidth, visibleWidth, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { FLASH_MS } from "../lib/band/band.ts";
import { AnimationClock } from "../lib/band/clock.ts";
import { ChainRun } from "../lib/chain/run.ts";
import { splitChain } from "../lib/chain/split.ts";
import { readSpec } from "../lib/tool-display/files.ts";
import { bashSpec } from "../lib/tool-display/shell.ts";
import { toolRenderers } from "../lib/tool-display/tool.ts";
import { FoldRow, FoldView, type Box, type FoldHost, type NestedFact, type ReplyMessage } from "../lib/fold/transcript.ts";
import {
	createCompletionRenderer,
	renderJobCall,
	renderJobResult,
	renderStartCall,
	renderStartResult,
} from "../lib/shell-jobs-render.ts";
import type { Job } from "../lib/shell-jobs-process.ts";
import {
	createMessageRenderer,
	createReportRenderer,
	messageCallRow,
	messageResultRow,
	subagentCallRow,
	subagentResultRow,
} from "../lib/subagents/render.ts";
import { NO_USAGE, type AgentRecord } from "../lib/subagents/types.ts";
import { quiet } from "./support/quiet-theme.ts";

interface CountingTheme {
	readonly theme: Theme;
	reads(): number;
	reset(): void;
}

function countingTheme(): CountingTheme {
	const base = quiet();
	let count = 0;
	const wrapped = {
		fg(key: string, text: string): string {
			count++;
			return base.fg(key, text);
		},
		bg(key: string, text: string): string {
			count++;
			return base.bg(key, text);
		},
		bold(text: string): string {
			count++;
			return base.bold(text);
		},
		getFgAnsi(key: string): string {
			count++;
			return base.getFgAnsi(key);
		},
		getBgAnsi(key: string): string {
			count++;
			return base.getBgAnsi(key);
		},
		getColorMode(): "truecolor" | "256color" {
			return base.getColorMode();
		},
	};
	return {
		theme: wrapped as unknown as Theme,
		reads: () => count,
		reset: () => {
			count = 0;
		},
	};
}

function msgOptions(expanded = false) {
	return {
		expanded,
		outputPad: 1,
		keyText: (key: string) => key,
		keyHint: (key: string, description: string) => `${key} ${description}`,
	};
}

function sampleJob(overrides: Partial<Job> = {}): Job {
	return {
		id: "j1",
		command: "npm test",
		cwd: "/tmp",
		title: "Run tests",
		pid: 1234,
		state: "done",
		code: 0,
		signal: null,
		startedAt: 1_000,
		epoch: 1,
		endedAt: 4_200,
		logPath: "/tmp/j1.log",
		toolCallId: "tc-1",
		delivered: true,
		attempts: 1,
		claimed: false,
		deliveryFailed: false,
		cleanupError: null,
		runtimeId: "rt-1",
		...overrides,
	};
}

function clickEvent(y = 0): TuiMouseEvent {
	return {
		type: "click",
		button: "left",
		x: 4,
		y,
		width: 120,
		height: 40,
		screenX: 4,
		screenY: y,
		shift: false,
		alt: false,
		ctrl: false,
	};
}

test("finished shell_job rows cache rendered output across 20 frames and invalidate on width, expanded, or invalidate()", () => {
	const t = countingTheme();
	const job = sampleJob();

	// 1. renderStartCall (settled finished job)
	const startCall = renderStartCall({ command: "npm test", title: "Run tests" }, t.theme, { isPartial: false, executionStarted: true }, () => job, () => 10_000);
	const firstStart = startCall.render(120);
	const afterFirstStart = t.reads();
	assert.ok(afterFirstStart > 0, "initial render should paint via theme");
	for (let i = 0; i < 19; i++) {
		assert.deepEqual(startCall.render(120), firstStart);
	}
	assert.equal(t.reads(), afterFirstStart, "20 repeated render(120) calls should do 0 redundant draws");

	// Width change re-draws
	startCall.render(100);
	const afterStartResize = t.reads();
	assert.ok(afterStartResize > afterFirstStart, "width change should redraw");
	startCall.render(100);
	assert.equal(t.reads(), afterStartResize, "subsequent render at new width should hit cache");

	// invalidate() forces re-draw
	startCall.invalidate();
	startCall.render(100);
	assert.ok(t.reads() > afterStartResize, "invalidate() should clear cache and redraw");

	// Live stopping job bypasses cache so elapsed clock stays live
	let clock = 5_000;
	const stoppingJob = sampleJob({ state: "stopping", endedAt: null });
	const liveStart = renderStartCall({ command: "npm test" }, t.theme, { isPartial: false, executionStarted: true }, () => stoppingJob, () => clock);
	const live1 = liveStart.render(120);
	clock = 8_000;
	const live2 = liveStart.render(120);
	assert.notDeepEqual(live2, live1, "live stopping job must update elapsed time");

	// 2. renderJobCall (settled)
	t.reset();
	const jobCall = renderJobCall({ op: "logs", id: "j1", tail: true }, t.theme, { isPartial: false, isError: false }, () => "Run tests", () => 10_000);
	const firstJobCall = jobCall.render(120);
	const afterJobCall = t.reads();
	assert.ok(afterJobCall > 0);
	for (let i = 0; i < 19; i++) assert.deepEqual(jobCall.render(120), firstJobCall);
	assert.equal(t.reads(), afterJobCall, "settled renderJobCall should do 0 redundant draws");

	// 3. renderJobResult (caches collapsed & re-draws on expanded toggle, width change, invalidate)
	t.reset();
	const options = { expanded: false };
	const longOutput = Array.from({ length: 12 }, (_, idx) => `output line ${idx + 1}`).join("\n");
	const jobResult = renderJobResult({ content: [{ type: "text", text: longOutput }] }, options, t.theme);
	const collapsed = jobResult.render(120);
	const afterResult = t.reads();
	assert.ok(afterResult > 0);
	for (let i = 0; i < 19; i++) assert.deepEqual(jobResult.render(120), collapsed);
	assert.equal(t.reads(), afterResult, "settled renderJobResult should do 0 redundant draws");

	options.expanded = true;
	const expanded = jobResult.render(120);
	const afterExpand = t.reads();
	assert.ok(afterExpand > afterResult, "expanded change should redraw");
	assert.ok(expanded.length > collapsed.length, "expanded output should show more lines");
	for (let i = 0; i < 5; i++) assert.deepEqual(jobResult.render(120), expanded);
	assert.equal(t.reads(), afterExpand, "expanded result should cache too");

	jobResult.invalidate();
	jobResult.render(120);
	assert.ok(t.reads() > afterExpand, "invalidate() on renderJobResult should redraw");

	// 4. renderStartResult
	t.reset();
	const startCtx = { isPartial: false, expanded: true, isError: false };
	const startResult = renderStartResult({ content: [{ type: "text", text: "Started j1\nlog: /tmp/j1.log" }] }, t.theme, startCtx);
	const firstStartResult = startResult.render(120);
	const afterStartResult = t.reads();
	assert.ok(afterStartResult > 0);
	for (let i = 0; i < 19; i++) assert.deepEqual(startResult.render(120), firstStartResult);
	assert.equal(t.reads(), afterStartResult, "settled renderStartResult should do 0 redundant draws");
	startCtx.expanded = false;
	assert.deepEqual(startResult.render(120), []);

	// 5. createCompletionRenderer (caches across 20 frames, redraws on click, width change, invalidate)
	t.reset();
	const renderer: MessageRenderer = createCompletionRenderer();
	const msg = {
		role: "custom" as const,
		customType: "shell-job-complete",
		content: `Job j1 exited 0 after 3.2s\nlog: /tmp/j1.log\n\n${longOutput}`,
		display: true,
		timestamp: 5_000,
		details: { code: 0, signal: null, durationMs: 3_200, command: "npm test", title: "Run tests" },
	};
	const completion = renderer(msg, msgOptions(false), t.theme);
	assert.ok(completion !== undefined);
	const compFirst = completion.render(120);
	const afterComp = t.reads();
	assert.ok(afterComp > 0);
	for (let i = 0; i < 19; i++) assert.deepEqual(completion.render(120), compFirst);
	assert.equal(t.reads(), afterComp, "completion renderer should do 0 redundant draws across 20 frames");

	// Click expands and re-draws
	completion.handleMouse?.(clickEvent(0));
	const compExpanded = completion.render(120);
	const afterCompClick = t.reads();
	assert.ok(afterCompClick > afterComp, "clicking completion should redraw");
	assert.ok(compExpanded.length > compFirst.length);
	for (let i = 0; i < 5; i++) assert.deepEqual(completion.render(120), compExpanded);
	assert.equal(t.reads(), afterCompClick, "expanded completion should hit cache");

	// invalidate() clears completion cache
	completion.invalidate();
	completion.render(120);
	assert.ok(t.reads() > afterCompClick, "invalidate() on completion should redraw");
});

test("finished subagent rows cache rendered output across 20 frames while live drafting and live waits still update", (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
	const ct = countingTheme();

	// 1. Settled subagentCallRow
	let record: AgentRecord = {
		name: "scout",
		parent: "main",
		depth: 1,
		task: "Inspect lib/fold/transcript.ts and report bottlenecks.",
		model: "openai-codex/gpt-6-luna",
		readOnly: true,
		fork: false,
		blocking: false,
		state: "idle",
		createdAt: 1_800_000_000_000 - 15_000,
		startedAt: 1_800_000_000_000 - 12_000,
		endedAt: 1_800_000_000_000 - 2_000,
		activity: null,
		toolCalls: 4,
		usage: { ...NO_USAGE, cost: 0.012 },
		runs: 1,
	};
	const callCtx = { state: { agent: "scout" }, isPartial: false, executionStarted: true, expanded: false };
	const callRow = subagentCallRow({ task: record.task, name: "scout" }, ct.theme, callCtx, () => record, () => false);
	const firstCall = callRow.render(120);
	const afterCall = ct.reads();
	assert.ok(afterCall > 0);
	for (let i = 0; i < 19; i++) {
		t.mock.timers.tick(120);
		assert.deepEqual(callRow.render(120), firstCall);
	}
	assert.equal(ct.reads(), afterCall, "settled subagentCallRow should do 0 redundant draws across 20 frames");

	// Width change, expanded toggle, and invalidate() re-draw
	callRow.render(90);
	const afterResize = ct.reads();
	assert.ok(afterResize > afterCall, "width change should redraw");
	callCtx.expanded = true;
	callRow.render(90);
	const afterExpand = ct.reads();
	assert.ok(afterExpand > afterResize, "expanded toggle should redraw");
	callRow.invalidate();
	callRow.render(90);
	assert.ok(ct.reads() > afterExpand, "invalidate() should redraw");

	// 2. Live drafting subagentCallRow MUST update across frames
	const draftCtx = { state: {}, isPartial: true, executionStarted: false, argsComplete: false };
	const drafting = subagentCallRow({ name: "writer", model: "opus", task: "Drafting a live task right now" }, ct.theme, draftCtx, () => undefined, () => true);
	const draft1 = drafting.render(120).map((line) => stripTerminalSequences(line));
	t.mock.timers.tick(1_500);
	const draft2 = drafting.render(120).map((line) => stripTerminalSequences(line));
	assert.notDeepEqual(draft2, draft1, "live drafting subagent call must update elapsed clock");

	// 3. Live waited subagentCallRow updates while running, then caches once finished
	let waitedRec: AgentRecord = {
		...record,
		name: "blocker",
		blocking: true,
		state: "running",
		endedAt: undefined,
		activity: "bash npm test",
	};
	const waitCtx = { state: { agent: "blocker" }, isPartial: false, executionStarted: true };
	const waitRow = subagentCallRow({ task: "Wait on tests", wait: true }, ct.theme, waitCtx, () => waitedRec, () => false);
	const waitLive1 = waitRow.render(120).map((line) => stripTerminalSequences(line));
	t.mock.timers.tick(2_000);
	const waitLive2 = waitRow.render(120).map((line) => stripTerminalSequences(line));
	assert.notDeepEqual(waitLive2, waitLive1, "live waited subagent row must update");

	waitedRec = { ...waitedRec, state: "idle", activity: null, endedAt: Date.now() };
	ct.reset();
	const waitDone = waitRow.render(120);
	const afterWaitDone = ct.reads();
	assert.ok(afterWaitDone > 0);
	for (let i = 0; i < 19; i++) {
		t.mock.timers.tick(120);
		assert.deepEqual(waitRow.render(120), waitDone);
	}
	assert.equal(ct.reads(), afterWaitDone, "settled waited subagent row should do 0 redundant draws");

	// 4. Settled subagentResultRow, messageCallRow, messageResultRow
	ct.reset();
	const resultRow = subagentResultRow(
		{ content: [{ type: "text", text: "Found 3 bottlenecks." }], details: { name: "scout", wait: true, report: "Found 3 bottlenecks." } },
		ct.theme,
		{ state: {}, isPartial: false, executionStarted: true, expanded: false },
	);
	const firstRes = resultRow.render(120);
	const afterRes = ct.reads();
	assert.ok(afterRes > 0);
	for (let i = 0; i < 19; i++) assert.deepEqual(resultRow.render(120), firstRes);
	assert.equal(ct.reads(), afterRes, "settled subagentResultRow should do 0 redundant draws");

	ct.reset();
	const msgCall = messageCallRow({ to: "scout", text: "Check line 42" }, ct.theme, { state: { delivered: "steered" }, isPartial: false, executionStarted: true }, () => false, () => record);
	const firstMsgCall = msgCall.render(120);
	const afterMsgCall = ct.reads();
	assert.ok(afterMsgCall > 0);
	for (let i = 0; i < 19; i++) assert.deepEqual(msgCall.render(120), firstMsgCall);
	assert.equal(ct.reads(), afterMsgCall, "settled messageCallRow should do 0 redundant draws");

	// Live drafting messageCallRow updates
	const msgDraft = messageCallRow({ to: "scout", text: "Streaming message..." }, ct.theme, { state: {}, isPartial: true, executionStarted: false, argsComplete: false }, () => true, () => record);
	const msgDraft1 = msgDraft.render(120).map((line) => stripTerminalSequences(line));
	t.mock.timers.tick(1_500);
	const msgDraft2 = msgDraft.render(120).map((line) => stripTerminalSequences(line));
	assert.notDeepEqual(msgDraft2, msgDraft1, "live drafting messageCallRow must update");

	ct.reset();
	const msgRes = messageResultRow({ content: [{ type: "text", text: "Delivered to scout." }], details: { delivered: "steered" } }, ct.theme, { state: {}, isPartial: false, expanded: true });
	const firstMsgRes = msgRes.render(120);
	const afterMsgRes = ct.reads();
	assert.ok(afterMsgRes > 0);
	for (let i = 0; i < 19; i++) assert.deepEqual(msgRes.render(120), firstMsgRes);
	assert.equal(ct.reads(), afterMsgRes, "settled messageResultRow should do 0 redundant draws");

	// 5. createMessageRenderer & createReportRenderer
	ct.reset();
	const mailRenderer = createMessageRenderer(undefined, () => record);
	const mailComp = mailRenderer(
		{ role: "custom", customType: "subagent-mail", content: "", display: true, timestamp: 1, details: { id: "m1", kind: "note", from: "scout", text: "Done checking." } },
		msgOptions(false),
		ct.theme,
	);
	assert.ok(mailComp !== undefined);
	const mailFirst = mailComp.render(120);
	const afterMail = ct.reads();
	assert.ok(afterMail > 0);
	for (let i = 0; i < 19; i++) assert.deepEqual(mailComp.render(120), mailFirst);
	assert.equal(ct.reads(), afterMail, "settled message renderer should do 0 redundant draws");

	ct.reset();
	const reportRenderer = createReportRenderer();
	const longReport = Array.from({ length: 8 }, (_, idx) => `finding ${idx + 1}`).join("\n");
	const reportComp = reportRenderer(
		{
			role: "custom",
			customType: "subagent-report",
			content: "",
			display: true,
			timestamp: 2,
			details: {
				id: "r1",
				kind: "report",
				reports: [{ name: "scout", model: "openai-codex/gpt-6-luna", state: "idle", startedAt: 0, endedAt: 5_000, cost: 0.01, toolCalls: 2, report: longReport }],
			},
		},
		msgOptions(false),
		ct.theme,
	);
	assert.ok(reportComp !== undefined);
	const reportFirst = reportComp.render(120);
	const afterReport = ct.reads();
	assert.ok(afterReport > 0);
	for (let i = 0; i < 19; i++) assert.deepEqual(reportComp.render(120), reportFirst);
	assert.equal(ct.reads(), afterReport, "settled report renderer should do 0 redundant draws");
	reportComp.handleMouse?.(clickEvent(0));
	const reportExpanded = reportComp.render(120);
	assert.ok(ct.reads() > afterReport, "clicking report should redraw expanded");
	assert.ok(reportExpanded.length > reportFirst.length);
});

class CountingRow implements Component {
	renders = 0;
	invalidations = 0;
	readonly widths: number[] = [];
	private readonly lines: string[];
	constructor(lines: string[]) {
		this.lines = lines;
	}
	render(width: number): string[] {
		this.renders++;
		this.widths.push(width);
		return this.lines.map((line) => (visibleWidth(line) > width ? truncateToWidth(line, width, "") : line));
	}
	invalidate(): void {
		this.invalidations++;
	}
}

class CountingToolRow extends CountingRow {
	expanded = false;
	result?: { isError?: boolean; content?: Array<{ type: string; text?: string }> };
	readonly toolName: string;
	readonly toolCallId: string;
	isPartial: boolean;
	args: unknown;
	constructor(toolName: string, toolCallId: string, isPartial = false, failed = false) {
		super(["", `● ${toolName} (${toolCallId})`]);
		this.toolName = toolName;
		this.toolCallId = toolCallId;
		this.isPartial = isPartial;
		if (!isPartial) this.result = { isError: failed, content: [{ type: "text", text: "ok" }] };
	}
}

class CountingReply extends CountingRow {
	readonly contentContainer = {};
	lastMessage: ReplyMessage;
	isStreaming: boolean;
	constructor(lastMessage: ReplyMessage, isStreaming = false, lines?: string[]) {
		super(lines ?? (lastMessage.content.some((p) => p.type === "text") ? ["", "● reply"] : ["", "∴ Thought"]));
		this.lastMessage = lastMessage;
		this.isStreaming = isStreaming;
	}
}

test("FoldView with 50 settled historical folded groups skips hidden settled children while rendering live/open groups and reopening on click or ctrl+o", () => {
	let busy = true;
	let now = 500_000;
	let expanded = false;
	let showThinking = false;
	let thoughtCalls = 0;
	let historicalThoughtCalls = 0;
	const historicalMessages = new Set<ReplyMessage>();
	const endedAt = new Map<string, number>();
	const nestedMap = new Map<string, NestedFact[]>();

	const host: FoldHost = {
		enabled: () => true,
		theme: () => undefined,
		busy: () => busy,
		now: () => now,
		reduced: () => false,
		toolEndedAt: (id) => endedAt.get(id),
		thoughtMs: (message) => {
			thoughtCalls++;
			if (historicalMessages.has(message)) historicalThoughtCalls++;
			return 500;
		},
		nestedOf: (id) => nestedMap.get(id),
		animate: () => {},
		redraw: () => {},
		toolsExpanded: () => expanded,
		thinkingVisible: () => showThinking,
	};

	const children: Component[] = [];
	const settledHiddenTools: CountingToolRow[] = [];
	const settledHiddenReplies: CountingReply[] = [];

	for (let g = 0; g < 50; g++) {
		const ts = 1_000 + g * 5_000;
		const workMessage: ReplyMessage = {
			content: [{ type: "thinking", thinking: `plan ${g}` }, { type: "toolCall" }],
			usage: { output: 50 },
			timestamp: ts,
		};
		historicalMessages.add(workMessage);
		const workReply = new CountingReply(workMessage);
		const toolA = new CountingToolRow("read", `g${g}-a`, false, false);
		const toolB = new CountingToolRow("bash", `g${g}-b`, false, false);
		endedAt.set(`g${g}-a`, ts + 1_000);
		endedAt.set(`g${g}-b`, ts + 2_000);
		const finalReply = new CountingReply({
			content: [{ type: "text", text: `done ${g}` }],
			usage: { output: 30 },
			timestamp: ts + 3_000,
		});
		settledHiddenReplies.push(workReply);
		settledHiddenTools.push(toolA, toolB);
		children.push(workReply, toolA, toolB, finalReply);
	}

	// Group 50 (last): live running tool
	const liveTool = new CountingToolRow("bash", "live-1", true, false);
	children.push(liveTool);

	const chat = new Container();
	chat.children = children;
	const box = chat as unknown as Box;
	const view = new FoldView(host);

	// Frame 1: every hidden settled child renders once (one-time init/cleanup)
	view.render(box, 120);
	for (const tool of settledHiddenTools) {
		assert.equal(tool.renders, 1, `settled tool ${tool.toolCallId} should render once on frame 1`);
	}
	for (const reply of settledHiddenReplies) {
		assert.equal(reply.renders, 1, "settled hidden reply should render once on frame 1");
	}
	assert.equal(liveTool.renders, 1, "live tool renders on frame 1");
	assert.equal(historicalThoughtCalls, 50, "all 50 historical groups compute facts on frame 1");
	const totalThoughtCallsAfterFrame1 = thoughtCalls;

	// Frames 2..20 at same width with busy ticking every 120ms:
	// 0 renders on all 50 settled closed groups' hidden children; live group renders every frame!
	for (let frame = 2; frame <= 20; frame++) {
		now += 120;
		view.render(box, 120);
	}
	for (const tool of settledHiddenTools) {
		assert.equal(tool.renders, 1, `settled hidden tool ${tool.toolCallId} must have 0 additional renders across frames 2..20`);
	}
	for (const reply of settledHiddenReplies) {
		assert.equal(reply.renders, 1, "settled hidden reply must have 0 additional renders across frames 2..20");
	}
	assert.equal(liveTool.renders, 20, "live tool must render on every frame");
	assert.equal(historicalThoughtCalls, 50, "0 historical groups should recompute factsFor on frames 2..20");
	assert.equal(thoughtCalls, totalThoughtCallsAfterFrame1 + 19, "only the 1 live group should compute facts each frame");

	// Click group 0's FoldRow to open it -> children render immediately and on every frame while open
	const firstFoldRow = box.childLines?.children.find((child): child is FoldRow => child instanceof FoldRow);
	assert.ok(firstFoldRow !== undefined, "should have FoldRow in childLines");
	firstFoldRow.toggle();
	const openLines = view.render(box, 120).map((line) => stripTerminalSequences(line));
	assert.ok(openLines.some((line) => line.includes("╰─ close")), "clicked group should open");
	assert.equal(settledHiddenTools[0]?.renders, 2, "opened group's first tool must render immediately");
	assert.equal(settledHiddenTools[1]?.renders, 2, "opened group's second tool must render immediately");
	assert.equal(settledHiddenReplies[0]?.renders, 2, "opened group's reply must render immediately");
	// Other 49 closed settled groups STILL did 0 renders!
	assert.equal(settledHiddenTools[2]?.renders, 1, "unrelated closed settled group must still skip");

	// Another frame while group 0 is open: open group renders again, closed groups still skip
	now += 120;
	view.render(box, 120);
	assert.equal(settledHiddenTools[0]?.renders, 3, "open group renders every frame");
	assert.equal(settledHiddenTools[2]?.renders, 1, "closed settled group still skips");

	// Close group 0 again -> settles after 1 render, then skips
	firstFoldRow.toggle();
	view.render(box, 120);
	const closedCount = settledHiddenTools[0]?.renders ?? 0;
	now += 120;
	view.render(box, 120);
	assert.equal(settledHiddenTools[0]?.renders, closedCount, "re-closed settled group skips again on subsequent frames");

	// Toggle ctrl+o (toolsExpanded = true) -> all 50 tool groups open and render immediately!
	expanded = true;
	view.render(box, 120);
	for (let g = 1; g < 50; g++) {
		assert.equal(settledHiddenTools[g * 2]?.renders, 2, `ctrl+o should immediately render group ${g}`);
	}

	// Toggle ctrl+o back off -> settles again
	expanded = false;
	view.render(box, 120);
	const afterCtrlOClose = settledHiddenTools[4]?.renders ?? 0;
	now += 120;
	view.render(box, 120);
	assert.equal(settledHiddenTools[4]?.renders, afterCtrlOClose, "groups skip again after ctrl+o closes");

	// Toggle ctrl+t (thinkingVisible = true) -> thinking replies in closed groups render immediately!
	const replyBeforeCtrlT = settledHiddenReplies[5]?.renders ?? 0;
	showThinking = true;
	view.render(box, 120);
	assert.ok((settledHiddenReplies[5]?.renders ?? 0) > replyBeforeCtrlT, "ctrl+t must render thinking replies in closed groups");
	showThinking = false;
	view.render(box, 120);

	// Width change -> re-renders hidden children once at new width, then skips
	const toolBeforeResize = settledHiddenTools[6]?.renders ?? 0;
	view.render(box, 100);
	assert.equal(settledHiddenTools[6]?.renders, toolBeforeResize + 1, "width change must re-render hidden child once");
	view.render(box, 100);
	assert.equal(settledHiddenTools[6]?.renders, toolBeforeResize + 1, "subsequent frame at new width skips again");

	// Live tool finishes -> continues rendering during FLASH_MS, renders once after flash ends, then skips!
	liveTool.isPartial = false;
	liveTool.result = { isError: false, content: [{ type: "text", text: "finished" }] };
	const finishTime = now;
	endedAt.set("live-1", finishTime);
	busy = false;
	const liveBeforeFlash = liveTool.renders;
	now = finishTime + 200;
	view.render(box, 100);
	assert.equal(liveTool.renders, liveBeforeFlash + 1, "flashing tool must still render within FLASH_MS");
	now = finishTime + FLASH_MS - 100;
	view.render(box, 100);
	assert.equal(liveTool.renders, liveBeforeFlash + 2, "flashing tool must keep rendering until FLASH_MS elapses");
	now = finishTime + FLASH_MS + 50;
	view.render(box, 100);
	assert.equal(liveTool.renders, liveBeforeFlash + 3, "post-flash tool must render once after settling so animation cleanup runs");
	now = finishTime + FLASH_MS + 200;
	view.render(box, 100);
	assert.equal(liveTool.renders, liveBeforeFlash + 3, "settled post-flash tool skips subsequent frames");

	// Late nested call update on a settled closed group updates summary immediately
	nestedMap.set("g10-a", [{ name: "write", status: "error", args: '{"path":"src/app.ts"}' }]);
	const afterNestedLines = view.render(box, 100).map((line) => stripTerminalSequences(line));
	assert.ok(afterNestedLines.some((line) => line.includes("write app.ts failed")), "late nested call update must invalidate settled group facts");
});

test("Pi active theme switch invalidates cached shell_job, subagent, and FoldView rows without needing explicit invalidate()", () => {
	const sym = Symbol.for("@earendil-works/pi-coding-agent:theme");
	const globals = globalThis as Record<symbol, unknown>;
	const prior = globals[sym];
	try {
		globals[sym] = { name: "theme-a" };
		const ct = countingTheme();
		const jobRow = renderJobCall({ op: "list" }, ct.theme, { isPartial: false, isError: false });
		jobRow.render(100);
		const afterJob1 = ct.reads();
		jobRow.render(100);
		assert.equal(ct.reads(), afterJob1, "shell_job row caches under theme-a");

		const subRow = subagentCallRow({ name: "scout", task: "Check" }, ct.theme, { state: {}, isPartial: false, executionStarted: true }, () => undefined, () => false);
		subRow.render(100);
		const afterSub1 = ct.reads();
		subRow.render(100);
		assert.equal(ct.reads(), afterSub1, "subagent row caches under theme-a");

		const tool = new CountingToolRow("read", "t1", false, false);
		const chat = new Container();
		chat.children = [tool];
		const box = chat as unknown as Box;
		const view = new FoldView({
			enabled: () => true,
			theme: () => undefined,
			busy: () => false,
			now: () => 50_000,
			reduced: () => true,
			toolEndedAt: () => 1_000,
			thoughtMs: () => undefined,
			nestedOf: () => undefined,
			animate: () => {},
			redraw: () => {},
		});
		view.render(box, 100);
		assert.equal(tool.renders, 1);
		view.render(box, 100);
		assert.equal(tool.renders, 1, "FoldView skips hidden settled tool under theme-a");

		// Switch Pi's global theme behind the Proxy
		globals[sym] = { name: "theme-b" };
		jobRow.render(100);
		assert.ok(ct.reads() > afterSub1, "shell_job row must redraw after active theme switch");
		const afterJobSwitch = ct.reads();
		subRow.render(100);
		assert.ok(ct.reads() > afterJobSwitch, "subagent row must redraw after active theme switch");
		view.render(box, 100);
		assert.equal(tool.renders, 2, "FoldView must re-render hidden child after active theme switch");
		view.render(box, 100);
		assert.equal(tool.renders, 2, "FoldView settles again under theme-b");
	} finally {
		if (prior === undefined) delete globals[sym];
		else globals[sym] = prior;
	}
});

test("FoldView never leaks AnimationClock timers on folded finished read or chained bash rows", () => {
	for (const cfg of [
		{ label: "read (10ms lag)", spec: readSpec, name: "read", args: { path: "a.ts" }, lagMs: 10, chain: false },
		{ label: "chained bash", spec: bashSpec, name: "bash", args: { command: "echo a && echo b" }, lagMs: 0, chain: true },
	]) {
		let now = 10_000;
		let tickFn: (() => void) | undefined;
		let req = 0;
		let busy = true;
		const clock = new AnimationClock({
			setInterval(fn) { tickFn = fn; return 1; },
			clearInterval() { tickFn = undefined; },
		});
		const parsed = cfg.chain ? splitChain(String(cfg.args.command)) : undefined;
		const chain = parsed ? new ChainRun(parsed, 10_000, true) : undefined;
		chain?.mark({ kind: "start", step: 0 }, 10_000);
		const kit = {
			moreHint: () => "click",
			highlight: (c: string) => c.split("\n"),
			language: () => undefined,
			diff: (d: string) => d,
			fileUrl: () => undefined,
			now: () => now,
			motion: () => "full" as const,
			streaming: () => false,
			busy: () => busy,
			chains: () => true,
			clock,
			chainRun: () => chain,
			openPopup: () => false,
		};
		const r = toolRenderers(kit, cfg.spec);
		const comp = new ToolExecutionComponent(
			cfg.name,
			"tc-1",
			cfg.args,
			{},
			{ name: cfg.name, renderShell: "self", renderCall: r.renderCall, renderResult: r.renderResult },
			{ requestRender() { req++; } } as ConstructorParameters<typeof ToolExecutionComponent>[5],
			"/tmp",
		);
		comp.markExecutionStarted();
		const ended = new Map<string, number>();
		const view = new FoldView({
			enabled: () => true,
			theme: () => quiet(),
			busy: () => busy,
			now: () => now,
			reduced: () => false,
			toolEndedAt: (id) => ended.get(id),
			thoughtMs: () => undefined,
			nestedOf: () => undefined,
			animate: () => {},
			redraw: () => {},
		});
		const chat: Box = { children: [comp], childLines: undefined, render: (w: number) => comp.render(w), invalidate() {} };
		view.render(chat, 100);
		ended.set("tc-1", 10_000);
		if (chain) {
			chain.mark({ kind: "end", step: 0, code: 0 }, 10_000);
			chain.mark({ kind: "start", step: 1 }, 10_000);
			chain.mark({ kind: "end", step: 1, code: 0 }, 10_000);
			chain.endedAt = 10_000;
		}
		now = 10_000 + cfg.lagMs;
		comp.updateResult({ content: [{ type: "text", text: "ok" }], isError: false }, false);
		busy = false;
		view.render(chat, 100);
		// Advance past FLASH_MS and STEP_FLASH_MS; clock must extinguish cleanly
		for (let i = 0; i < 15; i++) {
			now += 200;
			if (tickFn) {
				tickFn();
				view.render(chat, 100);
			}
		}
		assert.equal(tickFn, undefined, `${cfg.label}: AnimationClock must stop once flash settles`);
		const settledReq = req;
		view.render(chat, 100);
		assert.equal(req, settledReq, `${cfg.label}: settled folded row must not trigger extra requestRender`);
	}
});
