/**
 * What a click on a tool row opens: the row's live band, where it ran, the
 * full command (or every step of a chain), then all of its output, over the
 * whole terminal (see sheet.ts). For a chain, a step is picked with a click,
 * its number, tab or the arrow keys, and the output narrows to it.
 *
 * The popup knows nothing about tools; a source supplies each part, read
 * again on every frame so a running call stays live.
 */
import { matchesKey, stripTerminalSequences, truncateToWidth } from "@earendil-works/pi-tui";
import { copyToClipboard } from "@earendil-works/pi-coding-agent";
import type { ShownOverlay } from "./modal.ts";
import { openSheet, type SheetCopy, type SheetHost, type SheetKey, type SheetSource, type SheetTheme } from "./sheet.ts";

export type PopupTheme = SheetTheme;

export interface PopupSource {
	/** The title bar's words, e.g. `bash · 3 commands`. */
	label(): string;
	band(theme: PopupTheme, width: number): string;
	/** One muted line: where it ran, the timeout, when it started. */
	details(): string;
	/** The command, or one line per step with `selected` highlighted. */
	head(theme: PopupTheme, width: number, selected: number): string[];
	/** Steps to choose between; 0 for a single call. */
	stepCount(): number;
	firstStep(): number;
	/** Stable identities for reorderable views. A removed selection returns to view zero. */
	stepKeys?(): readonly string[];
	outputLabel(selected: number): string;
	/** Every output line, styled and wrapped to `width`. */
	output(theme: PopupTheme, width: number, selected: number): string[];
	/** Whether the call is still running, so the popup keeps refreshing. */
	live(): boolean;
	/** What the title bar can copy; the default is the output of the selected step. */
	copies?(selected: number): readonly SheetCopy[];
}

/** Output is copied unwrapped; nothing a tool prints is this wide. */
export const UNWRAPPED = 1_000_000;

export const plainText = (lines: readonly string[]): string => lines.map((line) => stripTerminalSequences(line).trimEnd()).join("\n");

/** The popup's parts for the sheet: the source's, plus which step is selected. */
export class PopupView implements SheetSource {
	private selectedIndex: number;
	/** The first step a scrolled head draws; 0 when the head is not scrolled. */
	private headStart = 0;
	private selectedKey?: string;
	private readonly theme: PopupTheme;
	private readonly source: PopupSource;

	constructor(theme: PopupTheme, source: PopupSource) {
		this.theme = theme;
		this.source = source;
		this.selectedIndex = source.firstStep();
		this.selectedKey = source.stepKeys?.()[this.selectedIndex];
	}

	private selection(): { readonly index: number; readonly key?: string } {
		const keys = this.source.stepKeys?.();
		if (!keys) return { index: this.selectedIndex };
		const index = this.selectedKey === undefined ? this.selectedIndex : keys.indexOf(this.selectedKey);
		this.selectedIndex = index >= 0 && index < keys.length ? index : 0;
		this.selectedKey = keys[this.selectedIndex];
		return { index: this.selectedIndex, key: this.selectedKey };
	}

	private get selected(): number { return this.selection().index; }

	/** Exposed for tests. */
	get step(): number {
		return this.selected;
	}

	private fg(key: string, text: string): string {
		try { return this.theme.fg(key, text); } catch { return text; }
	}

	title(): string {
		return this.source.label();
	}

	band(width: number): string {
		return this.source.band(this.theme, width);
	}

	private details(): string[] {
		const details = this.source.details();
		return details ? [this.fg("muted", details)] : [];
	}

	head(width: number, rows: number): string[] {
		let head = this.source.head(this.theme, width, this.selected);
		// A single command the band already shows whole isn't repeated under it; the sheet
		// draws the band two columns wider than the head. Wrapping only adds whitespace.
		const squeeze = (text: string) => stripTerminalSequences(text).replace(/\s+/g, "");
		if (this.source.stepCount() === 0 && squeeze(this.band(width + 2)).includes(squeeze(head.join(" ")))) head = [];
		const details = this.details();
		const lines = [...details, ...head];
		this.headStart = 0;
		if (lines.length <= rows) return lines;
		const scrolled = this.scrolledHead(details, head, rows);
		if (scrolled) return scrolled;
		const kept = lines.slice(0, Math.max(0, rows - 1));
		return rows > 0 ? [...kept, this.fg("muted", `… ${lines.length - kept.length} more lines`)] : [];
	}

