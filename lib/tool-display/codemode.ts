/**
 * A codemode row. The header says in words what the script did (its calls
 * counted by kind, as a folded line says them), how it ended, how long it
 * took and what its result costs in tokens. Under it, the calls the script
 * made as an aligned list with a timing bar each (calls-view.ts), so calls
 * that ran together read as a waterfall; a failed call shows the line that
 * says why. Then what the script returned, without codemode's envelope, or
 * a script error with the script line it points at. Pi's expand key shows
 * the script itself, numbered and highlighted, above the same list; the
 * header line stays the same, so the eye finds it.
 *
 * JavaScript is not a shell chain: only observed calls get a line, never a
 * guess from the source.
 */
import { SEP, CHARS_PER_TOKEN } from "../cc-phase.ts";
import { stripVTControlCharacters } from "node:util";
import {
	decodeKittyPrintable,
	getImageDimensions,
	matchesKey,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { Seg } from "../band/band.ts";
import type { SheetCopy, SheetImage, SheetKey, SheetTab } from "../band/sheet.ts";
import { formatTokens } from "../status-plus-render.ts";
import { listLines } from "./calls-view.ts";
import { foreignSpec, type ForeignTool } from "./foreign.ts";
import { codeLines, more, plural, resultText, shownPath, stringArg, textLines, wrapAll, type Kit } from "./kit.ts";
import { NESTED_CALL_LIMIT, OMITTED_OUTPUT, readCalls, type CallSnapshot, type NestedCall } from "./nested.ts";
import { BODY_INDENT, type RowState } from "./row.ts";
import { digitsOf } from "./steps.ts";
import { toolRenderers, type ToolSpec, type View } from "./tool.ts";
import { codemodeSummary, itemOf, needsEye, scriptResult, type ScriptError } from "./codemode-view.ts";
import {
	detectNestedDrillTarget,
	extractCodemodeResult,
	formatCodemodeOutput,
	formatNestedCallDetail,
	invokeDrillTarget,
	sanitizeTerminalText,
	type ExtractedCodemodeResult,
	type FormattedCodemodeOutput,
} from "./codemode-output.ts";
import { sanitize } from "./format.ts";

const flat = (text: string) => text.replace(/\s+/g, " ").trim();
const rawCodeOf = (view: View) => stringArg(view.context.args, "code", "script", "source");
const codeOf = (view: View) => sanitize(rawCodeOf(view) ?? "").trimEnd();
/** Newest lines of a script shown while the model writes it; the call list takes their place when it runs. */
const SCRIPT_PREVIEW_LINES = 2;
/**
 * A collapsed row lists up to 6 calls inline (covering 95% of real scripts).
 * Past 6 calls, salience mode collapses consecutive homogeneous read/grep
 * bursts while pinning every edit, write, bash, subagent, and failure.
 */
const COMPACT_AT = 6;
const SCRIPT_PREVIEW_CHARS = 2_048;
const writingSource = (view: View) => view.context.isPartial && !view.context.argsComplete && !view.context.executionStarted;
const TAB_OUTPUT = 0;
const TAB_SOURCE = 1;
const TAB_CALLS = 2;
const TAB_IMAGES = 3;
const CLIPBOARD_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
const CLIPBOARD_C1 = /[\u0080-\u009f]/g;
const CLIPBOARD_STRING_SEQUENCE = /\x1b[P\]X^_][\s\S]*?(?:\x07|\x1b\\|$)/g;

function clipboardClean(text: string): string {
	// Bare C1 bytes also occur in mojibake. They must not swallow the remaining source.
	const plain = text.replace(CLIPBOARD_C1, "");
	// Older Pi's CSI stripper can consume ordinary source after a bracketed-paste marker.
	return stripVTControlCharacters(plain.replace(CLIPBOARD_STRING_SEQUENCE, "")).replace(CLIPBOARD_CONTROL, "");
}

function clipboardCodeOf(view: View): string | undefined {
	const code = rawCodeOf(view);
	return code === undefined ? undefined : clipboardClean(code);
}

/** The last calls a row worked out, and what they came from: a frame asks several times, with nothing changed. */
const lastCalls = new WeakMap<RowState, { observed: CallSnapshot | undefined; result: unknown; partial: boolean; calls: CallSnapshot | undefined }>();

