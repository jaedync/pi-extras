/**
 * The one line of live thinking under a closed fold group, as it streams:
 * the thought's words (thought-words.ts) written over the ones before them
 * (band/overwrite.ts). Each line is the start of a sentence: a longer one
 * fills the line and stays until the next begins. A line that is all there
 * stays a moment, and then the next sentence goes over it. The further the
 * model is ahead, the longer the line stays, up to the time it takes to read;
 * then the sentence that says most of those since takes its place. That one was
 * all there before its turn came, so the line turns over whole. So a slow
 * model's words are written as they come, and of a fast one's some show that can
 * be read. What a tool call does (call-words.ts) is written over the thought
 * before it, and stays until the next thought has words.
 */
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { advance, begin, isWritten, lastWritten, paintOverwrite, settled, turnOver, type Line, type Overwrite, type OverwriteColors } from "../band/overwrite.ts";
import { goesOn, pageAfter, pageAt, type CallWords } from "./call-words.ts";
import { fitted } from "./live-lines.ts";
import { nextFrom, stretchAt, wordsOf, LAG_CHARS, type Block, type ThoughtWords } from "./thought-words.ts";

/** A written line stays this long after its last word, and this long in all. */
const REST_MS = 500;
const STAY_MS = 1_000;
/** Far behind, sentences are left out anyway, so a line stays until it could be read: so long a column, and this long at most. */
const READ_MS_PER_COLUMN = 30;
const READ_MAX_MS = 3_000;
/** A sentence that was all there for so long before its turn is not written any more. */
const WAITED_MS = 1_000;
/** Characters behind at which a line stays for all of that. */
const FAR_CHARS = 4 * LAG_CHARS;
/** Columns a heading must leave to its sentences to stay in front of them. */
const WORDS_MIN = 24;
const MARK = " · ";
const EMPTY: Line = { text: "", strong: 0 };

interface Written {
	/** Where in the words it starts, and where the next one does: characters of a block, or steps of a call. */
	readonly from: number;
	readonly to: number;
	readonly line: Line;
	readonly whole: boolean;
}
interface ThoughtPass extends Written {
	/** Which thought and which block of it. */
	readonly thought: number;
	readonly block: number;
	/** The heading goes by alone: the line has no room for words behind it. */
	readonly alone: boolean;
}
interface CallPass extends Written {
	readonly call: number;
	/** The call's words changed under it, so it is written once more. */
	readonly stale: boolean;
}
/** What is written now, or was written last. */
type Pass = ThoughtPass | CallPass;

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const lengthOf = (text: string): number => [...graphemes.segment(text)].length;
/** Characters at the start that are the same in both. */
function shared(a: string, b: string): number {
	const others = [...graphemes.segment(b)];
	const at = [...graphemes.segment(a)].findIndex(({ segment }, index) => segment !== others[index]?.segment);
	return at < 0 ? lengthOf(a) : at;
}
const leaves = (heading: string, room: number): number => room - visibleWidth(heading) - MARK.length;

export class ThoughtLine {
	private raw = "";
	private ended = false;
	private words: ThoughtWords | undefined;
	/** Counts the thoughts, so a place in one is never read in another. */
	private thought = 0;
	/** The newest call, and what counts the calls. */
	private called: CallWords | undefined;
	private callNumber = 0;
	/** The call is newer than the thought, so its words go on the line. */
	private calls = false;
	private pass: Pass | undefined;
	private ink: Overwrite | undefined;
	private room = 0;
	/** What the open line was read from. */
	private readFrom: { readonly words: ThoughtWords | undefined; readonly called: CallWords | undefined; readonly room: number } | undefined;
	/** How far the newest block was, at each step of the last moments and at one before them. */
	private grown: ReadonlyArray<{ readonly thought: number; readonly block: number; readonly length: number; readonly at: number }> = [];
	private kept: { readonly room: number; readonly ink: Overwrite; readonly colors: OverwriteColors; readonly painted: string } | undefined;

	/** `text` is all of the thought that may show; `ended`: nothing more comes. */
	note(text: string, ended: boolean): void {
		if (text === this.raw && ended === this.ended) return;
		if (this.ended || !text.startsWith(this.raw)) {
			// Less of the same thought: what shows stands.
			if (!this.ended && this.raw.startsWith(text)) return;
			// Read once more, so a line that was still written ends where its sentence does.
			this.closePass();
			this.thought++;
			this.words = undefined;
		}
		if (text !== this.raw) this.calls = false;
		this.raw = text;
		this.ended = ended;
		this.words = wordsOf(this.words, text, ended);
	}

