/**
 * The row under a live folded line: what the model thinks, or what a call
 * does. The phase spinner has its words and its clock; the transcript, which
 * Tool Display draws, puts it right under the line it belongs to, so it
 * scrolls with it.
 */
export type DrawLiveRow = (width: number) => readonly string[];

// Global: each extension has its own copy of this module.
const SLOT = Symbol.for("pi-extras.live-row.v1");
const slots = globalThis as { [SLOT]?: DrawLiveRow };

/** `draw` gives the row from now on, until the returned function is called or a newer owner takes over. */
export function offerLiveRow(draw: DrawLiveRow): () => void {
	slots[SLOT] = draw;
	return () => { if (slots[SLOT] === draw) delete slots[SLOT]; };
}

/** The row as it is now; no lines when there is none to show. */
export function liveRow(width: number): readonly string[] {
	return slots[SLOT]?.(width) ?? [];
}
