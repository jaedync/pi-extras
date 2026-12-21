/** The child layout that Pi's Container keeps, in the shape of the Pi that runs. */
import { Container, type Component } from "@earendil-works/pi-tui";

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
