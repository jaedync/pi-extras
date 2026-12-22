/**
 * The one line of live thinking under a closed fold group, as it streams:
 * the thought's words (thought-words.ts) written over the ones before them
 * (band/overwrite.ts). A line of words that is all there stays a moment, and
 * then the next goes over it: the words that follow, or the newest sentence
 * when the model is far ahead. So a slow model's words show as they come, and
 * a fast one's at a speed that can be read.
 */
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { advance, begin, isWritten, lastWritten, paintOverwrite, settled, type Line, type Overwrite, type OverwriteColors } from "../band/overwrite.ts";
import { fitted } from "./live-lines.ts";
import { nextFrom, stretchAt, wordsOf, LAG_CHARS, type Block, type ThoughtWords } from "./thought-words.ts";

/** A written line stays this long after its last word, and this long in all. */
const REST_MS = 500;
const STAY_MS = 1_000;
/** Columns a heading must leave to its sentences to stay in front of them. */
const WORDS_MIN = 24;
const MARK = " · ";
const EMPTY: Line = { text: "", strong: 0 };

/** What is written now, or was written last. */
interface Pass {
	/** Which thought and which block of it. */
	readonly thought: number;
	readonly block: number;
	readonly from: number;
	/** The heading goes by alone: the line has no room for words behind it. */
	readonly alone: boolean;
	readonly to: number;
	readonly line: Line;
	readonly whole: boolean;
}

const lengthOf = (text: string): number => [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)].length;
const leaves = (heading: string, room: number): number => room - visibleWidth(heading) - MARK.length;

export class ThoughtLine {
	private raw = "";
	private ended = false;
	private words: ThoughtWords | undefined;
	/** Counts the thoughts, so a place in one is never read in another. */
	private thought = 0;
	private pass: Pass | undefined;
	private ink: Overwrite | undefined;
	private room = 0;
	/** What the open line was read from. */
	private readFrom: { readonly words: ThoughtWords | undefined; readonly room: number } | undefined;
	private kept: { readonly ink: Overwrite; readonly colors: OverwriteColors; readonly painted: string } | undefined;

	/** `text` is all of the thought that may show; `ended`: nothing more comes. */
	note(text: string, ended: boolean): void {
		if (text === this.raw && ended === this.ended) return;
		if (this.ended || !text.startsWith(this.raw)) {
			// Less of the same thought: what shows stands.
			if (!this.ended && this.raw.startsWith(text)) return;
			// Read once more, so a line that was still written ends where its sentence does.
			if (this.pass) this.pass = { ...this.read(this.pass, true), whole: true };
			this.thought++;
			this.words = undefined;
		}
		this.raw = text;
		this.ended = ended;
		this.words = wordsOf(this.words, text, ended);
	}

	/** A thought that ended goes on: the next text has all of it. */
	goOn(): void {
		this.ended = false;
	}

	clear(): void {
		this.raw = "";
		this.ended = false;
		this.words = undefined;
		this.thought++;
		this.pass = undefined;
		this.ink = undefined;
		this.kept = undefined;
	}

	/** The next frame differs from the last. */
	moving(now: number): boolean {
		return this.ink !== undefined && !settled(this.ink, now);
	}

	/** The line at `now`, in at most `room` columns. */
	draw(room: number, now: number, colors: OverwriteColors): string {
		this.room = room;
		this.step(now);
		const { ink, kept } = this;
		if (!ink) return "";
		if (!settled(ink, now)) {
			this.kept = undefined;
			return fitted(paintOverwrite(ink, now, colors), room);
		}
		if (kept?.ink.line.text === ink.line.text && kept.colors === colors) return kept.painted;
		const painted = fitted(paintOverwrite(ink, now, colors), room);
		this.kept = { ink, colors, painted };
		return painted;
	}

	private step(now: number): void {
		if (this.pass && (this.readFrom?.words !== this.words || this.readFrom?.room !== this.room)) this.pass = this.read(this.pass, false);
		this.readFrom = { words: this.words, room: this.room };
		if (this.pass && this.ink) this.ink = advance(this.ink, this.pass.line, this.pass.whole, now);
		if (!this.rested(now)) return;
		const next = this.next();
		if (!next) return;
		const { pass } = this;
		const heading = next.line.text.slice(0, next.line.strong);
		const stays = heading !== "" && !next.alone && pass?.thought === next.thought && pass.block === next.block && !pass.alone;
		this.pass = next;
		this.ink = advance(begin(this.ink?.line ?? EMPTY, stays ? lengthOf(heading + MARK) : 0, now), next.line, next.whole, now);
	}

	private rested(now: number): boolean {
		const { pass, ink } = this;
		if (!pass || !ink) return true;
		return pass.whole && isWritten(ink, pass.line) && now - lastWritten(ink) >= REST_MS && now - ink.startedAt >= STAY_MS;
	}

	/** The pass with the words that have come since; one of an earlier thought is as it was. */
	private read(pass: Pass, over: boolean): Pass {
		const blocks = pass.thought === this.thought ? this.words?.blocks : undefined;
		const block = blocks?.[pass.block];
		if (!blocks || !block) return pass;
		const ended = over || this.ended || pass.block < blocks.length - 1;
		const read = this.passAt(block, pass.block, pass.from, pass.alone, ended);
		// Words that turned out to be none leave the line as it was, and free for the next.
		return read.line.text ? read : { ...pass, whole: pass.whole || ended };
	}

	private passAt(block: Block, at: number, from: number, alone: boolean, ended: boolean): Pass {
		const base = { thought: this.thought, block: at, from, alone };
		const { heading } = block;
		if (heading !== undefined && alone) {
			const text = visibleWidth(heading) <= this.room ? heading : `${stripTerminalSequences(truncateToWidth(heading, this.room - 1, "")).trimEnd()}…`;
			return { ...base, to: from, line: { text, strong: text.length }, whole: true };
		}
		const leads = heading !== undefined && leaves(heading, this.room) >= WORDS_MIN;
		const { said, to, whole } = stretchAt(block.text, from, leads ? leaves(heading, this.room) : this.room, ended);
		if (!leads) return { ...base, to, line: { text: said, strong: 0 }, whole };
		return { ...base, to, line: { text: said ? `${heading}${MARK}${said}` : heading, strong: heading.length }, whole: said ? whole : ended };
	}

	/** What goes on the line after this pass, if there is anything yet. */
	private next(): Pass | undefined {
		const blocks = this.words?.blocks ?? [];
		const block = blocks.at(-1);
		if (!block) return undefined;
		const { pass, ended } = this;
		const at = blocks.length - 1;
		const again = pass?.thought === this.thought && pass.block === at;
		if (!again && block.heading !== undefined && leaves(block.heading, this.room) < WORDS_MIN) return this.passAt(block, at, 0, true, ended);
		// The start of a block shows from its first word on.
		const first = !again || pass.alone;
		const from = first && block.text.length <= LAG_CHARS ? 0 : nextFrom(block.text, first ? 0 : pass.to, ended) ?? (first ? 0 : undefined);
		if (from === undefined) return undefined;
		const next = this.passAt(block, at, from, false, ended);
		return next.line.text ? next : undefined;
	}
}
