/**
 * Golden snapshots: a rendering is compared with a checked-in file under
 * tests/golden. Run with UPDATE_GOLDEN=1 to write the files, then read the
 * diff before you commit it.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stripTerminalSequences } from "@earendil-works/pi-tui";

const ROOT = join(import.meta.dirname, "..", "golden");

export function golden(name: string, actual: string): void {
	const file = join(ROOT, `${name}.txt`);
	if (process.env.UPDATE_GOLDEN === "1") {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, actual);
		return;
	}
	assert.ok(existsSync(file), `no golden file ${file}: run the test with UPDATE_GOLDEN=1`);
	assert.equal(actual, readFileSync(file, "utf8"), `${name} differs from its golden file; if the change is right, run with UPDATE_GOLDEN=1 and review the diff`);
}

/** Lines as NO_COLOR shows them: no escapes, no trailing spaces. */
export function noColor(lines: readonly string[]): string[] {
	return lines.map((line) => stripTerminalSequences(line).trimEnd());
}

interface FgTheme { getFgAnsi(key: never): string }

/**
 * Lines with each color as the theme slot that sets it: `‹muted›read‹›`.
 * Bold is `‹b›…‹/b›`; other escapes and hyperlinks go. A golden then shows
 * which slot paints each word, and a raw color in code stands out as `‹?›`.
 */
export function slotTagged(lines: readonly string[], theme: FgTheme, slots: readonly string[]): string[] {
	const names = new Map<string, string>();
	for (const slot of slots) {
		let ansi: string;
		try { ansi = theme.getFgAnsi(slot as never); } catch { continue; }
		if (!names.has(ansi)) names.set(ansi, slot);
	}
	return lines.map((line) => line
		.replace(/\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b\[([\d;:]*)m/g, (escape, codes: string) => {
			if (names.has(escape)) return `‹${names.get(escape)}›`;
			if (codes === "39") return "‹›";
			if (codes === "1") return "‹b›";
			if (codes === "22") return "‹/b›";
			if (codes.startsWith("38;")) return "‹?›";
			return "";
		})
		.replace(/\x1b\[[\d;:?]*[A-Za-z]/g, "")
		.trimEnd());
}

/** At most `limit` lines, with a count for the rest, so one huge rendering does not swamp a golden file. */
export function capped(lines: readonly string[], limit: number): string[] {
	return lines.length <= limit ? [...lines] : [...lines.slice(0, limit), `(${lines.length - limit} more lines)`];
}
