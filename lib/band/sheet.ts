/**
 * The full-screen view a click on a row opens: a tool call, a shell job or a
 * subagent, drawn over the whole terminal. A title bar says what it is and
 * holds copy buttons and a close button. Under it sit the lines that stay
 * put: the row's live band, its facts, the command or task. Then comes the
 * output or transcript, which scrolls, shows a scrollbar when it overflows
 * and follows the end while the thing runs. Last come any composer and a
 * footer of keys.
 *
 * It covers everything, so nothing outside it can be clicked: Esc, q or the
 * close button closes it. While something else has the keyboard (a prompt
 * Pi shows in the editor's place, Pi's search) it draws nothing, so that
 * thing is seen rather than answered blind; Pi hands the keyboard back when
 * it is done, and the view returns. A press on text is left to Pi, whose selection
 * copies whole screen rows, so the view draws no side borders, and its
 * scrollbar is colored spaces rather than glyphs: a copied line ends in
 * spaces, which the copy trims. The content knows nothing about the frame: a source
 * supplies each part, read again every frame so a running call stays live.
 *
 * A source can drop the band, head and rule to read as a plain conversation
 * (the agent inspector), and can set one ground color for the whole view so
 * it doesn't read as main's transcript.
 */
import {
	decodeKittyPrintable, getCapabilities, getImageDimensions, Image, matchesKey,
	stripTerminalSequences, truncateToWidth, visibleWidth,
	type Component, type Focusable, type OverlayOptions, type TuiMouseEvent, type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { paintFg } from "./band.ts";
import { everyFrame } from "./clock.ts";
import { bgSgr, mix, parseAnsiColor, type Rgb } from "./color.ts";
import { OnScreen, type OverlayPresence, type OverlayStack, type ShownOverlay } from "./modal.ts";
import { paletteFrom, type BandTheme } from "./palette.ts";
import { bodyBackground, onBackground, panelBackground } from "./surface.ts";

export interface SheetKey {
	readonly key: string;
	readonly label: string;
}

export interface SheetTab {
	readonly key: string;
	readonly label: string;
	readonly badge?: string;
	readonly active?: boolean;
}

export interface SheetImage {
	readonly id?: string;
	readonly line: number;
	readonly data: string;
	readonly mimeType: string;
	readonly filename?: string;
	readonly label?: string;
	readonly maxHeightRows?: number;
}

export interface SheetCopy {
	/** The button's words, e.g. `copy output`. */
	readonly label: string;
	/** A letter that copies it too, when the view isn't typing. */
	readonly key?: string;
	/** What it copies; undefined while there is nothing yet. */
	readonly text: () => string | undefined;
}

export interface SheetSource {
	/** Called at the start of every frame, before any part is read: a place to pick up new state. */
	frame?(): void;
	/** What this is, bold at the left of the title bar: `bash · 3 commands`, `Shell job`. */
	title(): string;
	/** The row's live band, across the full width under the title bar; none when absent. */
	band?(width: number): string;
	/** Optional 1-line horizontal tab bar drawn directly under the band. */
	tabs?(): readonly SheetTab[];
	/** Pick a tab by index from the horizontal tab bar or keyboard shortcut; true when handled. */
	pickTab?(index: number): boolean;
	/** Lines that stay put under the band (facts, the command, steps, a task), at most `rows`. */
	head(width: number, rows: number): string[];
	/** A click on a head line, counted from 0; true when it did something. */
	pick?(line: number): boolean;
	/** The label on the rule above the body: `output`, `output of 2 · npm test`. No rule when absent. */
	bodyLabel?(): string;
	/** Every body line, styled and wrapped to `width`. */
	body(width: number): string[];
	/** Optional inline images anchored at body line indices. */
	images?(innerWidth: number, viewportRows: number): readonly SheetImage[] | undefined;
	/** Names what the body shows; when it changes (another step), the view goes back to following the end. */
	bodyKey?(): unknown;
	/** A click on a body line, counted from the body's first line; true when it did something. */
	pickBody?(line: number): boolean;
	/** A click on the body for components drawn in it: `y` counts from the body's first line, `x` from where its lines start. */
	bodyMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined;
	/**
	 * Body lines to keep in view, such as a selected item. While a source names
	 * some, its body stays put instead of following the end, and scrolls only
	 * as far as it must when they change.
	 */
	focus?(): { readonly line: number; readonly rows: number } | undefined;
	/** Lines between the body and the footer, e.g. a composer. */
	foot?(width: number): string[];
	copies?(): readonly SheetCopy[];
	/** The footer's keys, most important first; ones that don't fit are dropped from the end. */
	keys(): readonly SheetKey[];
	/** A message that stands in for the keys for a while. */
	notice?(): { readonly text: string; readonly color: string } | undefined;
	/** Whether the view redraws every frame, as it does while its call runs. */
	live(): boolean;
	/** Offered every key first (steps, typing); true when it used the key. */
	key?(data: string): boolean;
	/** Letters are text for the view, so q, j, k, g, G and the copy letters are not shortcuts. */
	readonly typing?: boolean;
	/** The title's color, when it isn't the tool color: a theme key or `#rrggbb` (an agent's provider color). */
	titleColor?(): string;
	/** A styled line that takes the title's place, cut to `width`, such as an agent's live row. */
	titleLine?(width: number): string;
	/** One color the whole view sits on; the title bar and footer sit a step above it. */
	ground?(): Rgb | undefined;
	/** Body and foot lines bring their own margins, as Pi's chat components do, so the view adds none. */
	readonly flush?: boolean;
}

export interface SheetTheme extends BandTheme {
	bold(text: string): string;
}

interface OverlayLayoutLike {
	readonly entry?: { readonly component?: unknown };
	readonly row: number;
	readonly col: number;
	readonly width: number;
	readonly height: number;
}

export interface SheetTui extends OverlayStack {
	requestRender(): void;
	terminal: { rows: number; columns: number; write?(data: string): void };
}

export interface SheetOptions {
	readonly copy?: (text: string) => Promise<unknown>;
}

export const COPIED = "✓ copied";
export const COPIED_MS = 1_500;
export const NOTICE_MS = 4_000;
/** Where Pi puts an overlay that covers the terminal. */
export const SHEET_OVERLAY: OverlayOptions = { anchor: "top-left", width: "100%", maxHeight: "100%", margin: 0 };
// The head never takes more than this, so a long script can't push the output away.
const HEAD_MAX = 12;
const MIN_BODY = 3;
const GAP = "   ";
const CLOSE = "✕";
// How far a ground's bars lean toward the muted text color, so they read as frame.
const GROUND_BAR_LIFT = 0.08;
// Below these heights the title bar, then the footer, then the rule give their row to the body.
const TITLE_ROWS = 8;
const FOOTER_ROWS = 5;
const RULE_ROWS = 4;
const TAB_SEP = " │ ";
const TAB_SEP_WIDTH = 3;
const IMAGE_CACHE_MAX = 32;
const KITTY_PREFIX = "\x1b_G";
const ITERM2_PREFIX = "\x1b]1337;File=";
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const UNSAFE_TERMINAL_CHARS = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const EXTRA_SEQUENCES = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)|\x1b[PX^_][^\x1b]*(?:\x1b\\|$)|\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|\x9d[^\x07\x9c]*(?:\x07|\x9c|$)|[\x90\x98\x9e\x9f][^\x9c]*(?:\x9c|$)/g;