function callsOf(view: View): CallSnapshot | undefined {
	const observed = view.kit.nestedCalls?.(view.context.toolCallId);
	const kept = lastCalls.get(view.row);
	// NestedCalls replaces a record on each change, so the same object means the same calls.
	if (kept && kept.observed === observed && kept.result === view.result && kept.partial === view.context.isPartial) return kept.calls;
	const calls = workOutCalls(view, observed);
	lastCalls.set(view.row, { observed, result: view.result, partial: view.context.isPartial, calls });
	return calls;
}

function workOutCalls(view: View, observed: CallSnapshot | undefined): CallSnapshot | undefined {
	const snapshot = snapshotOf(view, observed);
	if (!snapshot || view.context.isPartial || !snapshot.calls.some((call) => call.status === "running")) return snapshot;
	return { complete: false, calls: snapshot.calls.map((call) => call.status === "running" ? { ...call, status: "unfinished" as const } : call) };
}

function snapshotOf(view: View, observed: CallSnapshot | undefined): CallSnapshot | undefined {
	const saved = readCalls((view.result as { nestedCalls?: unknown } | undefined)?.nestedCalls);
	if (observed) {
		const details = readCalls(view.result?.details);
		// Reversing keeps the first duplicate detail authoritative, like the former find().
		const detailById = new Map((details?.calls ?? []).toReversed().map((call) => [call.id, call]));
		const observedIds = new Set(observed.calls.map((call) => call.id));
		const calls = observed.calls.map((call) => {
			const detail = detailById.get(call.id);
			return detail ? { ...detail, ...call, status: detail.status === "cancelled" ? "cancelled" as const : call.status } : call;
		});
		const extra = details?.calls.filter((call) => !call.id.endsWith("/?") && !observedIds.has(call.id)) ?? [];
		return { complete: observed.complete && saved?.complete !== false && details?.complete !== false && calls.length + extra.length <= NESTED_CALL_LIMIT, calls: [...calls, ...extra].slice(0, NESTED_CALL_LIMIT) };
	}
	const details = readCalls(view.result?.details);
	const snapshot = saved ?? details;
	if (snapshot) view.row.nested = snapshot;
	return snapshot ?? view.row.nested as CallSnapshot | undefined;
}

function stepKeys(view: View): readonly string[] {
	const keys = ["codemode:output", "codemode:source", "codemode:calls"];
	if (extractResult(view).images.length > 0) keys.push("codemode:images");
	return keys;
}

const lastExtracted = new WeakMap<RowState, { result: unknown; isError: boolean; extracted: ExtractedCodemodeResult }>();

function extractResult(view: View): ExtractedCodemodeResult {
	const isError = view.context.isError === true;
	const kept = lastExtracted.get(view.row);
	if (kept && kept.result === view.result && kept.isError === isError) return kept.extracted;
	const input = view.result
		? { ...view.result, isError: isError || (view.result as { isError?: boolean }).isError === true }
		: undefined;
	const extracted = extractCodemodeResult(input);
	lastExtracted.set(view.row, { result: view.result, isError, extracted });
	return extracted;
}

const lastFormatted = new WeakMap<RowState, {
	extracted: ExtractedCodemodeResult;
	width: number;
	mode: "formatted" | "raw";
	code: string;
	theme: unknown;
	formatted: FormattedCodemodeOutput;
}>();

function formattedOutput(view: View, width: number): FormattedCodemodeOutput {
	const extracted = extractResult(view);
	const mode: "formatted" | "raw" = view.row.rawOutput === true ? "raw" : "formatted";
	const code = codeOf(view);
	const safeW = Math.max(1, Math.floor(width));
	const kept = lastFormatted.get(view.row);
	if (kept && kept.extracted === extracted && kept.width === safeW && kept.mode === mode && kept.code === code && kept.theme === view.theme) {
		return kept.formatted;
	}
	const sourceSnippet = mode === "formatted" && extracted.scriptError && hasErrorSourceLine(view, extracted.scriptError)
		? errorAt(view, extracted.scriptError, safeW)
		: undefined;
	const formatted = formatCodemodeOutput(extracted, {
		theme: view.theme,
		paint: view.paint,
		kit: view.kit,
		width: safeW,
		mode,
		...(sourceSnippet && sourceSnippet.length > 0 ? { sourceSnippet } : {}),
	});
	lastFormatted.set(view.row, { extracted, width: safeW, mode, code, theme: view.theme, formatted });
	return formatted;
}