	/**
	 * A head of one line per step, too tall for its rows, with the selected
	 * step past them: an "earlier" line, then the steps up to the selected one
	 * and one after it where they fit. Undefined when no scroll is needed or
	 * the head's lines are not one per step.
	 */
	private scrolledHead(details: readonly string[], head: readonly string[], rows: number): string[] | undefined {
		const avail = rows - details.length - 1;
		if (head.length !== this.source.stepCount() || avail < 2 || details.length + this.selected < rows - 1) return undefined;
		// The selected step sits second to last of the steps shown, so the next one shows too; with room for one step, it is that step.
		const start = Math.max(1, Math.min(this.selected - Math.max(0, avail - 3), head.length - avail));
		const fits = head.length - start <= avail;
		const shown = head.slice(start, start + (fits ? avail : avail - 1));
		this.headStart = start;
		const after = head.length - start - shown.length;
		return [...details, this.fg("muted", `… ${start} earlier`), ...shown, ...(after > 0 ? [this.fg("muted", `… ${after} more`)] : [])];
	}

	pick(line: number): boolean {
		// A scrolled head draws an "earlier" line first, then steps from headStart.
		const drawn = line - this.details().length;
		if (drawn < 0 || (this.headStart > 0 && drawn === 0)) return false;
		const step = this.headStart > 0 ? drawn - 1 + this.headStart : drawn;
		if (step < 0 || step >= this.source.stepCount()) return false;
		this.select(step);
		return true;
	}

	bodyLabel(): string {
		return this.source.outputLabel(this.selected);
	}

	bodyKey(): number | string {
		const selected = this.selection();
		return selected.key ?? selected.index;
	}

	body(width: number): string[] {
		const lines = this.source.output(this.theme, width, this.selected);
		return lines.length > 0 ? lines : [this.fg("dim", truncateToWidth(this.source.live() ? "(no output yet)" : "(no output)", width))];
	}

	copies(): readonly SheetCopy[] {
		return this.source.copies?.(this.selected)
			?? [{ label: "copy output", key: "o", text: () => plainText(this.source.output(this.theme, UNWRAPPED, this.selected)) || undefined }];
	}

	keys(): readonly SheetKey[] {
		const steps = this.source.stepCount();
		const copy = this.copies().filter((item) => item.key).map((item) => ({ key: item.key!, label: item.label }));
		const pick = steps > 0 ? [{ key: `1–${Math.min(9, steps)}`, label: "step" }] : [];
		return [{ key: "esc", label: "close" }, ...pick, { key: "↑↓", label: "scroll" }, ...copy, { key: "g/G", label: "top/end" }];
	}

	live(): boolean {
		return this.source.live();
	}

	key(data: string): boolean {
		const steps = this.source.stepCount();
		if (steps === 0) return false;
		const digit = Number(data);
		if (/^[1-9]$/.test(data) && digit <= steps) this.select(digit - 1);
		else if (matchesKey(data, "tab") || matchesKey(data, "right")) this.select((this.selected + 1) % steps);
		else if (matchesKey(data, "shift+tab") || matchesKey(data, "left")) this.select((this.selected - 1 + steps) % steps);
		else return false;
		return true;
	}

	private select(step: number): void {
		this.selectedIndex = step;
		this.selectedKey = this.source.stepKeys?.()[step];
	}
}

export type PopupHost = SheetHost;

/** Shows the popup over the whole terminal. */
export function openPopup(ui: PopupHost, source: PopupSource): ShownOverlay {
	return openSheet(ui, (theme) => new PopupView(theme, source), { copy: copyToClipboard });
}
