/**
 * Folded mode for a session: finds Pi's transcript, draws it through a
 * FoldView, and keeps what the folded lines need (when each call ended, what
 * each reply thought) current from Pi's events. Tool Display owns the switch.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { findTranscript, FoldView, installFold, type FoldFault, type FoldTheme, type NestedFact, type ReplyMessage } from "./transcript.ts";
import type { FoldPhase } from "./summary.ts";
import { captureTui, type Screen } from "../pi-screen.ts";

export interface FoldDeps {
	enabled(): boolean;
	reduced(): boolean;
	busy(): boolean;
	now(): number;
	/** Calls `tick` on every frame until the returned function is called. */
	frames(tick: () => void): () => void;
	/** How long a reply thought, if known; `live`: with a run still going, its time so far. */
	thoughtMs(message: ReplyMessage, live?: boolean): number | undefined;
	/** The calls a script made inside a call, as Tool Display keeps them. */
	nestedOf(toolCallId: string): readonly NestedFact[] | undefined;
	/** What the model does now, as the status line has it. */
	phase?(): FoldPhase | undefined;
	/** The model has written this call of the reply it streams. */
	written?(toolCallId: string): boolean;
	/** Pi's thinking visibility (ctrl+t): true when hideThinkingBlock is false. */
	thinkingVisible?(): boolean;
	/** A drawn folded line became live, or the last live one settled; `row`: the row under it is drawn. */
	live?(live: boolean, row: boolean): void;
	/** The row under a live line, if there is one to show. */
	liveRow?(width: number): readonly string[];
	/** The reply that streams now went into an open group or out of one. */
	liveOpen?(open: boolean): void;
}

const PROBE = "pi-extras.fold-probe";
/** A live line's figures count in seconds, so while its motion rests it is drawn again this often. */
const FIGURES_MS = 480;

type Entry = { type?: string; message?: { role?: string; toolCallId?: unknown; timestamp?: unknown } };

export interface Fold {
	foldsThinking(reply: object): boolean;
	expandsThinking(reply: object): boolean;
	opensThinking(reply: object): boolean;
	/** The transcript is drawn folded: the switch is on and Pi's transcript was found. */
	active(): boolean;
	/** The switch changed, or the session started: put the view in place if it is on, draw again, and say whether it is active. */
	refresh(): boolean;
}

const FAILED: Readonly<Record<FoldFault, string>> = {
	draw: "Folded mode could not draw the transcript, so Pi's own rows show.",
	mouse: "Folded mode could not handle the mouse over a row, so clicks there may do nothing.",
};
const REASON_MAX = 200;

/** The note for a fault: what stopped working, the error itself, and what to do. */
function faultNote(error: unknown, where: FoldFault): string {
	const reason = (error instanceof Error ? error.message : String(error)).replace(/\n[\s\S]*$/, "").slice(0, REASON_MAX);
	return `${FAILED[where]} Use /tool-display folded off, or /reload. Error: ${reason}`;
}