	/**
	 * What the newest call does, a phrase for each step; `whole`: all of it is
	 * there. A call that says nothing leaves the line as it is.
	 */
	call(parts: readonly string[], whole: boolean): void {
		if (parts.length === 0) return;
		const { called, pass } = this;
		const shown = pass && "call" in pass && pass.call === this.callNumber ? pass.from : 0;
		const grows = this.calls && called !== undefined && parts.slice(0, shown).join() === called.parts.slice(0, shown).join() && goesOn(called.parts.slice(shown).join(), parts.slice(shown).join());
		if (grows && whole === called.whole && parts.join() === called.parts.join()) return;
		if (!grows) {
			this.closePass();
			this.callNumber++;
		}
		this.called = { parts, whole };
		this.calls = true;
	}

	/** What shows is all of it: the next words may take its place. */
	private closePass(): void {
		if (this.pass) this.pass = { ...this.read(this.pass, true), whole: true };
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
		this.called = undefined;
		this.calls = false;
		this.pass = undefined;
		this.ink = undefined;
		this.kept = undefined;
		this.grown = [];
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
		if (kept?.ink.line.text === ink.line.text && kept.colors === colors && kept.room === room) return kept.painted;
		const painted = fitted(paintOverwrite(ink, now, colors), room);
		this.kept = { room, ink, colors, painted };
		return painted;
	}

	private step(now: number): void {
		const { words, called, room, readFrom } = this;
		if (words && readFrom?.words !== words) this.noteGrowth(words, now);
		if (this.pass && (!readFrom || readFrom.words !== words || readFrom.called !== called || readFrom.room !== room)) this.pass = this.read(this.pass, false);
		this.readFrom = { words, called, room };
		if (this.pass && this.ink) {
			const { ink, pass } = this;
			const past = ink.turnsFrom === undefined && ink.doneAt === undefined && this.after(pass) > LAG_CHARS;
			this.ink = advance(past ? turnOver(ink, now) : ink, pass.line, pass.whole, now);
		}
		if (!this.rested(now)) return;
		const next = this.calls ? this.nextOfCall() : this.nextOfThought();
		if (!next) return;
		const kept = this.keeps(next);
		const turns = this.waited(next, now);
		this.pass = next;
		this.ink = advance(begin(this.ink?.line ?? EMPTY, kept, now, turns), next.line, next.whole, now);
	}

	private noteGrowth({ blocks }: ThoughtWords, now: number): void {
		const recent = this.grown.findLastIndex(({ at }) => at <= now - WAITED_MS);
		this.grown = [...this.grown.slice(Math.max(0, recent)), { thought: this.thought, block: blocks.length - 1, length: blocks.at(-1)?.text.length ?? 0, at: now }];
	}

	/**
	 * This sentence was all there before its turn came: for a while, or the model
	 * is far ahead by now. A call's words never count as that.
	 */
	private waited(next: Pass, now: number): boolean {
		if ("call" in next || !next.whole) return false;
		const { pass } = this;
		const from = pass && !("call" in pass) && pass.thought === next.thought && pass.block === next.block ? pass.to : 0;
		if ((this.words?.blocks[next.block]?.text.length ?? 0) - from > LAG_CHARS) return true;
		const then = this.grown.findLast(({ at }) => at <= now - WAITED_MS);
		return then?.thought === next.thought && then.block === next.block && then.length >= next.to;
	}

	/** So many characters stay where they are: a block's heading, or what two calls both begin with. */
	private keeps(next: Pass): number {
		const { pass } = this;
		if (!pass) return 0;
		if ("call" in next) return "call" in pass ? shared(pass.line.text, next.line.text) : 0;
		const heading = next.line.text.slice(0, next.line.strong);
		return heading !== "" && !next.alone && !("call" in pass) && pass.thought === next.thought && pass.block === next.block && !pass.alone ? lengthOf(heading + MARK) : 0;
	}

	private rested(now: number): boolean {
		const { pass, ink } = this;
		if (!pass || !ink) return true;
		return pass.whole && isWritten(ink, pass.line) && now - lastWritten(ink) >= REST_MS && now - ink.startedAt >= this.stay(pass);
	}

	/** How long the line stays in all. */
	private stay(pass: Pass): number {
		const far = Math.min(1, Math.max(0, (this.behind(pass) - LAG_CHARS) / (FAR_CHARS - LAG_CHARS)));
		const read = Math.min(READ_MAX_MS, Math.max(STAY_MS, visibleWidth(pass.line.text) * READ_MS_PER_COLUMN));
		return STAY_MS + far * (read - STAY_MS);
	}

