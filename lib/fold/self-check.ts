/**
 * Folded mode against the Pi that runs, without a screen: the updater's smoke test drives Pi in RPC mode, which draws
 * nothing, so a Pi whose container changed passed it and then ended on the first mouse event (Pi 1.11.0).
 */
import { Container, Text } from "@earendil-works/pi-tui";
import { FoldView, installFold, type Box } from "./transcript.ts";

const WIDTH = 40;

/** Draws a folded transcript inside Pi's container, sends the mouse over each row, and turns folding off. Throws what Pi or folded mode throws. */
export function checkFold(): void {
	let enabled = true;
	const view = new FoldView({
		enabled: () => enabled, theme: () => undefined, busy: () => false, now: () => 0, reduced: () => true,
		toolEndedAt: () => undefined, thoughtMs: () => undefined, nestedOf: () => undefined, animate() {}, redraw() {},
	});
	const chat = new Container();
	chat.children = [new Text("first", 0, 0), new Text("second", 0, 0)];
	const document = new Container();
	document.children = [chat];
	// Box names a field that pi-tui types as private.
	const box: object = chat;
	// Pi's own rows replace a frame that folded mode could not draw, so what it reports is thrown after the draw.
	const faults: unknown[] = [];
	const undo = installFold(box as Box, view, () => enabled, (error) => { faults.push(error); });
	const check = () => { if (faults.length > 0) throw faults[0]; };
	try {
		const height = document.render(WIDTH).length;
		check();
		if (height !== 2) throw new Error(`folded mode drew ${height} rows for 2`);
		for (let y = 0; y < height; y++) {
			document.handleMouse({ type: "move", button: "none", x: 1, y, screenX: 1, screenY: y, width: WIDTH, height, shift: false, alt: false, ctrl: false });
			check();
		}
		enabled = false;
		document.render(WIDTH);
	} finally {
		undo();
	}
}
