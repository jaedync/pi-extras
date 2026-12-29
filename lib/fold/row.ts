/**
 * A fold group's line and the end of its rule: what the line says, its
 * spinner while live, and the click that opens or closes the group (see
 * transcript.ts, which places them).
 */
import { stripTerminalSequences, truncateToWidth, visibleWidth, type Color, type Component, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import { ROW_MARGIN } from "../band/band.ts";
import { FRAME_MS, motionTime } from "../band/clock.ts";
import { BULLET_GLYPH, MODE_SPINNERS, slotGlyph, THOUGHT_GLYPH, type GlyphAnimation } from "../band/glyph.ts";
import { shimmers, shimmerWords } from "./shimmer.ts";
import { type FoldFacts, type FoldPhase, foldPhrase, foldStats, imageBadge, livePhrase, nowWord, thoughtOnly } from "./summary.ts";

// Pi's theme proxy can keep its identity across a change of palette.
const PI_THEME = Symbol.for("@earendil-works/pi-coding-agent:theme");
export const activePiTheme = (): unknown => (globalThis as Record<symbol, unknown>)[PI_THEME];

export interface FoldTheme {
	fg(key: string, text: string): string;
	italic?(text: string): string;
	/** The theme's colors and a painter for any color: a live line's words shimmer with them. */
	readonly colors?: Readonly<Record<string, Color | undefined>>;
	style?(text: string, options: { fg?: Color }): string;
}

/** What a line needs from its host. */
export interface FoldRowHost {
	theme(): FoldTheme | undefined;
	now(): number;
	reduced(): boolean;
	redraw(): void;
}

/** Columns the words keep before the figures give way. */
const MIN_WORDS = 16;

interface Segment {
	readonly key: string;
	readonly text: string;
	/** The band of light crosses it, though it has a color of its own. */
	readonly lit?: boolean;
}

/** Segments cut to `room` columns, ending `…` without a dangling comma or space when cut. */
export function cut(segments: readonly Segment[], room: number): Segment[] {
	const plain = segments.map((segment) => segment.text).join("");
	if (visibleWidth(plain) <= room) return [...segments];
	const out: Segment[] = [];
	let left = Math.max(0, room - 1);
	for (const segment of segments) {
		if (left <= 0) break;
		// Pi's cut adds a color reset; the segments are plain text and get their color after.
		const text = stripTerminalSequences(truncateToWidth(segment.text, left, ""));
		out.push({ ...segment, text });
		left -= visibleWidth(text);
	}
	while (out.length > 0) {
		const last = out.at(-1)!;
		const trimmed = last.text.replace(/[\s,…]+$/u, "");
		if (trimmed) {
			out[out.length - 1] = { ...last, text: `${trimmed}…` };
			return out;
		}
		out.pop();
	}
	return [{ key: segments[0]?.key ?? "text", text: "…" }];
}

/** Where a group's line sits and how it reads. */
export interface FoldLook {
	/** Under the reply that made the calls: set in by the reply's margin. */
	readonly hung: boolean;
	/** Its rows show. */
	readonly open: boolean;
	/** Open group whose single child tool band already shows the same summary phrase: use a slim `╭─` header. */
	readonly slim?: boolean;
}

const RULE = "│";
const RULE_TOP = "╭─";
const RULE_END = "╰─ ";
const CLOSE = "close";
/** Columns the rule takes: its glyph and a space. */
export const RULE_WIDTH = 2;

/** What a line holds that a terminal draws as an image; a rule in front would move it. */
export const isImage = (line: string) => line.includes("\x1b_G") || line.includes("\x1b]1337;File=");

export const paintWith = (theme: FoldTheme | undefined) => (key: string, text: string) => {
	try { return theme ? theme.fg(key, text) : text; } catch { return text; }
};

/** One group's line: a blank line above, as Pi's rows have, then the summary. */
export class FoldRow implements Component {
	/** A click's flip from what Pi's expand key says. */
	open = false;
	/** The count of Pi's expand-key changes when a click last flipped this group. */
	private era = 0;
	private facts: FoldFacts = { tools: [], live: false, tokens: 0 };
	private look: FoldLook = { hung: false, open: false };
	/** The last drawing, and what moves in it (see motionKey). */
	private drawing?: { width: number; look: FoldLook; motion: string; facts: FoldFacts; theme: FoldTheme | undefined; active: unknown; lines: string[] };
	/** The columns of words the light crosses. */
	private wordColumns = 0;
	private readonly host: FoldRowHost;
	/** The rule's end under an open group; a click on it closes the group. */
	readonly end: Component;

	constructor(host: FoldRowHost) {
		this.host = host;
		this.end = new FoldEnd(this);
	}

	update(facts: FoldFacts, look: FoldLook = this.look): void {
		this.facts = facts;
		this.look = look;
	}

	/** Pi's expand key was pushed since the click: it opens or closes every group, so the click's flip goes. */
	follow(era: number): void {
		if (era === this.era) return;
		this.era = era;
		this.open = false;
	}

	/** Opens or closes the group. */
	toggle(): void {
		this.open = !this.open;
		this.host.redraw();
	}

	private indent(): string {
		return this.look.hung ? " ".repeat(ROW_MARGIN) : "";
	}

	/** Columns in front of an open group's rows. */
	ruleWidth(): number {
		return this.indent().length + RULE_WIDTH;
	}

	/** What goes in front of each of an open group's rows. */
	rule(): string {
		return `${this.indent()}${paintWith(this.host.theme())("borderMuted", RULE)} `;
	}

	/** A dim line in the rule, for an open group whose rows draw nothing. */
	noteLine(width: number, note: string): string {
		return truncateToWidth(`${this.rule()}${paintWith(this.host.theme())("dim", note)}`, width, "");
	}

	endLine(width: number): string {
		const paint = paintWith(this.host.theme());
		return truncateToWidth(`${this.indent()}${paint("borderMuted", RULE_END)}${paint("dim", CLOSE)}`, width, "");
	}

	/** The frame of motion that a drawing made now shows. It is read once for each drawing, so all its parts agree. */
	private frame(): number {
		return Math.floor(motionTime(this.host.now()) / FRAME_MS);
	}

	private glyph(frame: number): string {
		return this.facts.live ? slotGlyph(SPINNERS[this.facts.phase ?? "wait"], frame * FRAME_MS, { reduced: this.host.reduced() }) : BULLET_GLYPH;
	}

	/** What time alone changes in the line, as a key: the spinner's drawing, and the light's frame while it is on the words. */
	private motionKey(frame: number): string {
		return `${this.glyph(frame)}|${this.facts.live && !this.host.reduced() && shimmers(this.wordColumns, frame * FRAME_MS) ? frame : ""}`;
	}

	/** Whether a frame now would differ from the last drawing by its motion. */
	moved(): boolean {
		return this.motionKey(this.frame()) !== this.drawing?.motion;
	}

	/** Kept while the facts (the same object while a group is settled), width, motion, look and theme are unchanged. */
	render(width: number): string[] {
		const theme = this.host.theme();
		const active = activePiTheme();
		const frame = this.facts.live ? this.frame() : 0;
		const kept = this.drawing;
		const look = this.look;
		if (kept?.width === width && kept.facts === this.facts && kept.theme === theme && kept.active === active
			&& kept.look.hung === look.hung && kept.look.open === look.open && !!kept.look.slim === !!look.slim
			&& (!this.facts.live || kept.motion === this.motionKey(frame))) return kept.lines;
		const lines = this.draw(width, frame, theme);
		// Keyed after the drawing, which measures the words that the light crosses.
		this.drawing = { width, look, motion: this.motionKey(frame), facts: this.facts, theme, active, lines };
		return lines;
	}

	/**
	 * One block on the left: the bullet, the words, a comma, then the figures
	 * with spaces between them (`↑681k ↓6.9k 2m21s`). Words too long for the
	 * line become the total count of calls; on a narrower line they are cut,
	 * and the figures go only when even short words wouldn't fit beside them.
	 * While live, the phase spinner's own spinner for what the model does now
	 * takes the bullet's place and the margin before it, and the word for it
	 * comes first.
	 */
	private draw(width: number, frame: number, theme: FoldTheme | undefined): string[] {
		const glyph = this.glyph(frame);
		const paint = paintWith(theme);
		const { live } = this.facts;
		const { open } = this.look;
		const indent = this.indent();
		// Measuring a colored line costs more than painting it, so one whose parts are known to fit is not cut.
		const placed = (line: string, fits = false) => ["", fits ? line : truncateToWidth(line, width, "")];
		if (thoughtOnly(this.facts)) {
			// Drawn as Tool Display draws a finished thinking block, so the two views agree.
			const label = paint(open ? "muted" : "dim", truncateToWidth(`${THOUGHT_GLYPH} ${foldPhrase(this.facts).said}`, Math.max(1, width - indent.length), "…"));
			let italic = label;
			try { italic = theme?.italic?.(label) ?? label; } catch { /* Plain is fine. */ }
			return placed(indent + italic);
		}
		if (open && this.look.slim) {
			const stats = foldStats(this.facts).join(" ");
			const corner = paint("borderMuted", RULE_TOP);
			const head = live
				? `${indent}${corner} ${paint("accent", `${glyph} ${nowWord(this.facts)?.trimEnd() ?? ""}`)}${stats ? ` ${paint("dim", stats)}` : ""}`
				: `${indent}${corner}${stats ? ` ${paint("dim", stats)}` : ""}`;
			return placed(head);
		}
		const stats = foldStats(this.facts).join(" ");
		const now = nowWord(this.facts);
		const wordsOf = live ? livePhrase : foldPhrase;
		const badge = !open ? imageBadge(this.facts.imageCount) : undefined;
		const { said } = wordsOf(this.facts);
		const tail = !stats ? "" : said || badge ? `, ${stats}` : stats;
		const lead = live ? "" : indent;
		// The glyph, a space, and a column to spare.
		const before = lead.length + visibleWidth(glyph) + 2;
		const room = width - before - visibleWidth(tail);
		const fits = room >= visibleWidth(now ?? "") + (said || !now ? MIN_WORDS : 0);
		const space = Math.max(1, fits ? room : width - before);
		// A live line rests on the settled gray and shimmers; an open one is brighter.
		const tone = open && !live ? "text" : "muted";
		const segments = (brief: boolean): Segment[] => {
			const phrase = wordsOf(this.facts, brief);
			return [
				...(now ? [{ key: "accent", text: now, lit: true }] : []),
				{ key: tone, text: phrase.said },
				...(phrase.failed ? [{ key: tone, text: ", " }, { key: "error", text: phrase.failed }] : []),
				...(badge ? [...(phrase.said ? [{ key: tone, text: " · " }] : []), { key: "accent", text: badge }] : []),
			];
		};
		const full = segments(false);
		const words = visibleWidth(full.map((segment) => segment.text).join("")) <= space ? full : segments(true);
		const shown = cut(words, space);
		this.wordColumns = visibleWidth(shown.map((segment) => segment.text).join(""));
		const left = (live && theme ? this.shimmer(shown, tone, frame, theme) : undefined) ?? shown.map((segment) => paint(segment.key, segment.text)).join("");
		return placed(`${lead}${paint(live ? "accent" : open ? "muted" : "dim", glyph)} ${left}${fits ? paint("dim", tail) : ""}`, fits && this.wordColumns <= space);
	}

	private shimmer(segments: readonly Segment[], tone: string, frame: number, theme: FoldTheme): string | undefined {
		if (this.host.reduced()) return undefined;
		try { return shimmerWords(segments, tone, frame * FRAME_MS, theme); } catch { return undefined; }
	}

	invalidate(): void {
		this.drawing = undefined;
	}

	/** A click on the summary line, not the blank line above it, opens or closes the group. */
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "click" || event.button !== "left" || event.y !== 1) return undefined;
		this.toggle();
		return { handled: true };
	}
}

/** The end of an open group's rule: `╰─ close`. */
class FoldEnd implements Component {
	private readonly row: FoldRow;

	constructor(row: FoldRow) {
		this.row = row;
	}

	render(width: number): string[] {
		return [this.row.endLine(width)];
	}

	invalidate(): void {}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "click" || event.button !== "left") return undefined;
		this.row.toggle();
		return { handled: true };
	}
}

/** A line of the rule that says why it holds nothing else. */
export class FoldNote implements Component {
	private readonly row: FoldRow;
	private readonly note: string;

	constructor(row: FoldRow, note: string) {
		this.row = row;
		this.note = note;
	}

	render(width: number): string[] {
		return [this.row.noteLine(width, this.note)];
	}

	invalidate(): void {}
}

/** The phase spinner's spinner for each, 3 cells wide (SPINNER_SLOT_WIDTH): its sonar for every wait before the first token. */
const SPINNERS: Readonly<Record<FoldPhase, GlyphAnimation>> = {
	wait: MODE_SPINNERS.first_token, think: MODE_SPINNERS.think, tool: MODE_SPINNERS.tool, run: MODE_SPINNERS.run, peer: MODE_SPINNERS.peer,
};