export function watchFold(pi: Pick<ExtensionAPI, "on">, deps: FoldDeps): Fold {
	let ctx: ExtensionContext | undefined;
	let tui: Screen | undefined;
	let chat: { invalidate?: () => void } | undefined;
	let view: FoldView | undefined;
	let undo: (() => void) | undefined;
	let stopFrames: (() => void) | undefined;
	let warned: ReadonlySet<FoldFault> = new Set();
	let ended = new Map<string, number>();

	const noteResult = (message: Entry["message"]) => {
		if (message?.role === "toolResult" && typeof message.toolCallId === "string" && typeof message.timestamp === "number") {
			ended = new Map(ended).set(message.toolCallId, message.timestamp);
		}
	};
	const loadBranch = (context: ExtensionContext) => {
		ended = new Map();
		for (const entry of (context.sessionManager?.getBranch?.() ?? []) as Entry[]) {
			if (entry.type === "message") noteResult(entry.message);
		}
	};
	let shownLive = false;
	let shownRow = false;
	const animate = (live: boolean, row: boolean) => {
		if (live && !stopFrames && tui) {
			const screen = tui;
			let askedAt = deps.now();
			stopFrames = deps.frames(() => {
				const now = deps.now();
				// A redraw lays out the whole screen again, so a frame that would look the same asks for none.
				if (view?.moved() === false && Math.abs(now - askedAt) < FIGURES_MS) return;
				askedAt = now;
				screen.requestRender();
			});
		} else if (!live && stopFrames) {
			stopFrames();
			stopFrames = undefined;
		}
		if (live === shownLive && row === shownRow) return;
		shownLive = live;
		shownRow = row;
		try { deps.live?.(live, row); } catch { /* The status line keeps its own motion. */ }
	};
	const failed = (error: unknown, where: FoldFault) => {
		// The rows still move after a mouse fault; only a frame that failed stops them.
		if (where === "draw") animate(false, false);
		if (warned.has(where)) return;
		warned = new Set([...warned, where]);
		try { ctx?.ui.notify(faultNote(error, where), "warning"); } catch { /* The rows still show; only the note is lost. */ }
	};
	const stop = () => {
		animate(false, false);
		undo?.();
		undo = undefined;
		view = undefined;
		chat = undefined;
		tui = undefined;
	};
	/** Pi's transcript is found and patched only once folded mode is first on; until then nothing of Pi's is touched. */
	const install = () => {
		if (view || !ctx || ctx.mode !== "tui" || !deps.enabled()) return;
		const found = captureTui(ctx.ui, PROBE);
		const transcript = findTranscript(found);
		if (!found || !transcript) return;
		tui = found;
		const host = ctx.ui as { theme?: FoldTheme };
		const ui = ctx.ui;
		view = new FoldView({
			enabled: deps.enabled,
			theme: () => host.theme,
			busy: deps.busy,
			now: deps.now,
			reduced: deps.reduced,
			toolEndedAt: (id) => ended.get(id),
			thoughtMs: deps.thoughtMs,
			nestedOf: deps.nestedOf,
			...(deps.phase ? { phase: deps.phase } : {}),
			...(deps.written ? { written: deps.written } : {}),
			...(deps.thinkingVisible ? { thinkingVisible: deps.thinkingVisible } : {}),
			...(deps.liveOpen ? { liveOpen: deps.liveOpen } : {}),
			...(deps.liveRow ? { liveRow: deps.liveRow } : {}),
			animate,
			redraw: () => found.requestRender(),
			...(typeof ui.getToolsExpanded === "function" ? { toolsExpanded: () => ui.getToolsExpanded() } : {}),
		});
		chat = transcript as { invalidate?: () => void };
		undo = installFold(transcript, view, deps.enabled, failed);
	};

	pi.on("session_start", (_event, context) => {
		stop();
		ctx = context;
		warned = new Set();
		loadBranch(context);
	});
	pi.on("message_end", (event) => noteResult(event.message as Entry["message"]));
	pi.on("session_tree", (_event, context) => loadBranch(context));
	pi.on("session_compact", (_event, context) => loadBranch(context));
	pi.on("session_shutdown", () => {
		stop();
		ctx = undefined;
	});

	const active = () => view !== undefined && deps.enabled();
	return {
		foldsThinking: (reply) => view?.foldsThinking(reply) ?? false,
		expandsThinking: (reply) => view?.expandsThinking(reply) ?? false,
		opensThinking: (reply) => view?.opensThinking(reply) ?? false,
		active,
		refresh: () => {
			install();
			// Turning on needs no rebuild here: the view builds each reply again on its first frame.
			if (!deps.enabled()) {
				animate(false, false);
				try { chat?.invalidate?.(); } catch { /* The next rebuild of each reply catches up. */ }
			}
			tui?.requestRender();
			return active();
		},
	};
}
