/** The child layout that Pi's Container keeps, in the shape of the Pi that runs. */
import { Container, type Component } from "@earendil-works/pi-tui";
import type { Frame } from "./settled.ts";

/**
 * Pi's Container keeps its children's lines here (`renderChildLines` in pi-tui) and sends a click to the child
 * whose part covers its row, while the width matches. The lines are the parts joined, in order.
 */
export interface ChildLayout {
	readonly width: number;
	readonly children: readonly Component[];
	readonly parts: ReadonlyArray<readonly string[]>;
	readonly lines: string[];
}

/** The beginning of the layout, up to (but not including) a live line,
 * streaming reply or rule. So no animation or click state has to be replayed. */
interface Prefix extends ChildLayout {
	readonly next: number;
	readonly through: number;
	readonly theme: Frame["theme"];
	readonly activeTheme: unknown;
}

export class Placement {
	private prefix?: Prefix;

	/** Groups report their first member; ordinary rows report a line change. */
	changed(index = 0): void {
		if (this.prefix && index <= this.prefix.through) this.prefix = undefined;
	}

	begin(width: number, frame: Frame) {
		const { theme, activeTheme, showThinking } = frame;
		const old = this.prefix;
		if (old && (showThinking || old.width !== width || old.theme !== theme || old.activeTheme !== activeTheme)) this.prefix = undefined;
		// Copy, never append into the layout Pi may still be using for clicks.
		const lines = this.prefix?.lines.slice() ?? [];
		const children = this.prefix?.children.slice() ?? [];
		const parts = this.prefix?.parts.slice() ?? [];
		const put = (child: Component, rows: readonly string[]) => {
			children.push(child);
			parts.push(rows);
			for (let i = 0; i < rows.length; i++) lines.push(rows[i]!);
		};
		let saving = !this.prefix && !showThinking;
		const save = (next: number, through: number) => {
			if (!saving) return;
			saving = false;
			if (next) this.prefix = { next, through, width, theme, activeTheme, children: children.slice(), parts: parts.slice(), lines: lines.slice() };
		};
		return { start: this.prefix?.next ?? 0, put, save, finish: () => childLayout(width, children, parts, lines) };
	}
}

interface LinesEntry {
	readonly kind: "lines";
	readonly lines: readonly string[];
}

/** Pi 1.11's `ChildLines`: heights come from `entries`, and Container calls its methods. pi-tui does not export it. */
type EntryLayout = new (width: number, children: readonly Component[], entries: LinesEntry[]) => object;

let entryLayout: EntryLayout | null | undefined;

/** Pi's own layout class, read from a container that Pi drew; null in a Pi before 1.11, which keeps a plain object. */
function entryLayoutClass(): EntryLayout | null {
	if (entryLayout !== undefined) return entryLayout;
	const container = new Container();
	container.render(1);
	const probe: object = container;
	const layout = "childLines" in probe ? probe.childLines : undefined;
	entryLayout = typeof layout === "object" && layout !== null && "entries" in layout ? layout.constructor as EntryLayout : null;
	return entryLayout;
}

export function childLayout(width: number, children: readonly Component[], parts: ReadonlyArray<readonly string[]>, lines: string[]): ChildLayout {
	const Native = entryLayoutClass();
	if (!Native) return { width, children, parts, lines };
	const native = new Native(width, children, parts.map((part) => ({ kind: "lines", lines: part })));
	return Object.assign(native, { width, children, parts, lines });
}
