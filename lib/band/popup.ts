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
import { openSheet, type SheetCopy, type SheetHost, type SheetImage, type SheetKey, type SheetSource, type SheetTab, type SheetTheme } from "./sheet.ts";

export type { SheetImage, SheetTab };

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
	/** Optional 1-line horizontal tabs; when non-empty, replaces the vertical step list in head. */
	tabs?(selected: number): readonly SheetTab[] | undefined;
	/** Optional inline images anchored at body line indices. */
	images?(theme: PopupTheme, width: number, viewportRows: number, selected: number): readonly SheetImage[] | undefined;
	/** Custom body key handler; offered before tab/step/scroll keys. */
	key?(data: string, selected: number): boolean;
	/** Extra or overridden footer key hints for the current view. */
	keys?(selected: number): readonly SheetKey[];
	/** Custom click handler for body lines. */
	pickBody?(line: number, selected: number): boolean;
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

const squeeze = (text: string): string => stripTerminalSequences(text).replace(/\s+/g, "");
const stripUrlScheme = (url: string): string => url.replace(/^https?:\/\/(?:www\.)?/i, "").replace(/\/$/, "");
const normalizeIdent = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, "");

/** Whether `needle` appears as a whole token inside `haystack` (not as a partial path/word prefix). */
function containsToken(haystack: string, needle: string): boolean {
	const target = needle.trim();
	if (!target) return false;
	let from = 0;
	while (from <= haystack.length - target.length) {
		const pos = haystack.indexOf(target, from);
		if (pos === -1) return false;
		const before = pos === 0 ? "" : (haystack[pos - 1] ?? "");
		const after = pos + target.length >= haystack.length ? "" : (haystack[pos + target.length] ?? "");
		const beforeOk = before === "" || /[\s,·(:]/.test(before);
		const afterOk = after === "" || /[\s,·):]/.test(after);
		if (beforeOk && afterOk) return true;
		from = pos + 1;
	}
	return false;
}

/** Drops detail segments already shown untruncated in the band. */
function dedupDetails(raw: string, bandPlain: string, label: string): string {
	const trimmed = raw.trim();
	if (!trimmed) return "";
	const sep = trimmed.includes(" · ") ? " · " : ", ";
	const labelNorm = normalizeIdent(label);
	const labelInBand = labelNorm !== "" && containsToken(bandPlain, label);
	const kept = trimmed.split(sep).map((part) => part.trim()).filter((part) => {
		if (!part) return false;
		if (containsToken(bandPlain, part)) return false;
		if (part.startsWith("in ") && label && containsToken(bandPlain, `${label} ${part.slice(3).trim()}`)) return false;
		if (labelInBand && normalizeIdent(part) === labelNorm) return false;
		return true;
	});
	return kept.join(sep);
}

