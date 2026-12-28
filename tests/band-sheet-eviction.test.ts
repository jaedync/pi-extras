/**
 * How a full-screen view learns that Pi took it off screen, on Pi's own two
 * renderers. `hideOverlay()` and the handle's `hide()` drop the overlay and
 * then move the keyboard away from it, so the view hears "the keyboard left"
 * just as it does when a prompt takes over. Only its bounds tell the two
 * apart: Pi keeps them, with height 0, for a view that stepped aside.
 */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Text, TuiAltScreen, TuiMainScreen, type Component, type OverlayHandle } from "@earendil-works/pi-tui";
import type { ShownOverlay } from "../lib/band/modal.ts";
import { openSheet, type SheetHost, type SheetSource } from "../lib/band/sheet.ts";
import { frameSubscribers } from "./support/fullscreen.ts";
import { quiet } from "./support/quiet-theme.ts";
import { tuiReference } from "./support/tui-reference.ts";

const ROWS = 16;
const FRAME_MS = 60;

type Renderer = "fullscreen" | "regular";
const RENDERERS: readonly Renderer[] = ["fullscreen", "regular"];

interface View {
	readonly live: boolean;
	readonly shown: ShownOverlay;
	readonly handle: OverlayHandle;
	/** Whether Pi still holds the overlay, by what the test did to it. */
	onStack: boolean;
	/** Whether Pi drew a frame while it held the overlay. */
	drawn: boolean;
	/** Whether the view closed, or had a chance to find out that Pi took it away. */
	ended: boolean;
}

const source = (live: boolean): SheetSource => ({
	title: () => "Shell job",
	head: () => [],
	body: () => ["alpha one", "alpha two"],
	keys: () => [{ key: "esc", label: "close" }],
	live: () => live,
});

/** One of Pi's renderers on a terminal that goes nowhere, with an editor that has the keyboard. */
function stage(renderer: Renderer) {
	let input: (data: string) => void = () => undefined;
	const terminal: ConstructorParameters<typeof TuiAltScreen>[0] = {
		columns: 60, rows: ROWS, kittyProtocolActive: false,
		start(onInput: (data: string) => void) { input = onInput; },
		stop() {}, async drainInput() {}, write() {}, moveBy() {}, hideCursor() {}, showCursor() {},
		clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {},
	};
	const tui = renderer === "fullscreen" ? new TuiAltScreen(terminal) : new TuiMainScreen(terminal);
	const editor: Component = { render: () => ["> "], invalidate() {}, handleInput() {} };
	tui.addChild(editor);
	tui.start();
	tui.setFocus(editor);
	tui.renderNow();
	const reference = tuiReference(tui);
	const views: View[] = [];
	const timersBefore = frameSubscribers();
	let prompt: Text | undefined;

	/** Opens a view the way Pi's showExtensionCustom does: `done` hides this overlay, then disposes it. */
	const open = (live = true): View => {
		let handle: OverlayHandle | undefined;
		let view: View | undefined;
		const ui: SheetHost = {
			custom: (factory, options) => new Promise((resolve) => {
				const component = factory(reference, quiet(), {}, (result) => {
					handle?.hide();
					component.dispose?.();
					if (view) view.onStack = false;
					if (view) view.ended = true;
					resolve(result);
				});
				handle = tui.showOverlay(component, options.overlayOptions);
				options.onHandle?.(handle);
			}),
		};
		const shown = openSheet(ui, () => source(live));
		assert.ok(handle);
		view = { live, shown, handle, onStack: true, drawn: false, ended: false };
		views.push(view);
		return view;
	};

	return {
		tui, views, open,
		key: (data: string) => input(data),
		/** The frame timers that views of this screen run now. */
		timers: () => frameSubscribers() - timersBefore,
		draw() {
			tui.renderNow();
			for (const view of views) if (view.onStack) view.drawn = true;
		},
		/** What Pi does for ui.select and ui.confirm: the prompt takes the editor's place and the keyboard. */
		ask() {
			prompt = new Text("Allow?", 0, 0);
			tui.addChild(prompt);
			tui.setFocus(prompt);
		},
		answer() {
			if (prompt) tui.removeChild(prompt);
			prompt = undefined;
			tui.setFocus(editor);
		},
		asking: () => prompt !== undefined,
		/** Takes the newest overlay away: no `done`, no `dispose`. */
		pop() {
			const top = views.findLast((view) => view.onStack);
			tui.hideOverlay();
			if (top) top.onStack = false;
		},
		hide(view: View) {
			view.handle.hide();
			view.onStack = false;
		},
		stop() {
			while (tui.hasOverlay()) tui.hideOverlay();
			for (const view of views) view.shown.isOpen();
			tui.stop();
		},
	};
}

