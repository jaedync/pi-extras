import assert from "node:assert/strict";
import test from "node:test";
import {
	resetCapabilitiesCache,
	setCapabilities,
	stripTerminalSequences,
	TuiAltScreen,
	visibleWidth,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { PopupView, type PopupSource } from "../lib/band/popup.ts";
import { Sheet, SHEET_OVERLAY, type SheetImage, type SheetSource, type SheetTab } from "../lib/band/sheet.ts";
import { readRenderers } from "../lib/tool-display/files.ts";
import { foreignRenderers } from "../lib/tool-display/foreign.ts";
import { quiet } from "./support/quiet-theme.ts";
import { harness, row } from "./support/tool-rows.ts";

/** Build a valid minimal PNG header in base64 with the requested pixel dimensions. */
function makePngBase64(widthPx: number, heightPx: number): string {
	const buf = Buffer.alloc(33);
	// PNG signature
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
	// IHDR chunk length (13) and type
	buf.writeUInt32BE(13, 8);
	buf.write("IHDR", 12, "ascii");
	buf.writeUInt32BE(widthPx, 16);
	buf.writeUInt32BE(heightPx, 20);
	buf[24] = 8; // bit depth
	buf[25] = 2; // color type RGB
	return buf.toString("base64");
}

const mouse = (type: TuiMouseEvent["type"], x: number, y: number, extra: Partial<TuiMouseEvent> = {}): TuiMouseEvent => ({
	type,
	button: "left",
	x,
	y,
	screenX: x,
	screenY: y,
	width: 80,
	height: 24,
	shift: false,
	alt: false,
	ctrl: false,
	...extra,
});

function makeSheet(src: SheetSource, size: { rows?: number; columns?: number } = {}) {
	let closed = 0;
	const writes: string[] = [];
	const rows = size.rows ?? 24;
	const columns = size.columns ?? 80;
	const tui = {
		requestRender: () => undefined,
		terminal: {
			rows,
			columns,
			write: (data: string) => { writes.push(data); },
		},
	};
	const view = new Sheet(tui, quiet(), src, () => { closed++; });
	const raw = () => view.render(columns);
	const plain = () => raw().map((line) => stripTerminalSequences(line));
	return { view, tui, raw, plain, writes, closed: () => closed };
}

function tabbedSource(labels: readonly string[], options: { typing?: boolean; bodyByTab?: (tab: number) => string[]; imagesByTab?: (tab: number) => readonly SheetImage[] | undefined; ground?: readonly [number, number, number] } = {}) {
	let active = 0;
	const picked: number[] = [];
	const src: SheetSource = {
		title: () => "codemode",
		band: (width) => " codemode · 3 calls".padEnd(width, " "),
		tabs: (): readonly SheetTab[] => labels.map((label, index) => ({
			key: `tab-${index}`,
			label,
			...(index === 1 ? { badge: "3" } : {}),
			active: index === active,
		})),
		pickTab: (index: number) => {
			if (index < 0 || index >= labels.length) return false;
			active = index;
			picked.push(index);
			return true;
		},
		head: () => [],
		bodyLabel: () => labels[active] ?? "output",
		bodyKey: () => `tab-${active}`,
		body: () => options.bodyByTab ? options.bodyByTab(active) : [`content of ${labels[active]}`],
		...(options.imagesByTab ? { images: () => options.imagesByTab?.(active) } : {}),
		keys: () => [{ key: "esc", label: "close" }, { key: "tab", label: "switch" }],
		live: () => false,
		typing: options.typing ?? false,
		...(options.ground ? { ground: () => options.ground } : {}),
	};
	return { src, active: () => active, picked };
}

test("horizontal tab bar renders as one line under the band with active highlight, hover state, and exact click hitboxes", () => {
	const t = tabbedSource(["Source", "Result", "read app.ts", "bash test"]);
	const s = makeSheet(t.src, { rows: 20, columns: 80 });
	const raw = s.raw();
	const lines = raw.map((line) => stripTerminalSequences(line));

	// Row 0: title, Row 1: band, Row 2: 1-line tab bar, Row 3: rule, Row 4: body
	assert.equal(lines.length, 20);
	assert.ok(lines.every((line) => visibleWidth(line) === 80));
	const tabRowPlain = lines[2] ?? "";
	const tabRowRaw = raw[2] ?? "";
	assert.match(tabRowPlain, /Source/);
	assert.match(tabRowPlain, /Result 3/);
	assert.match(tabRowPlain, /read app\.ts/);
	assert.match(tabRowPlain, /bash test/);
	assert.match(lines[3] ?? "", /^─ Source ─+/, "rule sits right under the single tab row");
	// Active tab ("Source") is underlined and bolded in ANSI
	assert.match(tabRowRaw, /\x1b\[4m[^\x1b]*(?:\x1b\[[0-9;]*m)*Source/);

	// Hovering over an inactive tab triggers render and changes its styling
	const resultCol = tabRowPlain.indexOf("Result");
	assert.ok(resultCol > 0);
	const moveRes = s.view.handleMouse(mouse("move", resultCol + 1, 2));
	assert.deepEqual(moveRes, { handled: true, render: true });
	const hoveredRaw = s.raw()[2] ?? "";
	assert.notEqual(hoveredRaw, tabRowRaw, "hovered tab changes visual styling");

	// Clicking exact x-column of "Result" switches active tab
	assert.deepEqual(s.view.handleMouse(mouse("click", resultCol + 1, 2)), { handled: true });
	assert.equal(t.active(), 1);
	const bashCol = (s.plain()[2] ?? "").indexOf("bash test");
	assert.ok(bashCol > 0);
	assert.deepEqual(s.view.handleMouse(mouse("click", bashCol + 2, 2)), { handled: true });
	assert.equal(t.active(), 3);
	assert.deepEqual(t.picked, [1, 3]);
});

test("horizontal tab bar supports Tab, Shift+Tab, Left, Right, and 1..9 shortcuts when not typing", () => {
	const t = tabbedSource(["One", "Two", "Three", "Four"]);
	const s = makeSheet(t.src, { rows: 16, columns: 60 });
	s.plain();

	s.view.handleInput("\t");
	assert.equal(t.active(), 1);
	s.view.handleInput("\x1b[C"); // right
	assert.equal(t.active(), 2);
	s.view.handleInput("\x1b[Z"); // shift+tab
	assert.equal(t.active(), 1);
	s.view.handleInput("\x1b[D"); // left
	assert.equal(t.active(), 0);
	s.view.handleInput("\x1b[D"); // wrap backwards
	assert.equal(t.active(), 3);
	s.view.handleInput("2");
	assert.equal(t.active(), 1);
	s.view.handleInput("9"); // out of range ignored
	assert.equal(t.active(), 1);

	// When typing is true, tab/arrow/digit shortcuts do not switch tabs
	const typingTab = tabbedSource(["One", "Two"], { typing: true });
	const st = makeSheet(typingTab.src, { rows: 16, columns: 60 });
	st.plain();
	st.view.handleInput("\t");
	st.view.handleInput("\x1b[C");
	st.view.handleInput("2");
	assert.equal(typingTab.active(), 0);
});

test("horizontal tab bar handles overflow cleanly while keeping active tab visible and within width", () => {
	const labels = Array.from({ length: 12 }, (_, i) => `step-${i + 1}-longname`);
	const t = tabbedSource(labels);
	const s = makeSheet(t.src, { rows: 16, columns: 50 });
	const first = s.plain();
	assert.equal(visibleWidth(first[2] ?? ""), 50);
	assert.match(first[2] ?? "", /step-1-longname/);
	assert.match(first[2] ?? "", /›/);

	// Move to tab 9 (index 8) and confirm it scrolls into view
	s.view.handleInput("9");
	const ninth = s.plain();
	assert.equal(visibleWidth(ninth[2] ?? ""), 50);
	assert.match(ninth[2] ?? "", /step-9-longname/);
	assert.match(ninth[2] ?? "", /‹/);
});

test("PopupView wires PopupSource.tabs, images, key, keys, pickBody and omits vertical head tab list", () => {
	const keyEvents: string[] = [];
	const bodyPicks: Array<{ line: number; selected: number }> = [];
	const png = makePngBase64(300, 150);
	const popupSrc: PopupSource = {
		label: () => "codemode",
		band: (_theme, width) => " codemode".padEnd(width, " "),
		details: () => "in ~/proj",
		head: () => ["1 Source", "2 Result", "3 read foo.ts"],
		stepCount: () => 3,
		firstStep: () => 0,
		tabs: (selected) => [
			{ key: "source", label: "Source", active: selected === 0 },
			{ key: "result", label: "Result", active: selected === 1 },
			{ key: "call:1", label: "read foo.ts", badge: "img", active: selected === 2 },
		],
		images: (_theme, _w, _rows, selected) => (selected === 2 ? [{ id: "img-1", line: 1, data: png, mimeType: "image/png", filename: "shot.png" }] : undefined),
		key: (data, selected) => {
			if (data === "f") {
				keyEvents.push(`${data}@${selected}`);
				return true;
			}
			return false;
		},
		keys: () => [{ key: "f", label: "filter" }],
		pickBody: (line, selected) => {
			bodyPicks.push({ line, selected });
			return true;
		},
		outputLabel: (selected) => `tab ${selected + 1}`,
		output: (_theme, _width, selected) => [`body for tab ${selected + 1}`, "second line"],
		live: () => false,
	};

	const view = new PopupView(quiet(), popupSrc);
	const s = makeSheet(view, { rows: 20, columns: 80 });
	const lines = s.plain();

	// Row 0: title, Row 1: band, Row 2: 1-line tab bar, Row 3: details ("in ~/proj"), Row 4: rule (NO vertical head list!)
	assert.match(lines[2] ?? "", /Source.*Result.*read foo\.ts img/);
	assert.equal((lines[3] ?? "").trim(), "in ~/proj");
	assert.match(lines[4] ?? "", /^─ tab 1 ─+/, "vertical head lines are NOT repeated when tabs are active");
	assert.match(lines.at(-1) ?? "", /f filter/, "custom keys appear in footer");

	// Custom key works
	s.view.handleInput("f");
	assert.deepEqual(keyEvents, ["f@0"]);

	// Body pick works
	assert.deepEqual(s.view.handleMouse(mouse("click", 4, 5)), { handled: true });
	assert.deepEqual(bodyPicks, [{ line: 0, selected: 0 }]);

	// Tab switch via digit key switches to tab 3 and exposes its images
	s.view.handleInput("3");
	assert.equal(view.step, 2);
	const imgs = view.images(76, 14);
	assert.equal(imgs?.length, 1);
	assert.equal(imgs?.[0]?.filename, "shot.png");
});

test("Kitty images render verbatim inside Sheet, cache imageId across frames, never bleed on partial scroll, and emit delete on scroll-out / tab-switch / close", () => {
	setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
	try {
		const png = makePngBase64(400, 200);
		const bodyLines = Array.from({ length: 30 }, (_, i) => `text line ${i + 1}`);
		const t = tabbedSource(["Images", "Plain"], {
			bodyByTab: (tab) => (tab === 0 ? bodyLines : ["plain only"]),
			imagesByTab: (tab) => (tab === 0 ? [{ id: "shot", line: 10, data: png, mimeType: "image/png", filename: "shot.png", maxHeightRows: 6 }] : undefined),
			ground: [24, 24, 28],
		});
		const s = makeSheet(t.src, { rows: 20, columns: 80 });

		// Start scrolled to top (body has 14 rows: title, band, tabs, rule, footer = 5 fixed -> 15 body rows)
		// Image is anchored at line 10 with height <= 6 rows (rows 10..15).
		// At scroll = 0, viewport is [0, 15). Wait: let's scroll to top first so we control scroll position cleanly.
		s.raw();
		s.view.handleInput("g"); // scroll = 0
		const atTop = s.raw();
		// Check whether image is partially clipped at bottom or fully visible at scroll = 0.
		// Scroll directly down line by line to inspect BOTH full-in-viewport and partial-clip states!
		let sawFull = false;
		let sawBottomClip = false;
		let sawTopClip = false;
		let capturedImageId: number | undefined;
		let capturedLine: string | undefined;

		for (let step = 0; step < 25; step++) {
			const frame = s.raw();
			assert.equal(frame.length, 20, `step ${step}: frame height matches terminal rows`);
			// Header (rows 0..3) and footer (row 19) NEVER contain Kitty graphic sequences
			assert.ok(!frame.slice(0, 4).some((l) => l.includes("\x1b_G")), "header never contains graphic");
			assert.ok(!(frame.at(-1) ?? "").includes("\x1b_G"), "footer never contains graphic");

			const kittyLines = frame.filter((l) => l.includes("\x1b_G"));
			const plainFrame = frame.map((l) => stripTerminalSequences(l));
			if (kittyLines.length > 0) {
				sawFull = true;
				const line = kittyLines[0] ?? "";
				// Intact Kitty APC sequence with C=1, a=T, f=100, q=2, terminating ESC backslash, and NOT wrapped in background SGR
				assert.match(line, /\x1b_Ga=T,f=100,q=2,C=1,/);
				assert.ok(line.includes("\x1b\\"), "Kitty APC terminator intact (not truncated)");
				assert.ok(!line.startsWith("\x1b[48;"), "graphic line is NEVER wrapped in onBackground");
				const idMatch = /(?:^|,)i=(\d+)/.exec(line);
				assert.ok(idMatch, "Kitty image has allocated imageId");
				const id = Number(idMatch[1]);
				if (capturedImageId === undefined) {
					capturedImageId = id;
					capturedLine = line;
				} else {
					assert.equal(id, capturedImageId, "cached Image instance reuses the same imageId across renders");
					assert.equal(line, capturedLine, "cached graphic sequence stays identical");
				}
			} else {
				if (plainFrame.some((l) => l.includes("↓") && l.includes("below"))) sawBottomClip = true;
				if (plainFrame.some((l) => l.includes("↑") && l.includes("scrolled above"))) sawTopClip = true;
			}
			s.view.handleInput("j");
		}

		assert.ok(sawBottomClip, "partial clip at bottom renders dim placeholder instead of bleeding over footer");
		assert.ok(sawFull, "fully in-viewport image emits verbatim Kitty graphic");
		assert.ok(sawTopClip, "partial clip at top renders dim placeholder instead of bleeding over header");
		assert.ok(capturedImageId !== undefined);

		// Scrolling off-screen emitted Kitty delete for capturedImageId
		const deleteRe = new RegExp(`\\x1b_Ga=d,d=i,i=${capturedImageId}(?:,q=2)?\\x1b\\\\`);
		assert.ok(s.writes.some((w) => deleteRe.test(w)), "scrolling image out emits Kitty delete command");

		// Scroll back until image is visible again, then switch tab -> emits delete
		s.writes.length = 0;
		s.view.handleInput("g");
		for (let i = 0; i < 20; i++) {
			if (s.raw().some((l) => l.includes("\x1b_G"))) break;
			s.view.handleInput("j");
		}
		assert.ok(s.raw().some((l) => l.includes("\x1b_G")), "image visible again after scrolling back");
		s.writes.length = 0;
		s.view.handleInput("2"); // switch to "Plain" tab
		s.raw();
		assert.ok(s.writes.some((w) => deleteRe.test(w)), "tab switch emits Kitty delete command");

		// Switch back to Images tab, make visible, then close/dispose -> emits delete
		s.view.handleInput("1");
		s.view.handleInput("g");
		for (let i = 0; i < 20; i++) {
			if (s.raw().some((l) => l.includes("\x1b_G"))) break;
			s.view.handleInput("j");
		}
		assert.ok(s.raw().some((l) => l.includes("\x1b_G")));
		s.writes.length = 0;
		s.view.dispose();
		assert.ok(s.writes.some((w) => deleteRe.test(w)), "dispose() emits Kitty delete command");
		assert.ok(atTop.length === 20);
	} finally {
		resetCapabilitiesCache();
	}
});

test("iTerm2 images render verbatim inside Sheet when fully in viewport and show placeholder when partially clipped", () => {
	setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: false });
	try {
		const png = makePngBase64(360, 180);
		const bodyLines = Array.from({ length: 24 }, (_, i) => `row ${i + 1}`);
		const t = tabbedSource(["Preview"], {
			bodyByTab: () => bodyLines,
			imagesByTab: () => [{ id: "iterm-shot", line: 8, data: png, mimeType: "image/png", filename: "preview.png", maxHeightRows: 6 }],
			ground: [24, 24, 28],
		});
		const s = makeSheet(t.src, { rows: 20, columns: 80 });
		s.raw();
		s.view.handleInput("g");

		let sawFull = false;
		let sawClipped = false;
		for (let step = 0; step < 20; step++) {
			const frame = s.raw();
			const itermLines = frame.filter((l) => l.includes("\x1b]1337;File="));
			if (itermLines.length > 0) {
				sawFull = true;
				const line = itermLines[0] ?? "";
				assert.ok(line.includes("\x07"), "iTerm2 OSC 1337 BEL terminator stays intact");
				assert.ok(!line.startsWith("\x1b[48;"), "iTerm2 line is NEVER wrapped in onBackground");
			} else if (frame.map((l) => stripTerminalSequences(l)).some((l) => l.includes("below") || l.includes("scrolled above"))) {
				sawClipped = true;
			}
			s.view.handleInput("j");
		}
		assert.ok(sawFull, "iTerm2 graphic rendered verbatim when fully inside viewport");
		assert.ok(sawClipped, "iTerm2 graphic replaced by placeholder when partially clipped");
	} finally {
		resetCapabilitiesCache();
	}
});

test("when terminal capabilities report no image protocol, Sheet renders readable fallback with filename, mimeType, and dimensions", () => {
	setCapabilities({ images: null, trueColor: true, hyperlinks: false });
	try {
		const png = makePngBase64(640, 480);
		const t = tabbedSource(["Image"], {
			bodyByTab: () => [],
			imagesByTab: () => [{ line: 0, data: png, mimeType: "image/png", filename: "diagram.png" }],
		});
		const s = makeSheet(t.src, { rows: 16, columns: 80 });
		const lines = s.plain();
		const joined = lines.join("\n");
		assert.match(joined, /diagram\.png/);
		assert.match(joined, /image\/png/);
		assert.match(joined, /640x480/);
		assert.ok(!s.raw().some((l) => l.includes("\x1b_G") || l.includes("\x1b]1337;File=")));
	} finally {
		resetCapabilitiesCache();
	}
});

test("read and foreign tool popups wire image blocks from result.content into fullscreen Sheet", () => {
	setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
	try {
		const png = makePngBase64(320, 160);
		const h = harness();

		// 1. read tool returning an image
		const read = row(readRenderers(h.kit), { path: "/work/shot.png" });
		read.update({
			isPartial: false,
			result: {
				content: [
					{ type: "text", text: "Read image file [image/png]" },
					{ type: "image", data: png, mimeType: "image/png" },
				],
			},
		});
		read.click();
		const readPopup = h.popups.at(-1);
		assert.ok(readPopup);
		const readView = new PopupView(quiet(), readPopup);
		const readSheet = makeSheet(readView, { rows: 24, columns: 80 });
		assert.ok(readSheet.raw().some((l) => l.includes("\x1b_G")), "read popup renders Kitty image in fullscreen Sheet");
		readSheet.view.dispose();

		// 2. foreign tool returning an image without text
		const foreign = row(foreignRenderers(h.kit, { name: "take_screenshot", label: "Screenshot" }), { target: "window" });
		foreign.update({
			isPartial: false,
			result: {
				content: [{ type: "image", data: png, mimeType: "image/png" }],
			},
		});
		foreign.click();
		const foreignPopup = h.popups.at(-1);
		assert.ok(foreignPopup);
		const foreignView = new PopupView(quiet(), foreignPopup);
		const foreignSheet = makeSheet(foreignView, { rows: 24, columns: 80 });
		const foreignRaw = foreignSheet.raw();
		assert.ok(foreignRaw.some((l) => l.includes("\x1b_G")), "foreign popup renders Kitty image in fullscreen Sheet");
		assert.ok(!foreignRaw.map((l) => stripTerminalSequences(l)).some((l) => l.includes("(no output)")), "image-only foreign result does not print bogus (no output)");
		foreignSheet.view.dispose();
	} finally {
		resetCapabilitiesCache();
	}
});

test("multiple images in one Sheet keep visible image graphic while clipping the other, render caption label, and preserve pickBody line mapping", () => {
	setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
	try {
		const png1 = makePngBase64(300, 150);
		const png2 = makePngBase64(320, 160);
		const pickedLines: number[] = [];
		const src: SheetSource = {
			title: () => "gallery",
			band: (w) => " gallery".padEnd(w, " "),
			head: () => [],
			bodyLabel: () => "images",
			body: () => ["top text", "middle text", "bottom text", ...Array.from({ length: 12 }, (_, i) => `tail ${i}`)],
			images: () => [
				{ id: "first", line: 1, data: png1, mimeType: "image/png", label: "First shot", maxHeightRows: 5 },
				{ id: "second", line: 2, data: png2, mimeType: "image/png", label: "Second shot", maxHeightRows: 6 },
			],
			pickBody: (line) => {
				pickedLines.push(line);
				return true;
			},
			keys: () => [{ key: "esc", label: "close" }],
			live: () => false,
		};
		// rows=18 -> title(1) + band(1) + rule(1) + footer(1) = 4 fixed -> 14 body rows.
		// At scroll = 0:
		// row 0: "top text" (source line 0)
		// row 1: "First shot" (caption)
		// rows 2..6: first image (5 rows, fits wholly in [0, 14)!)
		// row 7: "middle text" (source line 1)
		// row 8: "Second shot" (caption)
		// rows 9..14: second image (6 rows -> row 14 is clipped off bottom [0, 14)!)
		const s = makeSheet(src, { rows: 18, columns: 80 });
		s.raw();
		s.view.handleInput("g");
		const frame = s.raw();
		const plain = frame.map((l) => stripTerminalSequences(l));

		const kittyRows = frame.filter((l) => l.includes("\x1b_G"));
		assert.equal(kittyRows.length, 1, "first image renders verbatim while second image is clipped");
		assert.ok(plain.some((l) => l.includes("First shot")), "caption label renders");
		assert.ok(plain.some((l) => l.includes("↓") && l.includes("below")), "second clipped image shows placeholder");

		// Clicking "middle text" maps back to source body line 1 (not raw virtual row 7)
		const middleScreenRow = plain.findIndex((l) => l.includes("middle text"));
		assert.ok(middleScreenRow > 0);
		assert.deepEqual(s.view.handleMouse(mouse("click", 4, middleScreenRow)), { handled: true });
		assert.deepEqual(pickedLines, [1]);
		s.view.dispose();
	} finally {
		resetCapabilitiesCache();
	}
});

test("foreign popup renders JPEG image natively on iTerm2", () => {
	setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: false });
	try {
		// Minimal valid JPEG SOF0 header (160x120)
		const jpeg = Buffer.from([
			0xff, 0xd8, // SOI
			0xff, 0xc0, 0x00, 0x11, 0x08,
			0x00, 0x78, // height = 120
			0x00, 0xa0, // width = 160
			0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
			0xff, 0xd9, // EOI
		]).toString("base64");
		const h = harness();
		const tool = row(foreignRenderers(h.kit, { name: "fetch_content" }), { url: "https://example.test/photo.jpg" });
		tool.update({
			isPartial: false,
			result: { content: [{ type: "image", data: jpeg, mimeType: "image/jpeg" }] },
		});
		tool.click();
		const popup = h.popups.at(-1);
		assert.ok(popup);
		const s = makeSheet(new PopupView(quiet(), popup), { rows: 24, columns: 80 });
		assert.ok(s.raw().some((l) => l.includes("\x1b]1337;File=")), "JPEG renders as iTerm2 inline image");
		s.view.dispose();
	} finally {
		resetCapabilitiesCache();
	}
});