/** Drops head lines already shown untruncated in the band (or kept details). */
function dedupHead(head: readonly string[], bandPlain: string, keptDetails: string, label: string): string[] {
	if (head.length === 0) return [];
	const plainLines = head.map((line) => stripTerminalSequences(line));
	const joined = plainLines.join(" ").trim();
	const joinedSqueezed = squeeze(joined);
	if (joinedSqueezed !== "" && squeeze(bandPlain).includes(joinedSqueezed)) return [];
	if (head.length === 1 && /^https?:\/\//i.test(joined) && containsToken(bandPlain, stripUrlScheme(joined))) return [];

	// Check if head is formatted as `key  value` argument rows (e.g. foreign tools like fetch_content).
	const entries: Array<{ readonly value: string; readonly lines: string[] }> = [];
	let allKeyValue = true;
	for (let i = 0; i < head.length; i++) {
		const rawLine = head[i] ?? "";
		const plain = plainLines[i] ?? "";
		if (/^\s/.test(plain)) {
			const prev = entries.at(-1);
			if (!prev) { allKeyValue = false; break; }
			prev.lines.push(rawLine);
			continue;
		}
		const match = /^\S+\s{2,}(.+)$/.exec(plain);
		if (!match || !match[1]) { allKeyValue = false; break; }
		entries.push({ value: match[1].trim(), lines: [rawLine] });
	}
	const labelIdx = label ? bandPlain.indexOf(label) : -1;
	const bandTarget = labelIdx >= 0 ? bandPlain.slice(labelIdx + label.length) : bandPlain;
	const filtered = allKeyValue && entries.length > 0
		? entries
			.filter((entry) => {
				if (entry.lines.length > 1) return true;
				if (containsToken(bandTarget, entry.value)) return false;
				if (/^https?:\/\//i.test(entry.value) && containsToken(bandTarget, stripUrlScheme(entry.value))) return false;
				return true;
			})
			.flatMap((entry) => entry.lines)
		: [...head];

	if (!keptDetails) return filtered;
	return filtered.filter((line) => !containsToken(keptDetails, stripTerminalSequences(line).trim()));
}

/** The popup's parts for the sheet: the source's, plus which step is selected. */
export class PopupView implements SheetSource {
	private selectedIndex: number;
	/** The first step a scrolled head draws; 0 when the head is not scrolled. */
	private headStart = 0;
	/** Number of details lines rendered in the last head() call, for pick() hit testing. */
	private renderedDetailsRows: number | undefined = undefined;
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

	private rawTabs(): readonly SheetTab[] {
		return this.source.tabs?.(this.selected) ?? [];
	}

	tabs(): readonly SheetTab[] {
		const list = this.rawTabs();
		if (list.length === 0) return [];
		if (list.some((tab) => tab.active !== undefined)) return list;
		const selected = this.selected;
		return list.map((tab, index) => (index === selected ? { ...tab, active: true } : tab));
	}

	pickTab(index: number): boolean {
		const list = this.rawTabs();
		if (index < 0 || index >= list.length) return false;
		this.select(index);
		return true;
	}

	images(innerWidth: number, viewportRows: number): readonly SheetImage[] | undefined {
		return this.source.images?.(this.theme, innerWidth, viewportRows, this.selected);
	}

	pickBody(line: number): boolean {
		return this.source.pickBody?.(line, this.selected) ?? false;
	}

	private details(bandPlain?: string): { readonly lines: string[]; readonly text: string } {
		const raw = this.source.details();
		const text = bandPlain === undefined ? raw : dedupDetails(raw, bandPlain, this.source.label());
		return { lines: text ? [this.fg("muted", text)] : [], text };
	}

	head(width: number, rows: number): string[] {
		// The sheet draws the band two columns wider than the head.
		const bandPlain = stripTerminalSequences(this.band(width + 2));
		const { lines: details, text: detailsText } = this.details(bandPlain);
		this.renderedDetailsRows = details.length;
		this.headStart = 0;
		// When horizontal tabs are present, do not waste vertical head lines repeating the tab list.
		if (this.rawTabs().length > 0) return details.slice(0, rows);
		let head = this.source.head(this.theme, width, this.selected);
		if (this.source.stepCount() === 0) head = dedupHead(head, bandPlain, detailsText, this.source.label());
		const lines = [...details, ...head];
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
		if (this.rawTabs().length > 0) return false;
		// A scrolled head draws an "earlier" line first, then steps from headStart.
		const detailCount = this.renderedDetailsRows ?? this.details().lines.length;
		const drawn = line - detailCount;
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
		const tabKey = this.rawTabs()[selected.index]?.key;
		return selected.key ?? tabKey ?? selected.index;
	}

	body(width: number): string[] {
		const lines = this.source.output(this.theme, width, this.selected);
		if (lines.length > 0) return lines;
		const imgs = this.source.images?.(this.theme, width, 1, this.selected);
		if (imgs && imgs.length > 0) return [];
		return [this.fg("dim", truncateToWidth(this.source.live() ? "(no output yet)" : "(no output)", width))];
	}

	copies(): readonly SheetCopy[] {
		return this.source.copies?.(this.selected)
			?? [{ label: "copy output", key: "o", text: () => plainText(this.source.output(this.theme, UNWRAPPED, this.selected)) || undefined }];
	}

	keys(): readonly SheetKey[] {
		const tabs = this.rawTabs();
		const steps = this.source.stepCount();
		const copy = this.copies()
			.filter((item): item is SheetCopy & { readonly key: string } => typeof item.key === "string")
			.map((item) => ({ key: item.key, label: item.label }));
		const pick: SheetKey[] = tabs.length > 1
			? [{ key: `1–${Math.min(9, tabs.length)}`, label: "tab" }]
			: tabs.length === 0 && steps > 0
				? [{ key: `1–${Math.min(9, steps)}`, label: "step" }]
				: [];
		const custom = this.source.keys?.(this.selected) ?? [];
		const overrides = new Map(custom.map((item) => [item.key, item]));
		const baseHead: SheetKey[] = [{ key: "esc", label: "close" }, ...pick];
		const baseTail: SheetKey[] = [{ key: "↑↓", label: "scroll" }, ...copy, { key: "g/G", label: "top/end" }];
		const baseKeys = new Set([...baseHead, ...baseTail].map((item) => item.key));
		const extra = custom.filter((item) => !baseKeys.has(item.key));
		const applyOverride = (item: SheetKey) => overrides.get(item.key) ?? item;
		return [...baseHead.map(applyOverride), ...extra, ...baseTail.map(applyOverride)];
	}

	live(): boolean {
		return this.source.live();
	}

	key(data: string): boolean {
		if (this.source.key?.(data, this.selected)) return true;
		// When horizontal tabs are active, let Sheet handle tab switching through pickTab.
		if (this.rawTabs().length > 0) return false;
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
