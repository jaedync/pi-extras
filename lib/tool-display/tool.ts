/**
 * Turns a tool's description of its row into Pi's two renderers. A spec says
 * what the band's title is, what else the rail shows, what goes under the
 * band and in the body, and what the popup holds; the timing, animation,
 * clicks and popup wiring are the same for every tool. Everything under the
 * band sits on the theme's tool gray, so a call reads as one block apart
 * from the conversation around it.
 */
import { stripTerminalSequences, truncateToWidth } from "@earendil-works/pi-tui";
import type { Outcome, Seg } from "../band/band.ts";
import { plainText, UNWRAPPED, type PopupSource } from "../band/popup.ts";
import { draftPreview } from "../band/draft.ts";
import type { SheetCopy, SheetImage, SheetKey, SheetTab } from "../band/sheet.ts";
import { bodyBackground, onBackground } from "../band/surface.ts";
import { painter, type Kit, type Paint, type RenderContext, type ThemeLike } from "./kit.ts";
import { animate, band, BODY_INDENT, indent, phaseOf, rail, rowState, slotFor, tookMs, track, type RowState } from "./row.ts";
import type { BandPhase } from "../band/band.ts";
import type { Progress } from "../shell-jobs-progress.ts";

export type ResultInput = { content?: unknown; details?: unknown };

export interface View {
	readonly kit: Kit;
	readonly context: RenderContext;
	readonly row: RowState;
	readonly theme: ThemeLike;
	readonly paint: Paint;
	readonly result: ResultInput | undefined;
	readonly now: number;
}

export interface ToolSpec {
	/** Absent means unknown. Titles and user arguments never select an animation. */
	readonly name?: string;
	/** The popup's title, e.g. `bash, 3 commands`. */
	label(view: View): string;
	/** `width`: the band's, when known, so a title can choose words that fit rather than be cut. */
	title(view: View, width?: number): Seg[];
	timeoutMs?(view: View): number | undefined;
	/** How far a running call has got, when that is known (a sleep): the band fills linearly and the rail says what is left. */
	progress?(view: View): Progress | undefined;
	/**
	 * Work that outlives its call (a swarm run goes on after the tool returns):
	 * its own time, and whether it still runs. The band then runs and times
	 * with the work, not with the call.
	 */
	ownClock?(view: View): { readonly elapsedMs: number; readonly live: boolean } | undefined;
	/** Rail text before the time, e.g. `2 of 3`. */
	lead?(view: View, phase: BandPhase): Seg[];
	/** How a failure reads in the rail, e.g. `exit 1`; the default is `failed`. */
	failure?(view: View): Seg[] | undefined;
	outcome?(view: View): Outcome | undefined;
	/** Whether the row's own lines still move after its band has settled, so it keeps asking for frames. */
	moving?(view: View): boolean;
	/** Lines under the band in the call slot, drawn at full width. */
	below?(view: View, width: number): string[];
	/** The result slot's lines, drawn indented under the band's title. */
	body(view: View, width: number): string[];
	details?(view: View): string;
	head?(view: View, width: number, selected: number): string[];
	steps?(view: View): number;
	firstStep?(view: View): number;
	/** One bounded identity list, rather than a callback that rebuilds state per index. */
	stepKeys?(view: View): readonly string[];
	outputLabel?(view: View, selected: number): string;
	output(view: View, width: number, selected: number): string[];
	/** Copies raw data instead of formatted output, which may contain layout padding. */
	copies?(view: View, selected: number): readonly SheetCopy[];
	/** Optional 1-line horizontal tabs for the fullscreen popup. */
	popupTabs?(view: View, selected: number): readonly SheetTab[] | undefined;
	/** Optional inline images anchored at body line indices in the fullscreen popup. */
	popupImages?(view: View, width: number, viewportRows: number, selected: number): readonly SheetImage[] | undefined;
	/** Custom key handler for the fullscreen popup body. */
	popupKey?(view: View, data: string, selected: number): boolean;
	/** Extra or overridden footer key hints for the fullscreen popup. */
	popupKeys?(view: View, selected: number): readonly SheetKey[];
	/** Custom click handler for body lines in the fullscreen popup. */
	popupPickBody?(view: View, line: number, selected: number): boolean;
}

const IMAGE_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const UNSAFE_META_CHARS = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

