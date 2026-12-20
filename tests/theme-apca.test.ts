import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { bandBackground, type BandPhase } from "../lib/band/band.ts";
import { parseAnsiColor, type Rgb } from "../lib/band/color.ts";
import { paletteFrom, type BandTheme } from "../lib/band/palette.ts";
import { BG, FG } from "./support/quiet-theme.ts";

interface ThemeJson {
	readonly vars: Record<string, string>;
	readonly colors: Record<string, string>;
	readonly export: { readonly pageBg: string };
}

function hexToRgb(hex: string): Rgb {
	const h = hex.replace(/^#/, "");
	return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function srgbToY(rgb: Rgb): number {
	const lin = (c: number) => (c / 255) ** 2.4;
	const y = 0.2126729 * lin(rgb[0]) + 0.7151522 * lin(rgb[1]) + 0.072175 * lin(rgb[2]);
	return y < 0.022 ? y + (0.022 - y) ** 1.414 : y;
}

function apcaLc(fg: Rgb, bg: Rgb): number {
	const yt = srgbToY(fg);
	const yb = srgbToY(bg);
	if (Math.abs(yb - yt) < 0.0005) return 0;
	if (yb > yt) {
		const sapc = (yb ** 0.56 - yt ** 0.57) * 1.14;
		return sapc < 0.1 ? 0 : Math.abs((sapc - 0.027) * 100);
	}
	const sapc = (yb ** 0.65 - yt ** 0.62) * 1.14;
	return sapc > -0.1 ? 0 : Math.abs((sapc + 0.027) * 100);
}

function loadTheme(): { json: ThemeJson; theme: BandTheme; resolve: (key: string) => Rgb } {
	const json = JSON.parse(readFileSync(new URL("../themes/quiet.json", import.meta.url), "utf8")) as ThemeJson;
	const resolveHex = (key: string): string => {
		const mapped = json.colors[key] ?? key;
		return json.vars[mapped] ?? mapped;
	};
	const resolve = (key: string): Rgb => hexToRgb(resolveHex(key));
	const theme: BandTheme = {
		getFgAnsi: (k) => {
			const [r, g, b] = resolve(k);
			return `\x1b[38;2;${r};${g};${b}m`;
		},
		getBgAnsi: (k) => {
			const [r, g, b] = resolve(k);
			return `\x1b[48;2;${r};${g};${b}m`;
		},
		getColorMode: () => "truecolor",
		fg: (_k, t) => t,
		bg: (_k, t) => t,
	};
	return { json, theme, resolve };
}

test("themes/quiet.json (Ink & Mineral) passes APCA contrast across page, settled bands, and live running bands", () => {
	const { json, theme, resolve } = loadTheme();
	const pageBg = hexToRgb(json.export.pageBg);
	const palette = paletteFrom(theme);
	assert.ok(palette, "palette builds from quiet.json");

	const text = resolve("text");
	const output = resolve("toolOutput");
	const muted = resolve("muted");
	const dim = resolve("dim");
	const bad = resolve("error");
	const ok = resolve("success");
	const thinking = resolve("thinkingText");

	assert.ok(apcaLc(text, pageBg) >= 85, `text on pageBg too low: ${apcaLc(text, pageBg).toFixed(1)} Lc`);
	assert.ok(apcaLc(output, pageBg) >= 65, `output on pageBg too low: ${apcaLc(output, pageBg).toFixed(1)} Lc`);
	assert.ok(apcaLc(muted, pageBg) >= 45, `muted on pageBg too low: ${apcaLc(muted, pageBg).toFixed(1)} Lc`);
	assert.ok(apcaLc(dim, pageBg) >= 35, `dim on pageBg too low: ${apcaLc(dim, pageBg).toFixed(1)} Lc`);
	assert.ok(apcaLc(thinking, pageBg) >= 45, `thinkingText on pageBg too low: ${apcaLc(thinking, pageBg).toFixed(1)} Lc`);
	assert.ok(apcaLc(bad, palette.fail) >= 45, `error on fail band too low: ${apcaLc(bad, palette.fail).toFixed(1)} Lc`);
	assert.ok(apcaLc(ok, palette.ok) >= 55, `ok on ok band too low: ${apcaLc(ok, palette.ok).toFixed(1)} Lc`);

	// Measure runtime dynamic bandBackground() mixes (running fill, lead pulse peak, and sweep peak)
	const running: BandPhase = { kind: "running", elapsedMs: 30_000, timeoutMs: 60_000 };
	const bgAt = bandBackground(palette, running, 100, 500, "full");
	const fillBg = bgAt(0);
	// Find brightest lead cell across width
	let minDimLc = Number.POSITIVE_INFINITY;
	let minMutedLc = Number.POSITIVE_INFINITY;
	for (let x = 0; x < 100; x++) {
		const cell = bgAt(x);
		minDimLc = Math.min(minDimLc, apcaLc(dim, cell));
		minMutedLc = Math.min(minMutedLc, apcaLc(muted, cell));
	}
	assert.ok(apcaLc(dim, fillBg) >= 30, `dim on running fill too low: ${apcaLc(dim, fillBg).toFixed(1)} Lc`);
	assert.ok(minDimLc >= 28, `dim on running lead peak too low: ${minDimLc.toFixed(1)} Lc`);
	assert.ok(minMutedLc >= 42, `muted on running lead peak too low: ${minMutedLc.toFixed(1)} Lc`);

	// Sweep peak without timeout
	const sweep: BandPhase = { kind: "running", elapsedMs: 1_100 };
	const sweepAt = bandBackground(palette, sweep, 100, 1_100, "full");
	let minSweepDimLc = Number.POSITIVE_INFINITY;
	for (let x = 0; x < 100; x++) minSweepDimLc = Math.min(minSweepDimLc, apcaLc(dim, sweepAt(x)));
	assert.ok(minSweepDimLc >= 28, `dim on sweep peak too low: ${minSweepDimLc.toFixed(1)} Lc`);

	// Keep support/quiet-theme.ts in sync with themes/quiet.json
	assert.equal(FG.text, json.vars.text);
	assert.equal(BG.toolPendingBg, json.vars.bgPending);
	assert.ok(parseAnsiColor(theme.getFgAnsi("text")));
});
