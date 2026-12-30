import { test } from "node:test";
import assert from "node:assert/strict";
import { stripAnsi, visibleWidth } from "../lib/ansi.ts";
import { formatIncrement } from "../lib/status-plus-spend.ts";
import { OTHER_PROVIDER } from "../lib/status-plus-render.ts";
import { footerKey, footerLayout, renderFooter, statusKeyAt, type FooterModel, type FooterRow } from "../lib/status-plus-footer.ts";

const paint = { fg: (_tone: string, text: string) => `\x1b[2m${text}\x1b[22m` };
const NOON = Date.parse("2026-07-01T17:00:00Z"); // 12:00 Central

function model(overrides: Partial<FooterModel> = {}): FooterModel {
	return {
		nowMs: NOON,
		lastApiEndMs: NOON,
		cache: { kind: "warm", tone: "dim", label: "2m warm" },
		context: { usedTokens: 112_000, limitTokens: 272_000, percent: 41.2 },
		modelName: "gpt-5.6-sol",
		thinkingLevel: "high",
		counters: { prompts: 12, turns: 31, toolCalls: 48 },
		cwd: "~/projects/example-app",
		gitBranch: "main",
		sessionName: "e2e",
		tokens: { input: 1_200_000, cacheWrite: 310_000, cacheRead: 9_800_000, output: 48_000 },
		cacheHitPct: 92,
		rows: [
			{ id: "anthropic", cost: 1.84, airtimeMs: 725_000, tokens: { input: 9_400_000, output: 41_000 }, entries: [
				{ label: "5h", usedPct: 47, resetMs: NOON + 3 * 3_600_000 },
				{ label: "7d", usedPct: 12, resetMs: NOON + 3 * 86_400_000 + 12 * 3_600_000 + 47 * 60_000 },
				{ label: "fable", usedPct: 21, resetMs: NOON + 3 * 86_400_000 + 12 * 3_600_000 + 47 * 60_000 },
				{ label: "", remainingText: "$87/$100" },
			] },
			{ id: "openai-codex", cost: 0.62, airtimeMs: 250_000, tokens: { input: 80_000, output: 5_200 }, entries: [
				{ label: "5h", usedPct: 3, resetMs: NOON + 5 * 3_600_000 + 12 * 60_000 },
				{ label: "7d", usedPct: 78, resetMs: NOON + 3 * 86_400_000 },
			] },
			{ id: "openrouter", cost: 0.31, airtimeMs: 40_000, tokens: { input: 12_000, output: 900 }, entries: [{ label: "", remainingText: "$4.20 credits left" }] },
			{ id: "opencode-go", cost: 0.0012, airtimeMs: 62_000, tokens: { input: 6_000, output: 700 }, billingNote: "billing Zen", entries: [
				{ label: "5h", usedPct: 100, exhausted: true, resetMs: NOON + 4 * 3_600_000 },
				{ label: "7d", usedPct: 3 }, { label: "mo", usedPct: 9 },
			] },
			{ id: "opencode", cost: 0.05, airtimeMs: 12_000, tokens: { input: 2_000, output: 200 }, entries: [], note: "balance not exposed by OpenCode" },
			{ id: "kimi-coding", cost: 0, airtimeMs: 90_000, tokens: { input: 0, output: 0 }, entries: [{ label: "5h", usedPct: 50 }] },
		],
		extensionStatuses: [],
		...overrides,
	};
}

function columns(line: string, char = "│"): number[] {
	const plain = stripAnsi(line);
	const out: number[] = [];
	for (let i = 0; i < plain.length; i++) if (plain[i] === char) out.push(i);
	return out;
}

test("wide terminal: two grid lines plus one row per provider with spend", () => {
	const lines = renderFooter(model(), 150, paint);
	const plain = lines.map(stripAnsi);
	assert.equal(plain.length, 7, plain.join("\n"));
	assert.match(plain[0], /^12:00 [█▏▎▍▌▋▊▉░]{20} 112k \/ 272k\s+│ gpt-5\.6-sol high\s+│ \$2\.82 · 19m\s+│ ~\/projects\/example-app \(main\) · e2e$/);
	// Fresh input and cache writes are separate figures (both cost more than reads).
	assert.match(plain[1], /^ +12 prompts · 31 turns · 48 tools\s+│ 1\.2M in · 310k write · 9\.8M read · 48k out\s+│ cache 92% · 2m warm$/);
	// Columns hug their content: one space either side of each separator. The
	// cost cell alone may pad, because line two's token cell spans it.
	assert.ok(plain[0].includes("272k │ gpt-5.6-sol high │ $2.82 · 19m"), plain[0]);
	assert.ok(plain[0].includes("│ ~/projects/example-app (main) · e2e"), plain[0]);
	// Line two's token cell spans the model and cost cells, so it has one
	// separator fewer; the outer two line up with line one's first and last.
	const [c0, , c2] = columns(plain[0]);
	assert.deepEqual(columns(plain[1]), [c0, c2], "grid separators align");
	assert.ok(plain[1].includes("48 tools │ 1.2M in"), plain[1]);
	// Counters end where the context figure above them ends.
	assert.equal(plain[1].indexOf("tools") + "tools".length, plain[0].indexOf("272k") + "272k".length, plain.slice(0, 2).join("\n"));
	// Grid separators line up between the two header lines.
	assert.deepEqual(columns(plain[1]), [columns(plain[0])[0], columns(plain[0])[2]]);
	// Rows: kimi-coding has no spend, so it is absent; order follows provider rank.
	assert.deepEqual(plain.slice(2).map((l) => l.trim().split(/\s+/)[0]), ["Ant", "Cdx", "Ort", "Go", "Zen"]);
	assert.ok(!plain.some((l) => l.includes("kimi")));
	for (const line of lines) assert.ok(visibleWidth(line) <= 150, `too wide: ${stripAnsi(line)}`);
});

test("row columns align with mixed cost and airtime widths", () => {
	const lines = renderFooter(model(), 150, paint).map(stripAnsi).slice(2);
	const seps = lines.map((l) => columns(l));
	for (const s of seps) assert.deepEqual(s.slice(0, 3), seps[0].slice(0, 3), lines.join("\n"));
	// Per-provider tokens sit between the money and the limits.
	assert.ok(lines.some((l) => /Ant\s+\$1\.84 · 12m05s │ 9\.4M in · 41k out\s+│ 5h 47%/.test(l)), lines.join("\n"));
	assert.ok(lines.some((l) => /Cdx\s+\$0\.62 · +4m10s │ 80k in · 5\.2k out\s+│ 5h 3%/.test(l)), lines.join("\n"));
	// Costs are right-aligned: every "$" amount ends at the same column.
	const costEnds = lines.map((l) => l.indexOf(" · ", 0));
	assert.ok(costEnds.every((c) => c === costEnds[0]), lines.join("\n"));
	assert.ok(lines.some((l) => /\$0\.0012 · /.test(l)), "tiny cost keeps its precision");
	assert.ok(lines.some((l) => / \$1\.84 · 12m05s /.test(l)));
	assert.ok(lines.some((l) => /Go\s+\$0\.0012 · +1m02s │ 6\.0k in · 700 out\s+│ 5h 100% · 7d 3% · mo 9%   billing Zen\s+│ 4pm/.test(l)), lines.join("\n"));
	assert.ok(lines.some((l) => /Ant .*│ 5h 47% · 7d 12% · fable 21% · \$87\/\$100 left\s+│ 3pm · Sun 12:47am$/.test(l)), "shared resets said once: " + lines.join("\n"));
	assert.ok(lines.some((l) => /Cdx .*│ 5h 3% · 7d 78%\s+│ 5:12pm · Sat 12pm/.test(l)), lines.join("\n"));
	assert.ok(lines.some((l) => /Zen .*│ balance not exposed by OpenCode\s+│$/.test(l)), lines.join("\n"));
});