test("security: Sheet rejects non-base64 image payloads, sanitizes image metadata and tab labels, and ignores spoofed graphic body lines", () => {
	const png = makePngBase64(16, 16);
	try {
		for (const [proto, badData] of [
			["kitty", `${png}\x1b\\\x1b]52;c;cHduZWQ=\x07`],
			["iterm2", `${png}\x07\x1b]52;c;cHduZWQ=\x07`],
		] as const) {
			setCapabilities({ images: proto, trueColor: true, hyperlinks: false });
			const s = makeSheet({
				title: () => "t",
				tabs: () => [{ key: "a", label: "Out\u009b31m\u202e", badge: "1\u009d2;x\x07", active: true }],
				head: () => [],
				body: () => ["ok", "spoof \x1b_Ga=T;bad\x1b\\ " + "x".repeat(120)],
				images: () => [{ line: 0, data: badData, mimeType: "image/png" }],
				keys: () => [],
				live: () => false,
			}, { rows: 24, columns: 80 });
			const raw = s.raw();
			const joined = raw.join("\n");
			assert.ok(!joined.includes("\x1b]52;"), `${proto}: must block OSC 52 injection via image data`);
			assert.ok(!joined.includes("\u009b") && !joined.includes("\u009d") && !joined.includes("\u202e"), "tabBar must strip C1 and bidi overrides");
			const spoofRow = raw.find((l) => l.includes("spoof"));
			assert.ok(spoofRow !== undefined && visibleWidth(spoofRow) <= 80, "spoofed body line must still be truncated to sheet width");
			s.view.dispose();
		}

		setCapabilities({ images: null, trueColor: true, hyperlinks: false });
		const s2 = makeSheet({
			title: () => "t",
			head: () => [],
			body: () => ["ok"],
			images: () => [{
				line: 0,
				data: "AAAA",
				mimeType: "image/png\x1b]52;c;bWltZQ==\x07",
				filename: "/tmp/a\x1b]52;c;cHdu\x07\u009b31m.png",
				label: "cap\u202e\u009b31m",
			}],
			keys: () => [],
			live: () => false,
		}, { rows: 24, columns: 80 });
		const out2 = s2.raw().join("\n");
		assert.ok(!out2.includes("\x1b]52;"), "fallback image must strip OSC 52 in mimeType and filename");
		assert.ok(!out2.includes("\u009b") && !out2.includes("\u202e"), "fallback image must strip C1 and bidi in filename and label");
		s2.view.dispose();
	} finally {
		resetCapabilitiesCache();
	}
});