interface PlacedGraphicSpan {
	readonly row: number;
	readonly startRow: number;
	readonly endRow: number;
	readonly rawLine: string;
}

function isGraphicLine(line: string): boolean {
	return line.includes(KITTY_PREFIX) || line.includes(ITERM2_PREFIX);
}

/** Strips 7-bit ANSI/OSC/APC/DCS/CSI sequences, 8-bit C1 sequences, control bytes, and bidi overrides. */
function sanitizeSheetText(text: string): string {
	return stripTerminalSequences(text.replace(EXTRA_SEQUENCES, ""))
		.replace(/[\r\n\t]+/g, " ")
		.replace(UNSAFE_TERMINAL_CHARS, "")
		.trim();
}

/** Validates image data as strict base64 so untrusted payloads cannot inject terminal escape sequences. */
function sanitizeImageBase64(data: string): string | undefined {
	const compact = data.replace(/[ \t\r\n]+/g, "");
	if (compact.length === 0 || compact.length % 4 !== 0 || !BASE64_PATTERN.test(compact)) return undefined;
	return compact;
}

type CompositeOverlaysFn = (this: object, lines: string[], termWidth: number, termHeight: number) => string[];

/** What the patch asks of a sheet, which can come from another extension's copy of this module and so of another `Sheet` class. */
type PatchedSheet = Pick<Sheet, "isEvicted" | "dispose" | "graphicScreenSpans">;

interface CompositePatchState {
	readonly orig: CompositeOverlaysFn;
	readonly hadOwn: boolean;
	readonly sheets: Set<PatchedSheet>;
}

// On the TUI and keyed globally, so every copy of this module that Pi loads uses the one patch.
const COMPOSITE_PATCH = Symbol.for("pi-extras.sheet-composite.v1");

function installOverlayImagePassThrough(tui: SheetTui, sheet: PatchedSheet): () => void {
	const existingFn: unknown = Reflect.get(tui, "compositeOverlays");
	if (typeof existingFn !== "function") return () => {};
	const existing = Reflect.get(tui, COMPOSITE_PATCH) as CompositePatchState | undefined;
	const state: CompositePatchState = existing ?? {
		orig: existingFn as CompositeOverlaysFn,
		hadOwn: Object.prototype.hasOwnProperty.call(tui, "compositeOverlays"),
		sheets: new Set(),
	};
	state.sheets.add(sheet);
	if (!existing) {
		const { orig } = state;
		const patched: CompositeOverlaysFn = function patchedCompositeOverlays(this: object, lines: string[], termWidth: number, termHeight: number): string[] {
			const out = orig.call(this, lines, termWidth, termHeight);
			// Dispose static sheets evicted by Pi without close() so the set of sheets and the Kitty IDs never leak.
			for (const tracked of [...state.sheets]) {
				if (tracked.isEvicted()) tracked.dispose();
			}
			if (state.sheets.size === 0) return out;
			const layouts: unknown = Reflect.get(this, "renderedOverlayLayouts");
			if (!Array.isArray(layouts) || layouts.length === 0) return out;
			const viewportStart = Math.max(0, out.length - termHeight);
			for (let li = 0; li < layouts.length; li++) {
				const layout = layouts[li] as OverlayLayoutLike | undefined;
				const shown = [...state.sheets].find((item) => item === layout?.entry?.component);
				if (!layout || !shown) continue;
				if (layout.col !== 0 || layout.width !== termWidth) continue;
				const graphicSpans = shown.graphicScreenSpans();
				if (graphicSpans.length === 0) continue;
				for (const span of graphicSpans) {
					if (span.row < 0 || span.row >= layout.height) continue;
					const startScreen = layout.row + span.startRow;
					const endScreen = layout.row + span.endRow;
					let covered = false;
					for (let lj = li + 1; lj < layouts.length; lj++) {
						const above = layouts[lj] as OverlayLayoutLike | undefined;
						if (above && above.width > 0 && above.height > 0 && endScreen > above.row && startScreen < above.row + above.height) {
							covered = true;
							break;
						}
					}
					const outIdx = viewportStart + layout.row + span.row;
					if (outIdx < 0 || outIdx >= out.length) continue;
					if (covered) {
						const cur = out[outIdx];
						if (cur && isGraphicLine(cur)) {
							const kittyIdVal = /(?:,|;)i=(\d+)(?=[,;])/.exec(span.rawLine)?.[1];
							const kittyIdRe = kittyIdVal !== undefined ? new RegExp(`[,;]i=${kittyIdVal}(?:[,;])`) : undefined;
							const itermSeq = /\x1b\]1337;File=[^\x07\x1b]*(?:\x07|\x1b\\)?/.exec(span.rawLine)?.[0];
							out[outIdx] = cur.replace(/(?:\x1b\[\d+A)?(?:\x1b_G[^\x1b]*(?:\x1b\\|$)(?:\x1b_Gm=[01];[^\x1b]*(?:\x1b\\|$))*|\x1b\]1337;File=[^\x07\x1b]*(?:\x07|\x1b\\|$))/g, (m) => {
								const body = m.replace(/^\x1b\[\d+A/, "");
								const isKittyMatch = kittyIdRe !== undefined && body.startsWith("\x1b_G")
									&& (kittyIdRe.test(body) || /^\x1b_Gm=[01];/.test(body));
								const isItermMatch = itermSeq !== undefined && body.startsWith("\x1b]1337;File=")
									&& (body === itermSeq || (!body.endsWith("\x07") && !body.endsWith("\x1b\\") && itermSeq.startsWith(body)));
								const belongsToSheet = isKittyMatch || isItermMatch || (kittyIdRe === undefined && itermSeq === undefined);
								return belongsToSheet ? " ".repeat(visibleWidth(m)) : m;
							});
						}
						continue;
					}
					out[outIdx] = span.rawLine;
				}
			}
			return out;
		};
		Reflect.set(tui, "compositeOverlays", patched);
		Reflect.set(tui, COMPOSITE_PATCH, state);
	}
	return () => {
		if (!state.sheets.delete(sheet) || state.sheets.size > 0) return;
		// Pi's Proxy for its TUI drops these deletes. The patch then stays there with nothing to do, and the next sheet
		// finds it in its slot instead of putting another over it.
		if (state.hadOwn) Reflect.set(tui, "compositeOverlays", state.orig);
		else Reflect.deleteProperty(tui, "compositeOverlays");
		Reflect.deleteProperty(tui, COMPOSITE_PATCH);
	};
}