test("a row whose time nobody measured leaves it out, and its columns stay in line", () => {
	const rows = model().rows.map((row) => (row.id === "opencode-go" ? { ...row, airtimeMs: 0 } : row));
	const lines = renderFooter(model({ rows }), 150, paint).map(stripAnsi).slice(2);
	const go = lines.find((line) => line.trim().startsWith("Go")) ?? "";
	assert.match(go, /Go\s+\$0\.0012 +│ 6\.0k in · 700 out/);
	for (const line of lines) assert.deepEqual(columns(line).slice(0, 2), columns(lines[0] ?? "").slice(0, 2), lines.join("\n"));
	const alone = renderFooter(model({ rows: rows.filter((row) => row.id === "opencode-go") }), 150, paint).map(stripAnsi).at(-1) ?? "";
	assert.match(alone, /Go  \$0\.0012 │ 6\.0k in/);
});

test("narrow terminal drops resets, then tokens, then airtime, and never exceeds the width", () => {
	for (const width of [110, 100, 84, 76, 64, 60, 50]) {
		const lines = renderFooter(model(), width, paint);
		for (const line of lines) assert.ok(visibleWidth(line) <= width, `${width}: ${stripAnsi(line)}`);
	}
	const at100 = renderFooter(model(), 100, paint).map(stripAnsi);
	assert.ok(at100.some((l) => /12 prompts 31 turns 48 tools/.test(l)), "counters never abbreviate");
	assert.match(at100[0], /│ …[a-z/-]* \(main\) e2e$/, "place keeps its tail: " + at100[0]);
	assert.ok(at100[1].endsWith("92% 2m warm"), at100[1]);
	assert.ok(at100.some((l) => l.includes("Sun 12:47am")), "rows still fit with resets at 100");
	assert.ok(at100.some((l) => /9\.4M in 41k out/.test(l)), "rows still carry tokens at 100");
	// Reset times go before token counts: a row never shows resets once its tokens are gone.
	let tokensWithoutResets = 0;
	for (let width = 150; width >= 50; width--) {
		const rows = renderFooter(model(), width, paint).map(stripAnsi).filter((l) => /^Ant /.test(l));
		const tokens = rows.some((l) => /9\.4M in/.test(l));
		const resets = rows.some((l) => l.includes("Sun 12:47am"));
		assert.ok(tokens || !resets, `${width}: ${rows.join("\n")}`);
		if (tokens && !resets) tokensWithoutResets++;
	}
	assert.ok(tokensWithoutResets > 0, "some width keeps the tokens after the resets are gone");
	const at84 = renderFooter(model(), 84, paint).map(stripAnsi);
	assert.ok(at84.some((l) => /9\.4M in 41k out/.test(l)), "row tokens outlast resets: " + at84.join("\n"));
	assert.ok(!at84.some((l) => l.includes("Sun 12:47am")), "reset column dropped first");
	assert.ok(at84.some((l) => /7d 78% 3d/.test(l)), "hot windows keep an inline countdown");
	const at76 = renderFooter(model(), 76, paint).map(stripAnsi);
	assert.ok(!at76.some((l) => l.includes("41k out")), "tokens go next");
	const at64 = renderFooter(model(), 64, paint).map(stripAnsi);
	assert.ok(at64.some((l) => l.includes("12m05s")), "removing dots keeps airtime longer");
	const at50 = renderFooter(model(), 50, paint).map(stripAnsi);
	assert.ok(!at50.some((l) => l.includes("12m05s")), "airtime dropped only when necessary");
});

test("clock carries the cache tone and a session with no rows is two lines", () => {
	const toned = { fg: (tone: string, text: string) => `<${tone}>${text}</${tone}>` };
	// The tagging painter inflates visible widths, so give the full grid room.
	const cold = renderFooter(model({ cache: { kind: "cold", tone: "error", label: "6m cold" }, rows: [] }), 400, toned);
	assert.equal(cold.length, 2);
	assert.ok(cold[0].startsWith("<error>12:00</error>"), cold[0]);
	assert.ok(cold[1].endsWith("<error>6m cold</error>"), cold[1]);
	const fresh = renderFooter(model({ cache: { kind: "none", tone: "dim", label: "no calls yet" }, cacheHitPct: undefined, rows: [] }), 400, toned);
	assert.ok(fresh[1].endsWith("<dim>no calls yet</dim>") && !fresh[1].includes("cache"), fresh[1]);
});

test("narrow layouts remove decoration before hiding or combining token classes", () => {
	for (const width of [60, 64, 80, 84, 100, 110]) {
		const lines = renderFooter(model(), width, paint).map(stripAnsi);
		const tokens = lines.find(line => line.includes("310k write"));
		assert.ok(tokens?.includes("1.2M in 310k write 9.8M read 48k out"), `${width}: ${lines.join("\n")}`);
		assert.ok(!lines.some(line => line.includes("1.5M in")), "writes never become input");
		assert.ok(lines.every(line => !line.includes(" · ")), `${width}: no decorative dots`);
		assert.ok(lines.every(line => visibleWidth(line) <= width));
	}
});

test("cache writes stay split when the long model cell already made room", () => {
	// A long model id widens the middle span, so
	// the token cell has slack and the split costs the place cell nothing.
	const m = model({
		modelName: "opencode-go/deepseek-v4-flash-vision-exp",
		thinkingLevel: "max",
		context: { usedTokens: 17_000, limitTokens: 1_000_000, percent: 1.7 },
		counters: { prompts: 2, turns: 8, toolCalls: 7 },
		cwd: "~",
		gitBranch: null,
		sessionName: null,
		tokens: { input: 12_000, cacheWrite: 3_000, cacheRead: 106_000, output: 1_800 },
		cacheHitPct: 98,
		rows: [{ id: "opencode-go", cost: 0.0053, airtimeMs: 39_000, tokens: { input: 12_000, output: 1_800 }, entries: [
			{ label: "5h", usedPct: 0 }, { label: "7d", usedPct: 44 }, { label: "mo", usedPct: 83 },
		] }],
	});
	const lines = renderFooter(m, 110, paint).map(stripAnsi);
	assert.ok(lines[1].includes("12k in 3.0k write 106k read 1.8k out"), lines[1]);
	assert.ok(lines[0].endsWith("│ ~"), lines[0]);
	assert.deepEqual(columns(lines[1]), [columns(lines[0])[0], columns(lines[0])[2]]);
});