test("TuiAltScreen overlay compositing preserves iTerm2 payload intact and avoids Kitty trailing space padding", () => {
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
	try {
		for (const proto of ["iterm2", "kitty"] as const) {
			const writes: string[] = [];
			const term: ConstructorParameters<typeof TuiAltScreen>[0] = {
				columns: 80, rows: 24,
				kittyProtocolActive: false,
				start() {}, stop() {},
				async drainInput() {},
				write(d: string) { writes.push(d); },
				moveBy() {}, hideCursor() {}, showCursor() {},
				clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {},
				setProgress() {}, setProgramStatus() {},
			};
			class TestAltScreen extends TuiAltScreen { flush() { this.doRender(); } }
			const realTui = new TestAltScreen(term);
			realTui.start();
			setCapabilities({ images: proto, trueColor: true, hyperlinks: false });
			const s = new Sheet(realTui, quiet(), {
				title: () => "t",
				head: () => [],
				body: () => ["a", "b"],
				images: () => [{ line: 1, data: png, mimeType: "image/png", maxHeightRows: 6 }],
				keys: () => [],
				live: () => false,
			}, () => {});
			s.attach(realTui.showOverlay(s, SHEET_OVERLAY));
			realTui.flush();
			const out = writes.join("");
			assert.ok(out.includes(png), `${proto}: overlay compositing must keep full base64 payload intact`);
			if (proto === "iterm2") {
				assert.ok(!/\x1b\]1337;File=[^\x07]*\x1b\[0m/.test(out), "iTerm2 OSC 1337 must not be cut with SGR reset");
			} else {
				assert.ok(!/\x1b_G[^\x1b]*\x1b\\ {10,}/.test(out), "Kitty row must not be padded with trailing spaces");
			}
			s.dispose();
			assert.equal(Object.prototype.hasOwnProperty.call(realTui, "compositeOverlays"), false, "dispose restores TUI compositeOverlays");
			realTui.stop();
		}
	} finally {
		resetCapabilitiesCache();
	}
});

