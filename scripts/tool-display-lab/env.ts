/**
 * Offline stage for Tool Display rows: Pi's real quiet theme and highlighter,
 * a hand-driven clock, nested-call records, and a stand-in for Pi's tool row
 * (call slot, then result slot) that draws through the real renderers.
 * Used by scenes.ts (captures) and bench.ts (render cost). Not shipped.
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { highlightCode } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AnimationClock, type Timers } from "../../lib/band/clock.ts";
import type { Kit, RenderContext } from "../../lib/tool-display/kit.ts";
import { NestedCalls } from "../../lib/tool-display/nested.ts";

const root = resolve(import.meta.dirname, "../..");
// Pi exports only initTheme; its theme module is the same file the package index loads, so this sets Pi's own theme.
const themeModule = await import(pathToFileURL(resolve(root, "node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js")).href) as {
	loadThemeFromPath(path: string, mode?: string): import("@earendil-works/pi-coding-agent").Theme;
	setThemeInstance(theme: unknown): void;
};
export const theme = themeModule.loadThemeFromPath(resolve(root, "themes/quiet.json"), "truecolor");
themeModule.setThemeInstance(theme);

export function stage(start = 1_000_000) {
	let now = start;
	let frame: (() => void) | undefined;
	const timers: Timers = { setInterval: (fn) => { frame = fn; return 1; }, clearInterval: () => { frame = undefined; } };
	const clock = new AnimationClock(timers);
	const nested = new NestedCalls(() => now);
	const kit: Kit = {
		moreHint: () => "ctrl+o to expand",
		highlight: (code, lang) => highlightCode(code, lang),
		language: () => "javascript",
		diff: (diff) => diff,
		fileUrl: () => undefined,
		now: () => now,
		motion: () => "full",
		chains: () => true,
		streaming: () => false,
		busy: () => true,
		clock,
		chainRun: () => undefined,
		nestedCalls: (id) => nested.get(id),
		watchNested: (id, invalidate) => nested.watch(id, invalidate),
		openPopup: () => true,
	};
	return {
		kit, nested, clock,
		now: () => now,
		at: (ms: number) => { now = start + ms; },
		advance: (ms: number) => { now += ms; },
		tick: () => frame?.(),
		/** A nested call starts at `ms` after the stage's start. */
		start(parent: string, id: string, name: string, args: unknown, ms: number) {
			now = start + ms;
			nested.observe({ type: "tool_execution_start", toolCallId: id, parentToolCallId: parent, toolName: name, args });
		},
		end(parent: string, id: string, name: string, ms: number, output: string, isError = false) {
			now = start + ms;
			nested.observe({ type: "tool_execution_end", toolCallId: id, parentToolCallId: parent, toolName: name, result: { content: [{ type: "text", text: output }] }, isError });
		},
	};
}

export type Renderers = {
	renderCall(args: unknown, theme: unknown, context: RenderContext): Component;
	renderResult(result: unknown, options: { expanded: boolean; isPartial: boolean }, theme: unknown, context: RenderContext): Component;
};

export interface RowUpdate extends Partial<RenderContext> { result?: unknown }

/** Pi's tool row in miniature: the call slot, then the result slot once there is a result. */
export function toolRow(renderers: Renderers, args: unknown, toolCallId: string) {
	const state: Record<string, unknown> = {};
	let call: Component | undefined;
	let result: Component | undefined;
	let last: RowUpdate = {};
	const context = (over: Partial<RenderContext>, component: unknown): RenderContext => ({
		args, toolCallId, state, lastComponent: component, cwd: "/home/user/dev/project", executionStarted: false, argsComplete: true,
		isPartial: true, expanded: false, isError: false, invalidate: () => update(last), ...over,
	});
	function update(over: RowUpdate = {}) {
		last = over;
		const { result: value, ...rest } = over;
		call = renderers.renderCall(args, theme, context(rest, call));
		if (value !== undefined) result = renderers.renderResult(value, { expanded: rest.expanded ?? false, isPartial: rest.isPartial ?? true }, theme, context(rest, result));
	}
	const component: Component = {
		render: (width) => [...(call?.render(width) ?? []), ...(result?.render(width) ?? [])],
		invalidate: () => { call?.invalidate(); result?.invalidate(); },
	};
	return { update, component, render: (width: number) => component.render(width) };
}

/** A finished assistant reply with these parts, as Pi stores one. */
export function assistantMessage(content: AssistantMessage["content"], output: number): AssistantMessage {
	return {
		role: "assistant", content, api: "anthropic-messages", provider: "anthropic", model: "lab", stopReason: "stop", timestamp: 1_000,
		usage: { input: 0, output, cacheRead: 0, cacheWrite: 0, totalTokens: output, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	};
}

export const text = (value: string, details?: unknown) => ({ content: [{ type: "text", text: value }], details });
