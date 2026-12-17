/**
 * State-matrix tests for Workstream A:
 * 1. Rolling latest tail in calls-view (1..12 calls, pinned failures, chronological order,
 *    "⋯ N earlier" header above shown calls, zero shrink while live).
 * 2. Unified alignment of folded mode x ctrl+t (hideThinkingBlock) x ctrl+o (toolsExpanded),
 *    single-tool non-redundant open fold header, and image badge counts on closed fold groups.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { AssistantMessageComponent, getMarkdownTheme, initTheme, ToolExecutionComponent, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Container, Spacer, stripTerminalSequences, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { FoldRow } from "../lib/fold/row.ts";
import { imageBadge } from "../lib/fold/summary.ts";
import { FoldView, installFold, type Box } from "../lib/fold/transcript.ts";
import { featuredItems, listLines, type ListItem } from "../lib/tool-display/calls-view.ts";
import { codemodeRenderers } from "../lib/tool-display/codemode.ts";
import { liveTailShown } from "../lib/tool-display/live-thinking.ts";
import { NestedCalls } from "../lib/tool-display/nested.ts";
import { installThinkingTail, thoughtLabel, type ThinkingMode } from "../lib/tool-display/thinking.ts";
import { harness, row as makeToolRow, text as resultText, theme } from "./support/tool-rows.ts";

initTheme("dark");

const plain = (lines: readonly string[]) => lines.map((line) => stripTerminalSequences(line).replace(/\u00a0/g, " ").trimEnd());
const ui = { requestRender() {} };

test("rolling latest tail across 1..12 calls: chronological order, pinned failures, earlier header above, and never shrinks", () => {
	let prevHeight = 0;
	for (let count = 1; count <= 12; count++) {
		const items: ListItem[] = Array.from({ length: count }, (_, i) => ({
			key: `c${i}`,
			state: i === 2 ? "error" : "ok",
			name: i % 2 === 0 ? "read" : "bash",
			target: `step-${i + 1}`,
			startMs: i * 100,
			endMs: i * 100 + (i === 0 ? 750 : 120),
			...(i === 2 ? { tag: { text: "failed", color: "error" }, note: { text: "step 3 failed", color: "error" } } : {}),
		}));
		const lines = plain(listLines(theme, items, { width: 90, indent: 4, nowMs: 2_000, motion: "full", compactAt: 3, noun: ["call", "calls"] }));
		assert.ok(lines.length >= prevHeight, `height shrank at count=${count}: ${prevHeight} -> ${lines.length}\n${lines.join("\n")}`);
		prevHeight = lines.length;
		if (count <= 3) {
			assert.ok(!lines.some((line) => line.includes("⋯")), `count=${count}: no earlier header`);
			const shownSteps = lines.filter((line) => /step-\d+/.test(line)).map((line) => Number(line.match(/step-(\d+)/)![1]));
			assert.deepEqual(shownSteps, Array.from({ length: count }, (_, i) => i + 1));
		} else {
			// Summary sits above shown calls and reports slowest hidden duration (step-1 = 750ms).
			assert.match(lines[0]!, /⋯ \d+ earlier · \d+ ok/, `count=${count}: ${lines[0]}`);
			assert.match(lines[0]!, /750ms$/, `count=${count}: ${lines[0]}`);
			const shownSteps = lines.slice(1).filter((line) => /step-\d+/.test(line) && !line.includes("╰")).map((line) => Number(line.match(/step-(\d+)/)![1]));
			// Strict chronological order.
			for (let i = 1; i < shownSteps.length; i++) {
				assert.ok(shownSteps[i]! > shownSteps[i - 1]!, `count=${count}: out of order ${shownSteps}`);
			}
			// Latest 3 calls always appear at the bottom.
			assert.deepEqual(shownSteps.slice(-3), [count - 2, count - 1, count], `count=${count}: latest 3`);
			// Failure at step-3 is pinned even after scrolling past the latest 3 window.
			assert.ok(shownSteps.includes(3), `count=${count}: failure step-3 pinned`);
			assert.ok(lines.some((line) => line.includes("╰ step 3 failed")), `count=${count}: failure note kept`);
		}
	}
	// Verify featuredItems directly on 12 items with failure at index 2.
	const twelve: ListItem[] = Array.from({ length: 12 }, (_, i) => ({
		key: String(i), state: i === 2 ? "error" : "ok", name: "read", target: `f${i}`, startMs: i * 10, endMs: i * 10 + 50,
	}));
	assert.deepEqual(
		featuredItems(twelve, 3),
		[false, false, true, false, false, false, false, false, false, true, true, true],
	);
});

test("hideThinkingBlock is directly authoritative with no startup-XOR, per-block click flips one block, and ctrl+t resets clicks", () => {
	const LONG = Array.from({ length: 8 }, (_, i) => `thought step ${i + 1}`).join("\n\n");
	const msg = { role: "assistant", content: [{ type: "thinking", thinking: LONG }, { type: "text", text: "Done." }], stopReason: "stop" } as never;
	const undo = installThinkingTail({
		mode: () => "tail",
		theme: () => undefined,
		gutter: () => true,
		summary: () => thoughtLabel(1_200),
	});
	try {
		// Starting with hideThinkingBlock === false renders FULL thinking immediately (no startup-XOR!).
		const visibleStart = new AssistantMessageComponent(msg, false);
		const fullStart = plain(visibleStart.render(80)).join("\n");
		assert.ok(fullStart.includes("thought step 1") && fullStart.includes("thought step 8"), `hide=false must render full:\n${fullStart}`);
		assert.ok(!fullStart.includes("∴ Thought"), `hide=false must not collapse:\n${fullStart}`);

		// Starting with hideThinkingBlock === true renders compact 1-line label.
		const hiddenStart = new AssistantMessageComponent(msg, true);
		const compactStart = plain(hiddenStart.render(80)).join("\n");
		assert.ok(compactStart.includes("∴ Thought for 1.2s"), `hide=true must render label:\n${compactStart}`);
		assert.ok(!compactStart.includes("thought step 1"), `hide=true must not render full:\n${compactStart}`);

		// Per-block click flips only the clicked block to full.
		const clickRow = plain(hiddenStart.render(80)).findIndex((line) => line.includes("∴ Thought"));
		hiddenStart.handleMouse({ type: "click", button: "left", x: 4, y: clickRow, width: 80, height: 10 } as never);
		assert.ok(plain(hiddenStart.render(80)).join("\n").includes("thought step 1"), "click opens single block");

		// Pressing ctrl+t to hide again resets the individual click override and aligns both replies.
		hiddenStart.setHideThinkingBlock(true);
		visibleStart.setHideThinkingBlock(true);
		assert.ok(!plain(hiddenStart.render(80)).join("\n").includes("thought step 1"), "ctrl+t resets click override");
		assert.ok(plain(visibleStart.render(80)).join("\n").includes("∴ Thought for 1.2s"), "ctrl+t compacts previously visible reply");

		// Pressing ctrl+t to show expands both replies in full.
		hiddenStart.setHideThinkingBlock(false);
		visibleStart.setHideThinkingBlock(false);
		assert.ok(plain(hiddenStart.render(80)).join("\n").includes("thought step 8"), "ctrl+t shows full");
		assert.ok(plain(visibleStart.render(80)).join("\n").includes("thought step 8"), "ctrl+t shows full");
	} finally {
		undo();
	}
});

test("state matrix: (folded on/off) x (ctrl+t hideThinkingBlock true/false) x (ctrl+o toolsExpanded true/false)", () => {
	const THINK_TOOL = "Inspecting alpha.ts before calling read.";
	const THINK_ALONE = "Reflecting alone before final answer.";
	const LIVE_THINK = Array.from({ length: 6 }, (_, i) => `LIVE line ${i + 1} with enough words to fill a line cleanly.`).join("\n\n");

	for (const folded of [false, true]) {
		for (const hideThinkingBlock of [true, false]) {
			for (const toolsExpanded of [false, true]) {
				for (const mode of ["tail", "collapsed"] as ThinkingMode[]) {
					let currentHide = hideThinkingBlock;
					let currentExpanded = toolsExpanded;
					let liveOpen = false;
					let view: FoldView | undefined;

					const undoThinking = installThinkingTail({
						mode: () => mode,
						theme: () => undefined,
						gutter: () => true,
						folds: (reply) => view?.foldsThinking(reply) ?? false,
						expands: (reply) => view?.expandsThinking(reply) ?? false,
						opens: (reply) => view?.opensThinking(reply) ?? false,
						summary: () => thoughtLabel(1_500),
						hidden: (hide) => { currentHide = hide; },
					});

					view = new FoldView({
						enabled: () => folded,
						theme: () => undefined,
						busy: () => true,
						now: () => 20_000,
						reduced: () => true,
						toolEndedAt: () => 3_000,
						thoughtMs: () => 1_500,
						nestedOf: () => undefined,
						animate() {},
						redraw() {},
						toolsExpanded: () => currentExpanded,
						thinkingVisible: () => !currentHide,
						liveOpen: (open) => { liveOpen = open; },
					});

					const chat = new Container();
					chat.addChild(new Spacer(1));
					chat.addChild(new UserMessageComponent("Check alpha.ts", getMarkdownTheme(), 1));

					// Group 1: tool group with thinking reply + tool row + visible answer reply
					const asking = new AssistantMessageComponent({
						role: "assistant",
						content: [{ type: "thinking", thinking: THINK_TOOL }, { type: "toolCall", id: "t1", name: "read", arguments: { path: "alpha.ts" } }],
						stopReason: "toolUse",
						usage: { output: 40 },
						timestamp: 1_000,
					} as never, currentHide);
					const readRow = new ToolExecutionComponent("read", "t1", { path: "alpha.ts" }, {}, undefined, ui as never, "/tmp");
					readRow.updateResult({ content: [{ type: "text", text: "export const alpha = 42;" }], isError: false });
					readRow.setExpanded(currentExpanded);
					const midReply = new AssistantMessageComponent({
						role: "assistant",
						content: [{ type: "text", text: "Read complete." }],
						stopReason: "stop",
						usage: { output: 20 },
						timestamp: 4_000,
					} as never, currentHide);

					// Group 2: thought-only group (thought then spoke)
					const aloneReply = new AssistantMessageComponent({
						role: "assistant",
						content: [{ type: "thinking", thinking: THINK_ALONE }, { type: "text", text: "Final summary." }],
						stopReason: "stop",
						usage: { output: 30 },
						timestamp: 6_000,
					} as never, currentHide);

					// Group 3: live streaming thinking reply
					const liveReply = new AssistantMessageComponent(undefined, currentHide);
					liveReply.updateContent({
						role: "assistant",
						content: [{ type: "thinking", thinking: LIVE_THINK }],
						timestamp: 8_000,
					} as never, true);

					chat.addChild(asking);
					chat.addChild(readRow);
					chat.addChild(midReply);
					chat.addChild(aloneReply);
					chat.addChild(liveReply);

					const undoFold = installFold(chat as unknown as Box, view, () => folded);
					try {
						const lines = plain(chat.render(100));
						const out = lines.join("\n");
						const label = `folded=${folded} hide=${hideThinkingBlock} tools=${toolsExpanded} mode=${mode}`;

						// Live thinking must never appear in both transcript and spinner tail.
						const spinnerTail = liveTailShown({
							hidesLiveThinking: true,
							folds: folded,
							thinking: mode,
							thinkingVisible: !currentHide,
							liveOpen,
						});
						const liveInline = out.includes("LIVE line");
						assert.ok(!(liveInline && spinnerTail), `${label}: live thinking duplicated in both transcript and spinner`);

						if (!hideThinkingBlock) {
							// ctrl+t visible: FULL thinking everywhere, including inside closed fold groups and thought-only groups!
							assert.ok(out.includes(THINK_TOOL), `${label}: tool group thinking must show in full\n${out}`);
							assert.ok(out.includes(THINK_ALONE), `${label}: thought-only thinking must show in full\n${out}`);
							assert.ok(out.includes("LIVE line 1") && out.includes("LIVE line 6"), `${label}: live thinking must show in full\n${out}`);
							assert.equal(spinnerTail, false, `${label}: spinner tail off when full thinking is inline`);
						} else {
							// hideThinkingBlock === true: compact thinking everywhere; ctrl+o must NOT hijack thinking into full!
							assert.ok(!out.includes(THINK_TOOL), `${label}: tool group thinking must stay compact\n${out}`);
							assert.ok(!out.includes(THINK_ALONE), `${label}: thought-only thinking must stay compact\n${out}`);
							assert.ok(!out.includes("LIVE line 1"), `${label}: live thinking must not be full\n${out}`);
							if (!folded) {
								assert.equal(spinnerTail, mode !== "collapsed", `${label}: unfolded live tail follows mode`);
							} else {
								assert.equal(spinnerTail, false, `${label}: folded closed live group uses fold line, not spinner tail`);
							}
						}

						if (folded) {
							if (toolsExpanded) {
								// ctrl+o opens tool groups so tool output shows.
								assert.ok(out.includes("export const alpha = 42;"), `${label}: ctrl+o opens tool group\n${out}`);
							} else {
								// Closed tool group hides tool rows even when ctrl+t shows thinking.
								assert.ok(!out.includes("export const alpha = 42;"), `${label}: closed tool group hides tool row\n${out}`);
							}
						}

						// Round-trip ctrl+t toggle inside folded mode: hide -> show -> hide restores folding cleanly.
						if (folded && hideThinkingBlock && !toolsExpanded && mode === "tail") {
							for (const reply of [asking, midReply, aloneReply, liveReply]) reply.setHideThinkingBlock(false);
							currentHide = false;
							const shown = plain(chat.render(100)).join("\n");
							assert.ok(shown.includes(THINK_TOOL) && shown.includes(THINK_ALONE), `ctrl+t on reveals thinking inside closed groups:\n${shown}`);
							assert.ok(!shown.includes("export const alpha = 42;"), `ctrl+t on keeps closed tool rows folded:\n${shown}`);

							for (const reply of [asking, midReply, aloneReply, liveReply]) reply.setHideThinkingBlock(true);
							currentHide = true;
							const refolded = plain(chat.render(100)).join("\n");
							assert.ok(!refolded.includes(THINK_TOOL) && !refolded.includes(THINK_ALONE), `ctrl+t off re-folds thinking cleanly:\n${refolded}`);

							// Direct click on the thought-only group explicitly opens that thought in full.
							const rendered = plain(chat.render(100));
							const thoughtY = rendered.findIndex((line) => line.includes("∴ Thought for 1.5s"));
							assert.ok(thoughtY >= 0, `thought-only line present:\n${rendered.join("\n")}`);
							chat.handleMouse({ type: "click", button: "left", x: 3, y: thoughtY, width: 100, height: rendered.length } as never);
							const clickedThought = plain(chat.render(100)).join("\n");
							assert.ok(clickedThought.includes(THINK_ALONE), `direct click opens thought-only group in full:\n${clickedThought}`);
							assert.ok(!clickedThought.includes(THINK_TOOL), `direct click does not open other groups:\n${clickedThought}`);
						}
					} finally {
						undoFold();
						undoThinking();
					}
				}
			}
		}
	}
});

test("single-tool open fold group with matching band summary renders slim non-redundant header instead of repeating phrase", () => {
	const h = harness();
	const calls = new NestedCalls(h.now);
	const kit = { ...h.kit, nestedCalls: (id: string) => calls.get(id) };
	const code = "await Promise.all([tools.read({ path: 'a.ts' }), tools.read({ path: 'b.ts' }), tools.bash({ command: 'ls' }), tools.bash({ command: 'pwd' })]);";
	const script = makeToolRow(codemodeRenderers(kit, { name: "codemode" }), { code }, "cm-1");
	for (const [id, name, args] of [
		["cm-1/1", "read", { path: "a.ts" }],
		["cm-1/2", "read", { path: "b.ts" }],
		["cm-1/3", "bash", { command: "ls" }],
		["cm-1/4", "bash", { command: "pwd" }],
	] as const) {
		calls.observe({ type: "tool_execution_start", toolCallId: id, parentToolCallId: "cm-1", toolName: name, args });
		h.advance(100);
		calls.observe({ type: "tool_execution_end", toolCallId: id, parentToolCallId: "cm-1", toolName: name, result: resultText("ok"), isError: false });
	}
	script.update({ executionStarted: true, isPartial: false, result: resultText("Script completed\nWall time 0.4 seconds\nOutput:\ndone") });

	// Wrap the rendered codemode row in a ToolRow-shaped component for FoldView.
	const toolComp: Component & { toolName: string; toolCallId: string; isPartial: boolean; args: unknown; result: { isError: boolean } } = {
		toolName: "codemode",
		toolCallId: "cm-1",
		isPartial: false,
		args: { code },
		result: { isError: false },
		render: (width: number) => [...script.raw(width)],
		invalidate() {},
	};
	const quietReply = {
		contentContainer: {},
		isStreaming: false,
		lastMessage: { content: [{ type: "toolCall" }], usage: { input: 12_000, output: 150 }, timestamp: 1_000 },
		render: () => [],
		invalidate() {},
	};

	let expanded = false;
	const view = new FoldView({
		enabled: () => true,
		theme: () => undefined,
		busy: () => false,
		now: () => 5_000,
		reduced: () => true,
		toolEndedAt: () => 5_000,
		thoughtMs: () => undefined,
		nestedOf: (id) => calls.get(id)?.calls,
		toolsExpanded: () => expanded,
		animate() {},
		redraw() {},
	});

	const chat = new Container();
	chat.children = [quietReply, toolComp];

	// Closed: shows the full summary phrase.
	const closed = plain(view.render(chat as unknown as Box, 100));
	assert.match(closed[1]!, /● Read 2 files, ran 2 commands, ↑12k ↓150 4\.0s/, closed.join("\n"));

	// Open via ctrl+o: slim header (╭─ + tokens/time) instead of repeating "Read 2 files, ran 2 commands".
	expanded = true;
	const opened = plain(view.render(chat as unknown as Box, 100));
	assert.match(opened[1]!, /^╭─ ↑12k ↓150 4\.0s$/, `expected slim header:\n${opened.join("\n")}`);
	const phraseHits = opened.filter((line) => line.includes("Read 2 files, ran 2 commands"));
	assert.equal(phraseHits.length, 1, `summary phrase must appear only once (on the codemode band), not duplicated:\n${opened.join("\n")}`);
	assert.match(opened.at(-1)!, /^╰─ close$/);
	assert.ok(view.render(chat as unknown as Box, 100).every((line) => visibleWidth(line) <= 100));

	// Clicking the slim top header closes the group again.
	const foldRow = (chat as unknown as Box).childLines!.children[0]! as FoldRow;
	assert.deepEqual(foldRow.handleMouse({ type: "click", button: "left", y: 1 } as never), { handled: true });
	const reclosed = plain(view.render(chat as unknown as Box, 100));
	assert.match(reclosed[1]!, /● Read 2 files, ran 2 commands/, reclosed.join("\n"));
});

test("closed fold groups surface crisp image badge counts for hidden tool results with images, and omit badge when open", () => {
	assert.equal(imageBadge(undefined), undefined);
	assert.equal(imageBadge(0), undefined);
	assert.equal(imageBadge(1), "1 image");
	assert.equal(imageBadge(2), "2 images");

	const makeRow = (id: string, images: number) => {
		const r = new ToolExecutionComponent("read", id, { path: `${id}.png` }, {}, undefined, ui as never, "/tmp");
		r.updateResult({
			content: [
				{ type: "text", text: `Read ${id}.png` },
				...Array.from({ length: images }, () => ({ type: "image" as const, data: "AA==", mimeType: "image/png" })),
			],
			isError: false,
		});
		return r;
	};

	// 1 image in a single tool call.
	let expanded = false;
	const view1 = new FoldView({
		enabled: () => true,
		theme: () => undefined,
		busy: () => false,
		now: () => 5_000,
		reduced: () => true,
		toolEndedAt: () => 2_000,
		thoughtMs: () => undefined,
		nestedOf: () => undefined,
		toolsExpanded: () => expanded,
		animate() {},
		redraw() {},
	});
	const chat1 = new Container();
	chat1.children = [makeRow("shot1", 1)];
	const closed1 = plain(view1.render(chat1 as unknown as Box, 100)).join("\n");
	assert.match(closed1, /● Read 1 file · 1 image/, closed1);

	// 3 images across 2 tool calls (1 + 2).
	const view2 = new FoldView({
		enabled: () => true,
		theme: () => undefined,
		busy: () => false,
		now: () => 5_000,
		reduced: () => true,
		toolEndedAt: () => 2_000,
		thoughtMs: () => undefined,
		nestedOf: () => undefined,
		toolsExpanded: () => expanded,
		animate() {},
		redraw() {},
	});
	const chat2 = new Container();
	chat2.children = [makeRow("shot1", 1), makeRow("shot2", 2)];
	const closed2 = plain(view2.render(chat2 as unknown as Box, 100)).join("\n");
	assert.match(closed2, /● Read 2 files · 3 images/, closed2);

	// When opened, the tool rows themselves are shown so the closed badge is omitted.
	expanded = true;
	const open2 = plain(view2.render(chat2 as unknown as Box, 100));
	assert.doesNotMatch(open2[1]!, /3 images/, `open header should not repeat hidden-image badge:\n${open2.join("\n")}`);
});
