/**
 * The thinking a reply streams now, for the phase spinner: what arrived, how
 * much of it shows (reveal.ts), and its lines under the transcript; and in
 * the one line of a closed fold group what a call after it does. The
 * caller's frame timer moves it, so nothing here runs while the agent rests.
 */
import { glowing, noteText, type GlowTheme, type Trail } from "../band/glow.ts";
import { overwriteColors, type OverwriteColors } from "../band/overwrite.ts";
import { noteThought, type Thought } from "./live-lines.ts";
import { noteArrival, publishShown, revealed, type Reveal } from "./reveal.ts";
import { LIVE_PAD, railed, renderThinkingTail, renderThought, type ThinkingTheme } from "./thinking.ts";
import { ThoughtLine } from "./thought-line.ts";

type LiveTheme = ThinkingTheme & Partial<GlowTheme> & { getBgAnsi?(key: string): string };

interface Drawn { readonly of: unknown; readonly width: number; readonly theme: LiveTheme; readonly lines: string[] }

/** `ctx.ui.theme` is one object for every theme; this is the theme behind it. */
const PI_THEME = Symbol.for("@earendil-works/pi-coding-agent:theme");
const themeBehind = (theme: LiveTheme): LiveTheme => (globalThis as { [PI_THEME]?: LiveTheme })[PI_THEME] ?? theme;

/** A line that was not drawn for this long is gone from the screen. */
const HIDDEN_MS = 2_000;

/** A narrower line has no room for words to pass over each other. */
const STREAM_MIN = 16;

export class LiveThought {
	private reveal: Reveal | undefined;
	/** When what shows grew, so its new characters show brighter for a moment. */
	private trail: Trail | undefined;
	/** The line as a whole sentence at a time, where nothing may move. */
	private thought: Thought | undefined;
	/** What the call after it does, in the place of `thought`. */
	private called: string | undefined;
	/** The line as it streams. */
	private readonly stream = new ThoughtLine();
	private colors: { readonly theme: LiveTheme; readonly of: OverwriteColors | undefined } | undefined;
	private drawn: Drawn | undefined;
	/** The thought before, when nothing came between: a reply's next block has it at its start. */
	private said = "";
	private streamedAt = Number.NEGATIVE_INFINITY;

	/** All the thinking that arrived. */
	get text(): string {
		return this.reveal?.text ?? "";
	}

	arrive(text: string, now: number, still: boolean): void {
		if (!text) return;
		if (!this.reveal && this.said && text.startsWith(this.said)) {
			this.reveal = { text: this.said, shown: this.said.length, rate: 0, at: now };
			this.stream.goOn();
		}
		this.said = "";
		this.reveal = noteArrival(this.reveal, text, now, still);
		this.show(now);
	}

	/** The thinking is over: the line says its last sentence, and nothing more of it shows. */
	end(now: number): void {
		if (this.reveal) {
			this.think(noteThought(this.thought, this.reveal.text, now, true));
			this.stream.note(this.reveal.text, true);
			this.said = this.reveal.text;
		}
		this.stop();
	}

	/**
	 * What the newest call does, a phrase for each step, for the one line;
	 * `whole`: all of it is there. A call that says nothing leaves a thought
	 * where it is, and shows its `names` in place of an earlier call's words.
	 * Says whether the line is about the call now.
	 */
	call(said: readonly string[], whole: boolean, names: readonly string[] = []): boolean {
		const parts = said.length > 0 || this.called === undefined ? said : names;
		if (parts.length === 0) return false;
		this.stream.call(parts, whole);
		const line = parts.join(", ");
		this.called = line.charAt(0).toUpperCase() + line.slice(1);
		return true;
	}

	/** The line has a call's words, this one's or the one before it. */
	get saysCall(): boolean {
		return this.called !== undefined;
	}

	/** Nothing is left to show: the reply speaks, or the run ended. */
	clear(): void {
		this.stop();
		this.thought = undefined;
		this.called = undefined;
		this.said = "";
		this.stream.clear();
		this.drawn = undefined;
	}

	/** Characters that show now; it changes when a frame would. */
	shownLength(now: number): number {
		return this.show(now).length;
	}

	/** The newest lines of the thinking. */
	tail(width: number, theme: LiveTheme, now: number, still: boolean): string[] {
		const text = this.show(now);
		this.trail = noteText(this.trail, "thinking", text.length, now);
		const { trail } = this;
		if (!still && theme.getFgAnsi && glowing(trail, now)) return renderThinkingTail(text, width, theme, { trail, now });
		return this.keep(text, width, theme, () => renderThinkingTail(text, width, theme));
	}

	/**
	 * One line of the thinking: its words written over the ones before them,
	 * after its block's heading. With reduced motion, or a theme whose colors
	 * can't be read, one whole sentence takes the place of another.
	 */
	line(width: number, theme: LiveTheme, now: number, still: boolean): string[] {
		const colors = still || width - LIVE_PAD < STREAM_MIN ? undefined : this.colorsOf(theme);
		if (colors) {
			this.streamedAt = now;
			if (this.reveal) this.stream.note(this.show(now), false);
			const line = this.stream.draw(width - LIVE_PAD, now, colors);
			return line ? [railed(line, width, theme)] : [];
		}
		if (this.reveal) this.think(noteThought(this.thought, this.show(now), now));
		const { thought, called } = this;
		if (called) return this.keep(called, width, theme, () => renderThought({ heading: undefined, said: called, growing: false, at: now }, width, theme));
		return thought ? this.keep(thought, width, theme, () => renderThought(thought, width, theme)) : [];
	}

	/** New words of the thought take the line back from a call. */
	private think(next: Thought | undefined): void {
		if (next !== this.thought) this.called = undefined;
		this.thought = next;
	}

	/** The line still moves, so it needs every frame. */
	moving(now: number): boolean {
		return now - this.streamedAt < HIDDEN_MS && this.stream.moving(now);
	}

	private colorsOf(given: LiveTheme): OverwriteColors | undefined {
		const theme = themeBehind(given);
		if (this.colors?.theme !== theme) this.colors = { theme, of: overwriteColors(theme) };
		return this.colors.of;
	}

	private show(now: number): string {
		if (!this.reveal) return "";
		const shown = revealed(this.reveal, now);
		publishShown({ text: this.reveal.text, shown });
		return shown;
	}

	private stop(): void {
		this.reveal = undefined;
		this.trail = undefined;
		publishShown(undefined);
	}

	/** A drawing is kept until what it shows, the width or the theme changes: most frames only move the clock. */
	private keep(of: unknown, width: number, theme: LiveTheme, draw: () => string[]): string[] {
		const kept = this.drawn;
		if (kept && kept.of === of && kept.width === width && kept.theme === theme) return kept.lines;
		const lines = draw();
		this.drawn = { of, width, theme, lines };
		return lines;
	}
}
