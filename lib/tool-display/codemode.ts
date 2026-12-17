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
import { stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Seg } from "../band/band.ts";
import type { SheetCopy } from "../band/sheet.ts";
import { formatTokens } from "../status-plus-render.ts";
import { listLines } from "./calls-view.ts";
import { foreignSpec, type ForeignTool } from "./foreign.ts";
import { codeLines, more, plural, resultText, stringArg, textLines, wrapAll, type Kit } from "./kit.ts";
import { NESTED_CALL_LIMIT, OMITTED_OUTPUT, readCalls, type CallSnapshot, type NestedCall } from "./nested.ts";
import { BODY_INDENT, type RowState } from "./row.ts";
import { digitsOf, numberedLine, numberLabel, type ShownState } from "./steps.ts";
import { toolRenderers, type ToolSpec, type View } from "./tool.ts";
import { argGist, codemodeSummary, itemOf, needsEye, scriptResult, type ScriptError } from "./codemode-view.ts";
import { sanitize } from "./format.ts";
import { timeSeg } from "../band/band.ts";

const STATES: Record<NestedCall["status"], ShownState> = { running: "running", ok: "ok", error: "fail", cancelled: "aborted", unfinished: "unknown" };
const WORDS = { running: "running", ok: "done", error: "failed", cancelled: "aborted", unfinished: "unfinished" } as const;
const flat = (text: string) => text.replace(/\s+/g, " ").trim();
const rawCodeOf = (view: View) => stringArg(view.context.args, "code", "script", "source");
const codeOf = (view: View) => sanitize(rawCodeOf(view) ?? "").trimEnd();
/** Newest lines of a script shown while the model writes it; the call list takes their place when it runs. */
const SCRIPT_PREVIEW_LINES = 2;
/**
 * A collapsed row lists this many calls one per line; a script with more
 * shows the calls that need an eye, the newest running one, and one line for
 * the rest. So the p90 script (5 calls) reads in 3 lines: the header, that
 * line, and the first line of what it returned.
 */
const COMPACT_AT = 3;
const SCRIPT_PREVIEW_CHARS = 2_048;
const writingSource = (view: View) => view.context.isPartial && !view.context.argsComplete && !view.context.executionStarted;
const SOURCE_VIEW = 0;
const RESULT_VIEW = 1;
const CALL_VIEW_OFFSET = 2;
const CLIPBOARD_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
const CLIPBOARD_C1 = /[\u0080-\u009f]/g;
const CLIPBOARD_STRING_SEQUENCE = /\x1b[P\]X^_][\s\S]*?(?:\x07|\x1b\\|$)/g;

function clipboardCodeOf(view: View): string | undefined {
	const code = rawCodeOf(view);
	if (code === undefined) return undefined;
	// Bare C1 bytes also occur in mojibake. They must not swallow the remaining source.
	const plain = code.replace(CLIPBOARD_C1, "");
	// Older Pi's CSI stripper can consume ordinary source after a bracketed-paste marker.
	return stripVTControlCharacters(plain.replace(CLIPBOARD_STRING_SEQUENCE, "")).replace(CLIPBOARD_CONTROL, "");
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
	const occurrences = new Map<string, number>();
	const keys = (callsOf(view)?.calls ?? []).map((call) => {
		const occurrence = occurrences.get(call.id) ?? 0;
		occurrences.set(call.id, occurrence + 1);
		return `codemode:call:${JSON.stringify([call.id, occurrence])}`;
	});
	return ["codemode:source", "codemode:result", ...keys];
}

interface CallLineOptions {
	/** The arguments as a person reads them, not as JSON. */
	readonly gist?: boolean;
}

