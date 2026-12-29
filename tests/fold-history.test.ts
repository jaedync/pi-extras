/** Edit old rows while a reply streams. Subclasses take the polling path so
 * the same events exercise both the Pi change notifications and the fallback. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { AssistantMessageComponent, initTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text, type Component } from "@earendil-works/pi-tui";
import { FoldView, type Box, type FoldTheme } from "../lib/fold/transcript.ts";

initTheme("dark");

class Notice {
	lines: string[] = [];
	render() { return this.lines; }
	invalidate() {}
}

test("an old row can reuse its own lines array, change height, and split a settled run", () => {
	const view = new FoldView({
		enabled: () => true, busy: () => false, reduced: () => true, theme: () => undefined, now: () => 10_000,
		thoughtMs: () => undefined, toolEndedAt: () => undefined, nestedOf: () => undefined, animate() {}, redraw() {},
	});
	const call = (id: string) => ({ toolName: "read", toolCallId: id, isPartial: false, render: () => [id], invalidate() {} });
	const spacer = new Spacer(1);
	const notice = new Notice();
	const chat = new Container() as unknown as Box;
	chat.children = [call("a"), notice, call("b"), spacer];
	const draw = () => {
		const lines = view.render(chat, 80);
		assert.deepEqual(lines, chat.childLines!.parts.flat());
		return lines;
	};
	assert.deepEqual(draw(), ["", "● Read 2 files", ""]);
	notice.lines.push("first");
	assert.deepEqual(draw(), ["", "● Read 1 file", "first", "", "● Read 1 file", ""]);
	notice.lines[0] = "later";
	assert.equal(draw()[2], "later");
	spacer.setLines(2);
	assert.equal(draw().length, 7);
	notice.lines.length = 0;
	assert.deepEqual(draw(), ["", "● Read 2 files", "", ""]);
});

function fixture(seed: number, poll: boolean) {
	const Reply = poll ? class extends AssistantMessageComponent {} : AssistantMessageComponent;
	const Tool = poll ? class extends ToolExecutionComponent {} : ToolExecutionComponent;
	const pick = (n: number) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) * n / 2 ** 32) | 0;
	const chat = new Container() as unknown as Box;
	const ended = new Map<string, number>();
	const nested = [{ name: "read", args: '{"path":"nested.ts"}', status: "done" }];
	const calls: boolean[][] = [];
	let width = 90, now = 12_000;
	let busy = true, expanded = false, show = false;
	let theme: FoldTheme | undefined;
	const view = new FoldView({
		enabled: () => true, busy: () => busy, reduced: () => false, theme: () => theme, now: () => now, redraw() {},
		thoughtMs: () => 600, toolEndedAt: (id) => ended.get(id), nestedOf: (id) => id === "0" ? nested : undefined,
		liveRow: (width) => [`live ${width}`], liveOpen: (open) => calls.push([open]), animate: (live, row) => calls.push([live, row]),
		...(seed % 2 ? { toolsExpanded: () => expanded, thinkingVisible: () => show } : {}),
	});
	const message = (text: string, think = false) => ({
		role: "assistant", timestamp: 1000, usage: { input: 700, output: 40 }, stopReason: "stop",
		content: [...(think ? [{ type: "thinking", thinking: "plan" }] : []), text ? { type: "text", text } : { type: "toolCall", name: "read" }],
	} as never);
	const notice = new Notice();
	const tools: ToolExecutionComponent[] = [];
	const replies: AssistantMessageComponent[] = [];
	for (let i = 0; i < 8; i++) {
		const reply = new Reply(message("", i % 2 === 1), true);
		const tool = new Tool("read", String(i), { path: `${i}.ts` }, {}, undefined, { requestRender() {} } as never, "/tmp");
		tool.updateResult({ content: [{ type: "text", text: "ok" }], isError: false });
		ended.set(String(i), 3000);
		const answer = new Reply(message(`answer ${i}`), true);
		chat.children.push(reply, tool, new Spacer(1), answer);
		tools.push(tool);
		replies.push(reply, answer);
	}
	chat.children.splice(1, 0, notice);
	const live = new Reply(undefined, true);
	chat.children.push(live);
	const extra = (): Component => pick(2) ? new Text("note", 0, 0) : new Reply(message(pick(2) ? "insert" : "", true), true);
	const id = (component: Component) => chat.children.includes(component) ? chat.children.indexOf(component) : component.constructor.name;
	return (step: number) => {
		calls.length = 0;
		now += 61;
		const index = pick(4);
		const tool = tools[index]!;
		const reply = replies[pick(8)]!;
		const at = 2 + pick(chat.children.length - 3);
		switch (pick(22)) {
			case 0: tool.updateResult({ content: [{ type: "text", text: `result ${step}` }], isError: !!pick(2) }, !pick(4)); break;
			case 1: ended.set(String(index), now - pick(5000)); break;
			case 2: tool.setExpanded(!!pick(2)); break;
			case 3: reply.updateContent(message(pick(2) ? `word ${step}` : "", !!pick(2)), !pick(4)); break;
			case 4: nested[0]!.status = pick(2) ? "error" : "running"; break;
			case 5: busy = !busy; break;
			case 6: width = 25 + pick(80); break;
			case 7: theme = { fg: (_, text) => `\x1b[3${step % 7}m${text}\x1b[0m` }; break;
			case 8: expanded = !expanded; break;
			case 9: show = !show; for (const row of replies) row.setHideThinkingBlock(!show); break;
			case 10: notice.lines = pick(2) ? [`notice ${step}`] : []; break;
			case 11: chat.children.splice(at, 0, extra()); break;
			case 12: if (chat.children.length > 20) chat.children.splice(at, 1); break;
			case 13: chat.children[at] = extra(); break;
			case 14: view.invalidate(); break;
			case 15: tool.updateArgs({ path: `path${step}` }); break;
			case 16: {
				const headers = chat.childLines?.children.filter((c) => c.constructor.name === "FoldRow") ?? [];
				headers[pick(headers.length)]?.handleMouse?.({ type: "click", button: "left", y: 1 } as never);
				break;
			}
		}
		live.updateContent(message(step % 9 ? `word ${step}` : "", step % 3 === 0), busy);
		const lines = view.render(chat, width);
		const layout = chat.childLines!;
		const children = layout.children.map((child) => {
			const placed = child as Component & { child?: Component; dx?: number; dy?: number };
			return placed.child ? [id(placed.child), placed.dx, placed.dy] : id(child);
		});
		now += 60;
		return { lines, children, width: layout.width, parts: layout.parts, calls, moved: view.moved() };
	};
}

test("edits anywhere in folded history agree with polling each row", () => {
	for (const seed of [71, 92, 19, 42]) {
		const cached = fixture(seed, false);
		const polled = fixture(seed, true);
		for (let i = 0; i < 100; i++) assert.deepEqual(cached(i), polled(i), `seed ${seed}, step ${i}`);
	}
});
