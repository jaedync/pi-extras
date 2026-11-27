import assert from "node:assert/strict";
import test from "node:test";
import { getMarkdownTheme, initTheme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { layoutCacheSize, markdownIsSafe, MAX_EXPANDED_LINES, messageBody } from "../lib/band/message.ts";
import { createMeshMessageRenderer } from "../lib/tool-display/mesh.ts";
import { quiet } from "./support/quiet-theme.ts";
// Pi hands renderers this Proxy; its identity stays the same when the theme changes.
import { theme as piTheme } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";

initTheme("dark");
const theme = quiet();
const plain = (lines: string[]) => lines.map((line) => stripTerminalSequences(line).trimEnd());
function counting() {
	const base = getMarkdownTheme();
	const counter = { calls: 0 };
	const markdown = { ...base, highlightCode: (code: string, lang?: string) => { counter.calls++; return base.highlightCode!(code, lang); } };
	return { markdown, counter };
}

// Mail comes from other sessions and subagents, so a hostile or buggy body must not reach the parser.
const deepQuote = "> ".repeat(3000) + "hello";
const deepList = Array.from({ length: 2000 }, (_, i) => "  ".repeat(i) + "- x").join("\n");

test("deeply nested or oversized mail never reaches the Markdown parser", () => {
	assert.equal(markdownIsSafe(deepQuote), false);
	assert.equal(markdownIsSafe(deepList), false);
	assert.equal(markdownIsSafe("x".repeat(200_000)), false);
	assert.equal(markdownIsSafe("line\n".repeat(20_000)), false);
	assert.equal(markdownIsSafe("## Plan\n\n> quoted\n>> twice\n\n- a\n  - b\n    - c\n\n```js\nconst x = 1;\n```"), true);
});

test("unsafe mail renders as bounded plain text with a note, quickly", () => {
	for (const text of [deepQuote, deepList]) {
		const started = performance.now();
		const lines = plain(messageBody(theme, 100, text, "text", null, getMarkdownTheme()));
		assert.ok(performance.now() - started < 500, "plain fallback stays fast");
		assert.match(lines.join("\n"), /plain text/);
		assert.ok(lines.length <= MAX_EXPANDED_LINES + 2, `bounded: ${lines.length}`);
	}
});

test("the expanded view of a huge plain body is bounded", () => {
	const lines = plain(messageBody(theme, 80, "word ".repeat(400_000), "text", null));
	assert.ok(lines.length <= MAX_EXPANDED_LINES + 2, `bounded: ${lines.length}`);
	assert.match(lines.at(-1)!, /more (lines|characters)/);
});

test("a Markdown render that throws falls back to plain text", () => {
	const markdown = { ...getMarkdownTheme(), highlightCode: () => { throw new RangeError("Maximum call stack size exceeded"); } };
	const lines = plain(messageBody(theme, 80, "```js\nconst x = 1;\n```", "text", null, markdown));
	assert.match(lines.join("\n"), /const x = 1;/);
});

test("a mesh row parses its body once although Pi hands out a fresh Markdown theme each call", () => {
	const counter = { calls: 0 };
	// Pi's getMarkdownTheme() builds a new object per call; the row asks for one every frame.
	const source = () => ({ ...getMarkdownTheme(), highlightCode: (code: string, lang?: string) => { counter.calls++; return getMarkdownTheme().highlightCode!(code, lang); } });
	const body = "```js\n" + Array.from({ length: 150 }, (_, i) => `const w${i} = ${i};`).join("\n") + "\n```";
	const message = { role: "custom", customType: "remote-pi:mesh-message", display: true, timestamp: 0,
		content: `[agent-network] message from "/Users/x@peer" (id=01a):\n${body}\n\n(If a reply is expected, call agent_send with to="/Users/x@peer" and re="01a".)` };
	const row = createMeshMessageRenderer(source)(message as never, { expanded: false } as never, theme as never)!;
	for (let i = 0; i < 20; i++) row.render(100);
	assert.equal(counter.calls, 1);
});

test("repeated redraws reuse the rendered body until width or theme changes", () => {
	const { markdown, counter } = counting();
	const text = "```js\n" + Array.from({ length: 200 }, (_, i) => `const v${i} = ${i};`).join("\n") + "\n```";
	for (let i = 0; i < 20; i++) messageBody(theme, 100, text, "text", 8, markdown);
	assert.equal(counter.calls, 1, "one parse for twenty frames");
	messageBody(theme, 100, text, "text", null, markdown);
	assert.equal(counter.calls, 1, "expanding reuses the same layout");
	messageBody(theme, 90, text, "text", 8, markdown);
	assert.equal(counter.calls, 2, "a new width lays out again");
	messageBody(quiet(), 90, text, "text", 8, markdown);
	assert.equal(counter.calls, 3, "a new theme lays out again");
});

// Fold mode draws every row of the transcript on each frame, so one frame can hold far more bodies than a small cache.
const coded = (i: number, extra = "") => `Body ${i}${extra}\n\n\`\`\`js\nconst n${i} = ${i};\n\`\`\``;
const nextFrame = () => new Promise<void>((resolve) => setImmediate(resolve));

test("a frame with a hundred bodies parses each body once, also on the next frames", async () => {
	const { markdown, counter } = counting();
	for (let frame = 0; frame < 3; frame++) {
		for (let i = 0; i < 100; i++) messageBody(theme, 100, coded(i, " frames"), "text", 8, markdown);
		await nextFrame();
	}
	assert.equal(counter.calls, 100, "frames 2 and 3 reuse the layouts of frame 1");
});

test("a width change or a theme switch lays out every body of a large frame again, once", async () => {
	const { markdown, counter } = counting();
	const frame = (bandTheme: typeof theme, width: number) => {
		for (let i = 0; i < 100; i++) messageBody(bandTheme, width, coded(i, " switch"), "text", 8, markdown);
	};
	frame(theme, 100);
	await nextFrame();
	frame(theme, 100);
	assert.equal(counter.calls, 100);
	frame(theme, 80);
	await nextFrame();
	frame(theme, 80);
	assert.equal(counter.calls, 200, "a new width lays out again, once");
	const next = quiet();
	frame(next, 80);
	await nextFrame();
	frame(next, 80);
	assert.equal(counter.calls, 300, "a new theme lays out again, once");
});

test("a body whose text changes shows the new text", () => {
	const markdown = getMarkdownTheme();
	let text = "The reply so far";
	assert.match(plain(messageBody(theme, 100, text, "text", null, markdown)).join("\n"), /The reply so far/);
	text += " and **more words**";
	const lines = plain(messageBody(theme, 100, text, "text", null, markdown)).join("\n");
	assert.match(lines, /The reply so far and more words/);
});

test("over its budget, the cache lets go of bodies that the last frame did not draw, and keeps the ones it drew", async () => {
	// Plain bodies of 30,000 characters: 200 of them hold far more than the budget of 4 million characters.
	const big = (set: string, i: number) => `${set} ${i} ` + "word ".repeat(6_000);
	const frame = (set: string) => {
		for (let i = 0; i < 200; i++) messageBody(theme, 100, big(set, i), "text", 8);
	};
	frame("first");
	await nextFrame();
	const drawn = layoutCacheSize();
	assert.ok(drawn.chars > 4_000_000, `a large frame keeps all its bodies: ${drawn.chars}`);
	// Bodies not drawn wait 8 frames before they go.
	for (let i = 0; i < 9; i++) {
		frame("second");
		await nextFrame();
	}
	const after = layoutCacheSize();
	assert.ok(after.chars <= drawn.chars * 1.1, `the first frame's bodies were let go: ${after.chars}`);
	const { markdown, counter } = counting();
	for (let i = 0; i < 50; i++) messageBody(theme, 100, coded(i, " kept"), "text", 8, markdown);
	await nextFrame();
	for (let i = 0; i < 50; i++) messageBody(theme, 100, coded(i, " kept"), "text", 8, markdown);
	assert.equal(counter.calls, 50, "bodies drawn since the last sweep stay");
});

test("a theme switch through Pi's theme proxy lays out the body again in the new colors", () => {
	const text = "A body drawn before **and after** a theme switch";
	const band = piTheme as never;
	try {
		initTheme("dark");
		const dark = messageBody(band, 80, text, "text", null, getMarkdownTheme());
		initTheme("light");
		const light = messageBody(band, 80, text, "text", null, getMarkdownTheme());
		assert.notDeepEqual(light, dark, "the light theme does not reuse the dark rows");
		assert.ok(light.join("").includes(piTheme.getFgAnsi("text")), "the rows have the light text color");
		assert.ok(!light.join("").includes((initTheme("dark"), piTheme.getFgAnsi("text"))), "no dark text color is left");
	} finally {
		initTheme("dark");
	}
});

test("the budget holds also when the frames after a large one draw only bodies it has", async () => {
	const big = (i: number) => `budget ${i} ` + "word ".repeat(9_000);
	// The 20 frames are more than the 8 that bodies not drawn wait.
	for (let i = 0; i < 200; i++) messageBody(theme, 100, big(i), "text", 8);
	await nextFrame();
	for (let frame = 0; frame < 20; frame++) {
		for (let i = 0; i < 5; i++) messageBody(theme, 100, big(i), "text", 8);
		await nextFrame();
	}
	const { chars } = layoutCacheSize();
	assert.ok(chars <= 4_000_000, `bodies no longer drawn were let go: ${chars} characters kept`);
});

test("over the budget, a frame that draws only some bodies does not let go of the others at once", async () => {
	const { markdown, counter } = counting();
	const big = (i: number) => `partial ${i} ` + "word ".repeat(9_000);
	const all = () => {
		// The parsed bodies come first, so they are the oldest when the cache lets go.
		for (let i = 0; i < 20; i++) messageBody(theme, 100, coded(i, " partial"), "text", 8, markdown);
		for (let i = 0; i < 100; i++) messageBody(theme, 100, big(i), "text", 8);
	};
	all();
	await nextFrame();
	// An overlay frame over cached transcript rows draws one body only.
	messageBody(theme, 100, big(0), "text", 8);
	await nextFrame();
	all();
	assert.equal(counter.calls, 20, "the full frame after it parses no body again");
});

// Keep this test last: it leaves the cache above its hard limit.
test("a frame that holds more than the hard limit keeps its bodies, so the next frame lays out none again", async () => {
	let painted = 0;
	const counted = { ...quiet(), fg: (key: string, text: string) => { painted++; return quiet().fg(key, text); } };
	const huge = (i: number) => `huge ${i} ` + "x".repeat(1_000_000);
	const frame = () => {
		for (let i = 0; i < 70; i++) messageBody(counted, 100, huge(i), "text", 8);
	};
	frame();
	assert.ok(layoutCacheSize().chars > 64_000_000, "the frame is over the hard limit");
	await nextFrame();
	painted = 0;
	frame();
	assert.equal(painted, 0, "the second frame reuses every layout");
});
