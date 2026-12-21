/**
 * Pi's TUI and its transcript, which extensions get no handle on. Every
 * lookup checks the shape it finds, so a Pi that changes it turns the feature
 * off instead of breaking.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface Screen {
	requestRender(): void;
	children?: unknown;
}

type Ui = Pick<ExtensionContext["ui"], "setWidget">;

/**
 * The TUI, from a widget factory: Pi gives extensions no other handle on it.
 * The widget draws nothing and is taken down at once.
 */
export function captureTui(ui: Ui, probe: string): Screen | undefined {
	let tui: Screen | undefined;
	try {
		ui.setWidget(probe, (given) => {
			tui = given;
			return { render: () => [], invalidate() {} };
		}, { placement: "belowEditor" });
		ui.setWidget(probe, undefined);
	} catch {
		// A Pi that refuses the widget: the caller's feature stays off.
		tui = undefined;
	}
	return tui;
}