function cleanImageMeta(text: string): string {
	return stripTerminalSequences(text).replace(/[\r\n\t]+/g, " ").replace(UNSAFE_META_CHARS, "").trim();
}

/** Extracts image content blocks from a tool result as SheetImage items anchored at `anchorLine`. */
export function resultImages(
	result: ResultInput | undefined,
	anchorLine = 0,
	meta: { readonly filename?: string; readonly label?: string; readonly idPrefix?: string } = {},
): SheetImage[] {
	if (!result || !Array.isArray(result.content)) return [];
	const images: SheetImage[] = [];
	const prefix = meta.idPrefix ?? "img";
	const safeFilename = meta.filename ? cleanImageMeta(meta.filename) : "";
	const safeLabel = meta.label ? cleanImageMeta(meta.label) : "";
	for (const block of result.content) {
		if (!block || typeof block !== "object") continue;
		const candidate = block as { type?: unknown; data?: unknown; mimeType?: unknown };
		if (candidate.type !== "image" || typeof candidate.data !== "string") continue;
		const compactData = candidate.data.replace(/[ \t\r\n]+/g, "");
		if (compactData.length === 0 || compactData.length % 4 !== 0 || !IMAGE_BASE64_RE.test(compactData)) continue;
		const safeMime = typeof candidate.mimeType === "string" ? cleanImageMeta(candidate.mimeType) : "";
		if (safeMime.length === 0) continue;
		images.push({
			id: `${prefix}-${images.length}`,
			line: anchorLine,
			data: compactData,
			mimeType: safeMime,
			...(safeFilename ? { filename: safeFilename } : {}),
			...(safeLabel ? { label: safeLabel } : {}),
		});
	}
	return images;
}

function viewOf(kit: Kit, row: RowState): View | undefined {
	if (!row.context || !row.theme) return undefined;
	return { kit, context: row.context, row, theme: row.theme, paint: painter(row.theme), result: row.result as ResultInput | undefined, now: kit.now() };
}

export function bandOf(spec: ToolSpec, view: View, width?: number): { segs: Seg[]; rail: Seg[]; phase: BandPhase; marginPhase?: BandPhase; toolName: string } {
	const clock = spec.ownClock?.(view);
	const called = phaseOf(view.row, view.context, view.now, spec.timeoutMs?.(view), view.kit.written?.(view.context.toolCallId) === true);
	let base: BandPhase;
	if (clock?.live && called.kind === "done") {
		base = { kind: "running", elapsedMs: clock.elapsedMs };
	} else if (clock && !clock.live && called.kind === "done") {
		// Background work (e.g. a swarm) can fail or stop after its tool call already returned ok.
		const outcome = spec.outcome?.(view);
		base = outcome ? { ...called, outcome } : called;
	} else {
		base = called;
	}
	const progress = base.kind === "running" ? spec.progress?.(view) : undefined;
	const phase: BandPhase = progress?.share !== undefined ? { kind: "progress", share: progress.share } : base;
	const failure = spec.failure?.(view);
	const segs = spec.title(view, width);
	const parts = phase.kind === "progress" ? progress!.parts.map((text): Seg => ({ text, color: "text" })) : [];
	const railSegs = rail(phase, clock ? clock.elapsedMs : tookMs(view.row, view.now), { lead: spec.lead?.(view, phase) ?? [], parts, ...(failure ? { failure } : {}) });
	// The margin keeps the running spinner while the band shows progress.
	return { segs, rail: railSegs, phase, ...(phase !== base ? { marginPhase: base } : {}), toolName: spec.name ?? "" };
}

/** A bash call copies its command, a file tool its path, and every tool its output. */
function copiesOf(spec: ToolSpec, view: () => View, selected: number): readonly SheetCopy[] {
	if (spec.copies) return spec.copies(view(), selected);
	const args = (view().context.args ?? {}) as { command?: unknown; path?: unknown };
	const arg = typeof args.command === "string" ? { label: "copy command", text: args.command }
		: typeof args.path === "string" ? { label: "copy path", text: args.path } : undefined;
	const output = () => plainText(spec.output(view(), UNWRAPPED, selected)) || undefined;
	return [...(arg ? [{ label: arg.label, key: "c", text: () => arg.text }] : []), { label: "copy output", key: "o", text: output }];
}