/** Runs `body` on each renderer with pi-extras's frame timer driven by hand. */
function onEachRenderer(name: string, body: (screen: ReturnType<typeof stage>, t: TestContext) => void): void {
	for (const renderer of RENDERERS) {
		test(`${name} (${renderer})`, (t) => {
			t.mock.timers.enable({ apis: ["setInterval"] });
			const screen = stage(renderer);
			try {
				body(screen, t);
			} finally {
				screen.stop();
				t.mock.timers.reset();
			}
		});
	}
}

onEachRenderer("Pi gives a view that stepped aside bounds of height 0, and one it took away none", (screen) => {
	const view = screen.open();
	screen.draw();
	assert.deepEqual(view.handle.getBounds(), { row: 0, col: 0, width: 60, height: ROWS });
	screen.ask();
	assert.deepEqual(view.handle.getBounds(), { row: 0, col: 0, width: 60, height: ROWS }, "before the next frame");
	screen.draw();
	assert.deepEqual(view.handle.getBounds(), { row: 0, col: 0, width: 60, height: 0 }, "drawn as nothing, still held");
	screen.pop();
	assert.equal(view.handle.getBounds(), undefined);
});

onEachRenderer("hideOverlay ends the view at once, though Pi moves the keyboard away in the same call", (screen, t) => {
	const view = screen.open();
	screen.draw();
	assert.equal(screen.timers(), 1);
	screen.pop();
	t.mock.timers.tick(FRAME_MS);
	assert.equal(screen.timers(), 0, "its timer stopped with nobody asking");
	assert.equal(view.shown.isOpen(), false);
});

onEachRenderer("a view with nothing to redraw no longer counts as open once hideOverlay took it", (screen) => {
	const view = screen.open(false);
	screen.draw();
	assert.equal(view.shown.isOpen(), true);
	screen.pop();
	assert.equal(view.shown.isOpen(), false, "so the next click opens another");
});

onEachRenderer("a view that stepped aside for a prompt ends when Pi takes it away during the prompt", (screen, t) => {
	const view = screen.open();
	screen.draw();
	screen.ask();
	screen.draw();
	t.mock.timers.tick(5 * FRAME_MS);
	assert.equal(view.shown.isOpen(), true, "the prompt alone doesn't end it");
	screen.pop();
	t.mock.timers.tick(FRAME_MS);
	assert.equal(screen.timers(), 0);
	assert.equal(view.shown.isOpen(), false);
});

onEachRenderer("a view that got the keyboard back ends when Pi takes it away before the next frame", (screen, t) => {
	const view = screen.open();
	screen.draw();
	screen.ask();
	screen.draw();
	screen.answer();
	assert.equal(view.handle.isFocused(), true);
	t.mock.timers.tick(FRAME_MS);
	assert.equal(view.shown.isOpen(), true, "still open until its first frame back");
	screen.pop();
	t.mock.timers.tick(FRAME_MS);
	assert.equal(screen.timers(), 0);
	assert.equal(view.shown.isOpen(), false);
});

onEachRenderer("a view whose first frame drew nothing, as a prompt had the keyboard, ends when Pi takes it away", (screen, t) => {
	const view = screen.open();
	screen.ask();
	screen.draw();
	assert.equal(view.handle.getBounds()?.height, 0);
	screen.pop();
	t.mock.timers.tick(FRAME_MS);
	assert.equal(screen.timers(), 0);
	assert.equal(view.shown.isOpen(), false);
});

