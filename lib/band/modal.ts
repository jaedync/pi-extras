/**
 * Whether an overlay pi-extras opened is still on screen. Pi takes overlays
 * off screen without closing them, on /reload and session switches, so an
 * overlay's `done` and dispose may never run. Whatever an overlay starts (a
 * frame timer, say) therefore checks `OnScreen` and lets go by itself.
 */

/**
 * The part of Pi's overlay handle used here. It has bounds from the overlay's
 * first frame until Pi takes it away: one that draws nothing for a while, as a
 * view that stepped aside does, keeps bounds of height 0.
 */
export interface OverlayPresence {
	getBounds(): unknown;
}

/** The part of Pi's TUI used here: whether it holds any overlay. */
export interface OverlayStack {
	hasOverlay?(): boolean;
}

/** An overlay pi-extras opened. `closed` settles when it closes; `isOpen` turns false once Pi takes it off screen, closed or not. */
export interface ShownOverlay {
	readonly closed: Promise<void>;
	isOpen(): boolean;
}

/** Whether Pi still has an overlay on screen, from the handle Pi passes to `onHandle`. */
export class OnScreen {
	private handle: OverlayPresence | undefined;
	private drawn = false;
	private readonly tui: OverlayStack;

	constructor(tui: OverlayStack) {
		this.tui = tui;
	}

	attach(handle: OverlayPresence): void {
		this.handle = handle;
	}

	/** Called from the overlay's render, also when it draws nothing. */
	drew(): void {
		this.drawn = true;
	}

	/** False once Pi has taken the overlay off screen. Before its first frame it has no bounds, so until then only a TUI with no overlay left tells. */
	shown(): boolean {
		if (this.handle === undefined) return true;
		if (this.drawn) return this.handle.getBounds() !== undefined;
		return this.tui.hasOverlay?.() ?? true;
	}
}
