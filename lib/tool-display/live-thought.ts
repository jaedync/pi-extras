/**
 * The thinking a reply streams now, for the phase spinner: what arrived, how
 * much of it shows (reveal.ts), and its lines under the transcript. The
 * caller's frame timer moves it, so nothing here runs while the agent rests.
 */
import { glowing, noteText, type GlowTheme, type Trail } from "../band/glow.ts";
import { noteThought, type Thought } from "./live-lines.ts";
import { noteArrival, publishShown, revealed, type Reveal } from "./reveal.ts";
import { renderThinkingTail, renderThought, type ThinkingTheme } from "./thinking.ts";

type LiveTheme = ThinkingTheme & Partial<GlowTheme>;

interface Drawn { readonly of: unknown; readonly width: number; readonly theme: LiveTheme; readonly lines: string[] }

/** Sentences that begin alike are one that grew. */
const SAME_START = 12;

export class LiveThought {
	private reveal: Reveal | undefined;
	/** When what shows grew, so its new characters show brighter for a moment. */
	private trail: Trail | undefined;
	private thought: Thought | undefined;
	private thoughtTrail: Trail | undefined;
	private replaced = false;
	private drawn: Drawn | undefined;

	/** All the thinking that arrived. */
	get text(): string {
		return this.reveal?.text ?? "";
	}

	arrive(text: string, now: number, still: boolean): void {
		if (!text) return;
		this.reveal = noteArrival(this.reveal, text, now, still);
		this.show(now);
	}

	/** The thinking is over: the line says its last sentence, and nothing more of it shows. */
	end(now: number): void {
		if (this.reveal) this.say(noteThought(this.thought, this.reveal.text, now, true));
		this.stop();
	}

	/** Nothing is left to show: the reply speaks, or the run ended. */
	clear(): void {
		this.stop();
		this.thought = undefined;
		this.thoughtTrail = undefined;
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

	/** One sentence of the thinking, and its block's heading. */
	line(width: number, theme: LiveTheme, now: number, still: boolean): string[] {
		if (this.reveal) this.say(noteThought(this.thought, this.show(now), now));
		const { thought } = this;
		if (!thought) return [];
		const key = `${thought.heading ?? ""}\n${thought.said.slice(0, SAME_START)}`;
		if (this.thoughtTrail?.key !== key) this.replaced = !thought.growing;
		this.thoughtTrail = noteText(this.thoughtTrail, key, thought.said.length, now);
		const { thoughtTrail: trail, replaced } = this;
		if (!still && theme.getFgAnsi && glowing(trail, now)) return renderThought(thought, width, theme, { trail, now, replaced });
		return this.keep(thought, width, theme, () => renderThought(thought, width, theme));
	}

	private show(now: number): string {
		if (!this.reveal) return "";
		const shown = revealed(this.reveal, now);
		publishShown({ text: this.reveal.text, shown });
		return shown;
	}

	private say(thought: Thought | undefined): void {
		this.thought = thought;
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