export function popupSource(kit: Kit, spec: ToolSpec, row: RowState): PopupSource {
	const view = () => viewOf(kit, row)!;
	const { stepKeys, popupTabs, popupImages, popupKey, popupKeys, popupPickBody } = spec;
	return {
		copies: (selected) => copiesOf(spec, view, selected),
		label: () => spec.label(view()),
		band: (theme, width) => {
			const current = { ...view(), theme };
			return band(theme, kit, bandOf(spec, current, width), width);
		},
		details: () => spec.details?.(view()) ?? "",
		head: (theme, width, selected) => spec.head?.({ ...view(), theme, paint: painter(theme) }, width, selected) ?? [],
		stepCount: () => spec.steps?.(view()) ?? 0,
		firstStep: () => spec.firstStep?.(view()) ?? 0,
		...(stepKeys ? { stepKeys: () => stepKeys(view()) } : {}),
		...(popupTabs ? { tabs: (selected) => popupTabs(view(), selected) } : {}),
		...(popupImages ? { images: (theme, width, viewportRows, selected) => popupImages({ ...view(), theme, paint: painter(theme) }, width, viewportRows, selected) } : {}),
		...(popupKey ? { key: (data, selected) => popupKey(view(), data, selected) } : {}),
		...(popupKeys ? { keys: (selected) => popupKeys(view(), selected) } : {}),
		...(popupPickBody ? { pickBody: (line, selected) => popupPickBody(view(), line, selected) } : {}),
		outputLabel: (selected) => spec.outputLabel?.(view(), selected) ?? "output",
		output: (theme, width, selected) => spec.output({ ...view(), theme, paint: painter(theme) }, width, selected),
		live: () => (row.context?.isPartial ?? false) || (spec.moving?.(view()) ?? false),
	};
}

/** A call row's margin: its spinner, or kept blank for a call that isn't being written now. */
export function rowMargin(kit: Kit, row: RowState, phase: BandPhase): true | "blank" {
	// A session resumed after a crash rebuilds a call that never got its result as still being written.
	const writtenNow = row.live === true && (kit.streaming?.() ?? true);
	return phase.kind === "writing" && !writtenNow ? "blank" : true;
}

export function toolRenderers(kit: Kit, spec: ToolSpec) {
	const open = (row: RowState) => () => (row.context && row.theme ? kit.openPopup(popupSource(kit, spec, row)) : false);
	return {
		renderCall(_args: unknown, theme: ThemeLike, context: RenderContext) {
			const row = rowState(context);
			row.theme = theme;
			row.live ??= kit.streaming?.() ?? true;
			track(row, context, kit.now());
			return slotFor(context).onClick(open(row)).set((width) => {
				const view = viewOf(kit, row)!;
				const drawn = bandOf(spec, view, width);
				const margin = rowMargin(kit, row, drawn.phase);
				// A call no longer written now (its message ended) keeps no clock.
				const input = margin === "blank" ? { ...drawn, phase: { kind: "writing" } as const, rail: [] } : drawn;
				const keepAlive = !view.context.isPartial && spec.ownClock?.(view)?.live === true
					? () => { const current = viewOf(kit, row); return current !== undefined && spec.ownClock?.(current)?.live === true; }
					: undefined;
				animate(row, kit, input.phase, spec.moving?.(view) ?? false, margin === true, keepAlive);
				const own = spec.below?.(view, width) ?? [];
				// A row that draws nothing of its own while written shows the newest lines of what the model writes.
				const draft = own.length === 0 && input.phase.kind === "writing" && margin === true && row.draft
					? indent(draftPreview(row.draft, width - BODY_INDENT, view.now, theme, kit.motion())) : [];
				return [band(theme, kit, input, width, margin), ...onBackground([...own, ...draft], width, bodyBackground(theme))];
			});
		},
		renderResult(result: ResultInput, _options: { expanded: boolean; isPartial: boolean }, theme: ThemeLike, context: RenderContext) {
			const row = rowState(context);
			row.theme = theme;
			row.result = result;
			const view = viewOf(kit, { ...row, context })!;
			track(row, context, kit.now(), spec.outcome?.(view));
			return slotFor(context).onClick(open(row)).set((width) => {
				const current = viewOf(kit, row)!;
				const lines = indent(spec.body(current, Math.max(1, width - BODY_INDENT))).map((line) => truncateToWidth(line, width, "…"));
				return onBackground(lines, width, bodyBackground(theme));
			});
		},
	};
}