test("zero writes are omitted without changing input, independent of provider names", () => {
	for (const id of ["openai-codex", "anthropic", "custom-proxy"]) {
		const m = model({ tokens: { input: 1_200_000, cacheWrite: 0, cacheRead: 9_800_000, output: 48_000 }, rows: [{ id, cost: 1, airtimeMs: 1000, tokens: { input: 1, output: 1 }, entries: [] }] });
		for (const width of [150, 110, 100, 60]) {
			const lines = renderFooter(m, width, paint).map(stripAnsi);
			const tokens = lines.find(line => line.includes("1.2M in"));
			assert.ok(tokens?.includes("9.8M read") && tokens.includes("48k out"), `${id} ${width}: ${lines.join("\n")}`);
			assert.ok(lines.every(line => !line.includes("write") && !line.includes("?")), "no zero-write field or placeholder");
		}
	}
});

test("zero recorded cache counts show only input, read and output without placeholders", () => {
	const lines = renderFooter(model({ tokens: { input: 10, cacheWrite: 0, cacheRead: 0, output: 5 } }), 150, paint).map(stripAnsi);
	assert.ok(lines[1].includes("10 in · 0 read · 5 out"), lines[1]);
	assert.ok(!lines[1].includes("?") && !lines[1].includes("write"), lines[1]);
});

test("layout changes never mutate the accounting model", () => {
	const m = model();
	const before = structuredClone(m);
	for (const width of [60, 80, 100, 150, 200]) renderFooter(m, width, paint);
	assert.deepEqual(m, before);
});

test("compact layout preserves literal middle dots supplied by other content", () => {
	const lines = renderFooter(model({ cwd: "~/a·b", gitBranch: null, sessionName: "note·name", extensionStatuses: [{ key: "external", text: "external · status" }], rows: [] }), 110, paint).map(stripAnsi);
	assert.ok(lines[0].includes("a·b"));
	assert.ok(lines[0].includes("note·name"));
	assert.ok(lines[1].includes("cache 92% 2m warm"), "existing tail cell is preserved");
	assert.ok(lines.some((line) => line.includes("  external ·")), lines.join("\n"));
});

test("clock is the last completed call, never the wall clock", () => {
	const toned = { fg: (tone: string, text: string) => `<${tone}>${text}</${tone}>` };
	// The footer re-renders on a timer, so a wall clock would tick; the point
	// of the cell is "when was the cache last kept warm".
	const lastCall = NOON - 7 * 60_000; // 11:53 Central
	const warm = renderFooter(model({ nowMs: NOON, lastApiEndMs: lastCall, cache: { kind: "warm", tone: "dim", label: "7m warm" }, rows: [] }), 400, toned);
	assert.ok(warm[0].startsWith("<dim>11:53</dim>"), warm[0]);
	// After compaction the last call still anchors the clock.
	const newCtx = renderFooter(model({ nowMs: NOON, lastApiEndMs: lastCall, cache: { kind: "new-ctx", tone: "dim", label: "new ctx" }, rows: [] }), 400, toned);
	assert.ok(newCtx[0].startsWith("<dim>11:53</dim>"), newCtx[0]);
	// Before the first call there is nothing to anchor to.
	const fresh = renderFooter(model({ nowMs: NOON, lastApiEndMs: undefined, cache: { kind: "none", tone: "dim", label: "no calls yet" }, rows: [] }), 400, toned);
	assert.ok(fresh[0].startsWith("<dim>--:--</dim>"), fresh[0]);
});

test("remote-pi mesh state joins the cache cell on the second grid line", () => {
	const mesh = { session: "backend", peerCount: 2, relay: "paired" as const, device: "ab12" };
	const lines = renderFooter(model({ rows: [], mesh }), 170, paint).map(stripAnsi);
	assert.equal(lines.length, 2, lines.join("\n"));
	assert.match(lines[1], /│ cache 92% · 2m warm │ backend \(2\) · relay · ab12$/);
	// The grid still aligns: the tail column starts at the same place on both
	// lines, and the mesh cell only adds a separator inside that tail.
	const top = columns(lines[0]);
	const bottom = columns(lines[1]);
	assert.equal(top[0], bottom[0]);
	assert.equal(top[2], bottom[1]);
	assert.equal(bottom.length, 3);
});

test("mesh state gets its own line when the tail is too narrow for both", () => {
	const mesh = { session: "backend", peerCount: 2, relay: "unpaired" as const, device: "ab12" };
	const lines = renderFooter(model({ mesh }), 110, paint).map(stripAnsi);
	const grid = lines.slice(0, 2);
	assert.ok(grid.every((line) => !line.includes("backend")), lines.join("\n"));
	// Narrow enough to force compact spacing, so the relay shortens too.
	assert.match(lines[2], /^backend \(2\) (· )?relay (\?|unpaired) (· )?ab12$/);
	assert.ok(lines.length > 3, "provider rows follow the mesh line");
});