test("higher overlays overlapping middle rows of a multi-row Sheet image suppress Kitty and iTerm2 bleed", () => {
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
	try {
		for (const proto of ["kitty", "iterm2"] as const) {
			const writes: string[] = [];
			const term: ConstructorParameters<typeof TuiAltScreen>[0] = {
				columns: 80, rows: 24, kittyProtocolActive: false,
				start() {}, stop() {}, async drainInput() {},
				write(d: string) { writes.push(d); },
				moveBy() {}, hideCursor() {}, showCursor() {},
				clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {},
				setProgress() {}, setProgramStatus() {},
			};
			class TestAltScreen extends TuiAltScreen { flush() { this.doRender(); } }
			const tui = new TestAltScreen(term);
			tui.start();
			setCapabilities({ images: proto, trueColor: true, hyperlinks: false });
			const s = new Sheet(tui, quiet(), {
				title: () => "t",
				head: () => [],
				body: () => Array.from({ length: 15 }, (_, i) => `l${i}`),
				images: () => [{ line: 0, data: png, mimeType: "image/png", maxHeightRows: 6 }],
				keys: () => [],
				live: () => false,
			}, () => {});
			s.attach(tui.showOverlay(s, SHEET_OVERLAY));
			tui.showOverlay(
				{ render: () => ["+------+", "|MODAL |", "|2..5  |", "+------+"], invalidate() {} },
				{ anchor: "top-left", row: 2, col: 10, width: 8, maxHeight: 4, nonCapturing: true },
			);
			tui.flush();
			const leaked = writes.join("").match(/\x1b_Ga=[Tp][^\x1b]*\x1b\\|\x1b\[\d+A\x1b\]1337;File=[^\x07]*\x07/g) ?? [];
			assert.equal(leaked.length, 0, `${proto}: higher overlay overlapping middle image rows must suppress image bleed`);
			s.dispose();
			tui.stop();
		}
	} finally {
		resetCapabilitiesCache();
	}
});

