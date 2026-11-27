/** Shared Markdown previews and per-message expansion for incoming agent mail. */
import { Markdown, truncateToWidth, wrapTextWithAnsi, type Component, type MarkdownTheme } from "@earendil-works/pi-tui";
import { ROW_MARGIN } from "./band.ts";
import type { BandTheme } from "./palette.ts";
import { bodyBackground, onBackground } from "./surface.ts";

export type MarkdownSource = () => MarkdownTheme | undefined;
export const markdownOf = (source: MarkdownSource | undefined): MarkdownTheme | undefined => {
	try { return source?.(); } catch { return undefined; }
};

/*
 * Mail comes from other sessions and subagents, so its Markdown is untrusted.
 * pi-tui's parser recurses per nesting level: 3,000 nested quotes overflow the
 * stack and 2,000 nested list items exhaust the heap, which no catch can stop.
 * Bodies past these limits are shown as plain text instead. Real mail is far
 * below them; they are set where parsing still takes a few milliseconds.
 */
const MARKDOWN_MAX_CHARS = 32_000;
const MARKDOWN_MAX_LINES = 800;
/** Blockquote markers or list indent levels (two columns each) at the start of a line. */
const MARKDOWN_MAX_DEPTH = 16;
/** The plain fallback keeps this much of a body; an expanded view shows at most MAX_EXPANDED_LINES. */
const PLAIN_MAX_CHARS = 64_000;
export const MAX_EXPANDED_LINES = 1_000;
/** Text sits under the band's title, which starts after the row's margin. */
const BODY_INDENT = 2 + ROW_MARGIN;
/**
 * Over this many characters, bodies that the last GRACE_FRAMES frames did not draw are let go
 * after a frame. Bodies drawn in them stay: fold mode draws every row on each frame, so a cache smaller than
 * one frame missed on every body, every frame. The count is the body text and its laid-out
 * rows with their color codes and padding: about 4 to 8 times the text (7.8 measured for
 * Markdown bodies with a preview and an expanded view). So it holds about 500,000 characters of text.
 */
const LAYOUT_BUDGET_CHARS = 4_000_000;
/**
 * Past this, bodies that this frame did not draw yet go at once, not after the frame. Bodies
 * that this frame drew never go during it, so one frame can hold more than this: else that frame
 * and each one after it would lay out every body again. Pi's own rows hold the same lines.
 */
const LAYOUT_HARD_CHARS = 64_000_000;
/** Where Pi keeps its active Theme. Pi hands renderers a Proxy to it, whose identity never changes. */
const PI_THEME = Symbol.for("@earendil-works/pi-coding-agent:theme");
/** A theme switch puts a new Theme there; Pi's own code highlighter checks the same identity. */
const activePiTheme = (): unknown => (globalThis as Record<symbol, unknown>)[PI_THEME];
/** A frame can draw only some bodies (an overlay over cached rows); the others wait this many frames. */
const GRACE_FRAMES = 8;
/** Layouts of one body kept, for its last widths and colors. */
const LAYOUTS_PER_BODY = 4;

/** Whether `text` is small and shallow enough to hand to the Markdown parser. */
export function markdownIsSafe(text: string): boolean {
	if (text.length > MARKDOWN_MAX_CHARS) return false;
	let lines = 0;
	for (const line of text.split("\n")) {
		if (++lines > MARKDOWN_MAX_LINES) return false;
		const prefix = /^[\s>]*/.exec(line)![0];
		const quotes = prefix.split(">").length - 1;
		const indent = prefix.replace(/>/g, "").replace(/\t/g, "  ").length;
		if (quotes > MARKDOWN_MAX_DEPTH || indent > MARKDOWN_MAX_DEPTH * 2) return false;
	}
	return true;
}

interface Layout {
	readonly theme: BandTheme;
	/** Pi's Theme behind `theme` when the layout was made. */
	readonly active: unknown;
	readonly markdown: boolean;
	readonly lines: readonly string[];
	/** Finished rows by width, preview limit and background: padding and backgrounds cost as much as parsing on long bodies. */
	readonly framed: Map<string, readonly string[]>;
	chars: number;
}
interface Body {
	readonly text: string;
	/** The frame that last drew it. */
	seen: number;
	chars: number;
	/** By inner width and color, oldest use first. */
	readonly layouts: Map<string, Layout>;
}
/** By body text, so no key string is built for each lookup. Oldest use first. */
const bodies = new Map<string, Body>();
const cache = { chars: 0, frame: 0, ending: false };
const charsOf = (lines: readonly string[]) => lines.reduce((sum, line) => sum + line.length, 0);

function grow(body: Body, layout: Layout | undefined, chars: number): void {
	if (layout) layout.chars += chars;
	body.chars += chars;
	cache.chars += chars;
}

/** Lets go of the oldest bodies that the last `frames` frames did not draw, until the cache holds `limit` or less. */
function evict(limit: number, frames: number): void {
	for (const [text, body] of bodies) {
		// Bodies are in order of use: from here on, all were drawn in those frames.
		if (cache.chars <= limit || body.seen > cache.frame - frames) break;
		bodies.delete(text);
		cache.chars -= body.chars;
	}
}

/** Marks a body as drawn in this frame, and on the first one of a frame, sets up its end. */
function touch(body: Body): void {
	bodies.delete(body.text);
	bodies.set(body.text, body);
	body.seen = cache.frame;
	if (cache.ending) return;
	cache.ending = true;
	// Pi draws a frame in one synchronous pass, so this runs once the frame is done.
	setImmediate(() => {
		cache.ending = false;
		evict(LAYOUT_BUDGET_CHARS, GRACE_FRAMES);
		cache.frame++;
	});
}