function callIdentities(calls: readonly NestedCall[]): string[] {
	const occurrences = new Map<string, number>();
	return calls.map((call) => {
		const occurrence = occurrences.get(call.id) ?? 0;
		occurrences.set(call.id, occurrence + 1);
		return JSON.stringify([call.id, occurrence]);
	});
}

function setSelectedCall(view: View, calls: readonly NestedCall[], index: number): void {
	if (calls.length === 0) {
		view.row.selectedCallKey = undefined;
		return;
	}
	const clamped = Math.max(0, Math.min(index, calls.length - 1));
	view.row.selectedCallKey = callIdentities(calls)[clamped];
}

function selectedCallIndex(view: View, calls: readonly NestedCall[]): number {
	if (calls.length === 0) return -1;
	const ids = callIdentities(calls);
	const savedKey = typeof view.row.selectedCallKey === "string" ? view.row.selectedCallKey : undefined;
	if (savedKey !== undefined) {
		const found = ids.indexOf(savedKey);
		if (found >= 0) return found;
		view.row.selectedCallKey = ids[0];
		return 0;
	}
	const initial = !view.context.isPartial ? Math.max(0, calls.findIndex(needsEye)) : 0;
	view.row.selectedCallKey = ids[initial];
	return initial;
}

function callIndexAtBodyLine(view: View, line: number): number {
	const calls = callsOf(view)?.calls ?? [];
	if (calls.length === 0 || line < 0) return -1;
	const base = scriptStart(view, calls);
	let cursor = 0;
	for (let i = 0; i < calls.length; i++) {
		const call = calls[i];
		if (!call) continue;
		const item = itemOf(call, base);
		const span = item.note ? 2 : 1;
		if (line >= cursor && line < cursor + span) return i;
		cursor += span;
	}
	return -1;
}

function focusedImageIndex(view: View, count: number): number | undefined {
	if (count <= 1) {
		view.row.imageFocus = undefined;
		return undefined;
	}
	const raw = view.row.imageFocus;
	if (typeof raw !== "number" || !Number.isInteger(raw)) return undefined;
	const clamped = ((raw % count) + count) % count;
	view.row.imageFocus = clamped;
	return clamped;
}

/** Columns a header keeps for its margin, the `{}` mark, the gaps and the rail's time. */
const TITLE_RESERVE = 16;

/** When the script started, on the calls' clock: the row's own start, else its first call's. */
function scriptStart(view: View, calls: readonly NestedCall[]): number | undefined {
	if (view.row.startedAt !== undefined) return view.row.startedAt;
	const starts = calls.flatMap((call) => (call.startedAt === undefined ? [] : [call.startedAt]));
	return starts.length > 0 ? Math.min(...starts) : undefined;
}