test("zero-height and side-by-side higher overlays never emit broken iTerm2 OSC 1337 or space-padded Kitty rows", () => {
	const png = makePngBase64(16, 16);
	try {
		for (const proto of ["kitty", "iterm2"] as const) {
			for (const mode of ["empty", "beside"] as const) {
				const writes: string[] = [];
				const term: ConstructorParameters<typeof TuiAltScreen>[0] = {
					columns: 100, rows: 24, kittyProtocolActive: false,
					start() {}, stop() {}, async drainInput() {},
					write(d: string) { writes.push(d); },
					moveBy() {}, hideCursor() {}, showCursor() {},
					clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {},
					setProgress() {}, setProgramStatus() {},
				};
				class TestAltScreen extends TuiAltScreen { flush() { this.doRender(); } }
				const tui = new TestAltScreen(term);
				tui.start();
				setCapabilities({ images: proto, trueColor: true, hyperlinks: false });
				const s = new Sheet(tui, quiet(), {
					title: () => "t",
					head: () => [],
					body: () => ["a", "b"],
					images: () => [{ line: 0, data: png, mimeType: "image/png", maxHeightRows: 14 }],
					keys: () => [],
					live: () => false,
				}, () => {});
				s.attach(tui.showOverlay(s, SHEET_OVERLAY));
				if (mode === "empty") {
					tui.showOverlay({ render: () => [], invalidate() {} }, { anchor: "top-left", row: 3, width: 40, nonCapturing: true });
				} else {
					tui.showOverlay({ render: () => ["+----+", "|SIDE|", "+----+"], invalidate() {} }, { anchor: "center", width: 40, maxHeight: 4, nonCapturing: true });
				}
				tui.flush();
				const out = writes.join("");
				assert.equal(/\x1b\]1337;File=[^\x07]*\x1b\[0m/.test(out), false, `${proto}/${mode}: must never emit truncated iTerm2 OSC 1337`);
				assert.equal(/\x1b_Ga=T[^\x1b]*\x1b\\ {10,}/.test(out), false, `${proto}/${mode}: must never emit space-padded Kitty line`);
				if (mode === "empty") {
					assert.ok(out.includes(png), `${proto}/empty: zero-height overlay must preserve full image`);
				} else {
					assert.ok(out.includes("|SIDE|"), `${proto}/beside: side overlay text must stay intact`);
				}
				s.dispose();
				tui.stop();
			}
		}
	} finally {
		resetCapabilitiesCache();
	}
});