	/** Characters that wait while the thought goes on; none when it is over or something else is next. */
	private behind(pass: Pass): number {
		return this.calls || this.ended ? 0 : this.after(pass);
	}

	/** Characters of the thought that came after the line's. */
	private after(pass: Pass): number {
		if ("call" in pass || pass.thought !== this.thought) return 0;
		return (this.words?.blocks ?? []).slice(pass.block).reduce((sum, block) => sum + block.text.length, -pass.to);
	}

	/** The pass with the words that have come since; one of an earlier thought or call is as it was. */
	private read(pass: Pass, over: boolean): Pass {
		if ("call" in pass) return this.readCall(pass);
		const blocks = pass.thought === this.thought ? this.words?.blocks : undefined;
		const block = blocks?.[pass.block];
		if (!blocks || !block) return pass;
		const ended = over || this.ended || this.calls || pass.block < blocks.length - 1;
		const read = this.passAt(block, pass.block, pass.from, pass.alone, ended);
		// Words that turned out to be none leave the line as it was, and free for the next.
		return read.line.text ? read : { ...pass, whole: pass.whole || ended };
	}

	private readCall(pass: CallPass): CallPass {
		// The next words are a newer call's, or a thought's: these are all there.
		if (!this.called || !this.calls || pass.call !== this.callNumber) return pass.whole ? pass : { ...pass, whole: true };
		const read = this.callPass(this.called, pass.from);
		return goesOn(pass.line.text, read.line.text) ? read : { ...pass, whole: true, stale: true };
	}

	private callPass(called: CallWords, from: number): CallPass {
		const { said, to, whole } = pageAt(called, from, this.room);
		return { call: this.callNumber, stale: false, from, to, line: { text: said, strong: 0 }, whole };
	}

	/** The columns that words get beside a heading; undefined when it leaves too few, or there is none. */
	private beside(heading: string | undefined): number | undefined {
		const left = heading === undefined ? 0 : leaves(heading, this.room);
		return left >= WORDS_MIN ? left : undefined;
	}

	private passAt(block: Block, at: number, from: number, alone: boolean, ended: boolean): ThoughtPass {
		const base = { thought: this.thought, block: at, from, alone };
		const { heading } = block;
		if (heading !== undefined && alone) {
			const text = visibleWidth(heading) <= this.room ? heading : `${stripTerminalSequences(truncateToWidth(heading, this.room - 1, "")).trimEnd()}…`;
			return { ...base, to: from, line: { text, strong: text.length }, whole: true };
		}
		const beside = this.beside(heading);
		const { said, to, whole } = stretchAt(block.text, from, beside ?? this.room, ended);
		if (heading === undefined || beside === undefined) return { ...base, to, line: { text: said, strong: 0 }, whole };
		return { ...base, to, line: { text: said ? `${heading}${MARK}${said}` : heading, strong: heading.length }, whole: said ? whole : ended };
	}

	/** The steps of the call that go on the line after this pass, if there are more. */
	private nextOfCall(): Pass | undefined {
		const { called, pass } = this;
		if (!called) return undefined;
		const from = !pass || !("call" in pass) || pass.call !== this.callNumber ? 0 : pass.stale ? pass.from : pageAfter(called, pass.to, this.room);
		return from === undefined ? undefined : this.callPass(called, from);
	}

	/** The words of the thought that go on the line after this pass, if there are any yet. */
	private nextOfThought(): Pass | undefined {
		const blocks = this.words?.blocks ?? [];
		const block = blocks.at(-1);
		if (!block) return undefined;
		const { ended } = this;
		const at = blocks.length - 1;
		const pass = this.pass && !("call" in this.pass) && this.pass.thought === this.thought && this.pass.block === at ? this.pass : undefined;
		if (!pass && block.heading !== undefined && leaves(block.heading, this.room) < WORDS_MIN) return this.passAt(block, at, 0, true, ended);
		// The start of a block shows from its first word on.
		const first = !pass || pass.alone;
		const from = first && block.text.length <= LAG_CHARS ? 0 : nextFrom(block.text, first ? 0 : pass.to, ended, this.beside(block.heading) ?? this.room) ?? (first ? 0 : undefined);
		if (from === undefined) return undefined;
		const next = this.passAt(block, at, from, false, ended);
		return next.line.text ? next : undefined;
	}
}
