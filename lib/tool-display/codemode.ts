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
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Seg } from "../band/band.ts";
import type { SheetCopy } from "../band/sheet.ts";
import { factsOfCall } from "../fold/transcript.ts";
import { foldPhrase } from "../fold/summary.ts";
import { formatTokens } from "../status-plus-render.ts";
import { listLines } from "./calls-view.ts";
import { foreignSpec, type ForeignTool } from "./foreign.ts";
import { codeLines, more, plural, resultText, stringArg, textLines, wrapAll, type Kit } from "./kit.ts";
import { NESTED_CALL_LIMIT, OMITTED_OUTPUT, readCalls, type CallSnapshot, type NestedCall } from "./nested.ts";
import { BODY_INDENT, type RowState } from "./row.ts";
import { digitsOf, numberedLine, numberLabel, type ShownState } from "./steps.ts";
import { toolRenderers, type ToolSpec, type View } from "./tool.ts";
import { argGist, itemOf, needsEye, scriptResult, type ScriptError } from "./codemode-view.ts";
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

/** The words cut at a whole kind, with a count for the rest: `Read 3 files, ran 2 commands, 3 more`, never `fet…`. */
export function wholeKinds(said: string, room: number): string {
	if (visibleWidth(said) <= room) return said;
	const parts = said.split(", ");
	for (let keep = parts.length - 1; keep >= 1; keep--) {
		const text = `${parts.slice(0, keep).join(", ")}, ${parts.length - keep} more`;
		if (visibleWidth(text) <= room) return text;
	}
	return said;
}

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
		...(view.context.expanded ? {} : { compactAt: COMPACT_AT }), noun: ["call", "calls"],
	});
	const incomplete = snapshot.complete ? [] : [truncateToWidth(" ".repeat(BODY_INDENT) + view.paint.fg("dim", "nested call record incomplete"), width, "…")];
	return [...lines, ...incomplete];
}

/** The script, numbered and highlighted, one line each: a long line is cut, so the numbers stay with their lines. */
function sourceLines(view: View, width: number): string[] {
	const code = codeOf(view);
	if (!code) return [];
	const raw = code.split("\n");
	const digits = digitsOf(raw.length);
	const room = Math.max(1, width - BODY_INDENT - digits - 2);
	const cut = view.paint.fg("dim", "…");
	return codeLines(view.paint, view.kit, raw, "javascript").map((line, index) => {
		const number = view.paint.fg("dim", String(index + 1).padStart(digits));
		const shown = visibleWidth(line) > room ? truncateToWidth(line, room - 1, "") + cut : line;
		return truncateToWidth(`${" ".repeat(BODY_INDENT)}${number}  ${shown}`, width, "");
	});
}

/** The script line an error points at, numbered and highlighted, with a caret under its column; a long line is shown around the column. */
function errorAt(view: View, error: ScriptError, width: number): string[] {
	const raw = codeOf(view).split("\n");
	const line = error.line !== undefined ? raw[error.line - 1] : undefined;
	if (line === undefined || error.line === undefined) return [];
	const number = String(error.line);
	const room = Math.max(8, width - number.length - 2);
	const column = Math.max(1, error.column ?? 1);
	// Columns before the caret that the cut line drops, so the caret still points at the column.
	const skip = column > room - 4 ? column - Math.floor(room / 2) : 0;
	const visible = (skip > 0 ? "…" : "") + line.slice(skip + (skip > 0 ? 1 : 0));
	const [highlighted = visible] = codeLines(view.paint, view.kit, [visible], "javascript");
	const caret = number.length + 2 + (column - 1 - skip);
	return [
		truncateToWidth(`${view.paint.fg("dim", number)}  ${highlighted}`, width, view.paint.fg("dim", "…")),
		...(caret < width ? [" ".repeat(caret) + view.paint.fg("error", "^")] : []),
	];
}

/** A script error: its message, the script line it points at, and when expanded the rest of what codemode said. */
function errorLines(view: View, error: ScriptError, after: string | undefined, width: number): string[] {
	const expanded = view.context.expanded;
	const message = wrapAll([view.paint.fg("error", error.message)], width);
	const detail = error.detail.map((line) => view.paint.fg("error", line));
	const tail = after ? [view.paint.fg("dim", after)] : [];
	if (expanded) return [...message, ...wrapAll(detail, width), ...errorAt(view, error, width), ...wrapAll(tail, width)];
	const shown = [...message.slice(0, 2), ...errorAt(view, error, width)];
	const hidden = message.length - 2 + detail.length;
	return hidden > 0 ? [...shown, truncateToWidth(more(view.paint, view.kit, plural(hidden, "more line")), width, "…")] : shown;
}

/** What the script returned, without codemode's envelope: collapsed, its first line and how many more; expanded, all of it. */
function outputLines(view: View, output: string, width: number): string[] {
	const raw = textLines(output);
	if (view.context.expanded) return wrapAll(raw.map((line) => view.paint.fg("toolOutput", line)), width);
	const first = raw.findIndex((line) => line.trim() !== "");
	if (first < 0) return [];
	const rest = raw.length - first - 1;
	const full = rest > 0 ? `  ${more(view.paint, view.kit, plural(rest, "more line"))}` : "";
	// On a narrow screen the key hint gives way, so the output keeps at least half the line.
	const hint = visibleWidth(full) > width / 2 ? `  ${view.paint.fg("muted", `… ${plural(rest, "more line")}`)}` : full;
	const room = Math.max(1, width - visibleWidth(hint));
	const line = (raw[first] ?? "").replace(/\t/g, "  ");
	return [truncateToWidth(view.paint.fg("toolOutput", line), room, view.paint.fg("dim", "…")) + hint];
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

const unlistedDetails = new WeakMap<object, object>();

/**
 * The details without their calls, the same object for the same details: the
 * borrowed renderer's drawing is kept while its details stay the same object,
 * and a new copy on every frame would draw it again on every frame.
 */
function withoutCalls(details: unknown): unknown {
	if (!details || typeof details !== "object") return details;
	let kept = unlistedDetails.get(details);
	if (!kept) unlistedDetails.set(details, kept = { ...details, calls: [] });
	return kept;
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
			// The script is counted through its calls; its own failure is the rail's to say.
			const facts = factsOfCall("codemode", view.context.args, false, calls.map((call) => ({ name: call.name, status: call.status, ...(call.args ? { args: call.args } : {}) })));
			const said = foldPhrase({ tools: facts, live: view.context.isPartial, tokens: 0 }).said;
			if (width === undefined) return [mark, { text: said, color: "text", bold: true }];
			// The rail is drawn in full; the words keep what is left of the line: a changed file counted rather than named, then whole kinds.
			const rail = (this.lead?.(view, { kind: "queued" }) ?? []).reduce((sum, seg) => sum + visibleWidth(seg.text), 0);
			const room = width - TITLE_RESERVE - rail;
			const counted = visibleWidth(said) <= room ? said
				: foldPhrase({ tools: facts.map(({ file: _file, ...fact }) => fact), live: view.context.isPartial, tokens: 0 }).said;
			return [mark, { text: wholeKinds(counted, room), color: "text", bold: true }];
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
			// A nested call means the script runs, whatever the argument flags say.
			const own = writingSource(view) && !callsOf(view)?.calls.length ? scriptPreview(view, width)
				: [...(view.context.expanded ? [...sourceLines(view, width), ...(callsOf(view)?.calls.length ? [""] : [])] : []), ...callList(view, width)];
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
			const unlisted = { ...view, result: { ...view.result, details: withoutCalls(view.result?.details) } };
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
