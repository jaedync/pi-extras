/**
 * Pi's fullscreen screen, with the prompt you are reading under on its top
 * row and a mouse selection that copies the text rather than the rows.
 *
 * Scrolled up, the first line of the nearest message of yours above the
 * screen stays on the top row; a click on it scrolls to that message, whose
 * first line then takes the same row. Pi has no hook for either, so this
 * wraps three methods of its alternate screen, the ones that draw and click
 * its "Jump to latest message" label and that read a selection. Each checks
 * the shape it finds, and anything unexpected leaves Pi's own result.
 */
import { sliceByColumn, stripTerminalSequences, TuiAltScreen, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { isImage } from "../fold/row.ts";
import { copiedAs } from "./copied-as.ts";
import { copyText, type SelectedRow } from "./copy-text.ts";
import { promptAbove, type PromptRow } from "./prompt-rows.ts";
import { transcriptTexts } from "./sources.ts";

interface Rect { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
interface ScrollView {
	readonly scrollTop: number;
	readonly isFollowingEnd: boolean;
	readonly followEnd: boolean;
	readonly isScrollbarVisible?: boolean;
	scrollTo(row: number): void;
	getContentWidth?(width: number): number;
}
interface LayoutBox {
	readonly clip: Rect;
	readonly rect: Rect;
	readonly children: readonly LayoutBox[];
	readonly scrollView?: ScrollView;
	readonly scrollContentLines?: readonly string[];
}
interface Frame { readonly root: LayoutBox; readonly primaryScrollView?: ScrollView }
interface Point { readonly row: number; readonly col: number; readonly boundary?: boolean; readonly scrollView?: ScrollView }
interface RawMouse { readonly x: number; readonly y: number; readonly button: number; readonly release: boolean }

/** The parts of Pi's TuiAltScreen this reads; private there, so a Pi update can change them. */
interface AltScreen {
	children?: unknown;
	activeSearch?: unknown;
	currentLayout?: Frame;
	previousScreen?: readonly string[];
	requestRender(): void;
	getFocusedComponent?(): unknown;
	getSelectionBounds(): { start: Point; end: Point } | undefined;
	getSelectionColumns(line: string, row: number, selection: { start: Point; end: Point }): { start: number; end: number };
	compositeScrollToEndIndicator(screen: string[], layout: Frame, width: number): string[];
	handleScrollToEndIndicatorMouseEvent(event: RawMouse): boolean;
	getActiveSelectionText(): string | undefined;
}

const PATCHED = ["compositeScrollToEndIndicator", "handleScrollToEndIndicatorMouseEvent", "getActiveSelectionText", "getSelectionBounds", "getSelectionColumns"] as const;

export interface ScreenHost {
	/** The row's text drawn as the sticky line; `hovered`: the mouse is on it. */
	paint(line: string, hovered: boolean): string;
	now(): number;
}

/** What is on the top row of a screen now, for the click on it. */
interface Sticky { readonly prompt: PromptRow; readonly view: ScrollView; readonly rect: Rect }
interface State { sticky?: Sticky; hovered: boolean }

const RESET = "\x1b[0m";
const MOTION = 32;
const BUTTON = 3;

function boxOf(box: LayoutBox, view: ScrollView): LayoutBox | undefined {
	if (box.scrollView === view) return box;
	for (const child of box.children) {
		const found = boxOf(child, view);
		if (found) return found;
	}
	return undefined;
}

/** The columns left of the scrollbar; Pi's `auto` one is drawn over the content's last column. */
function widthBeside(view: ScrollView, width: number): number {
	const content = view.getContentWidth?.(width) ?? width;
	return content === width && view.isScrollbarVisible ? width - 1 : content;
}

/** The prompt line for this frame, when the reader has scrolled up past one. */
function stickyOf(screen: AltScreen, layout: Frame): Sticky | undefined {
	const view = layout.primaryScrollView;
	// A search scrolls its match to a row this could cover.
	if (!view || !view.followEnd || view.isFollowingEnd || screen.activeSearch) return undefined;
	const box = boxOf(layout.root, view);
	if (!box?.scrollContentLines || box.clip.height < 2 || box.clip.y !== box.rect.y) return undefined;
	const prompt = promptAbove(box.scrollContentLines, view.scrollTop);
	if (!prompt) return undefined;
	return { prompt, view, rect: { ...box.clip, width: widthBeside(view, box.clip.width), height: 1 } };
}

/** The message's first row as it is drawn, cut with `…` when the message goes on. */
function lineOf(prompt: PromptRow, width: number): string {
	if (!prompt.more) return sliceByColumn(prompt.line, 0, width, true);
	const text = stripTerminalSequences(prompt.line).trimEnd();
	const end = Math.min(visibleWidth(text), width - 2);
	return `${sliceByColumn(prompt.line, 0, end, true)}…${sliceByColumn(prompt.line, end + 1, width - end - 1, true)}`;
}

function drawSticky(sticky: Sticky, rows: string[], width: number, paint: ScreenHost["paint"], hovered: boolean): string[] {
	const { rect, prompt } = sticky;
	const under = rows[rect.y];
	if (under === undefined) return rows;
	const line = truncateToWidth(paint(lineOf(prompt, rect.width), hovered), rect.width, "", true);
	const right = rect.x + rect.width;
	const drawn = `${sliceByColumn(under, 0, rect.x, true)}${RESET}${line}${RESET}${sliceByColumn(under, right, Math.max(0, width - right), true)}`;
	return rows.map((row, index) => (index === rect.y ? drawn : row));
}

const inside = (rect: Rect, x: number, y: number): boolean => x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height;

/** Handles the mouse on the sticky line; true when the event is done with. */
function mouseOnSticky(screen: AltScreen, state: State, event: RawMouse): boolean {
	const { sticky } = state;
	const on = !!sticky && inside(sticky.rect, event.x, event.y);
	if (on !== state.hovered) {
		state.hovered = on;
		screen.requestRender();
	}
	if (!on || event.release || (event.button & MOTION) !== 0 || (event.button & BUTTON) !== 0) return false;
	sticky.view.scrollTo(sticky.prompt.row);
	state.hovered = false;
	screen.requestRender();
	return true;
}

/** The rows a selection covers, as Pi cuts them. */
function selectedRows(screen: AltScreen): SelectedRow[] | undefined {
	const selection = screen.getSelectionBounds();
	if (!selection) return undefined;
	const view = selection.start.scrollView;
	const box = screen.currentLayout && (view ? boxOf(screen.currentLayout.root, view) : screen.currentLayout.root);
	const lines = view ? box?.scrollContentLines : screen.previousScreen;
	if (!box || !lines) return undefined;
	return Array.from({ length: selection.end.row - selection.start.row + 1 }, (_, offset) => {
		const row = selection.start.row + offset;
		const line = lines[row] ?? "";
		const { start, end } = screen.getSelectionColumns(line, row, selection);
		return {
			full: stripTerminalSequences(line).trimEnd(),
			text: stripTerminalSequences(sliceByColumn(line, start, Math.max(0, end - start), true)).trimEnd(),
			from: stripTerminalSequences(sliceByColumn(line, 0, start, true)).length,
			room: box.clip.width,
		};
	});
}

function* sourcesOf(screen: AltScreen): Generator<string> {
	const focused = screen.getFocusedComponent?.() as { getText?: () => unknown } | undefined;
	const typed = focused?.getText?.();
	if (typeof typed === "string") yield typed;
	yield* transcriptTexts({ children: screen.children });
}

interface Slot { host: ScreenHost | undefined }
// On the prototype and keyed globally, so a reloaded copy of this module takes over the one patch.
const SLOT = Symbol.for("pi-extras.transcript-screen.v1");

function patch(proto: AltScreen & { [SLOT]?: Slot }): Slot {
	const slot: Slot = { host: undefined };
	proto[SLOT] = slot;
	const states = new WeakMap<object, State>();
	const stateOf = (screen: object): State => {
		const state = states.get(screen) ?? { hovered: false };
		states.set(screen, state);
		return state;
	};
	const { compositeScrollToEndIndicator: composite, handleScrollToEndIndicatorMouseEvent: mouse, getActiveSelectionText: selected } = proto;
	proto.compositeScrollToEndIndicator = function (screen, layout, width) {
		const own = composite.call(this, screen, layout, width);
		const { host } = slot;
		const state = stateOf(this);
		state.sticky = undefined;
		if (!host) return own;
		try {
			const sticky = stickyOf(this, layout);
			// Pi crops an image by its first row; a line over that row would take the image away.
			if (!sticky || isImage(own[sticky.rect.y] ?? "")) return own;
			const rows = drawSticky(sticky, own, width, host.paint, state.hovered);
			state.sticky = sticky;
			return rows;
		} catch {
			return own;
		}
	};
	proto.handleScrollToEndIndicatorMouseEvent = function (event) {
		if (mouse.call(this, event)) return true;
		let done = false;
		// Pi does not catch an error in a mouse event, and one ends it; the click is then Pi's.
		try {
			done = slot.host !== undefined && mouseOnSticky(this, stateOf(this), event);
		} catch {
			stateOf(this).sticky = undefined;
		}
		return done;
	};
	proto.getActiveSelectionText = function () {
		const own = selected.call(this);
		const { host } = slot;
		if (!host || own === undefined) return own;
		try {
			const rows = selectedRows(this);
			return rows ? copyText(rows, { sources: () => sourcesOf(this), copiedAs, now: host.now }) || own : own;
		} catch {
			return own;
		}
	};
	return slot;
}

/** Puts the sticky prompt and the clean copy in place until the returned undo is called; false when this Pi's screen has another shape. */
export function installScreen(host: ScreenHost, target: object = TuiAltScreen.prototype): (() => void) | false {
	const proto = target as AltScreen & { [SLOT]?: Slot };
	if (!PATCHED.every((name) => typeof proto[name] === "function")) return false;
	const slot = proto[SLOT] ?? patch(proto);
	slot.host = host;
	return () => { if (slot.host === host) slot.host = undefined; };
}