test("model id wears its provider colour and the effort level Pi's thinking tone", () => {
	const toned = { fg: (tone: string, text: string) => `<${tone}>${text}</${tone}>` };
	const line = renderFooter(model({ rows: [], providerId: "anthropic", modelName: "claude-fable-5-1", thinkingLevel: "high" }), 200, toned)[0];
	assert.match(line, /\x1b\[38;2;\d+;\d+;\d+mclaude-fable-5-1\x1b\[39m <thinkingHigh>high<\/thinkingHigh>/, line);
	// Another provider wears the shared color for other providers; an unknown level is dim.
	const other = renderFooter(model({ rows: [], providerId: "kimi-coding", modelName: "k2", thinkingLevel: "turbo" }), 200, toned)[0];
	assert.ok(other.includes(`\x1b[38;2;${OTHER_PROVIDER.join(";")}mk2\x1b[39m <dim>turbo</dim>`), other);
	// With no model at all there is no provider to show.
	const none = renderFooter(model({ rows: [], providerId: undefined, modelName: "no-model", thinkingLevel: undefined }), 200, toned)[0];
	assert.ok(none.includes("<text>no-model</text>"), none);
	assert.equal(columns(stripAnsi(line)).length, 3, "colouring never widens the cell");
});

test("animated spend fades the eased figure through red while it moves", () => {
	const toned = { fg: (tone: string, text: string) => `<${tone}>${text}</${tone}>` };
	const moving = renderFooter(model({ rows: [], spend: { cost: 2.7, airtimeMs: 60_000, flash: 1 } }), 400, toned)[0];
	assert.ok(moving.includes("<error>$2.70 · 1m</error>"), moving);
	const settled = renderFooter(model({ rows: [], spend: { cost: 2.82, airtimeMs: 60_000, flash: 0 } }), 400, toned)[0];
	assert.ok(settled.includes("<text>$2.82 · 1m</text>"), settled);
	// A real painter exposes colours, so the midpoint is a blended truecolor, not a step.
	const real = { fg: (tone: string, text: string) => tone === "error" ? `\x1b[38;2;200;80;80m${text}\x1b[39m` : `\x1b[38;2;200;200;200m${text}\x1b[39m` };
	const mid = renderFooter(model({ rows: [], spend: { cost: 2.7, airtimeMs: 60_000, flash: 0.5 } }), 400, real)[0];
	const sgr = /\x1b\[38;2;(\d+);(\d+);(\d+)m\$2\.70/.exec(mid);
	assert.ok(sgr, mid);
	assert.equal(sgr[1], "200");
	assert.ok(Number(sgr[2]) > 80 && Number(sgr[2]) < 200, `green channel blended: ${sgr[2]}`);
	// Without a spend override the row totals still drive the cell.
	const rows = renderFooter(model(), 400, toned)[0];
	assert.ok(rows.includes("<text>$2.82 · 19m</text>"), rows);
});

test("delta overpaints the tail without changing the resting layout at any width", () => {
	const base = model({ rows: [{ id: "anthropic", cost: 0.59, airtimeMs: 0, tokens: { input: 1, output: 1 }, entries: [] }], tokens: { input: 1, cacheWrite: 0, cacheRead: 1, output: 1 } });
	for (let width = 40; width <= 200; width++) {
		const idle = renderFooter(base, width, paint).map(stripAnsi);
		for (const delta of [0.043, 0.00093, 1e-20]) {
			const active = renderFooter({ ...base, spend: { cost: 0.59, airtimeMs: 0, flash: 1, delta } }, width, paint).map(stripAnsi);
			assert.deepEqual(columns(active[0]).slice(0, 2), columns(idle[0]).slice(0, 2), `width ${width}`);
			assert.equal(active[0].indexOf("$0.59"), idle[0].indexOf("$0.59"), `money anchor at ${width}`);
			assert.deepEqual(active.slice(1), idle.slice(1), "every other line stays exactly fixed");
			assert.ok(active.every(line => visibleWidth(line) <= width));
			if (width >= 120) {
				assert.ok(active[0].includes("$0.59 +$"), active[0]);
				assert.ok(!active[0].includes("0m"), active[0]);
				assert.match(idle[0], /\$0\.59 · 0m │/, "no idle reservation");
				const start = idle[0].indexOf("$0.59");
				const overlay = `$0.59 ${formatIncrement(delta)} `;
				assert.equal(active[0], idle[0].slice(0, start) + overlay + idle[0].slice(start + overlay.length), "only painted cells change, with a trailing gap before the path");
				assert.ok(!columns(active[0]).includes(columns(idle[0])[2]), "separator is covered, not relocated");
			}
		}
	}
});

test("delta uses existing token-column padding before borrowing tail space", () => {
	const base = model();
	const idle = renderFooter(base, 150, paint).map(stripAnsi);
	const active = renderFooter({ ...base, spend: { cost: 2.82, airtimeMs: 60_000, flash: 1, delta: 0.00093 } }, 150, paint).map(stripAnsi);
	assert.ok(active[0].includes("$2.82 +$0.00093"));
	assert.deepEqual(columns(active[0]), columns(idle[0]));
	assert.deepEqual(active.slice(1), idle.slice(1));
});

test("other extensions' statuses stay inside the footer's rows, so its height never changes", () => {
	for (const width of [80, 120]) {
		for (const base of [model(), model({ rows: [] })]) {
			const idle = renderFooter(base, width, paint);
			for (const extensionStatuses of [
				[{ key: "auto-update", text: "auto-update: downloading pi 1.11.0 42%" }],
				[{ key: "voice", text: "voice: downloading the speech model 63% (412 MB)" }, { key: "subagents", text: "subagents: 2 running" }],
			]) {
				const busy = renderFooter({ ...base, extensionStatuses }, width, paint);
				assert.equal(busy.length, idle.length, `${width} columns: ${busy.map(stripAnsi).join(" | ")}`);
				assert.ok(busy.every((line) => visibleWidth(stripAnsi(line)) <= width), `${width}: a line is too wide`);
				const text = busy.map(stripAnsi).join("\n");
				assert.match(text, /42%|63%/, `${width}: the status shows:\n${text}`);
			}
		}
	}
});

test("a status that fits sits at the right of the row with the most room, and every other cell stays", () => {
	const base = model();
	const idle = renderFooter(base, 150, paint).map(stripAnsi);
	const busy = renderFooter({ ...base, extensionStatuses: [{ key: "subagents", text: "subagents: 2 running" }] }, 150, paint).map(stripAnsi);
	const at = busy.findIndex((line) => line.endsWith("subagents: 2 running"));
	assert.ok(at >= 0, busy.join("\n"));
	assert.equal(busy[at]!.length, 150, "right-aligned at the edge");
	busy.forEach((line, index) => assert.ok(line.startsWith(idle[index]!.trimEnd()), `row ${index} keeps its cells`));
});

test("the layout names the status at each place it is drawn, so a click can say which one it hit", () => {
	const extensionStatuses = [
		{ key: "artifact", text: "⇡ 3 published │ ⇠ 1 form waits" },
		// An empty status draws nothing and gets no place.
		{ key: "blank", text: " \n " },
		{ key: "subagents", text: "subagents: 2 running" },
	];
	for (const width of [80, 120, 150]) {
		const layout = footerLayout(model({ extensionStatuses, mesh: { session: "backend", relay: "paired" } }), width, paint);
		assert.deepEqual(layout.statusRows.map((row) => row.key), ["artifact", "subagents"]);
		for (const row of layout.statusRows) {
			const shown = stripAnsi(layout.lines[row.y]!).slice(row.x0, row.x1);
			const text = extensionStatuses.find((status) => status.key === row.key)!.text;
			assert.ok(text.startsWith(shown.replace(/…$/, "")) && shown.length > 0, `${width}: ${row.key} at ${row.y}:${row.x0}-${row.x1} shows "${shown}"`);
			assert.equal(statusKeyAt(layout.statusRows, row.y, row.x0), row.key);
			assert.equal(statusKeyAt(layout.statusRows, row.y, row.x1 - 1), row.key);
		}
		const first = layout.statusRows[0]!;
		assert.equal(statusKeyAt(layout.statusRows, first.y, first.x0 - 3), undefined, "a click left of the status is not on it");
	}
	assert.deepEqual(footerLayout(model(), 150, paint).statusRows, []);
});

test("context Pi cannot size yet reads as unknown, not empty", () => {
	// After a compaction Pi has no usage for the new context until the next reply.
	const plain = renderFooter(model({ context: { usedTokens: undefined, limitTokens: 272_000, percent: undefined } }), 150, paint).map(stripAnsi);
	assert.match(plain[0], /^12:00 ░{20} \? \/ 272k\s+│/);
});

test("everything is dim except the model, total cost, and what needs attention", () => {
	const toned = { fg: (tone: string, text: string) => `<${tone}>${text}</${tone}>` };
	const hot = model({
		context: { usedTokens: 250_000, limitTokens: 272_000, percent: 92 },
		rows: [{ id: "openai-codex", cost: 0.62, airtimeMs: 250_000, tokens: { input: 80_000, output: 5_200 }, entries: [
			{ label: "5h", usedPct: 3 }, { label: "7d", usedPct: 78 },
		] }],
	});
	const [first, second, row] = renderFooter(hot, 400, toned);
	assert.ok(row.includes("<dim>80k in · 5.2k out</dim>"), row);
	assert.ok(first.includes("<error>250k / 272k</error>"), first);
	assert.ok(first.includes("<text>gpt-5.6-sol</text> <thinkingHigh>high</thinkingHigh>"), first);
	assert.ok(first.includes("<text>$0.62 · 4m</text>"), first);
	assert.ok(first.includes("<dim>~/projects/example-app (main) · e2e</dim>"), first);
	assert.ok(second.includes("<dim>12 prompts · 31 turns · 48 tools</dim>"), second);
	assert.ok(second.includes("<dim>cache 92% · </dim><dim>2m warm</dim>"), second);
	assert.ok(row.includes("<dim>$0.62</dim>"), row);
	assert.ok(row.includes("<dim>5h 3%</dim>") && row.includes("<warning>7d 78%</warning>"), row);
});

test("long model ids lose their vendor prefix, then their middle", () => {
	const plain = (name: string) => stripAnsi(renderFooter(model({ modelName: name, rows: [] }), 200, paint)[0]);
	assert.ok(plain("google/gemini-3.8-flash").includes("│ gemini-3.8-flash high "), plain("google/gemini-3.8-flash"));
	assert.ok(plain("gpt-5.6-sol").includes("│ gpt-5.6-sol high "), "short ids untouched");
	const long = plain("qwen/qwen3.6-235b-a22b-thinking-2507");
	assert.match(long, /│ qwen3\.6-23…nking-2507 high /, long);
	const seps = columns(long);
	assert.equal(seps[1] - seps[0], 2 + 26 + 1, "model cell never exceeds its cap: " + long);
});

test("the footer reports where its tool figure landed, wide or on a line of its own", () => {
	for (const width of [200, 70]) {
		const { lines, tools } = footerLayout(model(), width, paint);
		const plain = stripAnsi(lines[tools.y]!);
		assert.equal(plain.slice(tools.x0, tools.x1), "48 tools", `${width}: ${plain}`);
	}
});

test("the tool figure is as dim as the other counters", () => {
	const toned = { fg: (tone: string, text: string) => `<${tone}>${text}` };
	const line = renderFooter(model(), 200, toned)[1]!;
	assert.ok(line.includes("<dim>12 prompts · 31 turns · 48 tools<dim> │"), line);
	assert.ok(!line.includes("<text>"), line);
});

const FREE: Pick<FooterRow, "cost" | "entries" | "free"> = { cost: 0, entries: [], free: true };

test("a free provider gets its own row after the paid ones: $0.00, its airtime and its tokens", () => {
	const rows = [
		{ ...FREE, id: "aaa-local", airtimeMs: 130_000, tokens: { input: 120_000, output: 8_000 } },
		...model().rows.slice(0, 2),
		// No request yet: nothing to show.
		{ ...FREE, id: "sparky", airtimeMs: 0, tokens: { input: 0, output: 0 } },
		// A request that failed before any token: time, but no work.
		{ ...FREE, id: "lan-box", airtimeMs: 4_000, tokens: { input: 0, output: 0 } },
		{ ...FREE, id: "lan-box-halogen", airtimeMs: 41_000, tokens: { input: 9_318, output: 117 } },
	];
	const plain = renderFooter(model({ rows }), 200, paint).map(stripAnsi);
	assert.deepEqual(plain.slice(2).map((line) => line.split(/\s+/)[0]), ["Ant", "Cdx", "aaa-local", "lan-box-halogen"], plain.join("\n"));
	const local = plain.find((line) => line.startsWith("aaa-local"))!;
	assert.match(local, /^aaa-local {2,}\$0\.00 · +2m10s │ 120k in · 8\.0k out$/);
	// Its cells line up with the paid rows, and it has no empty limit cell after them.
	assert.equal(local.indexOf("│"), plain[2]!.indexOf("│"), plain.join("\n"));
	assert.equal(local.indexOf("$"), plain[2]!.indexOf("$"), plain.join("\n"));
	// A long id does not push the paid rows across the screen.
	const long = renderFooter(model({ rows: [...model().rows.slice(0, 1), { ...FREE, id: "a-very-long-self-hosted-provider", airtimeMs: 1_000, tokens: { input: 10, output: 1 } }] }), 200, paint).map(stripAnsi);
	assert.ok(long[2]!.startsWith("Ant ") && long[3]!.startsWith("a-very-long-se…"), long.join("\n"));
	assert.equal(long[2]!.indexOf("$"), long[3]!.indexOf("$"), long.join("\n"));
});

test("a model-family window at 0% is hidden; at a real percent it shows", () => {
	const DAY = 86_400_000;
	const week = { label: "7d", windowSeconds: 604_800, usedPct: 17, resetMs: NOON + 3 * DAY };
	const render = (entries: FooterRow["entries"]) => stripAnsi(renderFooter(model({ rows: [{ ...model().rows[0]!, entries }] }), 200, paint)[2]!);
	const idle = render([week, { label: "7d-fable", modelFamily: "fable", windowSeconds: 604_800, usedPct: 0.3, resetMs: NOON + 2 * DAY }]);
	assert.match(idle, /│ 7d 17% │ Sat 12pm$/, idle);
	const used = render([week, { label: "7d-fable", modelFamily: "fable", windowSeconds: 604_800, usedPct: 4, resetMs: NOON + 2 * DAY }]);
	assert.match(used, /│ 7d 17% · 7d-fable 4% │ Sat 12pm · Fri 12pm$/, used);
});

test("limit windows keep one order on screen, whatever order they arrive in", () => {
	const DAY = 86_400_000;
	const fable = { label: "7d-fable", modelFamily: "fable", windowSeconds: 604_800, usedPct: 6, resetMs: NOON + 2 * DAY };
	const week = { label: "7d", windowSeconds: 604_800, usedPct: 17, resetMs: NOON + 3 * DAY };
	const hours = { label: "5h", windowSeconds: 18_000, usedPct: 29, resetMs: NOON + 3 * 3_600_000 };
	const budget = { label: "", kind: "budget" as const, remainingText: "$87/$100" };
	const render = (entries: FooterRow["entries"]) => stripAnsi(renderFooter(model({ rows: [{ ...model().rows[0]!, entries }] }), 200, paint)[2]!);
	const first = render([fable, budget, week, hours]);
	assert.match(first, /│ 5h 29% · 7d 17% · 7d-fable 6% · \$87\/\$100 left │ 3pm · Sat 12pm · Fri 12pm$/);
	for (const entries of [[hours, week, fable, budget], [week, fable, hours, budget], [budget, hours, fable, week]]) {
		assert.equal(render(entries), first);
	}
});

// Pi's TUI throws on a line wider than the terminal, and that ends Pi.
test("wide characters and links in the place, model, statuses and tags never make a line wider than the terminal", async () => {
	const { visibleWidth: cells } = await import("@earendil-works/pi-tui");
	const wide = model({
		cwd: "~/プロジェクト/日本語のリポジトリ名前",
		gitBranch: "機能/新しいブランチ",
		sessionName: "テスト🎙️",
		modelName: "模型-日本語-测试",
		extensionStatuses: [
			{ key: "voice", text: "🎙️ 録音中 — 音声入力がアクティブです。".repeat(3) },
			{ key: "link", text: `\x1b]8;;https://example.com\x07${"リンク".repeat(20)}\x1b]8;;\x07` },
		],
		rows: [{ id: "日本語プロバイダー", cost: 1, airtimeMs: 1000, tokens: { input: 1, output: 1 }, entries: [{ label: "５時間", usedPct: 50, resetMs: NOON + 3_600_000 }] }],
	});
	for (let width = 20; width <= 200; width += 3) {
		for (const line of footerLayout(wide, width, paint).lines) assert.ok(cells(line) <= width, `${width}: ${cells(line)} ${JSON.stringify(stripAnsi(line))}`);
	}
});

test("the compaction count sits under the clock, left-aligned, only after a compaction", () => {
	// A space after the mark: many fonts draw ↻ wider than its one cell, and it covered the digit.
	const none = renderFooter(model(), 200, paint);
	assert.doesNotMatch(stripAnsi(none[1]!), /↻/);
	const two = renderFooter(model({ counters: { prompts: 12, turns: 31, toolCalls: 48, compactions: 2 } }), 200, paint);
	const line = stripAnsi(two[1]!);
	assert.match(line, /^↻ 2 +12 prompts · 31 turns · 48 tools │/);
	assert.deepEqual(columns(two[0]!), columns(none[0]!), "it fits in the room the clock line leaves, so no column moves");
	assert.deepEqual(columns(two[1]!), columns(none[1]!));
});

test("a compaction count with no room widens the first column, and the grid stays aligned", () => {
	const busy = { prompts: 1234, turns: 12345, toolCalls: 123456 };
	const lines = renderFooter(model({ counters: { ...busy, compactions: 12 } }), 220, paint);
	const second = stripAnsi(lines[1]!);
	assert.match(second, /^↻ 12 1234 prompts · 12345 turns · 123456 tools │/);
	assert.equal(columns(lines[0]!)[0], columns(lines[1]!)[0]);
	const { tools } = footerLayout(model({ counters: { ...busy, compactions: 12 } }), 220, paint);
	assert.equal(second.slice(tools.x0, tools.x1), "123456 tools");
});

test("on a line of its own the counters keep the compaction count in front", () => {
	const counters = { prompts: 12, turns: 31, toolCalls: 48, compactions: 3 };
	const { lines, tools } = footerLayout(model({ counters }), 70, paint);
	const plain = stripAnsi(lines[tools.y]!);
	assert.match(plain, /^↻ 3 12 prompts/);
	assert.equal(plain.slice(tools.x0, tools.x1), "48 tools");
});

/** Antigravity windows as lib/antigravity-quota.ts builds them: label `<window>-<group>`. */
function agyEntries(readAgoMs: number): FooterRow["entries"] {
	const sampledMs = NOON - readAgoMs;
	const at = (hours: number) => NOON + hours * 3_600_000;
	return [
		{ label: "7d-gemini", key: "gemini-weekly", kind: "window", windowSeconds: 604_800, usedPct: 6.6, resetMs: at(150), sampledMs },
		{ label: "5h-gemini", key: "gemini-5h", kind: "window", windowSeconds: 18_000, usedPct: 23.4, resetMs: at(4), sampledMs },
		{ label: "7d-claude-gpt", key: "3p-weekly", kind: "window", windowSeconds: 604_800, usedPct: 56.7, resetMs: at(150), sampledMs },
		{ label: "5h-claude-gpt", key: "3p-5h", kind: "window", windowSeconds: 18_000, usedPct: 100, exhausted: true, resetMs: at(4) + 60_000, sampledMs },
	];
}
const AGY: FooterRow = { id: "antigravity", cost: 0, airtimeMs: 0, tokens: { input: 0, output: 0 }, entries: agyEntries(60_000), external: "via agy" };

test("Antigravity gets one line per configured reading: each group's 5h and 7d, a full mark and the tightest reset", () => {
	const plain = renderFooter(model({ rows: [...model().rows.slice(0, 1), model().rows[3]!, AGY] }), 200, paint).map(stripAnsi);
	assert.deepEqual(plain.slice(2).map((line) => line.split(/\s+/)[0]), ["Ant", "Go", "Agy"], plain.join("\n"));
	const agy = plain[4]!;
	// The tightest window is the full 5h-claude-gpt: its reset (4:01pm Central) is the one shown.
	assert.match(agy, /^Agy\s+via agy\s+│ gemini 5h 23% 7d 7% · claude-gpt 5h full \(4:01pm\) 7d 57%$/, plain.join("\n"));
	// Its limit cell lines up with the Pi rows' limit cells.
	assert.equal(agy.indexOf("│"), plain[2]!.lastIndexOf("│", plain[2]!.indexOf("5h 47%")), plain.join("\n"));
	for (const line of plain) assert.ok(visibleWidth(line) <= 200);
});

test("the Antigravity line shows the reading age past 10 minutes, and no line without windows", () => {
	const old = renderFooter(model({ rows: [{ ...AGY, entries: agyEntries(22 * 60_000) }] }), 200, paint).map(stripAnsi);
	assert.match(old[2]!, /claude-gpt 5h full \(4:01pm\) 7d 57% · read 22m ago$/, old.join("\n"));
	const fresh = renderFooter(model({ rows: [{ ...AGY, entries: agyEntries(9 * 60_000) }] }), 200, paint).map(stripAnsi);
	assert.ok(!fresh[2]!.includes("read"), fresh.join("\n"));
	assert.equal(renderFooter(model({ rows: [{ ...AGY, entries: [] }] }), 200, paint).length, 2);
	// The full mark is painted as an error; a quiet group stays dim.
	const toned = { fg: (tone: string, text: string) => `<${tone}>${text}` };
	const line = renderFooter(model({ rows: [AGY] }), 200, toned)[2]!;
	assert.ok(line.includes("<error>5h full"), line);
	assert.ok(line.includes("<dim>5h 23%"), line);
});

test("a narrow terminal keeps the Antigravity line within its width", () => {
	for (const width of [120, 80, 60, 40]) {
		const lines = renderFooter(model({ rows: [...model().rows, AGY] }), width, paint);
		for (const line of lines) assert.ok(visibleWidth(line) <= width, `${width}: ${stripAnsi(line)}`);
		const agy = lines.map(stripAnsi).find((line) => line.startsWith("Agy"));
		assert.ok(agy, String(width));
		// Too narrow to line up: the note and padding go first, so the full window stays on screen.
		if (width === 80 || width === 60) assert.match(agy, /^Agy  gemini 5h 23% 7d 7% · claude-gpt 5h full/, agy);
	}
});

test("footerKey: a model in the same second keeps its key, so a cached layout is the one footerLayout draws", () => {
	const at = (ms: number, over: Partial<FooterModel> = {}) => model({ nowMs: ms, ...over });
	for (let ms = 0; ms < 1_000; ms += 37) {
		const later = at(NOON + 17_000 + ms);
		assert.equal(footerKey(later), footerKey(at(NOON + 17_000)), `${ms} ms later in the same second`);
		for (const width of [80, 120]) assert.deepEqual(footerLayout(later, width, paint).lines, footerLayout(at(NOON + 17_000), width, paint).lines, `${width}: ${ms} ms later draws the same`);
	}
	assert.notEqual(footerKey(at(NOON + 18_000)), footerKey(at(NOON + 17_000)), "a new second is a new key");
	assert.notEqual(footerKey(at(NOON, { spend: { cost: 1, airtimeMs: 2, flash: 0.5 } })), footerKey(at(NOON)), "a spend tween frame is a new key");
	assert.notEqual(footerKey(at(NOON, { extensionStatuses: [{ key: "x", text: "busy" }] })), footerKey(at(NOON)), "a status is a new key");
});

test("each status takes the row with the most room left, so statuses that do not fit one row all show in full", () => {
	const extensionStatuses = [
		{ key: "artifact", text: "⇡ 3 published │ ⇠ 1 form waits · Title" },
		{ key: "subagents", text: "subagents: 2 running" },
	];
	for (const width of [100, 120, 150]) {
		const base = model({ mesh: { session: "backend", relay: "paired" } });
		const idle = renderFooter(base, width, paint);
		const layout = footerLayout({ ...base, extensionStatuses }, width, paint);
		const text = layout.lines.map(stripAnsi);
		assert.equal(layout.lines.length, idle.length, `${width}: the height stays`);
		for (const status of extensionStatuses) assert.ok(text.some((line) => line.includes(status.text)), `${width}: ${status.key} in full:\n${text.join("\n")}`);
		assert.deepEqual(layout.statusRows.map((row) => row.key).toSorted(), ["artifact", "subagents"]);
		for (const row of layout.statusRows) assert.equal(text[row.y]!.slice(row.x0, row.x1), extensionStatuses.find((status) => status.key === row.key)!.text);
	}
});

test("statuses with no room to show in full each still show their start, in a row of their own", () => {
	const extensionStatuses = [
		{ key: "auto-update", text: "auto-update: downloading pi 1.11.0 40%" },
		{ key: "voice", text: "voice: recording 0:05" },
		{ key: "subagents", text: "subagents: 2 running" },
	];
	for (const width of [80, 100, 120]) {
		for (const base of [model(), model({ rows: [] })]) {
			for (const count of [2, 3]) {
				const shown = extensionStatuses.slice(0, count);
				const idle = renderFooter(base, width, paint);
				const layout = footerLayout({ ...base, extensionStatuses: shown }, width, paint);
				const text = layout.lines.map(stripAnsi);
				assert.equal(layout.lines.length, idle.length, `${width}: the height stays`);
				assert.deepEqual(layout.statusRows.map((row) => row.key), shown.map((status) => status.key), `${width}, ${count} statuses:\n${text.join("\n")}`);
				for (const row of layout.statusRows) {
					const rendered = text[row.y]!.slice(row.x0, row.x1);
					assert.ok(rendered.length >= 6, `${width}, ${count} statuses: ${row.key} rendered "${rendered}":\n${text.join("\n")}`);
				}
				if (count <= layout.lines.length - 1) assert.equal(new Set(layout.statusRows.map((row) => row.y)).size, count, `${width}: one row each:\n${text.join("\n")}`);
			}
		}
	}
});

test("a status cut to fit keeps its last word, where a download or a recorder puts its figure", () => {
	const extensionStatuses = [
		{ key: "auto-update", text: "auto-update: downloading pi 1.11.0 40%" },
		{ key: "voice", text: "voice: recording 0:05" },
	];
	for (const width of [80, 120]) {
		for (const base of [model(), model({ rows: [] })]) {
			const layout = footerLayout({ ...base, extensionStatuses }, width, paint);
			const text = layout.lines.map(stripAnsi);
			for (const row of layout.statusRows) {
				const shown = text[row.y]!.slice(row.x0, row.x1);
				const status = extensionStatuses.find((entry) => entry.key === row.key)!;
				if (shown === status.text) continue;
				const last = status.text.split(" ").at(-1)!;
				assert.ok(shown.endsWith(` ${last}`), `${width}: "${shown}" keeps "${last}"`);
			}
		}
	}
});

test("an update notice too long for its row becomes a short one that still says what to do", () => {
	for (const [notice, short] of [
		["Pi 1.11.0 → 1.12.0, pi-extras 0.55.0 → 0.56.3 ready: restart Pi to use it", "restart Pi"],
		["Pi 1.12.0 ready: restart to use it", "restart Pi"],
		["pi-extras 0.55.0 → 0.56.3 ready: use /reload to use it", "/reload"],
		["pi-extras 0.55.0 → 0.56.3 is ready, but this session did not move to it. Restart Pi to use it.", "restart Pi"],
		["update ready: waits for Antigravity's background work (restart to use it)", "restart Pi"],
		["update ready: waits for service restart (/reload to use it)", "/reload"],
	] as const) {
		for (const width of [80, 94, 120]) {
			for (const rows of [model().rows, model().rows.slice(0, 1), []]) {
				const layout = footerLayout({ ...model(), rows, extensionStatuses: [{ key: "auto-update", text: notice }] }, width, paint);
				const row = layout.statusRows[0]!;
				const shown = stripAnsi(layout.lines[row.y]!).slice(row.x0, row.x1);
				assert.ok([notice, `update: ${short}`, short, short.replace(" Pi", "")].includes(shown), `${width}, ${rows.length} rows: "${shown}"`);
			}
		}
	}
	const other = "Language server patch ready: restart the language server to use it";
	const layout = footerLayout({ ...model(), extensionStatuses: [{ key: "lsp", text: other }] }, 94, paint);
	assert.doesNotMatch(layout.lines.map(stripAnsi).join("\n"), /update: restart/, "the status of another extension keeps its own words");
});

test("extension statuses shorten cleanly and never cut existing footer info (out, warm) at 80 or 120 columns", () => {
	const e2eModel = model({
		cwd: "~/.cache/chat-tui/work",
		gitBranch: null,
		sessionName: null,
		modelName: "deepseek-v4.1-flash",
		thinkingLevel: "high",
		context: { usedTokens: 4_000, limitTokens: 275_000, percent: 1.5 },
		counters: { prompts: 1, turns: 1, toolCalls: 1 },
		tokens: { input: 3_800, cacheWrite: 0, cacheRead: 0, output: 240 },
		cacheHitPct: 0,
		cache: { kind: "warm", tone: "dim", label: "0m warm" },
		rows: [{
			id: "opencode-go",
			cost: 0.00071,
			airtimeMs: 2_800,
			tokens: { input: 3_800, output: 240 },
			entries: [
				{ label: "5h", usedPct: 0, resetMs: NOON + 3_600_000 },
				{ label: "7d", usedPct: 5, resetMs: NOON + 86_400_000 },
				{ label: "mo", usedPct: 2, resetMs: NOON + 10 * 86_400_000 },
			],
		}],
	});
	const extensionStatuses = [
		{ key: "e2e-download", text: "auto-update: downloading pi 1.11.0 40%" },
		{ key: "e2e-voice", text: "voice: recording 0:04" },
	];
	for (const width of [80, 120]) {
		const idle = footerLayout(e2eModel, width, paint).lines.map(stripAnsi);
		const busy = footerLayout({ ...e2eModel, extensionStatuses }, width, paint);
		const lines = busy.lines.map(stripAnsi);
		assert.equal(lines.length, idle.length, `${width}: height stays constant`);
		// Every existing cell of every row stays completely intact.
		idle.forEach((idleLine, y) => {
			assert.ok(lines[y]!.startsWith(idleLine.trimEnd()), `${width} row ${y} cut existing info:\nidle: ${idleLine}\nbusy: ${lines[y]}`);
		});
		const all = lines.join("\n");
		assert.ok(all.includes("240 out"), `${width}: keeps '240 out':\n${all}`);
		if (width === 120) assert.ok(all.includes("0m warm"), `${width}: keeps '0m warm':\n${all}`);
		assert.ok(all.includes("↓pi 1.11.0 40%"), `${width}: clean shortened update status:\n${all}`);
		assert.ok(all.includes("rec 0:04"), `${width}: clean shortened voice status:\n${all}`);
		assert.doesNotMatch(all, /recor…|downl…/, `${width}: no ugly mid-word status cutoff:\n${all}`);
		assert.deepEqual(busy.statusRows.map((r) => r.key), ["e2e-download", "e2e-voice"]);
	}
});

test("F5: placeStatuses shares roomy rows rather than cutting existing cells (out, warm, resets) when cacheWrite is present at 80 and 100 cols", () => {
	const statuses = [
		{ key: "auto-update", text: "auto-update: downloading pi 1.11.0 40%" },
		{ key: "voice", text: "voice: recording 0:04" },
		{ key: "subagents", text: "subagents: 2 running" },
	];
	// model() has cacheWrite: 310_000, making row 1 tight at 80 and 100 columns.
	for (const width of [80, 100]) {
		const base = model();
		const idle = footerLayout(base, width, paint).lines.map(stripAnsi);
		for (const count of [2, 3]) {
			const busy = footerLayout({ ...base, extensionStatuses: statuses.slice(0, count) }, width, paint);
			const lines = busy.lines.map(stripAnsi);
			assert.equal(lines.length, idle.length, `${width} (${count}): constant height`);
			idle.forEach((idleLine, y) => {
				assert.ok(lines[y]!.startsWith(idleLine.trimEnd()), `${width} (${count}) row ${y} cut existing info:\nidle: ${idleLine}\nbusy: ${lines[y]}`);
			});
		}
	}
	// Also test with a single provider row (Go) + cacheWrite at 80 and 100 cols.
	const oneRow = model({
		rows: [{
			id: "opencode-go",
			cost: 0.002,
			airtimeMs: 3_000,
			tokens: { input: 3_800, output: 240 },
			entries: [{ label: "5h", usedPct: 1, resetMs: NOON + 3_600_000 }, { label: "7d", usedPct: 5 }],
		}],
	});
	for (const width of [80, 100]) {
		const idle = footerLayout(oneRow, width, paint).lines.map(stripAnsi);
		const busy = footerLayout({ ...oneRow, extensionStatuses: statuses.slice(0, 2) }, width, paint);
		const lines = busy.lines.map(stripAnsi);
		assert.equal(lines.length, idle.length, `oneRow ${width}: constant height`);
		idle.forEach((idleLine, y) => {
			assert.ok(lines[y]!.startsWith(idleLine.trimEnd()), `oneRow ${width} row ${y} cut existing info:\nidle: ${idleLine}\nbusy: ${lines[y]}`);
		});
	}
});

test("F13: statusRows x1 reflects actual rendered visibleWidth for wide CJK statuses cut to even/odd shares", () => {
	// CJK status cut into an even share of 8 cols renders 3 wide chars (6) + "…" (1) = 7 cols, not 8.
	const base = model({
		rows: [{
			id: "opencode-go",
			cost: 0.002,
			airtimeMs: 3_000,
			tokens: { input: 3_800, output: 240 },
			entries: [{ label: "5h", usedPct: 1 }],
		}],
	});
	const extensionStatuses = [
		{ key: "cjk1", text: "日本語テスト進行中" },
		{ key: "cjk2", text: "別の長い日本語ステータス" },
	];
	const layout = footerLayout({ ...base, extensionStatuses }, 80, paint);
	for (const row of layout.statusRows) {
		const plain = stripAnsi(layout.lines[row.y]!);
		assert.ok(row.x1 <= visibleWidth(plain), `x1 ${row.x1} exceeds rendered line width ${visibleWidth(plain)}: "${plain}"`);
		// Count visible columns matching [row.x0, row.x1) and verify no trailing blank overhang inside span.
		let col = 0;
		let slice = "";
		for (const ch of plain) {
			const w = visibleWidth(ch);
			if (col >= row.x0 && col < row.x1) slice += ch;
			col += w;
		}
		assert.equal(visibleWidth(slice), row.x1 - row.x0, `span width matches slice "${slice}"`);
		assert.ok(slice.trim().length > 0 && !slice.endsWith(" "), `x1 must not include trailing space: "${slice}"`);
	}
});
