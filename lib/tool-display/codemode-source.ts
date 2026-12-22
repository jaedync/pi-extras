/**
 * A script's own text: its source, numbered and highlighted, and where in it
 * an error sits.
 */
import { stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ScriptError } from "./codemode-view.ts";
import { sanitize } from "./format.ts";
import { codeLines, more, plural, stringArg, wrapAll } from "./kit.ts";
import { BODY_INDENT } from "./row.ts";
import { digitsOf } from "./steps.ts";
import type { View } from "./tool.ts";

export const rawCodeOf = (view: View) => stringArg(view.context.args, "code", "script", "source");
export const codeOf = (view: View) => sanitize(rawCodeOf(view) ?? "").trimEnd();

const GIST_CHARS = 400;

/** A script in a few words, as a bash row shows its command: its opening comment, else its first line of code. */
export function scriptGist(view: View): string {
	const first = codeOf(view).split("\n").find((line) => line.trim() !== "") ?? "";
	return first.slice(0, GIST_CHARS).replace(/^\s*\/\/+\s*/, "").replace(/\s+/g, " ").trim();
}

/**
 * Visual column (0-based) of a 1-based UTF-16 `column` from a JS stack trace
 * on `lineIndex` (0-based), accounting for tab expansion (`sanitize`) and wide
 * characters (`visibleWidth`).
 */
function visualColumnOf(view: View, lineIndex: number, column: number): number {
	const rawLines = (rawCodeOf(view) ?? "").replace(/\r\n?/g, "\n").split("\n");
	const sourceLine = rawLines[lineIndex] ?? codeOf(view).split("\n")[lineIndex] ?? "";
	const before = sourceLine.slice(0, Math.max(0, column - 1));
	return visibleWidth(sanitize(before));
}

/**
 * The script, numbered and highlighted: long lines soft-wrap with a hanging
 * indent behind the line-number gutter so no script text is ever lost. When
 * `error` names a source line, its caret sits directly under that line here.
 */
export function sourceLines(view: View, width: number, error?: ScriptError, indent = BODY_INDENT): string[] {
	const code = codeOf(view);
	if (!code || width <= 0) return [];
	const raw = code.split("\n");
	const digits = digitsOf(raw.length);
	const prefixWidth = indent + digits + 2;
	const room = Math.max(1, width - prefixWidth);
	const hanging = " ".repeat(prefixWidth);
	const highlighted = codeLines(view.paint, view.kit, raw, "javascript");
	const out: string[] = [];
	highlighted.forEach((line, index) => {
		const lineNo = index + 1;
		const number = view.paint.fg("dim", String(lineNo).padStart(digits));
		const wrapped = wrapTextWithAnsi(line, room);
		const segments = wrapped.length > 0 ? wrapped : [""];
		const targetVisualCol = error?.line === lineNo ? visualColumnOf(view, index, error.column ?? 1) : -1;
		const sanitizedLine = raw[index] ?? "";
		let rawPos = 0;
		let caretDrawn = false;
		segments.forEach((seg, segIndex) => {
			const prefix = segIndex === 0 ? `${" ".repeat(indent)}${number}  ` : hanging;
			out.push(truncateToWidth(`${prefix}${seg}`, width, ""));
			if (targetVisualCol >= 0 && !caretDrawn) {
				const plainSeg = stripTerminalSequences(seg);
				const foundAt = plainSeg ? sanitizedLine.indexOf(plainSeg, rawPos) : rawPos;
				const segStart = foundAt >= 0 ? foundAt : rawPos;
				const segStartVisual = visibleWidth(sanitizedLine.slice(0, segStart));
				const segEndVisual = segStartVisual + visibleWidth(plainSeg);
				if (targetVisualCol < segEndVisual || segIndex === segments.length - 1) {
					const offset = Math.max(0, Math.min(targetVisualCol - segStartVisual, Math.max(0, room - 1)));
					const caretCol = prefixWidth + offset;
					if (caretCol < width) out.push(" ".repeat(caretCol) + view.paint.fg("error", "^"));
					caretDrawn = true;
				}
				rawPos = segStart + plainSeg.length;
			}
		});
	});
	return out;
}

/** True when `error` points to an actual line in the row's script source. */
export function hasErrorSourceLine(view: View, error: ScriptError | undefined): boolean {
	if (!error || error.line === undefined) return false;
	const code = codeOf(view);
	if (!code) return false;
	return error.line >= 1 && error.line <= code.split("\n").length;
}

/** Slices `text` starting at or after `skipCols` visual columns without splitting wide characters or surrogate pairs. */
function dropVisualCols(text: string, skipCols: number): { kept: string; skipped: number } {
	let skipped = 0;
	let index = 0;
	for (const ch of text) {
		if (skipped >= skipCols) break;
		skipped += visibleWidth(ch);
		index += ch.length;
	}
	return { kept: text.slice(index), skipped };
}

/** The script line an error points at, numbered and highlighted, with a caret under its column; a long line is shown around the column. */
export function errorAt(view: View, error: ScriptError, width: number): string[] {
	const raw = codeOf(view).split("\n");
	const line = error.line !== undefined ? raw[error.line - 1] : undefined;
	if (line === undefined || error.line === undefined || width <= 0) return [];
	const number = String(error.line);
	const room = Math.max(1, width - number.length - 2);
	const targetVisualCol = visualColumnOf(view, error.line - 1, error.column ?? 1);
	let visible = line;
	let caretOffset = targetVisualCol;
	if (targetVisualCol > room - 4 && room >= 8) {
		const wantSkip = targetVisualCol - Math.floor(room / 2);
		const dropped = dropVisualCols(line, wantSkip + 1);
		visible = `…${dropped.kept}`;
		caretOffset = 1 + Math.max(0, targetVisualCol - dropped.skipped);
	}
	const [highlighted = visible] = codeLines(view.paint, view.kit, [visible], "javascript");
	const caret = number.length + 2 + caretOffset;
	return [
		truncateToWidth(`${view.paint.fg("dim", number)}  ${highlighted}`, width, view.paint.fg("dim", "…")),
		...(caret < width ? [" ".repeat(caret) + view.paint.fg("error", "^")] : []),
	];
}

/** A script error: its message, its `codemode.js:LINE:COL` location, the script line when folded, and the warning about prior calls. */
export function errorLines(view: View, error: ScriptError, after: string | undefined, width: number): string[] {
	const expanded = view.context.expanded;
	const message = wrapAll([view.paint.fg("error", error.message)], width);
	const locText = error.line !== undefined ? `at codemode.js:${error.line}${error.column !== undefined ? `:${error.column}` : ""}` : undefined;
	const loc = locText ? [truncateToWidth(view.paint.fg("muted", locText), width, "…")] : [];
	const detail = error.detail.map((line) => view.paint.fg("error", line));
	// "Tool calls made before the failure (they are not undone)" is a warning, not dimmest text.
	const tail = after ? [view.paint.fg("warning", after)] : [];
	if (expanded) {
		// Expanded view already shows the full source with the caret directly under the failing line.
		const snippet = hasErrorSourceLine(view, error) ? [] : errorAt(view, error, width);
		return [...message, ...loc, ...wrapAll(detail, width), ...snippet, ...wrapAll(tail, width)];
	}
	const shown = [...message.slice(0, 2), ...loc, ...errorAt(view, error, width)];
	const hidden = Math.max(0, message.length - 2) + detail.length;
	return hidden > 0 ? [...shown, truncateToWidth(more(view.paint, view.kit, plural(hidden, "more line")), width, "…")] : shown;
}
