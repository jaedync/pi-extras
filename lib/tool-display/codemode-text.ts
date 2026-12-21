/**
 * What a script returned, as text a person reads. Scripts often return a
 * tool's result object as it is, so the output of a command arrives as one
 * long line of JSON (`{"output":"a\nb","exit_code":0}`): its text is shown
 * instead. The popup's raw view keeps what the model got.
 */
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { outputText } from "./format.ts";

export interface ReadableOutput {
	readonly text: string;
	/** The exit code a returned command result carries, when it is not 0. */
	readonly exit?: number;
}

/** An array of strings is worth a line each only when it would not fit one line. */
const LIST_LINE = 120;

function parsed(json: string): unknown {
	try {
		return JSON.parse(json) as unknown;
	} catch (error) {
		if (error instanceof SyntaxError) return undefined;
		throw error;
	}
}

const recordOf = (value: unknown): Record<string, unknown> | undefined =>
	value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** Text out of JSON, safe to draw: an escape written as `\u001b` is only text until it is parsed. */
const decoded = (text: string): string => outputText(stripTerminalSequences(text)).replace(/\n+$/, "");

/** The text a returned value holds: a command's output, a settled promise's value, or a list of those. */
function textOf(value: unknown): string | undefined {
	if (typeof value === "string") return decoded(value);
	if (Array.isArray(value)) {
		const parts = value.map(textOf);
		return parts.length > 0 && parts.every((part) => part !== undefined) ? parts.join("\n") : undefined;
	}
	const record = recordOf(value);
	if (!record) return undefined;
	if (record.status === "fulfilled") return textOf(record.value);
	if (record.status === "rejected") return textOf(record.reason) ?? "rejected";
	return typeof record.output === "string" ? textOf(record.output) : undefined;
}

const LEADING_PAIR = /^\s*[{,]\s*"([^"\\]+)":"((?:[^"\\]|\\.)*)("?)/;

/**
 * The strings at the start of a JSON object that was cut to a size, so it no
 * longer parses: `{"command":"npm te` still says its command. Undefined when
 * the object does not start with a string.
 */
export function cutStrings(json: string): Record<string, string> | undefined {
	let rest = json;
	let found: Record<string, string> | undefined;
	for (let match = LEADING_PAIR.exec(rest); match; match = LEADING_PAIR.exec(rest)) {
		const [whole, key = "", value = "", closed] = match;
		const text = parsed(`"${value.replace(/\\u[\da-fA-F]{0,3}$/, "")}"`);
		if (typeof text !== "string") return found;
		found = { ...found, [key]: text };
		rest = rest.slice(whole.length);
		if (!closed) return found;
	}
	return found;
}

function readableLine(line: string): ReadableOutput {
	const trimmed = line.trim();
	if (!/^(?:\{"(?:output|status)":|\[[{"])/.test(trimmed)) return { text: line };
	const value = parsed(trimmed);
	if (value === undefined) {
		const cut = trimmed.startsWith('{"output":') ? cutStrings(trimmed)?.output : undefined;
		return { text: cut === undefined ? line : decoded(cut) };
	}
	const text = textOf(value);
	const plainList = Array.isArray(value) && value.every((item) => typeof item === "string" && !item.includes("\n")) && trimmed.length <= LIST_LINE;
	if (text === undefined || plainList) return { text: line };
	const exit = recordOf(value)?.exit_code;
	return { text, ...(typeof exit === "number" && exit !== 0 ? { exit } : {}) };
}

/** A script's output with each returned result object replaced by the text it holds. */
export function readableOutput(output: string): ReadableOutput {
	const lines = output.split("\n").map(readableLine);
	const exit = lines.find((line) => line.exit !== undefined)?.exit;
	return { text: lines.map((line) => line.text).join("\n"), ...(exit !== undefined ? { exit } : {}) };
}

const SOFT_BREAK = /[,;/:)\]}]/;

/** Wraps plain text at spaces, or after punctuation for long spaceless tokens (like JSON arrays) rather than splitting mid-word. */
export function wrapLineSmart(rawLine: string, width: number): string[] {
	const clean = rawLine.replace(/\t/g, "  ");
	if (width <= 1 || visibleWidth(clean) <= width) return [clean];
	const out: string[] = [];
	let rest = clean;
	while (visibleWidth(rest) > width) {
		// The cut adds a color reset, which would count as text.
		const slice = stripTerminalSequences(truncateToWidth(rest, width, ""));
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

/** Lines a preview leaves out: closing brackets, and the `[exit 0]` scripts add after a command that went well. */
const CLOSERS = /^[\s{}()[\],;]*(?:\[exit 0\])?\s*$/;

/** Plain text cut to one row. The cut adds a color reset, which would end the row's own color. */
const cutTo = (line: string, width: number): string => stripTerminalSequences(truncateToWidth(line.replace(/\t/g, "  "), width, width > 1 ? "…" : ""));

/**
 * The rows a collapsed output takes: its last `max` lines, one row each,
 * under `hint` for the lines before them, as a bash row shows its output. One
 * or two lines are prose or a value more often than a log, so they wrap and
 * keep their start. Blank lines and lone brackets take no row.
 */
export function previewRows(text: string, max: number, width: number, hint: (hidden: number) => string): string[] {
	const all = text.split("\n").filter((line) => line.trim() !== "");
	const words = all.filter((line) => !CLOSERS.test(line));
	const lines = words.length > 0 ? words : all;
	if (lines.length === 0 || max <= 0 || width <= 0) return [];
	if (lines.length <= 2) {
		// Only what can show is wrapped: one line can hold a whole file.
		const rows = lines.flatMap((line) => wrapLineSmart(line.slice(0, (max + 1) * width * 2), width));
		return rows.length <= max ? rows : [...rows.slice(0, max - 1), cutTo(`${rows[max - 1] ?? ""} ${rows[max] ?? ""}`, width)];
	}
	if (lines.length <= max + 1) return lines.map((line) => cutTo(line, width));
	return [hint(lines.length - max), ...lines.slice(-max).map((line) => cutTo(line, width))];
}