test("covered multi-chunk Kitty Sheet scrubs continuation chunks and covered iTerm2 Sheet preserves same-size higher overlay", () => {
	try {
		// 1. Multi-chunk Kitty (>4,096 base64 chars -> chunk 0 + m=1/m=0 continuations).
		const largePng = Buffer.concat([
			Buffer.from(makePngBase64(64, 64), "base64"),
			Buffer.alloc(4500, 0x41),
		]).toString("base64");
		{
			const writes: string[] = [];
			const term: ConstructorParameters<typeof TuiAltScreen>[0] = {
				columns: 80, rows: 24, kittyProtocolActive: false,
				start() {}, stop() {}, async drainInput() {},
				write(d: string) { writes.push(d); },
				moveBy() {}, hideCursor() {}, showCursor() {},
				clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {},
				setProgress() {}, setProgramStatus() {},
			};
			class TestAltScreen extends TuiAltScreen { flush() { this.doRender(); } }
			const tui = new TestAltScreen(term);
			tui.start();
			setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
			const s = new Sheet(tui, quiet(), {
				title: () => "t",
				head: () => [],
				body: () => ["a", "b"],
				images: () => [{ line: 0, data: largePng, mimeType: "image/png", maxHeightRows: 10 }],
				keys: () => [],
				live: () => false,
			}, () => {});
			s.attach(tui.showOverlay(s, SHEET_OVERLAY));
			tui.showOverlay(
				{ render: () => ["+------+", "|MODAL |", "+------+"], invalidate() {} },
				{ anchor: "top-left", row: 5, col: 50, width: 8, maxHeight: 3, nonCapturing: true },
			);
			tui.flush();
			const out = writes.join("");
			const leaked = out.match(/\x1b_G(?!a=d\b)[^\x1b]*(?:\x1b\\|$)/g) ?? [];
			assert.equal(leaked.length, 0, `multi-chunk Kitty continuation chunks must be scrubbed (found ${leaked.length})`);
			s.dispose();
			tui.stop();
		}

		// 2. Same-size higher non-Sheet iTerm2 overlay on the same row must stay intact.
		const lowerPng = Buffer.alloc(100, 0x11).toString("base64");
		const upperPng = Buffer.alloc(100, 0x22).toString("base64");
		{
			const writes: string[] = [];
			const term: ConstructorParameters<typeof TuiAltScreen>[0] = {
				columns: 80, rows: 24, kittyProtocolActive: false,
				start() {}, stop() {}, async drainInput() {},
				write(d: string) { writes.push(d); },
				moveBy() {}, hideCursor() {}, showCursor() {},
				clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {},
				setProgress() {}, setProgramStatus() {},
			};
			class TestAltScreen extends TuiAltScreen { flush() { this.doRender(); } }
			const tui = new TestAltScreen(term);
			tui.start();
			setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: false });
			const s = new Sheet(tui, quiet(), {
				title: () => "t",
				head: () => [],
				body: () => ["a", "b"],
				images: () => [{ line: 0, data: lowerPng, mimeType: "image/png", maxHeightRows: 4 }],
				keys: () => [],
				live: () => false,
			}, () => {});
			s.attach(tui.showOverlay(s, SHEET_OVERLAY));
			const upperIterm = `\x1b]1337;File=inline=1;size=100;width=24;height=auto:${upperPng}\x07`;
			tui.showOverlay(
				{ render: () => [upperIterm], invalidate() {} },
				{ anchor: "top-left", row: 4, col: 0, width: 80, maxHeight: 1, nonCapturing: true },
			);
			tui.flush();
			const out = writes.join("");
			assert.ok(out.includes(upperPng), "higher non-Sheet same-size iTerm2 overlay must stay intact");
			assert.ok(!out.includes(lowerPng), "lower covered Sheet iTerm2 image must be scrubbed");
			s.dispose();
			tui.stop();
		}
	} finally {
		resetCapabilitiesCache();
	}
});
