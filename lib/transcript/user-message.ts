/**
 * The user's messages with a `❯` in the transcript's glyph column, where a
 * reply has its `●` and a thought its `∴`, and their text in the column all
 * of these start at. The first row also gets the mark the sticky prompt line
 * finds a message by (prompt-rows.ts).
 */
import { UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { PROMPT_GLYPH } from "../band/glyph.ts";
import { noteLate } from "../late-rows.ts";
import { markPrompt } from "./prompt-rows.ts";

/** The glyph and the space after it. */
export const GUTTER = 2;
/** With fewer columns than two margins and a letter, a message keeps Pi's own margin. */
const NARROW = 2 * GUTTER + 2;

export interface PromptHost {
	/** The glyph as drawn on a message's background. */
	glyph(text: string): string;
}

interface Row { children: Array<{ paddingX?: unknown; invalidate?: () => void }>; render(width: number): readonly string[] }
interface Slot { host: PromptHost | undefined }
const SLOT = Symbol.for("pi-extras.user-message.v1");

/** The rows with the glyph in front of the first that has text. */
export function withGlyph(lines: readonly string[], glyph: string): string[] {
	const first = lines.findIndex((line) => stripTerminalSequences(line).trim() !== "");
	return lines.map((line, row) => {
		const marked = row === 0 ? markPrompt(line) : line;
		if (row !== first || !stripTerminalSequences(line).startsWith(" ".repeat(GUTTER))) return marked;
		return `${row === 0 ? markPrompt(/^(?:\x1b\]133;[ABC]\x07)*/.exec(line)?.[0] ?? "") : ""}${glyph}${sliceByColumn(line, GUTTER, visibleWidth(line) - GUTTER)}`;
	});
}

function patch(proto: Row & { [SLOT]?: Slot }): Slot {
	const slot: Slot = { host: undefined };
	proto[SLOT] = slot;
	const own = proto.render;
	const drawn = new WeakMap<object, { source: readonly string[]; glyph: string; lines: string[] }>();
	/** Pi's margin of each part whose margin was made wider. */
	const paddings = new WeakMap<object, number>();
	proto.render = function (width) {
		const { host } = slot;
		if (!host) {
			noteLate("message", this);
			return own.call(this, width);
		}
		for (const child of this.children) {
			if (typeof child.paddingX !== "number") continue;
			const own = paddings.get(child) ?? child.paddingX;
			const padding = width < NARROW ? own : Math.max(own, GUTTER);
			if (child.paddingX === padding) continue;
			paddings.set(child, own);
			child.paddingX = padding;
			child.invalidate?.();
		}
		const source = own.call(this, width);
		const glyph = host.glyph(`${PROMPT_GLYPH} `);
		const kept = drawn.get(this);
		// The same rows give the same array, which the containers above compare by identity.
		if (kept?.source === source && kept.glyph === glyph) return kept.lines;
		const lines = withGlyph(source, glyph);
		drawn.set(this, { source, glyph, lines });
		return lines;
	};
	return slot;
}

export function installPromptGlyph(host: PromptHost, target: object = UserMessageComponent.prototype): () => void {
	const proto = target as Row & { [SLOT]?: Slot };
	if (typeof proto.render !== "function") return () => undefined;
	const slot = proto[SLOT] ?? patch(proto);
	slot.host = host;
	return () => { if (slot.host === host) slot.host = undefined; };
}