type Hover = { kind: "copy"; index: number } | { kind: "close" } | { kind: "bar" } | { kind: "tab"; index: number } | null;
interface Hits {
	title: number;
	buttons: { x0: number; x1: number; index: number }[];
	close: [number, number] | null;
	tabRow: number;
	tabs: { x0: number; x1: number; index: number }[];
	tabPrev: [number, number, number] | null;
	tabNext: [number, number, number] | null;
	headTop: number;
	headRows: number;
	bodyTop: number;
	bodyRows: number;
	bodyLeft: number;
	bodyWidth: number;
	bar: number;
	thumb: { top: number; height: number } | null;
}

interface CachedSheetImage {
	readonly image: Image | null;
	readonly lines: readonly string[];
	readonly hasGraphic: boolean;
	readonly protocol: "kitty" | "iterm2" | null;
	readonly dimsText: string;
}

interface PlacedImage {
	readonly startRow: number;
	readonly endRow: number;
	readonly imageId: number | undefined;
	readonly protocol: "kitty" | "iterm2";
	readonly lines: readonly string[];
	readonly name: string;
	readonly dimsText: string;
}

interface BuiltBody {
	readonly lines: readonly string[];
	readonly graphics: readonly PlacedImage[];
	readonly sourceLineMap: readonly number[];
}

const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), high);
const noClipboard = async () => { throw new Error("no clipboard here"); };

export type SheetLifecycle = "open" | "stepped_aside" | "closed";

export class Sheet implements Component, Focusable {
	private hasKeys = false;
	private hadKeys = false;
	private scroll = 0;
	private follow = true;
	private viewport = MIN_BODY;
	private maxScroll = 0;
	private total = 0;
	private shownKey: unknown;
	private shownFocus: string | undefined;
	private hover: Hover = null;
	private drag: { grab: number } | null = null;
	private readonly copiedAt = new Map<number, number>();
	private flash: { text: string; color: string; at: number } | null = null;
	private hits: Hits = { title: -1, buttons: [], close: null, tabRow: -1, tabs: [], tabPrev: null, tabNext: null, headTop: 0, headRows: 0, bodyTop: 0, bodyRows: 0, bodyLeft: 0, bodyWidth: 0, bar: -1, thumb: null };
	private bodyLineMap: readonly number[] | null = null;
	private readonly imageCache = new Map<string, CachedSheetImage>();
	private readonly activeKittyIds = new Set<number>();
	private readonly placedGraphicLines = new Map<number, string>();
	private placedGraphicSpans: PlacedGraphicSpan[] = [];
	private releaseOverlayPassThrough: (() => void) | null = null;
	private stopFrames: (() => void) | null = null;
	private state: SheetLifecycle = "open";
	private readonly screen: OnScreen;
	private readonly copyText: (text: string) => Promise<unknown>;
	private readonly tui: SheetTui;
	private readonly theme: SheetTheme;
	private readonly source: SheetSource;
	private readonly onClose: () => void;

	constructor(tui: SheetTui, theme: SheetTheme, source: SheetSource, onClose: () => void, options: SheetOptions = {}) {
		this.tui = tui;
		this.screen = new OnScreen(tui);
		this.theme = theme;
		this.source = source;
		this.onClose = onClose;
		this.copyText = options.copy ?? noClipboard;
		this.tick();
	}

	/** Pi's handle for this overlay, from `onHandle`. */
	attach(handle: OverlayPresence): void {
		if (this.state === "closed") return;
		this.screen.attach(handle);
		if (!this.releaseOverlayPassThrough) this.releaseOverlayPassThrough = installOverlayImagePassThrough(this.tui, this);
	}

	/** Output rows from the last render that hold validated Kitty/iTerm2 image sequences with their full vertical spans. */
	graphicScreenSpans(): readonly PlacedGraphicSpan[] {
		return this.placedGraphicSpans;
	}

	/**
	 * True once Pi took this overlay off screen without closing it. Pi moves the
	 * keyboard away as it does so, and can do so while a prompt has the keyboard,
	 * so a view that stepped aside is evicted by the same rule as any other.
	 */
	isEvicted(): boolean {
		return this.state !== "closed" && !this.screen.shown();
	}

	/** Set by Pi when the keyboard comes to or leaves this view. */
	get focused(): boolean {
		return this.hasKeys;
	}

	set focused(value: boolean) {
		if (this.state === "closed") return;
		const wasSteppedAside = this.state === "stepped_aside";
		this.hasKeys = value;
		this.hadKeys ||= value;
		this.state = this.hadKeys && !this.hasKeys ? "stepped_aside" : "open";
		if (wasSteppedAside && this.state === "open") this.tick();
		this.tui.requestRender();
	}

	isOpen(): boolean {
		if (this.state === "closed") return false;
		if (this.isEvicted()) {
			this.dispose();
			return false;
		}
		return true;
	}

	private fg(key: string, text: string): string {
		return paintFg(this.theme, key, text);
	}

	private bold(text: string): string {
		try { return this.theme.bold(text); } catch { return text; }
	}

	/** Frames run while the source is live or a `✓ copied` or notice is showing. */
	private busy(now = Date.now()): boolean {
		const copied = [...this.copiedAt.values()].some((at) => now - at < COPIED_MS);
		return this.source.live() || copied || (this.flash !== null && now - this.flash.at < NOTICE_MS);
	}

	private tick(): void {
		if (this.state === "closed" || this.stopFrames !== null || !this.busy()) return;
		this.stopFrames = everyFrame(() => {
			// Taken off screen without being closed: nothing else will stop this.
			if (this.isEvicted()) return this.dispose();
			this.tui.requestRender();
			if (!this.busy()) this.stopTimer();
		});
	}

	private stopTimer(): void {
		this.stopFrames?.();
		this.stopFrames = null;
	}