onEachRenderer("a view Pi takes away before its first frame ends too", (screen, t) => {
	const view = screen.open();
	assert.equal(view.shown.isOpen(), true);
	screen.pop();
	t.mock.timers.tick(FRAME_MS);
	assert.equal(screen.timers(), 0);
	assert.equal(view.shown.isOpen(), false);
});

onEachRenderer("taking one of two views away leaves the other open, whichever is on top", (screen, t) => {
	for (const gone of ["lower", "upper"] as const) {
		const lower = screen.open();
		const upper = screen.open();
		screen.draw();
		screen.hide(gone === "lower" ? lower : upper);
		screen.draw();
		t.mock.timers.tick(FRAME_MS);
		assert.equal(screen.timers(), 1, gone);
		assert.equal(lower.shown.isOpen(), gone === "upper");
		assert.equal(upper.shown.isOpen(), gone === "lower");
		screen.key("\x1b");
		assert.equal(screen.timers(), 0, "the one left has the keyboard, and Esc closes it");
	}
});

/** A small seeded generator, so a failing order can be run again. */
function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
	};
}

const STEPS = ["open", "open static", "draw", "draw", "tick", "tick", "ask", "answer", "pop", "hide", "esc", "look"] as const;

onEachRenderer("property: in any order of events, a view is open exactly while Pi holds it", (screen, t) => {
	const held = () => screen.views.filter((view) => view.onStack);
	// Before a view's first frame Pi has no bounds for it, so until then only an empty overlay stack tells.
	const finds = (view: View): boolean => {
		if (!view.onStack && (view.drawn || held().length === 0)) view.ended = true;
		return view.ended;
	};
	const look = (at: string) => {
		for (const view of screen.views) {
			if (finds(view)) assert.equal(view.shown.isOpen(), false, `${at}: Pi took it away`);
			else if (view.onStack) assert.equal(view.shown.isOpen(), true, `${at}: Pi still holds it`);
		}
	};
	for (let seed = 1; seed <= 60; seed++) {
		const next = random(seed);
		const pick = <T>(items: readonly T[]): T | undefined => items[Math.floor(next() * items.length)];
		const order: string[] = [];
		for (let step = 0; step < 40; step++) {
			const op = pick(STEPS);
			order.push(op ?? "");
			const at = `seed ${seed}: ${order.join(", ")}`;
			if (op === "open" || op === "open static") {
				if (held().length < 3) screen.open(op === "open");
			} else if (op === "draw") {
				screen.draw();
				for (const view of held()) {
					const height = view.handle.getBounds()?.height;
					assert.equal(height, view.handle.isFocused() ? ROWS : 0, `${at}: only the view with the keyboard draws`);
				}
			} else if (op === "tick") {
				t.mock.timers.tick(FRAME_MS);
				const live = screen.views.filter((view) => view.live);
				const running = live.filter((view) => view.onStack).length;
				// Taken away before its first frame, under another view: it may know already, from a frame with no overlay.
				const unsure = live.filter((view) => !view.onStack && !finds(view)).length;
				const timers = screen.timers();
				assert.ok(timers >= running && timers <= running + unsure, `${at}: ${timers} timers for ${running} live views Pi holds`);
			} else if (op === "ask") {
				if (!screen.asking()) screen.ask();
			} else if (op === "answer") {
				if (screen.asking()) screen.answer();
			} else if (op === "pop") {
				screen.pop();
			} else if (op === "hide") {
				const view = pick(held());
				if (view) screen.hide(view);
			} else if (op === "esc") {
				screen.key("\x1b");
			} else {
				look(at);
			}
		}
		while (held().length > 0) screen.pop();
		if (screen.asking()) screen.answer();
		t.mock.timers.tick(FRAME_MS);
		assert.equal(screen.timers(), 0, `seed ${seed}: no timer outlives its view`);
		look(`seed ${seed}: at the end`);
		screen.views.length = 0;
	}
});
