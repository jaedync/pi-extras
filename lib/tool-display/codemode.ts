/**
 * A codemode row. A script that made one call reads as that call's own row
 * (codemode-one.ts). One that made several says in words what they were
 * (counted by kind, as a folded line says them), and under it lists them:
 * status, name, what each worked on and its time, with timing bars only when
 * calls waited together; a failed call shows the line that says why. Then
 * the end of what the script returned, as a bash row shows its output, or a
 * script error with the script line it points at. A script with no call says
 * what it is doing and its own first words. Pi's expand key shows the script
 * itself, numbered and highlighted, and all it returned.
 *
 * JavaScript is not a shell chain: only observed calls get a line, never a
 * guess from the source. A dim `{}` on the rail is what marks the row as a
 * script's.
 */
import { SEP } from "../cc-phase.ts";
import { stripVTControlCharacters } from "node:util";
import {
	decodeKittyPrintable,
	getImageDimensions,
	matchesKey,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { Outcome, Seg } from "../band/band.ts";
import { draftPreview } from "../band/draft.ts";
import type { SheetCopy, SheetImage, SheetKey, SheetTab } from "../band/sheet.ts";
import { formatTokens } from "../status-plus-render.ts";
import { listLines } from "./calls-view.ts";
import { foreignSpec, type ForeignTool } from "./foreign.ts";
import { resultText, shownPath, type Kit } from "./kit.ts";
import { OMITTED_OUTPUT, type NestedCall } from "./nested.ts";
import { BODY_INDENT, indent, tookMs, type RowState } from "./row.ts";
import { toolRenderers, type ToolSpec, type View } from "./tool.ts";
import { codemodeSummary, itemOf, needsEye } from "./codemode-view.ts";
import { callsOf, scriptStart } from "./codemode-calls.ts";
import { isFileCall, oneBelow, oneCall, oneProgress, oneTimeoutMs, oneTitle, type OneCall } from "./codemode-one.ts";
import { doneLines, factsOf, ONE_PREVIEW_LINES, oneFailed, oneOf, outputLines, savedMs } from "./codemode-result.ts";
import { codeOf, errorAt, hasErrorSourceLine, rawCodeOf, scriptGist, sourceLines } from "./codemode-source.ts";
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

const flat = (text: string) => text.replace(/\s+/g, " ").trim();
/** A band narrower than this leaves the result's tokens out. */
const TOKENS_MIN_WIDTH = 72;
/**
 * A collapsed row lists up to 6 calls inline (covering 95% of real scripts).
 * Past 6 calls, salience mode collapses consecutive homogeneous read/grep
 * bursts while pinning every edit, write, bash, subagent, and failure.
 */
const COMPACT_AT = 6;
/** Room for `shell_job_start` and `artifact_publish` in full. */
const NAME_MAX = 16;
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

/** Columns a header keeps for its margin, the gaps and the rail's time. */
const TITLE_RESERVE = 13;

/** The calls as an aligned list (calls-view.ts), its times under the header's, one column in from the edge. */
function callList(view: View, fullWidth: number): string[] {
	const snapshot = callsOf(view);
	if (!snapshot) return [];
	const width = Math.max(1, fullWidth - 1);
	const base = scriptStart(view, snapshot.calls);
	const items = snapshot.calls.map((call) => itemOf(call, base));
	const lines = listLines(view.theme, items, {
		width, indent: BODY_INDENT, nowMs: base === undefined ? 0 : view.now - base, motion: view.kit.motion(),
		quietBars: true,
		nameMax: NAME_MAX,
		...(view.context.expanded ? { wrapNotes: true } : { compactAt: COMPACT_AT, compactMode: "salience" as const }), noun: ["call", "calls"],
	});
	return [...lines, ...incompleteLine(view, width)];
}

/** Says that calls, or parts of them, are missing from the record. */
function incompleteLine(view: View, width: number): string[] {
	if (callsOf(view)?.complete !== false) return [];
	return [truncateToWidth(" ".repeat(BODY_INDENT) + view.paint.fg("dim", "nested call record incomplete"), width, "…")];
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
		nameMax: NAME_MAX,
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

/** The end of a script the model writes now, wrapped, with a caret where it writes, as other rows show a draft. */
function draftLines(view: View, width: number): string[] {
	const { draft } = view.row;
	return draft ? indent(draftPreview(draft, width - BODY_INDENT, view.now, view.theme, view.kit.motion())) : [];
}

/** A running call's newest output, as a running bash row shows it. */
function liveLines(view: View, one: OneCall, width: number): string[] {
	const { output } = one.call;
	if (!output || output === OMITTED_OUTPUT || isFileCall(one)) return [];
	return indent(outputLines({ ...view, context: { ...view.context, expanded: false } }, output, Math.max(1, width - BODY_INDENT), ONE_PREVIEW_LINES));
}

/** The lines between the header and the result: the draft, then the script when expanded, and its calls. */
function callLines(view: View, width: number): string[] {
	const { expanded, isPartial } = view.context;
	const calls = callsOf(view);
	// A nested call means the script runs, whatever the argument flags say.
	if (writingSource(view) && !calls?.calls.length) return draftLines(view, width);
	const one = oneCall(calls);
	const source = expanded ? sourceLines(view, width, isPartial ? undefined : factsOf(view).parsed?.error) : [];
	const own = one ? [...oneBelow(view, one, width), ...(isPartial ? liveLines(view, one, width) : []), ...incompleteLine(view, width)] : callList(view, width);
	return source.length > 0 && (own.length > 0 || one) ? [...source, "", ...own] : [...source, ...own];
}

/** What a script with no call yet, or none at all, is doing, and its own first words once it is written. */
function scriptTitle(view: View): Seg[] {
	const { isPartial, executionStarted } = view.context;
	const words = (text: string): Seg => ({ text, color: "text", bold: true });
	if (writingSource(view) && view.row.live && view.kit.written?.(view.context.toolCallId) !== true) return [words("Writing a script")];
	const gist = scriptGist(view);
	// One with a syntax error never ran, and one still queued has not.
	const said = isPartial ? (executionStarted ? "Running a script" : "Script") : factsOf(view).parsed?.error ? "Script" : "Ran a script";
	return [words(said), ...(gist ? [{ text: `  ${gist}`, color: "muted" }] : [])];
}

const MARK: Seg = { text: "{}", color: "dim" };
const GAP: Seg = { text: "  ", color: "dim" };
const spaced = (segs: readonly Seg[]): Seg[] => segs.flatMap((seg, index) => (index === 0 ? [seg] : [GAP, seg]));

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
			view.row.bandWidth = width;
			const snapshot = callsOf(view);
			const calls = snapshot?.calls ?? [];
			if (calls.length === 0) return scriptTitle(view);
			const one = oneCall(snapshot);
			if (one) return oneTitle(view, one);
			const rail = width === undefined ? 0 : (this.lead?.(view, { kind: "queued" }) ?? []).reduce((sum, seg) => sum + visibleWidth(seg.text), 0);
			const room = width === undefined ? undefined : Math.max(8, width - TITLE_RESERVE - rail);
			return [{ text: codemodeSummary(calls, view.context.isPartial, room, view.now), color: "text", bold: true }];
		},
		timeoutMs(view) {
			const one = oneOf(view);
			return one && oneTimeoutMs(view, one);
		},
		progress(view) {
			const one = oneOf(view);
			return one && oneProgress(view, one);
		},
		// A row from an earlier session has no clock of its own; codemode's result says how long the script took.
		ownClock(view) {
			if (view.context.isPartial || tookMs(view.row, view.now) !== undefined) return undefined;
			const elapsedMs = savedMs(view);
			return elapsedMs === undefined ? undefined : { elapsedMs, live: false };
		},
		lead(view) {
			const calls = callsOf(view)?.calls ?? [];
			const failed = oneOf(view) ? 0 : calls.filter((call) => call.status === "error").length;
			const { tokens } = factsOf(view);
			const narrow = typeof view.row.bandWidth === "number" && view.row.bandWidth < TOKENS_MIN_WIDTH;
			return spaced([
				MARK,
				...(failed > 0 ? [{ text: `${failed} failed`, color: "error" }] : []),
				...(tokens !== undefined && !narrow ? [{ text: `${formatTokens(tokens)} tok`, color: "dim" }] : []),
			]);
		},
		failure(view) {
			const word = oneFailed(view)?.word ?? { text: factsOf(view).parsed?.error ? "script error" : "failed", color: "error" };
			return spaced([MARK, word]);
		},
		outcome: (view): Outcome | undefined => oneFailed(view)?.outcome,
		below(view, width) {
			const height = heightOf(view.row, view.context.expanded);
			const live = view.context.isPartial;
			const own = callLines(view, width);
			const lines = live ? [...own, ...blankLines(height.tallest - own.length)] : own;
			if (live) height.tallest = Math.max(height.tallest, lines.length);
			height.below = lines.length;
			return lines;
		},
		body(view, width) {
			const { parsed } = factsOf(view);
			// A tool without event metadata keeps its own result vocabulary and renderer.
			if (!callsOf(view) && !parsed) return fallback.body(view, width);
			// The list above is the record of the calls; Pi's renderer would list them again from the details.
			const unlisted = view.result === undefined ? view : { ...view, result: { ...view.result, details: withoutCalls(view.result.details) } };
			// Done, the result's lines fill what the live row held, so the row never shrinks as it finishes.
			const height = heightOf(view.row, view.context.expanded);
			const room = height.tallest - height.below;
			const own = parsed ? doneLines(view, parsed, width, room) : fallback.body(unlisted, width);
			return view.context.isPartial ? own : [...own, ...blankLines(room - own.length)];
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
