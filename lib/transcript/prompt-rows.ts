/**
 * Where the user's messages start in the drawn transcript. Pi opens every
 * message, a reply too, with an OSC 133 mark that it strips before the
 * terminal sees it. A user message gets the same mark with the other
 * terminator (ST for BEL): Pi and terminals read both alike, and only a user
 * message has it.
 */
import { stripTerminalSequences } from "@earendil-works/pi-tui";

const PI_MARK = "\x1b]133;A\x07";
export const PROMPT_MARK = "\x1b]133;A\x1b\\";
/** Rows from the mark in which a message's text starts; Pi leaves one blank. */
const TEXT_WITHIN = 4;
const MESSAGE_END = "\x1b]133;B";

/** A user message's first row, marked as one. */
export const markPrompt = (line: string): string => (line.startsWith(PI_MARK) ? PROMPT_MARK + line.slice(PI_MARK.length) : line);

const isBlank = (line: string): boolean => stripTerminalSequences(line).trim() === "";

export interface PromptRow {
	/** The row of the message's first line of text. */
	readonly row: number;
	readonly line: string;
	/** The message goes on after that row. */
	readonly more: boolean;
}

function promptAt(lines: readonly string[], start: number): PromptRow | undefined {
	for (let row = start; row < Math.min(lines.length, start + TEXT_WITHIN); row++) {
		const line = lines[row] ?? "";
		if (!isBlank(line)) {
			const next = lines[row + 1];
			return { row, line, more: !line.includes(MESSAGE_END) && next !== undefined && !isBlank(next) };
		}
		if (line.includes(MESSAGE_END)) return undefined;
	}
	return undefined;
}

/** The user message whose first line is above the row at the top of the screen, nearest first; none when that row is a message's first line. */
export function promptAbove(lines: readonly string[], top: number): PromptRow | undefined {
	for (let row = Math.min(top, lines.length) - 1; row >= 0; row--) {
		if (!lines[row]?.startsWith(PROMPT_MARK)) continue;
		const found = promptAt(lines, row);
		if (found?.row === top) return undefined;
		if (found && found.row < top) return found;
	}
	return undefined;
}