/** For tests: the bodies kept and the characters they hold. */
export const layoutCacheSize = () => ({ bodies: bodies.size, chars: cache.chars });

/** Pi redraws every frame; parsing and highlighting a long body each time stalls typing. */
function layout(theme: BandTheme, text: string, inner: number, color: string, markdown: MarkdownTheme | undefined, paint: (key: string, value: string) => string): { body: Body; layout: Layout } {
	let body = bodies.get(text);
	if (!body) {
		body = { text, seen: cache.frame, chars: 0, layouts: new Map() };
		grow(body, undefined, text.length);
	}
	touch(body);
	const key = `${inner}\u0000${color}`;
	const cached = body.layouts.get(key);
	// Pi builds a new Markdown theme object per call, always from the active Theme, so the
	// active Theme's identity (a theme switch puts a new one) is what invalidates a layout.
	// A theme object that is not Pi's Proxy is compared as itself.
	const active = activePiTheme();
	if (cached && cached.theme === theme && cached.active === active && cached.markdown === !!markdown) {
		if (body.layouts.size > 1) {
			body.layouts.delete(key);
			body.layouts.set(key, cached);
		}
		return { body, layout: cached };
	}
	if (cached) {
		body.layouts.delete(key);
		grow(body, undefined, -cached.chars);
	}
	const lines = render(text, inner, color, markdown, paint);
	const entry: Layout = { theme, active, markdown: !!markdown, lines, framed: new Map(), chars: 0 };
	body.layouts.set(key, entry);
	grow(body, entry, charsOf(lines));
	for (const [old, oldest] of body.layouts) {
		if (body.layouts.size <= LAYOUTS_PER_BODY) break;
		body.layouts.delete(old);
		grow(body, undefined, -oldest.chars);
	}
	if (cache.chars > LAYOUT_HARD_CHARS) evict(LAYOUT_HARD_CHARS, 1);
	return { body, layout: entry };
}

function render(text: string, inner: number, color: string, markdown: MarkdownTheme | undefined, paint: (key: string, value: string) => string): string[] {
	const plain = (note: boolean) => [
		...(note ? [paint("dim", "shown as plain text (too large or deeply nested for Markdown)")] : []),
		...wrapTextWithAnsi(text.slice(0, PLAIN_MAX_CHARS), inner).map((line) => paint(color, line)),
		...(text.length > PLAIN_MAX_CHARS ? [paint("dim", `… ${text.length - PLAIN_MAX_CHARS} more characters not shown`)] : []),
	];
	if (!markdown) return plain(false);
	if (!markdownIsSafe(text)) return plain(true);
	try {
		return new Markdown(text, 0, 0, markdown, { color: (line: string) => paint(color, line) }).render(inner).map((line) => line.trimEnd());
	} catch {
		return plain(false);
	}
}

/**
 * `null` shows the whole body, up to MAX_EXPANDED_LINES; a preview keeps enough room for its expansion hint.
 * A `null` background leaves the terminal's own.
 */
export function messageBody(theme: BandTheme, width: number, text: string, color: string, limit: number | null, markdown?: MarkdownTheme, background: string | null | undefined = bodyBackground(theme)): string[] {
	const trimmed = text.replace(/\r/g, "").trim();
	if (!trimmed) return [];
	const paint = (key: string, value: string) => {
		try { return theme.fg(key, value); } catch { return value; }
	};
	const pad = " ".repeat(Math.min(BODY_INDENT, Math.max(0, width - 1)));
	const inner = Math.max(1, width - pad.length);
	const { body, layout: entry } = layout(theme, trimmed, inner, color, markdown, paint);
	const frameKey = `${width}\u0000${limit}\u0000${background}`;
	const framed = entry.framed.get(frameKey);
	if (framed) return [...framed];
	const all = entry.lines;
	const shown = all.slice(0, limit ?? MAX_EXPANDED_LINES);
	const lines = shown.map((line) => pad + truncateToWidth(line, inner, "…"));
	const hidden = all.length - shown.length;
	const count = `${hidden}${shown.length > 0 ? " more" : ""} line${hidden === 1 ? "" : "s"}`;
	// Past the expanded cap a click would only collapse the body, so don't offer one.
	const hint = limit === null ? `… ${count} not shown` : `… ${count} (click to show)`;
	if (hidden > 0) lines.push(pad + truncateToWidth(paint("dim", hint), inner, "…"));
	const result = onBackground(lines, width, background ?? undefined);
	entry.framed.set(frameKey, result);
	grow(body, entry, charsOf(result));
	if (cache.chars > LAYOUT_HARD_CHARS) evict(LAYOUT_HARD_CHARS, 1);
	return [...result];
}

export const expansionMemory = () => ({ overrides: new WeakMap<object, boolean>(), seen: new WeakMap<object, boolean>() });

/** Click overrides belong to the original message; ctrl+o resets them when its global flag changes. */
export function expandable(render: (width: number, expanded: boolean) => string[], globalExpanded: boolean, key: object, memory: ReturnType<typeof expansionMemory>): Component {
	if (memory.seen.get(key) !== globalExpanded) {
		memory.overrides.delete(key);
		memory.seen.set(key, globalExpanded);
	}
	const expanded = () => memory.overrides.get(key) ?? globalExpanded;
	return {
		render: (width: number) => render(Math.max(1, width), expanded()),
		invalidate: () => {},
		handleMouse: (event: { type: string; button: string }) => {
			if (event.type !== "click" || event.button !== "left") return undefined;
			memory.overrides.set(key, !expanded());
			return { handled: true };
		},
	} as Component;
}