/** The calls as an aligned list with timing bars (calls-view.ts). */
function callList(view: View, width: number): string[] {
	const snapshot = callsOf(view);
	if (!snapshot) return [];
	const base = scriptStart(view, snapshot.calls);
	const items = snapshot.calls.map((call) => itemOf(call, base));
	const lines = listLines(view.theme, items, {
		width, indent: BODY_INDENT, nowMs: base === undefined ? 0 : view.now - base, motion: view.kit.motion(),
		showTopology: true,
		...(view.context.expanded ? { wrapNotes: true } : { compactAt: COMPACT_AT, compactMode: "salience" as const }), noun: ["call", "calls"],
	});
	const incomplete = snapshot.complete ? [] : [truncateToWidth(" ".repeat(BODY_INDENT) + view.paint.fg("dim", "nested call record incomplete"), width, "…")];
	return [...lines, ...incomplete];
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
function sourceLines(view: View, width: number, error?: ScriptError, indent = BODY_INDENT): string[] {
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
function hasErrorSourceLine(view: View, error: ScriptError | undefined): boolean {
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
function errorAt(view: View, error: ScriptError, width: number): string[] {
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
function errorLines(view: View, error: ScriptError, after: string | undefined, width: number): string[] {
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

const SOFT_BREAK = /[,;/:)\]}]/;

/** Wraps plain text at spaces, or after punctuation for long spaceless tokens (like JSON arrays) rather than splitting mid-word. */
function wrapLineSmart(rawLine: string, width: number): string[] {
	const clean = rawLine.replace(/\t/g, "  ");
	if (width <= 1 || visibleWidth(clean) <= width) return [clean];
	const out: string[] = [];
	let rest = clean;
	while (visibleWidth(rest) > width) {
		const slice = truncateToWidth(rest, width, "");
		const lastSpace = slice.lastIndexOf(" ");
		const minBreak = Math.floor(slice.length * 0.4);
		if (lastSpace >= minBreak) {
			out.push(rest.slice(0, lastSpace));
			rest = rest.slice(lastSpace + 1);
			continue;
		}
		let punct = -1;
		for (let i = slice.length - 1; i >= minBreak; i--) {
			if (SOFT_BREAK.test(slice[i] ?? "")) { punct = i + 1; break; }
		}
		const cut = punct > 0 ? punct : Math.max(1, slice.length);
		out.push(rest.slice(0, cut));
		rest = rest.slice(cut);
	}
	if (rest.length > 0 || out.length === 0) out.push(rest);
	return out;
}

/** What the script returned, without codemode's envelope: folded allows short 1-2 line results in full; expanded wraps cleanly. */
function outputLines(view: View, output: string, width: number): string[] {
	if (width <= 0) return [];
	const raw = textLines(output);
	if (view.context.expanded) return raw.flatMap((line) => wrapLineSmart(line, width).map((part) => truncateToWidth(view.paint.fg("toolOutput", part), width, "")));
	const first = raw.findIndex((line) => line.trim() !== "");
	if (first < 0) return [];
	const remaining = raw.slice(first);
	// A short output (like a subagent report) that fits in 2 wrapped lines shows in full without truncation.
	if (remaining.length <= 2) {
		const wrapped = remaining.flatMap((line) => wrapLineSmart(line, width));
		if (wrapped.length <= 2) return wrapped.map((part) => truncateToWidth(view.paint.fg("toolOutput", part), width, ""));
	}
	const rest = raw.length - first - 1;
	const full = rest > 0 ? `  ${more(view.paint, view.kit, plural(rest, "more line"))}` : "";
	// On a narrow screen the key hint gives way, so the output keeps at least half the line.
	const compactHint = rest > 0 ? `  ${view.paint.fg("muted", `… ${plural(rest, "more line")}`)}` : "";
	const candidateHint = visibleWidth(full) > width / 2 ? compactHint : full;
	const hint = visibleWidth(candidateHint) < width ? candidateHint : "";
	const room = Math.max(1, width - visibleWidth(hint));
	const line = (raw[first] ?? "").replace(/\t/g, "  ");
	const cutMark = room > 1 ? view.paint.fg("dim", "…") : "";
	return [truncateToWidth(truncateToWidth(view.paint.fg("toolOutput", line), room, cutMark) + hint, width, "")];
}

/** What the script's result costs the context, in tokens. */
function resultTokens(view: View): number | undefined {
	if (view.context.isPartial || !view.result) return undefined;
	const chars = resultText(view.result).length;
	return chars > 0 ? Math.ceil(chars / CHARS_PER_TOKEN) : undefined;
}

/**
 * Lines the row has drawn under its header at most while live: the call
 * list takes the place of the script preview, and a collapsed list past
 * COMPACT_AT turns into fewer lines, so the row pads to keep its height until
 * its own lines fill it.
 * Done, the result's lines take what is left. Expanding starts over.
 */
interface Height { tallest: number; below: number; expanded: boolean }

function heightOf(row: RowState, expanded: boolean): Height {
	const height = (row.height ??= { tallest: 0, below: 0, expanded }) as Height;
	if (height.expanded !== expanded) Object.assign(height, { tallest: 0, below: 0, expanded });
	return height;
}

function blankLines(count: number): string[] {
	return Array.from({ length: Math.max(0, count) }, () => "");
}

function sourceOutput(view: View, width: number, fallback: ToolSpec): string[] {
	const safeW = Math.max(1, Math.floor(width));
	const code = codeOf(view);
	if (code) return sourceLines(view, safeW, extractResult(view).scriptError, 0);
	const args = rawCodeOf(view) === undefined ? fallback.head?.(view, safeW, 0) ?? [] : [];
	const lines = args.length ? args : [view.paint.fg("dim", "(no script source)")];
	return lines.map((line) => truncateToWidth(line, safeW, "…"));
}

function outputTabLines(view: View, width: number): string[] {
	const safeW = Math.max(1, Math.floor(width));
	const extracted = extractResult(view);
	if (view.context.isPartial && view.row.rawOutput !== true && extracted.shape === "empty" && extracted.images.length === 0 && !extracted.fullOutputPath) {
		return [truncateToWidth(view.paint.fg("dim", "(no output yet)"), safeW, "…")];
	}
	return formattedOutput(view, safeW).lines.map((line) => truncateToWidth(line, safeW, ""));
}

function callsTabLines(view: View, width: number): string[] {
	const safeW = Math.max(1, Math.floor(width));
	const calls = callsOf(view)?.calls ?? [];
	if (calls.length === 0) {
		const msg = view.context.isPartial ? "(no nested calls yet)" : "(no nested calls)";
		return [truncateToWidth(view.paint.fg("dim", msg), safeW, "…")];
	}
	const selectedIdx = selectedCallIndex(view, calls);
	const base = scriptStart(view, calls);
	const items = calls.map((call) => itemOf(call, base));
	const prefixWidth = safeW > 2 ? 2 : 0;
	const listWidth = Math.max(1, safeW - prefixWidth);
	const rawList = listLines(view.theme, items, {
		width: listWidth,
		indent: 0,
		nowMs: base === undefined ? 0 : view.now - base,
		motion: view.kit.motion(),
		showTopology: true,
	});
	const lines: string[] = [];
	let rawCursor = 0;
	for (let i = 0; i < items.length; i++) {
		const item = items[i];
		const main = rawList[rawCursor++] ?? "";
		const prefix = prefixWidth > 0 ? (i === selectedIdx ? view.paint.fg("accent", "▸ ") : "  ") : "";
		lines.push(truncateToWidth(`${prefix}${main}`, safeW, ""));
		if (item?.note) {
			const note = rawList[rawCursor++] ?? "";
			const notePrefix = prefixWidth > 0 ? "  " : "";
			lines.push(truncateToWidth(`${notePrefix}${note}`, safeW, ""));
		}
	}
	const selectedCall = calls[selectedIdx];
	if (selectedCall) {
		lines.push(view.paint.fg("border", "─".repeat(safeW)));
		for (const line of formatNestedCallDetail(selectedCall, safeW, view.paint, view.kit)) {
			lines.push(truncateToWidth(line, safeW, ""));
		}
	}
	return lines;
}

function imagesTabLayout(view: View, width: number, viewportRows: number): { readonly lines: string[]; readonly images: SheetImage[] } {
	const safeW = Math.max(1, Math.floor(width));
	const all = extractResult(view).images;
	if (all.length === 0) {
		return { lines: [truncateToWidth(view.paint.fg("dim", "(no images)"), safeW, "…")], images: [] };
	}
	const focus = focusedImageIndex(view, all.length);
	const focused = focus !== undefined ? all[focus] : undefined;
	const shown = focused ? [focused] : all;
	const lines: string[] = [];
	const images: SheetImage[] = [];
	const maxHeightRows = Math.max(8, Math.floor(viewportRows) - 4);
	shown.forEach((img, idx) => {
		if (idx > 0) lines.push("");
		const dims = getImageDimensions(img.data, img.mimeType);
		const dimsText = dims ? `${dims.widthPx}×${dims.heightPx}` : "";
		const counter = `${img.index + 1} / ${all.length}`;
		const meta = [dimsText, img.mimeType].filter(Boolean).join("  ");
		const header = `${view.paint.fg("muted", counter)}  ${view.paint.bold(view.paint.fg("text", img.label))}${meta ? `  ${view.paint.fg("dim", meta)}` : ""}`;
		lines.push(truncateToWidth(header, safeW, "…"));
		if (img.savedPath) {
			lines.push(truncateToWidth(view.paint.fg("dim", shownPath(img.savedPath)), safeW, "…"));
		}
		images.push({
			id: `codemode-img-${img.index}`,
			line: lines.length,
			data: img.data,
			mimeType: img.mimeType,
			filename: img.savedPath ?? img.label,
			maxHeightRows,
		});
	});
	return { lines, images };
}

function popupTabs(view: View, selected: number): readonly SheetTab[] {
	const extracted = extractResult(view);
	const calls = callsOf(view)?.calls ?? [];
	const raw = view.row.rawOutput === true;
	const outputBadge = raw ? "raw" : (extracted.isError || extracted.scriptError) ? "err" : undefined;
	const tabs: SheetTab[] = [
		{ key: "codemode:output", label: "Output", ...(outputBadge ? { badge: outputBadge } : {}), active: selected === TAB_OUTPUT },
		{ key: "codemode:source", label: "Source", active: selected === TAB_SOURCE },
		{ key: "codemode:calls", label: "Calls", ...(calls.length > 0 ? { badge: String(calls.length) } : {}), active: selected === TAB_CALLS },
	];
	if (extracted.images.length > 0) {
		tabs.push({ key: "codemode:images", label: "Images", badge: String(extracted.images.length), active: selected === TAB_IMAGES });
	}
	return tabs;
}

function popupImages(view: View, width: number, viewportRows: number, selected: number): readonly SheetImage[] | undefined {
	const extracted = extractResult(view);
	if (extracted.images.length === 0) return undefined;
	if (selected === TAB_OUTPUT) {
		const formatted = formattedOutput(view, width);
		return formatted.imageAnchors.flatMap((anchor) => {
			const img = extracted.images[anchor.imageIndex];
			if (!img) return [];
			return [{
				id: `codemode-out-img-${img.index}`,
				line: anchor.line + 1,
				data: img.data,
				mimeType: img.mimeType,
				filename: img.savedPath ?? img.label,
			}];
		});
	}
	if (selected === TAB_IMAGES) {
		return imagesTabLayout(view, width, viewportRows).images;
	}
	return undefined;
}

function popupKey(view: View, data: string, selected: number): boolean {
	const letter = decodeKittyPrintable(data) ?? data;
	if (selected === TAB_OUTPUT) {
		if (letter === "r") {
			view.row.rawOutput = view.row.rawOutput !== true;
			return true;
		}
		return false;
	}
	if (selected === TAB_CALLS) {
		const calls = callsOf(view)?.calls ?? [];
		if (calls.length === 0) return false;
		const idx = selectedCallIndex(view, calls);
		if (matchesKey(data, "enter")) {
			const call = calls[idx];
			const target = call ? detectNestedDrillTarget(call) : undefined;
			if (!target) return false;
			if (view.kit.inspectNested?.(target) === true) return true;
			return invokeDrillTarget(target);
		}
		if (calls.length > 1) {
			if (matchesKey(data, "up") || letter === "[") {
				setSelectedCall(view, calls, (idx - 1 + calls.length) % calls.length);
				return true;
			}
			if (matchesKey(data, "down") || letter === "]") {
				setSelectedCall(view, calls, (idx + 1) % calls.length);
				return true;
			}
		}
		return false;
	}
	if (selected === TAB_IMAGES) {
		const count = extractResult(view).images.length;
		if (count <= 1) return false;
		const current = focusedImageIndex(view, count);
		if (letter === "n") {
			view.row.imageFocus = current === undefined ? 0 : (current + 1) % count;
			return true;
		}
		if (letter === "p") {
			view.row.imageFocus = current === undefined ? count - 1 : (current - 1 + count) % count;
			return true;
		}
		if (letter === "a" && current !== undefined) {
			view.row.imageFocus = undefined;
			return true;
		}
		return false;
	}
	return false;
}

function popupKeys(view: View, selected: number): readonly SheetKey[] {
	if (selected === TAB_OUTPUT) {
		return [{ key: "r", label: view.row.rawOutput === true ? "formatted" : "raw" }];
	}
	if (selected === TAB_CALLS) {
		const calls = callsOf(view)?.calls ?? [];
		const idx = selectedCallIndex(view, calls);
		const selectedCall = idx >= 0 ? calls[idx] : undefined;
		const target = selectedCall ? detectNestedDrillTarget(selectedCall) : undefined;
		const keys: SheetKey[] = [];
		if (target) keys.push({ key: "enter", label: target.kind === "swarm" ? "open swarm" : "inspect agent" });
		if (calls.length > 1) {
			keys.push({ key: "↑↓", label: "call" }, { key: "j/k", label: "scroll" });
		}
		return keys;
	}
	if (selected === TAB_IMAGES) {
		const count = extractResult(view).images.length;
		if (count <= 1) return [];
		const focused = focusedImageIndex(view, count) !== undefined;
		return [
			{ key: "n/p", label: "next/prev" },
			...(focused ? [{ key: "a", label: "all" }] : []),
		];
	}
	return [];
}

function popupPickBody(view: View, line: number, selected: number): boolean {
	if (selected !== TAB_CALLS) return false;
	const calls = callsOf(view)?.calls ?? [];
	const idx = callIndexAtBodyLine(view, line);
	if (idx < 0) return false;
	setSelectedCall(view, calls, idx);
	return true;
}

/** The newest lines of a script the model writes now; the band says it is being written and how much. */
function scriptPreview(view: View, width: number): string[] {
	// Pi already decodes incremental JSON arguments. Source text never implies execution.
	const source = sanitize(clipboardCodeOf(view) ?? "").trimEnd();
	const shown = source ? source.slice(-SCRIPT_PREVIEW_CHARS).split("\n").slice(-SCRIPT_PREVIEW_LINES) : [];
	return codeLines(view.paint, view.kit, shown, "javascript")
		.map((line) => truncateToWidth(" ".repeat(BODY_INDENT) + line, width, view.paint.fg("dim", "…")));
}

function retainedCallOutput(view: View): string | undefined {
	const calls = callsOf(view)?.calls ?? [];
	const idx = selectedCallIndex(view, calls);
	const call = idx >= 0 ? calls[idx] : undefined;
	if (!call || call.output === OMITTED_OUTPUT) return undefined;
	const output = call.output ?? call.error;
	return output === undefined ? undefined : resultText({ content: [{ type: "text", text: output }] }) || undefined;
}

function popupCopies(view: View, selected: number): readonly SheetCopy[] {
	const script: SheetCopy = { label: "copy script", key: "c", text: () => clipboardCodeOf(view) };
	if (selected === TAB_SOURCE) return [script];
	if (selected === TAB_OUTPUT) {
		return [
			{
				label: "copy output",
				key: "o",
				text: () => {
					const clean = extractResult(view).cleanOutput;
					return clean === "" ? undefined : clipboardClean(clean) || undefined;
				},
			},
			{
				label: "copy raw",
				key: "w",
				text: () => extractResult(view).rawModelText || undefined,
			},
			script,
		];
	}
	if (selected === TAB_CALLS) {
		return [
			{ label: "copy output", key: "o", text: () => retainedCallOutput(view) },
			script,
		];
	}
	const paths = extractResult(view).images.flatMap((img) => (img.savedPath ? [img.savedPath] : []));
	return paths.length > 0
		? [{ label: "copy paths", key: "o", text: () => paths.join("\n") }, script]
		: [script];
}

const unlistedDetails = new WeakMap<object, { clone: object; keys: readonly string[]; values: readonly unknown[] }>();

/**
 * The details without their calls, reusing the cached clone while the object's
 * other shallow fields stay unchanged (so live frames do not re-render borrowed
 * components), and refreshing if a foreign tool mutates `details` in place.
 */
function withoutCalls(details: unknown): unknown {
	if (!details || typeof details !== "object") return details;
	const record = details as Record<string, unknown>;
	if (!Array.isArray(record.calls) || record.calls.length === 0) return details;
	const keys = Object.keys(record).filter((key) => key !== "calls");
	const values = keys.map((key) => record[key]);
	const kept = unlistedDetails.get(details);
	if (kept && kept.keys.length === keys.length && kept.keys.every((key, i) => key === keys[i] && Object.is(kept.values[i], values[i]))) {
		return kept.clone;
	}
	const clone = { ...record, calls: [] };
	unlistedDetails.set(details, { clone, keys, values });
	return clone;
}

export function codemodeSpec(tool: ForeignTool): ToolSpec {
	const fallback = foreignSpec(tool);
	return {
		...fallback,
		label: () => `codemode${SEP}JavaScript tool calls`,
		title(view, width) {
			const calls = callsOf(view)?.calls ?? [];
			const mark: Seg = { text: "{} ", color: "accent", bold: true };
			if (calls.length === 0) return [mark, { text: "codemode", color: "text", bold: true }];
			if (width === undefined) return [mark, { text: codemodeSummary(calls, view.context.isPartial), color: "text", bold: true }];
			const rail = (this.lead?.(view, { kind: "queued" }) ?? []).reduce((sum, seg) => sum + visibleWidth(seg.text), 0);
			const room = Math.max(8, width - TITLE_RESERVE - rail);
			return [mark, { text: codemodeSummary(calls, view.context.isPartial, room), color: "text", bold: true }];
		},
		lead(view) {
			const calls = callsOf(view)?.calls ?? [];
			const failed = calls.filter((call) => call.status === "error").length;
			const tokens = resultTokens(view);
			return [
				...(failed > 0 ? [{ text: `${failed} failed`, color: "error" }, { text: "  ", color: "dim" }] : []),
				...(tokens !== undefined ? [{ text: `${formatTokens(tokens)} tok`, color: "dim" }] : []),
			].filter((seg, index, all) => !(index === all.length - 1 && seg.text.trim() === ""));
		},
		below(view, width) {
			const height = heightOf(view.row, view.context.expanded);
			const live = view.context.isPartial;
			const error = view.context.expanded && !live ? scriptResult(resultText(view.result))?.error : undefined;
			// A nested call means the script runs, whatever the argument flags say.
			const own = writingSource(view) && !callsOf(view)?.calls.length ? scriptPreview(view, width)
				: [...(view.context.expanded ? [...sourceLines(view, width, error), ...(callsOf(view)?.calls.length ? [""] : [])] : []), ...callList(view, width)];
			const lines = live ? [...own, ...blankLines(height.tallest - own.length)] : own;
			if (live) height.tallest = Math.max(height.tallest, lines.length);
			height.below = lines.length;
			return lines;
		},
		body(view, width) {
			// A tool without event metadata keeps its own result vocabulary and renderer.
			if (!callsOf(view)) return fallback.body(view, width);
			const parsed = scriptResult(resultText(view.result));
			// The list above is the record of the calls; Pi's renderer would list them again from the details.
			const unlisted = view.result === undefined ? view : { ...view, result: { ...view.result, details: withoutCalls(view.result.details) } };
			const own = !parsed ? fallback.body(unlisted, width)
				: parsed.error ? errorLines(view, parsed.error, parsed.after, width) : outputLines(view, parsed.output, width);
			// Done, the result's lines fill what the live row held, so the row never shrinks as it finishes.
			const height = heightOf(view.row, view.context.expanded);
			return view.context.isPartial ? own : [...own, ...blankLines(height.tallest - height.below - own.length)];
		},
		details: (view) => callsOf(view)?.complete === false ? "nested call record incomplete" : "",
		head: () => [],
		steps: (view) => extractResult(view).images.length > 0 ? 4 : 3,
		firstStep: (view) => {
			const extracted = extractResult(view);
			if (extracted.scriptError) return TAB_OUTPUT;
			const calls = callsOf(view)?.calls ?? [];
			if (calls.length > 0) {
				if (!view.context.isPartial) {
					const failingIdx = calls.findIndex(needsEye);
					if (failingIdx >= 0) setSelectedCall(view, calls, failingIdx);
				}
				return TAB_CALLS;
			}
			return TAB_OUTPUT;
		},
		stepKeys,
		popupTabs,
		popupImages,
		popupKey,
		popupKeys,
		popupPickBody,
		outputLabel: (view, selected) => {
			if (selected === TAB_OUTPUT) return view.row.rawOutput === true ? "output · raw" : "output";
			if (selected === TAB_SOURCE) return "source";
			if (selected === TAB_CALLS) {
				const calls = callsOf(view)?.calls ?? [];
				const idx = selectedCallIndex(view, calls);
				const call = idx >= 0 ? calls[idx] : undefined;
				return call ? `calls · ƒ${idx + 1} ${flat(sanitizeTerminalText(call.name))}` : "calls";
			}
			const count = extractResult(view).images.length;
			const focus = focusedImageIndex(view, count);
			return focus !== undefined ? `image ${focus + 1} of ${count}` : count > 0 ? `images (${count})` : "images";
		},
		output(view, width, selected) {
			if (selected === TAB_OUTPUT) return outputTabLines(view, width);
			if (selected === TAB_SOURCE) return sourceOutput(view, width, fallback);
			if (selected === TAB_CALLS) return callsTabLines(view, width);
			return imagesTabLayout(view, width, 24).lines;
		},
		copies: popupCopies,
	};
}

export function codemodeRenderers(kit: Kit, tool: ForeignTool) {
	const renderers = toolRenderers(kit, codemodeSpec(tool));
	return {
		...renderers,
		renderCall(...args: Parameters<typeof renderers.renderCall>) {
			kit.watchNested?.(args[2].toolCallId, () => args[2].invalidate());
			return renderers.renderCall(...args);
		},
	};
}
