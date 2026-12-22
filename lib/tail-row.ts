/**
 * Lines at the end of the transcript: where the phase spinner shows live
 * thinking and a compaction that runs. They scroll with the transcript, so
 * they stay under its last row also when it does not fill the screen. Status
 * stays in the editor's top divider.
 *
 * Pi has no extension slot there, and its layout is private: the same seven
 * containers in regular and fullscreen mode (document, queued messages,
 * status, widgets, editor, widgets, footer), kept when it switches modes. In
 * fullscreen only the document scrolls; the rest is fixed to the bottom of the
 * screen. So the lines are a child of the document, after the transcript,
 * found by its place next to the editor this package wrapped. Any other layout
 * is left alone.
 */
import type { Component } from "@earendil-works/pi-tui";

type Draw = (width: number) => readonly string[];

interface Box {
	children: unknown[];
	render(width: number): readonly string[];
}

/** Pi's layout: the document first, the editor fifth (tests/tail-row.test.ts checks it). */
const LAYOUT_SIZE = 7;
const DOCUMENT_AT = 0;
const EDITOR_AT = 4;
/** How deep our editor may sit inside other extensions' wrappers. */
const MAX_WRAP_DEPTH = 8;
/** One array for every empty frame, so Pi sees that nothing changed. */
const NONE: readonly string[] = [];

// On the component and keyed globally, so reloads and a second copy of this package share one.
const TAIL = Symbol.for("pi-extras.tail-row.v2");

interface Tail extends Component {
	readonly [TAIL]: true;
	draw: Draw | undefined;
}

function isBox(value: unknown): value is Box {
	if (!value || typeof value !== "object") return false;
	const box = value as Partial<Box>;
	return Array.isArray(box.children) && typeof box.render === "function";
}

/** Whether a child of Pi's document is these lines, not Pi's own. */
export const isTail = (child: unknown): child is Tail => !!child && typeof child === "object" && TAIL in child;

/** Whether `outer` is `editor`, or wraps it through `base` links (WrappedEditor). */
function wraps(outer: unknown, editor: object): boolean {
	let current = outer;
	for (let depth = 0; depth < MAX_WRAP_DEPTH && current && typeof current === "object"; depth++) {
		if (current === editor) return true;
		current = (current as { base?: unknown }).base;
	}
	return false;
}

/** The container Pi scrolls, with the transcript last in it, when `tui` holds Pi's layout around `editor`. */
export function transcriptDocument(tui: unknown, editor: object): Box | undefined {
	const children = (tui as { children?: unknown } | undefined)?.children;
	if (!Array.isArray(children) || children.length !== LAYOUT_SIZE) return undefined;
	const holder = children.findIndex((child) => isBox(child) && child.children.some((inner) => wraps(inner, editor)));
	if (holder !== EDITOR_AT) return undefined;
	const document = children[DOCUMENT_AT];
	return isBox(document) ? document : undefined;
}

function newTail(): Tail {
	const tail: Tail = {
		[TAIL]: true,
		draw: undefined,
		render: (width) => {
			try {
				const lines = tail.draw?.(width) ?? NONE;
				return lines.length > 0 ? [...lines] : NONE as string[];
			} catch {
				// Pi's transcript must still draw.
				return NONE as string[];
			}
		},
		invalidate() {},
	};
	return tail;
}

export class TailRow {
	private document: Box | undefined;
	private draw: Draw | undefined;

	get attached(): boolean {
		return this.document !== undefined;
	}

	/** Draws `draw`'s lines after the transcript; false when `tui` isn't Pi's layout. */
	attach(tui: unknown, editor: object, draw: Draw): boolean {
		if (this.document) return true;
		const document = transcriptDocument(tui, editor);
		if (!document) return false;
		const existing = document.children.find(isTail);
		const tail = existing ?? newTail();
		tail.draw = draw;
		if (!existing) document.children = [...document.children, tail];
		this.document = document;
		this.draw = draw;
		return true;
	}

	/** Takes the lines out of Pi's document, unless a newer owner (after a reload) draws there since. */
	detach(): void {
		const { document, draw } = this;
		if (document) document.children = document.children.filter((child) => !isTail(child) || child.draw !== draw);
		this.document = undefined;
		this.draw = undefined;
	}
}