/** A call's line in the popup: numbered, with how it ended and its time. */
function callLine(view: View, call: NestedCall, index: number, width: number, indent: number, digits: number, options: CallLineOptions = {}): string {
	const ms = call.status === "running" && call.startedAt !== undefined ? view.now - call.startedAt : call.durationMs;
	const color = call.status === "error" ? "error" : call.status === "ok" ? "muted" : "dim";
	const rail: Seg[] = [{ text: WORDS[call.status], color }, ...(ms === undefined ? [] : [{ text: "  ", color: "dim" }, timeSeg(ms)])];
	const label = numberLabel(index + 1, digits, "ƒ");
	return numberedLine(view.theme, indent > 0 ? label.slice(1) : label, [
		{ text: flat(call.name), color: "text", bold: true }, ...(call.args ? [{ text: ` ${flat((options.gist ? argGist(call.args) : undefined) ?? call.args)}`, color: "muted" }] : []),
	], rail, STATES[call.status], width, { indent, now: view.now, motion: view.kit.motion() });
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
		...(view.context.expanded ? { wrapNotes: true } : { compactAt: COMPACT_AT }), noun: ["call", "calls"],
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
function sourceLines(view: View, width: number, error?: ScriptError): string[] {
	const code = codeOf(view);
	if (!code || width <= 0) return [];
	const raw = code.split("\n");
	const digits = digitsOf(raw.length);
	const prefixWidth = BODY_INDENT + digits + 2;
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
			const prefix = segIndex === 0 ? `${" ".repeat(BODY_INDENT)}${number}  ` : hanging;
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

function callOutput(view: View, call: NestedCall, selected: number, width: number): string[] {
	const lines = [callLine(view, call, selected, width, 0, digitsOf(callsOf(view)?.calls.length ?? 1)), ...(call.args ? wrapAll([call.args], width) : [])];
	const output = call.output ?? call.error;
	return [...lines, ...wrapAll([output ?? (call.status === "running" ? "(no output yet)" : "(nested result not saved; see script result)")], width)];
}

function popupHead(view: View, width: number, selected: number): string[] {
	const calls = callsOf(view)?.calls ?? [];
	const callDigits = digitsOf(calls.length);
	const labels = ["script source", "script result", ...calls.map((call, index) => `${`ƒ${index + 1}`.padEnd(callDigits + 1)} ${flat(call.name)}${SEP}${WORDS[call.status]}`)];
	const digits = digitsOf(labels.length);
	return labels.map((label, index) => {
		const text = `${String(index + 1).padStart(digits)} ${label}`;
		return truncateToWidth(view.paint.fg(index === selected ? "accent" : "muted", index === selected ? view.paint.bold(text) : text), width, "…");
	});
}

function sourceOutput(view: View, width: number, fallback: ToolSpec): string[] {
	const code = codeOf(view);
	const args = rawCodeOf(view) === undefined ? fallback.head?.(view, width, SOURCE_VIEW) ?? [] : [];
	const lines = code ? wrapAll(codeLines(view.paint, view.kit, code.split("\n"), "javascript"), width)
		: args.length ? args : [view.paint.fg("dim", "(no script source)")];
	return lines.map((line) => truncateToWidth(line, width, "…"));
}

/** The newest lines of a script the model writes now; the band says it is being written and how much. */
function scriptPreview(view: View, width: number): string[] {
	// Pi already decodes incremental JSON arguments. Source text never implies execution.
	const source = sanitize(clipboardCodeOf(view) ?? "").trimEnd();
	const shown = source ? source.slice(-SCRIPT_PREVIEW_CHARS).split("\n").slice(-SCRIPT_PREVIEW_LINES) : [];
	return codeLines(view.paint, view.kit, shown, "javascript")
		.map((line) => truncateToWidth(" ".repeat(BODY_INDENT) + line, width, view.paint.fg("dim", "…")));
}

function retainedOutput(view: View, selected: number): string | undefined {
	const call = callsOf(view)?.calls[selected - CALL_VIEW_OFFSET];
	if (!call || call.output === OMITTED_OUTPUT) return undefined;
	const output = call.output ?? call.error;
	return output === undefined ? undefined : resultText({ content: [{ type: "text", text: output }] }) || undefined;
}

function popupCopies(view: View, selected: number): readonly SheetCopy[] {
	const script: SheetCopy = { label: "copy script", key: "c", text: () => clipboardCodeOf(view) };
	if (selected === SOURCE_VIEW) return [script];
	return [script, {
		label: selected === RESULT_VIEW ? "copy result" : "copy preview", key: "o",
		text: () => selected === RESULT_VIEW ? resultText(view.result) || undefined : retainedOutput(view, selected),
	}];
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
		details: (view) => callsOf(view)?.complete === false ? `JavaScript${SEP}nested call record incomplete` : `JavaScript${SEP}call elapsed includes queue and permission waits`,
		head: popupHead,
		steps: (view) => (callsOf(view)?.calls.length ?? 0) + CALL_VIEW_OFFSET,
		firstStep: (view) => {
			// A finished script with a call that did not end well opens on that call: the tap is most likely about it.
			const calls = view.context.isPartial ? [] : callsOf(view)?.calls ?? [];
			const index = calls.findIndex(needsEye);
			return index >= 0 ? index + CALL_VIEW_OFFSET : SOURCE_VIEW;
		},
		stepKeys,
		outputLabel: (view, selected) => selected === SOURCE_VIEW ? "script source" : selected === RESULT_VIEW ? "script result"
			: `ƒ${selected - CALL_VIEW_OFFSET + 1} ${flat(callsOf(view)?.calls[selected - CALL_VIEW_OFFSET]?.name ?? "(not available)")}`,
		output(view, width, selected) {
			if (selected === SOURCE_VIEW) return sourceOutput(view, width, fallback);
			if (selected === RESULT_VIEW) return fallback.output(view, width, selected);
			const call = callsOf(view)?.calls[selected - CALL_VIEW_OFFSET];
			return call ? callOutput(view, call, selected - CALL_VIEW_OFFSET, width) : [view.paint.fg("dim", "(nested call not available)")];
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
