/**
 * What a finished script left: how long it took, and the lines under its
 * header that say what it returned or why it failed.
 */
import { truncateToWidth } from "@earendil-works/pi-tui";
import { CHARS_PER_TOKEN } from "../cc-phase.ts";
import { callsOf } from "./codemode-calls.ts";
import { isFileCall, oneCall, oneFailure, type CallFailure, type OneCall } from "./codemode-one.ts";
import { errorLines } from "./codemode-source.ts";
import { previewRows, readableOutput, wrapLineSmart } from "./codemode-text.ts";
import { scriptResult, type ScriptResult } from "./codemode-view.ts";
import { more, plural, resultText, textLines } from "./kit.ts";
import type { RowState } from "./row.ts";
import { OUTPUT_PREVIEW_LINES, STEP_PREVIEW_LINES } from "./shell.ts";
import type { View } from "./tool.ts";

/** Output lines under a script that made one call, as under a bash row, and under a list of calls, as under a chain's step. */
export const ONE_PREVIEW_LINES = OUTPUT_PREVIEW_LINES;
const LIST_PREVIEW_LINES = STEP_PREVIEW_LINES;
/** Codemode rounds its wall time to a tenth of a second; a call's own time is exact. */
const WALL_ROUNDING_MS = 100;

/** What a finished script's result says, worked out once for each result. */
interface Facts {
	readonly parsed: ScriptResult | undefined;
	/** What it returned (before its error, for a failed one), readable. */
	readonly returned: string;
	readonly exit?: number;
	/** What the result costs the context. */
	readonly tokens?: number;
}

const NO_FACTS: Facts = { parsed: undefined, returned: "" };
const lastFacts = new WeakMap<RowState, { result: unknown; content: unknown; facts: Facts }>();

export function factsOf(view: View): Facts {
	if (view.context.isPartial || !view.result) return NO_FACTS;
	const { result } = view;
	const kept = lastFacts.get(view.row);
	if (kept && kept.result === result && kept.content === result.content) return kept.facts;
	const raw = resultText(result);
	const parsed = scriptResult(raw);
	const { text, exit } = readableOutput(parsed?.output ?? "");
	const facts: Facts = {
		parsed, returned: text,
		...(exit !== undefined ? { exit } : {}),
		...(raw.length > 0 ? { tokens: Math.ceil(raw.length / CHARS_PER_TOKEN) } : {}),
	};
	lastFacts.set(view.row, { result, content: result.content, facts });
	return facts;
}

export const oneOf = (view: View): OneCall | undefined => oneCall(callsOf(view));

/** How a finished script's only call failed. */
export function oneFailed(view: View, one = oneOf(view)): CallFailure | undefined {
	if (!one || view.context.isPartial) return undefined;
	const { returned, exit } = factsOf(view);
	return oneFailure(one, returned, exit);
}

/** Output under a row: its last lines while collapsed, all of it expanded. Pi's scrollbar covers the last column, so a cut line's mark stays clear of it. */
export function outputLines(view: View, output: string, fullWidth: number, max: number, color: "toolOutput" | "error" = "toolOutput"): string[] {
	if (fullWidth <= 0) return [];
	const width = Math.max(1, fullWidth - 1);
	const paint = (line: string) => truncateToWidth(view.paint.fg(color, line), width, "");
	if (view.context.expanded) return textLines(output).flatMap((line) => wrapLineSmart(line, width)).map(paint);
	let hint: string | undefined;
	const rows = previewRows(output, max, width, (hidden) => (hint = truncateToWidth(more(view.paint, view.kit, plural(hidden, "earlier line")), width, "…")));
	return rows.map((line, index) => (index === 0 && hint !== undefined ? line : paint(line)));
}

/** The first `room` lines of an output, for a row that has lines to fill. */
function firstLines(view: View, output: string, width: number, room: number): string[] {
	const lines = textLines(output).filter((line) => line.trim() !== "");
	if (room <= 0 || lines.length === 0) return [];
	const cut = lines.length > room && room > 1 ? room - 1 : room;
	const shown = lines.slice(0, cut).map((line) => truncateToWidth(view.paint.fg("toolOutput", line.replace(/\t/g, "  ")), width, "…"));
	return cut < room ? [...shown, truncateToWidth(more(view.paint, view.kit, plural(lines.length - cut, "more line")), width, "…")] : shown;
}

/** A failed only call: what it said, and the script's error when that says something else. */
function failedOneLines(view: View, one: OneCall, failure: CallFailure, width: number): string[] {
	const { parsed, returned } = factsOf(view);
	const said = outputLines(view, failure.said.trim() === "" ? returned : failure.said, width, ONE_PREVIEW_LINES, one.spec?.name === "bash" ? "toolOutput" : "error");
	const message = parsed?.error?.message ?? "";
	const words = message.replace(/^(?:\w*Error: )+/, "");
	const restated = words === "" || failure.outcome === "aborted" || failure.said.includes(words.slice(0, 80));
	return restated ? said : [...said, truncateToWidth(view.paint.fg("error", message), width, "…")];
}

/** What Pi's edit and write tools return: the call's own line already says it. */
const CONFIRMS = /^\s*Successfully (?:replaced|wrote)\b/;

/** The result says no more than the title does: `Successfully wrote to a.ts`, or a file's own lines. */
function restatesTitle(one: OneCall, returned: string): boolean {
	return isFileCall(one) && (CONFIRMS.test(returned) || textLines(returned).length > 2);
}

/** What a finished script leaves under its header; `room` lines are there to fill in any case. */
export function doneLines(view: View, parsed: ScriptResult, width: number, room: number): string[] {
	const { returned } = factsOf(view);
	const one = oneOf(view);
	const failure = oneFailed(view, one);
	if (one && failure) return failedOneLines(view, one, failure, width);
	if (parsed.error) {
		const error = errorLines(view, parsed.error, parsed.after, width);
		return view.context.expanded && returned ? [...outputLines(view, returned, width, 0), ...error] : error;
	}
	if (!view.context.expanded && one && restatesTitle(one, returned)) return firstLines(view, returned, width, room);
	if (one || view.context.expanded) return outputLines(view, returned, width, ONE_PREVIEW_LINES);
	return outputLines(view, textLines(returned).filter((line) => !CONFIRMS.test(line)).join("\n"), width, LIST_PREVIEW_LINES);
}

/** How long a script from an earlier session took: codemode's own figure, or its call's exact one when they agree. */
export function savedMs(view: View): number | undefined {
	const wall = factsOf(view).parsed?.wallMs;
	if (wall === undefined) return undefined;
	const calls = callsOf(view)?.calls ?? [];
	const longest = Math.max(0, ...calls.map((call) => call.durationMs ?? 0));
	const ms = calls.length === 1 && Math.abs(wall - longest) <= WALL_ROUNDING_MS ? longest : Math.max(wall, longest);
	return ms > 0 ? ms : undefined;
}