	handleInput(data: string): void {
		if (this.state === "closed") return;
		if (this.source.key?.(data)) {
			this.tick();
			return this.tui.requestRender();
		}
		const typing = this.source.typing === true;
		// Kitty-protocol terminals send letters as escape sequences.
		const letter = typing ? undefined : (decodeKittyPrintable(data) ?? data);
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || letter === "q") return this.close();
		if (!typing && this.handleTabInput(data, letter)) return;
		const copy = letter === undefined ? -1 : (this.source.copies?.() ?? []).findIndex((item) => item.key === letter);
		if (copy >= 0) return void this.copy(copy);
		if (matchesKey(data, "up") || letter === "k") this.scrollTo(this.scroll - 1);
		else if (matchesKey(data, "down") || letter === "j") this.scrollTo(this.scroll + 1);
		else if (matchesKey(data, "pageUp") || letter === "b") this.scrollTo(this.scroll - this.viewport);
		else if (matchesKey(data, "pageDown") || letter === " ") this.scrollTo(this.scroll + this.viewport);
		else if (matchesKey(data, "home") || letter === "g") {
			this.follow = false;
			this.scroll = 0;
			this.tui.requestRender();
		}
		else if (matchesKey(data, "end") || letter === "G") {
			this.follow = true;
			this.scroll = this.maxScroll;
			this.tui.requestRender();
		}
	}

	private handleTabInput(data: string, letter: string | undefined): boolean {
		const tabs = this.source.tabs?.();
		if (!tabs || tabs.length === 0 || !this.source.pickTab) return false;
		const current = Math.max(0, tabs.findIndex((tab) => tab.active));
		let target: number | undefined;
		if (matchesKey(data, "tab") || matchesKey(data, "right")) target = (current + 1) % tabs.length;
		else if (matchesKey(data, "shift+tab") || matchesKey(data, "left")) target = (current - 1 + tabs.length) % tabs.length;
		else if (letter !== undefined && /^[1-9]$/.test(letter)) {
			const idx = Number(letter) - 1;
			if (idx < tabs.length) target = idx;
		}
		if (target === undefined) return false;
		if (!this.source.pickTab(target)) return false;
		this.onTabChanged();
		return true;
	}

	private onTabChanged(): void {
		this.clearActiveKittyImages();
		this.shownKey = this.source.bodyKey?.();
		this.follow = true;
		this.tick();
		this.tui.requestRender();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.state === "closed") return undefined;
		const hits = this.hits;
		const onBar = event.x === hits.bar && event.y >= hits.bodyTop && event.y < hits.bodyTop + hits.bodyRows && hits.thumb !== null;
		switch (event.type) {
			case "wheel":
				this.scrollTo(this.scroll + (event.wheelDelta ?? 0));
				return { handled: true };
			case "move": {
				const next = this.hoverAt(event.x, event.y, onBar);
				const changed = JSON.stringify(next) !== JSON.stringify(this.hover);
				this.hover = next;
				return { handled: true, render: changed };
			}
			case "press":
				if (!onBar || event.button !== "left") return undefined;
				this.drag = { grab: this.grabOffset(event.y) };
				this.dragTo(event.y);
				return { capture: true };
			case "drag":
				if (!this.drag) return undefined;
				this.dragTo(event.y);
				return { handled: true };
			case "release":
				if (!this.drag) return undefined;
				this.drag = null;
				return { handled: true };
			case "click":
				return this.clicked(event);
			default:
				return undefined;
		}
	}

	private clicked(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.button !== "left") return undefined;
		const hits = this.hits;
		if (event.y === hits.title) {
			const button = hits.buttons.find((hit) => event.x >= hit.x0 && event.x < hit.x1);
			if (button) void this.copy(button.index);
			else if (hits.close && event.x >= hits.close[0] && event.x < hits.close[1]) this.close();
			else return undefined;
			return { handled: true };
		}
		if (event.y === hits.tabRow) {
			const tab = hits.tabs.find((hit) => event.x >= hit.x0 && event.x < hit.x1);
			const target = tab?.index
				?? (hits.tabPrev && event.x >= hits.tabPrev[0] && event.x < hits.tabPrev[1] ? hits.tabPrev[2] : undefined)
				?? (hits.tabNext && event.x >= hits.tabNext[0] && event.x < hits.tabNext[1] ? hits.tabNext[2] : undefined);
			if (target !== undefined && this.source.pickTab?.(target)) {
				this.onTabChanged();
				return { handled: true };
			}
			return undefined;
		}
		const line = event.y - hits.headTop;
		if (line >= 0 && line < hits.headRows && this.source.pick?.(line)) {
			this.tui.requestRender();
			return { handled: true };
		}
		const row = event.y - hits.bodyTop;
		if (row < 0 || row >= hits.bodyRows || event.x >= hits.bar) return undefined;
		const virtualRow = this.scroll + row;
		const mappedLine = this.bodyLineMap ? (this.bodyLineMap[virtualRow] ?? -1) : virtualRow;
		const used = this.source.bodyMouse?.({ ...event, x: event.x - hits.bodyLeft, y: virtualRow, width: hits.bodyWidth, height: this.total }) !== undefined
			|| (mappedLine >= 0 && this.source.pickBody?.(mappedLine) === true);
		if (!used) return undefined;
		this.tui.requestRender();
		return { handled: true };
	}

	private hoverAt(x: number, y: number, onBar: boolean): Hover {
		if (onBar) return { kind: "bar" };
		if (y === this.hits.tabRow) {
			const tab = this.hits.tabs.find((hit) => x >= hit.x0 && x < hit.x1);
			return tab ? { kind: "tab", index: tab.index } : null;
		}
		if (y !== this.hits.title) return null;
		const button = this.hits.buttons.find((hit) => x >= hit.x0 && x < hit.x1);
		if (button) return { kind: "copy", index: button.index };
		const close = this.hits.close;
		return close && x >= close[0] && x < close[1] ? { kind: "close" } : null;
	}

	/** Where in the thumb the pointer holds it; a press on the track grabs the thumb's middle, as Pi's scrollbar does. */
	private grabOffset(y: number): number {
		const thumb = this.hits.thumb!;
		const row = y - this.hits.bodyTop;
		return row >= thumb.top && row < thumb.top + thumb.height ? row - thumb.top : Math.floor(thumb.height / 2);
	}

	private dragTo(y: number): void {
		const thumb = this.hits.thumb;
		if (!thumb || !this.drag) return;
		const room = this.hits.bodyRows - thumb.height;
		const top = clamp(y - this.hits.bodyTop - this.drag.grab, 0, room);
		this.scrollTo(room === 0 ? 0 : Math.round((top / room) * this.maxScroll));
	}

	private isClosed(): boolean {
		return this.state === "closed";
	}

	private async copy(index: number): Promise<void> {
		if (this.isClosed()) return;
		const text = this.source.copies?.()[index]?.text();
		if (!text) return this.say("Nothing to copy yet.", "dim");
		try {
			await this.copyText(text);
			if (this.isClosed()) return;
			this.copiedAt.set(index, Date.now());
		} catch (error) {
			if (this.isClosed()) return;
			this.say(`Couldn't copy: ${(error as Error).message}`, "error");
			return;
		}
		this.tick();
		this.tui.requestRender();
	}

	private say(text: string, color: string): void {
		if (this.state === "closed") return;
		this.flash = { text, color, at: Date.now() };
		this.tick();
		this.tui.requestRender();
	}

	private scrollTo(target: number): void {
		const next = clamp(target, 0, this.maxScroll);
		this.follow = next >= this.maxScroll;
		this.scroll = next;
		this.tui.requestRender();
	}

	invalidate(): void {}

	dispose(): void {
		if (this.state === "closed") return;
		this.state = "closed";
		this.copiedAt.clear();
		this.flash = null;
		this.stopTimer();
		this.releaseOverlayPassThrough?.();
		this.releaseOverlayPassThrough = null;
		this.placedGraphicLines.clear();
		this.placedGraphicSpans = [];
		this.clearActiveKittyImages();
		this.imageCache.clear();
	}

	private emitKittyDelete(ids: readonly number[]): void {
		if (ids.length === 0) return;
		const write = this.tui.terminal.write;
		if (typeof write !== "function") return;
		const seq = ids.map((id) => `\x1b_Ga=d,d=i,i=${id},q=2\x1b\\`).join("");
		write.call(this.tui.terminal, seq);
	}

	private clearActiveKittyImages(): void {
		if (this.activeKittyIds.size === 0) return;
		const ids = [...this.activeKittyIds];
		this.activeKittyIds.clear();
		this.emitKittyDelete(ids);
	}

	private syncActiveKittyImages(visibleIds: ReadonlySet<number>): void {
		const removed: number[] = [];
		for (const id of this.activeKittyIds) {
			if (!visibleIds.has(id)) {
				this.activeKittyIds.delete(id);
				removed.push(id);
			}
		}
		for (const id of visibleIds) this.activeKittyIds.add(id);
		this.emitKittyDelete(removed);
	}

	/** A source asking for its own sheet to close; openSheet hands it this. */
	requestClose(): void {
		this.close();
	}

	private close(): void {
		if (this.state === "closed") return;
		this.dispose();
		this.onClose();
	}

	render(width: number): string[] {
		if (this.state === "closed") return [];
		this.screen.drew();
		// Stepped aside for whatever took the keyboard; still open, so Pi can hand it back.
		if (this.state === "stepped_aside") {
			this.clearActiveKittyImages();
			return [];
		}
		this.source.frame?.();
		const w = Math.max(1, width);
		const h = Math.max(1, this.tui.terminal.rows);
		const now = Date.now();
		const flush = this.source.flush === true;
		const tabList = this.source.tabs?.() ?? [];
		const shows = {
			title: h >= TITLE_ROWS,
			footer: h >= FOOTER_ROWS,
			rule: h >= RULE_ROWS && this.source.bodyLabel !== undefined,
			band: this.source.band !== undefined,
			tabs: tabList.length > 0 && h >= FOOTER_ROWS,
		};
		const foot = this.source.foot?.(Math.max(1, flush ? w : w - 2)) ?? [];
		const fixed = Number(shows.band) + Number(shows.tabs) + foot.length + Number(shows.title) + Number(shows.footer) + Number(shows.rule);
		const headRoom = clamp(h - fixed - MIN_BODY, 0, HEAD_MAX);
		const head = this.source.head(Math.max(1, w - 2), headRoom).slice(0, headRoom);
		const bodyRows = Math.max(0, h - fixed - head.length);
		const { chrome, gray, ground } = this.backgrounds();
		const out: string[] = [];
		const title = shows.title ? out.push(...onBackground([this.titleBar(w, now)], w, chrome)) - 1 : -1;
		if (shows.band && this.source.band) out.push(this.source.band(w));
		const tabRow = shows.tabs ? out.push(...onBackground([this.tabBar(w, tabList)], w, gray)) - 1 : -1;
		if (!shows.tabs) this.hits = { ...this.hits, tabRow: -1, tabs: [], tabPrev: null, tabNext: null };
		const headTop = out.length;
		// Lines the source didn't fit end in an ellipsis rather than a cut word.
		const fit = (line: string) => ` ${truncateToWidth(line, Math.max(1, w - 2), "…")}`;
		out.push(...onBackground(head.map(fit), w, gray));
		const { rows: body, graphicRows, graphicSpans } = this.body(w, bodyRows);
		if (shows.rule) out.push(this.rule(w));
		const bodyTop = out.length;
		this.placedGraphicLines.clear();
		this.placedGraphicSpans = [];
		for (const span of graphicSpans) {
			const screenRow = bodyTop + span.row;
			if (screenRow < h) {
				this.placedGraphicLines.set(screenRow, span.rawLine);
				this.placedGraphicSpans.push({
					row: screenRow,
					startRow: bodyTop + span.startRow,
					endRow: Math.min(h, bodyTop + span.endRow),
					rawLine: span.rawLine,
				});
			}
		}
		if (ground) {
			out.push(...body.map((line, index) => (graphicRows.has(index) ? line : (onBackground([line], w, ground)[0] ?? line))));
		} else {
			out.push(...body);
		}
		out.push(...onBackground(flush ? foot.map((line) => truncateToWidth(line, w, "…")) : foot.map(fit), w, gray));
		if (shows.footer) out.push(...onBackground([this.footer(w, now)], w, chrome));
		this.hits = { ...this.hits, title, tabRow, headTop, headRows: head.length, bodyTop, bodyRows };
		return out.slice(0, h).map((line, idx) => (this.placedGraphicLines.has(idx) ? line : truncateToWidth(line, w, "", true)));
	}

	/** Behind the bars, the head and foot, and the body: the theme's grays, or the source's ground and a step above it. */
	private backgrounds(): { chrome: string | undefined; gray: string | undefined; ground: string | undefined } {
		const rgb = this.source.ground?.();
		const palette = rgb ? paletteFrom(this.theme) : undefined;
		if (!rgb || !palette) return { chrome: panelBackground(this.theme), gray: bodyBackground(this.theme), ground: undefined };
		const ground = bgSgr(rgb, palette.mode);
		return { chrome: bgSgr(mix(rgb, palette.muted, GROUND_BAR_LIFT), palette.mode), gray: ground, ground };
	}

	private tabBar(w: number, tabs: readonly SheetTab[]): string {
		const avail = Math.max(1, w - 2);
		const activeIndex = Math.max(0, tabs.findIndex((tab) => tab.active));
		const items = tabs.map((tab, index) => {
			const label = sanitizeSheetText(tab.label) || `Tab ${index + 1}`;
			const badge = tab.badge ? sanitizeSheetText(tab.badge) : "";
			const full = badge ? `${label} ${badge}` : label;
			return { index, label, badge, width: visibleWidth(full), active: tab.active === true };
		});
		const totalWidth = (start: number, end: number): number => {
			let sum = 0;
			for (let i = start; i < end; i++) sum += (i > start ? TAB_SEP_WIDTH : 0) + (items[i]?.width ?? 0);
			return sum + (start > 0 ? 2 : 0) + (end < items.length ? 2 : 0);
		};
		let start = 0;
		let end = items.length;
		if (totalWidth(0, items.length) > avail) {
			start = activeIndex;
			end = activeIndex + 1;
			while (start > 0 || end < items.length) {
				const canRight = end < items.length && totalWidth(start, end + 1) <= avail;
				const canLeft = start > 0 && totalWidth(start - 1, end) <= avail;
				if (!canLeft && !canRight) break;
				if (canRight) end++;
				if (start > 0 && totalWidth(start - 1, end) <= avail) start--;
			}
		}
		const tabHits: Hits["tabs"] = [];
		let x = 1;
		let line = " ";
		let tabPrev: Hits["tabPrev"] = null;
		let tabNext: Hits["tabNext"] = null;
		if (start > 0) {
			tabPrev = [x, x + 2, start - 1];
			line += this.fg("muted", "‹ ");
			x += 2;
		}
		const maxSingleRoom = Math.max(1, avail - (start > 0 ? 2 : 0) - (end < items.length ? 2 : 0));
		for (let i = start; i < end; i++) {
			if (i > start) {
				line += this.fg("border", TAB_SEP);
				x += TAB_SEP_WIDTH;
			}
			const item = items[i];
			if (!item) continue;
			const hovered = this.hover?.kind === "tab" && this.hover.index === item.index;
			const labelText = end - start === 1 && item.width > maxSingleRoom
				? truncateToWidth(item.badge ? `${item.label} ${item.badge}` : item.label, maxSingleRoom, "…")
				: item.label;
			const badgeText = end - start === 1 && item.width > maxSingleRoom ? "" : item.badge;
			const shownWidth = visibleWidth(badgeText ? `${labelText} ${badgeText}` : labelText);
			let styled: string;
			if (item.active) {
				const inner = `${this.fg("accent", this.bold(labelText))}${badgeText ? ` ${this.fg("accent", badgeText)}` : ""}`;
				styled = `\x1b[4m${inner}\x1b[24m`;
			} else if (hovered) {
				styled = `${this.fg("text", labelText)}${badgeText ? ` ${this.fg("muted", badgeText)}` : ""}`;
			} else {
				styled = `${this.fg("muted", labelText)}${badgeText ? ` ${this.fg("dim", badgeText)}` : ""}`;
			}
			tabHits.push({ x0: x, x1: x + shownWidth, index: item.index });
			line += styled;
			x += shownWidth;
		}
		if (end < items.length) {
			tabNext = [x, x + 2, end];
			line += this.fg("muted", " ›");
		}
		this.hits = { ...this.hits, tabs: tabHits, tabPrev, tabNext };
		return line;
	}

	private renderSheetImage(img: SheetImage, innerWidth: number, viewportRows: number): CachedSheetImage {
		const caps = getCapabilities();
		const protocol = caps.images;
		const maxWidthCells = Math.max(1, Math.min(innerWidth - 2, 80));
		const maxHeightCells = Math.max(4, Math.min(viewportRows - 2, img.maxHeightRows ?? 24));
		const safeMime = sanitizeSheetText(img.mimeType) || "image";
		const rawFilename = img.filename ?? img.label;
		const safeFilename = rawFilename ? sanitizeSheetText(rawFilename) : "";
		const validData = sanitizeImageBase64(img.data);
		if (!validData) {
			const tag = safeFilename ? `[image: ${safeFilename} (${safeMime}, invalid data)]` : `[image (${safeMime}, invalid data)]`;
			return { image: null, lines: [this.fg("dim", truncateToWidth(tag, innerWidth, "…"))], hasGraphic: false, protocol: null, dimsText: "" };
		}
		const cacheKey = `${protocol ?? "none"}\0${validData}\0${safeMime}\0${safeFilename}\0${maxWidthCells}\0${maxHeightCells}`;
		const cached = this.imageCache.get(cacheKey);
		if (cached) {
			// Refresh LRU order
			this.imageCache.delete(cacheKey);
			this.imageCache.set(cacheKey, cached);
			return cached;
		}
		const dims = getImageDimensions(validData, safeMime);
		const dimsText = dims ? `${dims.widthPx}x${dims.heightPx}` : "";
		const image = new Image(
			validData,
			safeMime,
			{ fallbackColor: (text: string) => this.fg("dim", text) },
			{ maxWidthCells, maxHeightCells, ...(safeFilename ? { filename: safeFilename } : {}) },
			dims ?? undefined,
		);
		const lines = image.render(innerWidth);
		const hasGraphic = lines.some(isGraphicLine);
		const entry: CachedSheetImage = { image, lines, hasGraphic, protocol, dimsText };
		this.imageCache.set(cacheKey, entry);
		if (this.imageCache.size > IMAGE_CACHE_MAX) {
			const oldest = this.imageCache.keys().next().value;
			if (oldest !== undefined) this.imageCache.delete(oldest);
		}
		return entry;
	}

	private buildBodyWithImages(textLines: readonly string[], images: readonly SheetImage[], innerWidth: number, viewportRows: number): BuiltBody {
		const anchors = new Map<number, SheetImage[]>();
		for (const img of images) {
			const at = clamp(Math.floor(img.line), 0, textLines.length);
			const bucket = anchors.get(at);
			if (bucket) bucket.push(img);
			else anchors.set(at, [img]);
		}
		const lines: string[] = [];
		const graphics: PlacedImage[] = [];
		const sourceLineMap: number[] = [];
		const appendImagesAt = (anchor: number) => {
			const bucket = anchors.get(anchor);
			if (!bucket) return;
			for (const img of bucket) {
				const cleanLabel = img.label ? sanitizeSheetText(img.label) : "";
				if (cleanLabel) {
					lines.push(this.fg("dim", cleanLabel));
					sourceLineMap.push(-1);
				}
				const rendered = this.renderSheetImage(img, innerWidth, viewportRows);
				if (rendered.hasGraphic && rendered.protocol) {
					const startRow = lines.length;
					for (const rawLine of rendered.lines) {
						lines.push(rawLine);
						sourceLineMap.push(-1);
					}
					const cleanFilename = img.filename ? sanitizeSheetText(img.filename) : "";
					const name = cleanLabel || cleanFilename || "image";
					graphics.push({
						startRow,
						endRow: lines.length,
						imageId: rendered.image?.getImageId(),
						protocol: rendered.protocol,
						lines: rendered.lines,
						name,
						dimsText: rendered.dimsText,
					});
				} else {
					for (const fallbackLine of rendered.lines) {
						lines.push(fallbackLine);
						sourceLineMap.push(-1);
					}
				}
			}
		};
		for (let i = 0; i < textLines.length; i++) {
			appendImagesAt(i);
			lines.push(textLines[i] ?? "");
			sourceLineMap.push(i);
		}
		appendImagesAt(textLines.length);
		return { lines, graphics, sourceLineMap };
	}

	private clippedPlaceholder(graphic: PlacedImage, visibleRowOffset: number, visibleCount: number, clipTop: boolean, clipBottom: boolean, innerWidth: number): string {
		const boxWidth = Math.max(4, Math.min(innerWidth, 64));
		const dimsPart = graphic.dimsText ? ` (${graphic.dimsText})` : "";
		const message = clipTop && clipBottom
			? `↕ ${graphic.name}${dimsPart} taller than viewport`
			: clipTop
				? `↑ image scrolled above · scroll up to view`
				: `↓ image below${dimsPart} · scroll down to view`;
		if (visibleCount === 1) {
			return this.fg("dim", truncateToWidth(`[ ${message} ]`, innerWidth, "…"));
		}
		if (visibleCount === 2) {
			if (visibleRowOffset === 0) return this.fg("dim", `┌${"─".repeat(Math.max(0, boxWidth - 2))}┐`);
			const content = truncateToWidth(message, Math.max(1, boxWidth - 4), "…");
			const pad = " ".repeat(Math.max(0, boxWidth - 4 - visibleWidth(content)));
			return this.fg("dim", `└ ${content}${pad} ┘`);
		}
		if (visibleRowOffset === 0) return this.fg("dim", `┌${"─".repeat(Math.max(0, boxWidth - 2))}┐`);
		if (visibleRowOffset === visibleCount - 1) return this.fg("dim", `└${"─".repeat(Math.max(0, boxWidth - 2))}┘`);
		const middle = Math.floor(visibleCount / 2);
		if (visibleRowOffset === middle) {
			const content = truncateToWidth(message, Math.max(1, boxWidth - 4), "…");
			const pad = " ".repeat(Math.max(0, boxWidth - 4 - visibleWidth(content)));
			return this.fg("dim", `│ ${content}${pad} │`);
		}
		return this.fg("dim", `│${" ".repeat(Math.max(0, boxWidth - 2))}│`);
	}

	/** The body's rows at the current scroll, each with its scrollbar cell. */
	private body(w: number, rows: number): { readonly rows: string[]; readonly graphicRows: ReadonlySet<number>; readonly graphicSpans: readonly PlacedGraphicSpan[] } {
		const margin = this.source.flush === true ? "" : " ";
		const inner = Math.max(1, w - 2 - margin.length);
		const key = this.source.bodyKey?.();
		if (key !== this.shownKey) {
			this.follow = true;
			this.clearActiveKittyImages();
		}
		this.shownKey = key;
		const textLines = this.source.body(inner);
		const rawImages = this.source.images?.(inner, Math.max(1, rows));
		let lines: readonly string[];
		let graphics: readonly PlacedImage[];
		if (rawImages && rawImages.length > 0) {
			const built = this.buildBodyWithImages(textLines, rawImages, inner, Math.max(1, rows));
			lines = built.lines;
			graphics = built.graphics;
			this.bodyLineMap = built.sourceLineMap;
		} else {
			lines = textLines;
			graphics = [];
			this.bodyLineMap = null;
		}
		this.total = lines.length;
		this.viewport = Math.max(1, rows);
		this.maxScroll = Math.max(0, lines.length - rows);
		this.keepFocus();
		this.scroll = this.follow ? this.maxScroll : clamp(this.scroll, 0, this.maxScroll);
		const overflow = rows > 0 && lines.length > rows;
		// Pi's scrollbar geometry, so both bars move alike.
		const height = overflow ? Math.max(Math.min(2, rows), Math.min(rows, Math.round((rows * rows) / lines.length))) : 0;
		const thumb = overflow ? { top: this.maxScroll === 0 ? 0 : Math.round((this.scroll / this.maxScroll) * (rows - height)), height } : null;
		this.hits = { ...this.hits, bar: w - 1, thumb, bodyLeft: margin.length, bodyWidth: inner };
		const colors = thumb ? this.barColors(this.drag !== null || this.hover?.kind === "bar") : undefined;
		const cell = (row: number) => {
			if (!thumb) return " ";
			const inThumb = row >= thumb.top && row < thumb.top + thumb.height;
			// A theme whose colors can't be read back gets Pi's glyphs instead.
			if (!colors) return this.fg(inThumb ? "scrollbarThumb" : "scrollbarTrack", inThumb ? "┃" : "│");
			return `${inThumb ? colors.thumb : colors.track} \x1b[49m`;
		};

		const viewStart = this.scroll;
		const viewEnd = this.scroll + rows;
		const visibleKittyIds = new Set<number>();
		const graphicRows = new Set<number>();
		const graphicSpans: PlacedGraphicSpan[] = [];
		const graphicAtRow = new Map<number, { readonly graphic: PlacedImage; readonly fullInView: boolean; readonly clipTop: boolean; readonly clipBottom: boolean; readonly visStart: number; readonly visEnd: number }>();

		for (const graphic of graphics) {
			if (graphic.endRow <= viewStart || graphic.startRow >= viewEnd) continue;
			const clipTop = graphic.startRow < viewStart;
			const clipBottom = graphic.endRow > viewEnd;
			const fullInView = !clipTop && !clipBottom;
			const visStart = Math.max(graphic.startRow, viewStart);
			const visEnd = Math.min(graphic.endRow, viewEnd);
			if (fullInView && graphic.protocol === "kitty" && graphic.imageId !== undefined) {
				visibleKittyIds.add(graphic.imageId);
			}
			for (let vrow = visStart; vrow < visEnd; vrow++) {
				graphicAtRow.set(vrow, { graphic, fullInView, clipTop, clipBottom, visStart, visEnd });
				if (fullInView) {
					const rawLine = graphic.lines[vrow - graphic.startRow] ?? "";
					if (isGraphicLine(rawLine)) {
						const row = vrow - viewStart;
						graphicRows.add(row);
						graphicSpans.push({
							row,
							startRow: visStart - viewStart,
							endRow: visEnd - viewStart,
							rawLine: `${margin}${rawLine}`,
						});
					}
				}
			}
		}
		this.syncActiveKittyImages(visibleKittyIds);

		const renderedRows = Array.from({ length: rows }, (_, row) => {
			const vrow = viewStart + row;
			const info = graphicAtRow.get(vrow);
			if (info) {
				if (info.fullInView) {
					const rawLine = info.graphic.lines[vrow - info.graphic.startRow] ?? "";
					// NEVER pass a Kitty/iTerm2 graphic line through truncateToWidth or onBackground.
					if (isGraphicLine(rawLine)) return `${margin}${rawLine}`;
					return `${margin}${" ".repeat(inner)} ${cell(row)}`;
				}
				const placeholder = this.clippedPlaceholder(
					info.graphic,
					vrow - info.visStart,
					info.visEnd - info.visStart,
					info.clipTop,
					info.clipBottom,
					inner,
				);
				return `${margin}${truncateToWidth(placeholder, inner, "…", true)} ${cell(row)}`;
			}
			return `${margin}${truncateToWidth(lines[vrow] ?? "", inner, "…", true)} ${cell(row)}`;
		});
		return { rows: renderedRows, graphicRows, graphicSpans };
	}

	/**
	 * Scrolls just far enough to show the lines the source names, once each
	 * time they change. Scrolling to the bottom would otherwise set the view
	 * following again, and new lines would carry the focus out of sight.
	 */
	private keepFocus(): void {
		const focus = this.source.focus?.();
		const key = focus ? `${focus.line}:${focus.rows}` : undefined;
		if (focus) this.follow = false;
		if (focus && key !== this.shownFocus) {
			this.scroll = clamp(clamp(this.scroll, focus.line + focus.rows - this.viewport, focus.line), 0, this.maxScroll);
		}
		this.shownFocus = key;
	}

	/** The scrollbar's backgrounds, from the colors Pi's own scrollbar uses; brighter while held or hovered. */
	private barColors(active: boolean): { thumb: string; track: string } | undefined {
		const palette = paletteFrom(this.theme);
		const read = (key: string): Rgb | undefined => {
			try { return parseAnsiColor(this.theme.getFgAnsi(key)); } catch { return undefined; }
		};
		const thumb = read("scrollbarThumb") ?? palette?.muted;
		if (!palette || !thumb) return undefined;
		const track = mix(palette.base, read("scrollbarTrack") ?? palette.muted, 0.15);
		return { thumb: bgSgr(active ? mix(thumb, palette.accent, 0.5) : thumb, palette.mode), track: bgSgr(track, palette.mode) };
	}

	private titleBar(w: number, now: number): string {
		const copies = this.source.copies?.() ?? [];
		const buttons = copies.map((copy, index) => {
			const done = now - (this.copiedAt.get(index) ?? -Infinity) < COPIED_MS;
			const hovered = this.hover?.kind === "copy" && this.hover.index === index;
			const text = (done ? COPIED : copy.label).padEnd(Math.max(copy.label.length, COPIED.length));
			return { index, width: visibleWidth(text), painted: this.fg(done ? "success" : hovered ? "accent" : "muted", text) };
		});
		const close = this.fg(this.hover?.kind === "close" ? "accent" : "muted", CLOSE);
		const line = this.source.titleLine;
		const label = line ? "" : this.source.title();
		// Buttons give way from the end before the title is cut; the close button stays.
		let shown = buttons;
		const rightWidth = () => shown.reduce((sum, button) => sum + button.width + GAP.length, 0) + visibleWidth(CLOSE) + 1;
		while (shown.length > 0 && 1 + visibleWidth(label) + 2 + rightWidth() > w) shown = shown.slice(0, -1);
		const titleRoom = Math.max(0, w - 1 - rightWidth() - 1);
		const title = line ? truncateToWidth(line.call(this.source, titleRoom), titleRoom, "…")
			: this.fg(this.source.titleColor?.() ?? "toolTitle", this.bold(truncateToWidth(label, titleRoom, "…")));
		let x = w - rightWidth();
		const hits: Hits["buttons"] = [];
		for (const button of shown) {
			hits.push({ x0: x, x1: x + button.width, index: button.index });
			x += button.width + GAP.length;
		}
		// The ✕ takes a column either side, so it is easy to hit.
		this.hits = { ...this.hits, buttons: hits, close: [x - 1, x + 2] };
		const right = `${shown.map((button) => button.painted).join(GAP)}${shown.length ? GAP : ""}${close} `;
		const gap = Math.max(1, w - 1 - visibleWidth(title) - visibleWidth(right));
		return ` ${title}${" ".repeat(gap)}${right}`;
	}

	private rule(w: number): string {
		const rows = this.viewport;
		const position = this.total === 0 ? ""
			: this.total <= rows ? `${this.total} ${this.total === 1 ? "line" : "lines"}`
			: `${this.scroll + 1}–${Math.min(this.total, this.scroll + rows)} of ${this.total}${this.follow && this.source.live() ? " · following" : ""}`;
		const right = position ? ` ${position} ` : "";
		const label = truncateToWidth(this.source.bodyLabel?.() ?? "", Math.max(0, w - 4 - visibleWidth(right)), "…");
		const fill = Math.max(1, w - 3 - visibleWidth(label) - visibleWidth(right) - 1);
		return `${this.fg("border", "─")} ${this.fg("dim", label)} ${this.fg("border", "─".repeat(fill))}${this.fg("dim", right)}${this.fg("border", "─")}`;
	}

	private footer(w: number, now: number): string {
		const flash = this.flash && now - this.flash.at < NOTICE_MS ? this.flash : this.source.notice?.();
		if (flash) return ` ${this.fg(flash.color, truncateToWidth(flash.text, Math.max(1, w - 2), "…"))}`;
		const sep = this.fg("dim", " · ");
		let text = "";
		let used = 0;
		for (const { key, label } of this.source.keys()) {
			const width = (used ? 3 : 0) + visibleWidth(key) + 1 + visibleWidth(label);
			if (used + width > w - 2) break;
			text += `${used ? sep : ""}${this.fg("dim", key)} ${this.fg("muted", label)}`;
			used += width;
		}
		return ` ${text}`;
	}
}

export interface SheetHost {
	custom<T>(
		factory: (tui: SheetTui, theme: SheetTheme, keybindings: unknown, done: (result: T) => void) => Component & { dispose?(): void },
		options: { overlay: boolean; overlayOptions?: OverlayOptions; onHandle?: (handle: OverlayPresence) => void },
	): Promise<T>;
}

/**
 * Shows a sheet over the whole terminal; `make` builds its source once Pi
 * hands over the theme, with a `close` for a source that ends its own sheet,
 * as a list does when it opens one of its items.
 */
export function openSheet(ui: SheetHost, make: (theme: SheetTheme, tui: SheetTui, close: () => void) => SheetSource, options: SheetOptions = {}): ShownOverlay {
	let sheet: Sheet | undefined;
	const close = () => sheet?.requestClose();
	const closed = ui.custom<void>(
		(tui, theme, _keybindings, done) => (sheet = new Sheet(tui, theme, make(theme, tui, close), () => done(undefined), options)),
		{ overlay: true, overlayOptions: SHEET_OVERLAY, onHandle: (handle) => sheet?.attach(handle) },
	).finally(() => sheet?.dispose());
	return { closed, isOpen: () => sheet?.isOpen() ?? false };
}
