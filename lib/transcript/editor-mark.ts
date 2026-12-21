/** The editor with the same `❯` in front of what the user types, in the same column as in the transcript. */
import { sliceByColumn, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { PROMPT_GLYPH } from "../band/glyph.ts";
import type { EditorDecoration } from "../editor-wrapper.ts";
import { GUTTER } from "./user-message.ts";

/** The first text row, under the editor's top border. */
const FIRST = 1;
/** Pi's top border when rows of a long message are scrolled off above. */
const SCROLLED = /↑ \d+ more/;

export function editorMark(): EditorDecoration {
	return {
		minPaddingX: GUTTER,
		render(lines, _width, editor) {
			const line = lines[FIRST];
			// A narrow terminal has no room for the padding, so the text starts at the edge.
			if (line === undefined || lines.length <= FIRST + 1 || !line.startsWith(" ".repeat(GUTTER))) return lines;
			if (SCROLLED.test(stripTerminalSequences(lines[0] ?? ""))) return lines;
			// Pi colors the border by the thinking level, and for a `!` command; the glyph says the same.
			const marked = `${editor.borderColor(PROMPT_GLYPH)} ${sliceByColumn(line, GUTTER, visibleWidth(line) - GUTTER)}`;
			return lines.map((each, row) => (row === FIRST ? marked : each));
		},
	};
}
