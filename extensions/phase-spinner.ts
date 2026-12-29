import { appendFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import {
	formatElapsed,
	latestToolCall,
	parseStatusMessage,
	phaseAfterFirstTokenWait,
	renderLastRunBorder,
	sessionIdOf,
	type PhaseBorderPaint,
} from "../lib/phase-status.ts";

import { averageTps, emptyRunMetrics, updateRunMetrics } from "../lib/phase-metrics.ts";
import { emptyLiveRate, liveTokensPerSecond, noteArrival, type LiveRate } from "../lib/live-rate.ts";
import { TopBorderLink } from "../lib/top-border.ts";
import { EditorSlot, type StatusIndicator, type WrappedEditor } from "../lib/editor-wrapper.ts";
import { errorText, operationalError } from "../lib/operational-log.ts";
import { everyFrame, FRAME_MS, frameIsDue, motionTime } from "../lib/band/clock.ts";
import { offerLiveRow } from "../lib/live-row.ts";
import { TailRow } from "../lib/tail-row.ts";
import { DISPLAY_SETTINGS_EVENT, FOLD_LIVE_EVENT, RUN_PHASE_EVENT, WORKING_STATUS_EVENT, readSection } from "../lib/extras-config.ts";
import { renderStatusDivider } from "../lib/status-divider.ts";
import { CHARS_PER_TOKEN, END_ENTRY, parseEndLine, parseVerbs, pickVerb, renderEndLine, renderPiWave, renderRunStatus, smoothTokens, streamRate, type RunLine } from "../lib/cc-phase.ts";
import { MODE_SPINNERS, PI_WAVE, PI_WAVE_MS, REDUCED_FRAME, slotGlyph, spinnerCadence, type GlyphAnimation } from "../lib/band/glyph.ts";
import { liveTailPlace, type LiveSettings } from "../lib/tool-display/live-thinking.ts";
import { LiveThought } from "../lib/tool-display/live-thought.ts";
import { thinkingRuns } from "../lib/tool-display/thinking.ts";
import { CHAIN_STEP_EVENT } from "../lib/chain/run.ts";
import { LiveCalls } from "../lib/deed/live-calls.ts";
import { cancelLive, liveCompactionLines, liveShown, noteProgress, startLive, type LiveCompaction } from "../lib/compaction-live.ts";
import { COMPACTION_PROGRESS_EVENT, readProgress } from "../lib/cache-compaction/decision.ts";
import type { ThemeLike } from "../lib/tool-display/kit.ts";
import type { FoldPhase } from "../lib/fold/summary.ts";
import { onTurnEnd } from "../lib/turn-end.ts";

type ActivePhase = "prep" | "api" | "first_token" | "think" | "text" | "tool" | "run";
type VisualPhase = ActivePhase | "slow_api" | "stalled";
type ThemeTone = "dim" | "thinkingLow" | "accent" | "thinkingMedium" | "thinkingMinimal" | "mdHeading" | "mdLink" | "toolOutput" | "warning" | "error";
type StatusKind = Exclude<StatusIndicator["kind"], "working">;

interface StatusStyle {
	animation: GlyphAnimation;
	tone: ThemeTone;
}

// Pi's non-working statuses (compaction, retry, branch summary) take the phase
// slot. Pi supplies the words; each status gets a spinner that acts out the event.
const STATUS_STYLES: Record<StatusKind, StatusStyle> = {
	// Two walls that press what is between them down to a core.
	compaction: {
		animation: MODE_SPINNERS.compaction,
		tone: "accent",
	},
	// Grains that run out as the wait does.
	retry: {
		animation: MODE_SPINNERS.retry,
		tone: "warning",
	},
	// Two paths that run in and join as one.
	branchSummary: {
		animation: MODE_SPINNERS.branchSummary,
		tone: "mdLink",
	},
};

// Statuses added by future Pi versions still render, with a generic spinner.
const FALLBACK_STATUS_STYLE: StatusStyle = {
	animation: MODE_SPINNERS.fallback,
	tone: "accent",
};

// Wide enough that Pi's status text never wraps or truncates while it is read.
const INDICATOR_TEXT_WIDTH = 1_000;
// Whole frames of the shared clock: light that leaves with a request, light that waits, and the tenths of a step's clock.
const SEND_REFRESH_MS = FRAME_MS;
const DISPLAY_REFRESH_MS = 4 * FRAME_MS;
const STEP_CLOCK_REFRESH_MS = 2 * FRAME_MS;
/** A call that the row has no words for is named in the status line after this long; a quick one would only flicker there. */
const UNNAMED_CALL_MS = 1_000;
const COMPACT_MAX_MS = 10 * 60_000;
/** What Pi's working loader shows while held still; this row draws over it. */
const STILL_LOADER_FRAME = REDUCED_FRAME;
const DEBUG_HEARTBEAT_MS = 5_000;
const DEBUG_LOG = join(getAgentDir(), "phase-spinner-debug.jsonl");
const LOG_FILE = join(getAgentDir(), "pi-extras.log");
const DEBUG_ENABLED = process.env.PHASE_SPINNER_DEBUG === "1";
/** Marks an indicator whose dispose this copy of the extension already watches. */
const DISPOSE_WATCHED = Symbol("phase-spinner.dispose-watched");

interface VisualState {
	phase: VisualPhase;
	elapsedMs: number;
}

interface StatusView {
	kind: StatusIndicator["kind"];
	spinner: string;
	elapsedMs: number;
	label: string;
	detail?: string;
	style: StatusStyle;
}

/** Pi's status text without Pi's own spinner frame. */
function indicatorText(indicator: StatusIndicator): string {
	const line = stripTerminalSequences(indicator.renderInBorder(INDICATOR_TEXT_WIDTH));
	const spinner = stripTerminalSequences(indicator.renderSpinnerInBorder(INDICATOR_TEXT_WIDTH));
	return spinner && line.startsWith(spinner) ? line.slice(spinner.length) : line;
}

export default function phaseSpinner(pi: ExtensionAPI): void {
	pi.registerEntryRenderer(END_ENTRY, (entry, _options, theme) => {
		const data = parseEndLine(entry.data);
		return data ? { render: (width) => [renderEndLine(data, width, theme)], invalidate() {} } : undefined;
	});
	/** A folded line moves for what happens now, so the run line's spinner and word hold back. */
	let foldLive = false;
	/** The transcript draws the row under that line. */
	let foldRow = false;
	let verb: RunLine["verb"];
	let verbs = parseVerbs(undefined);
	let reduced = false;
	let streamedChars = 0;
	let shownTokens = 0;
	let tokensAt = 0;
	let lastTokenAt = 0;
	let rate = { at: 0, chars: 0, rate: 0, waveMs: 0 };
	// The divider's TPS while a response streams; between responses it shows the prompt's average.
	let live: LiveRate | undefined;
	let retryDelayMs: number | undefined;
	let wave: { at: number; theme: ExtensionContext["ui"]["theme"] } | undefined;
	let reachedAgentEnd = false;
	let continuationPending = false;
	let endReason: string | undefined;
	let cancelled = false;
	/** The thinking that streams now, as far as it shows, and the thought a closed fold group's line keeps. */
	const thinking = new LiveThought();
	/** What Tool Display last published about thinking: where the live thinking shows. */
	let liveSettings: LiveSettings = { thinking: "tail" };
	let thoughtMs: number | undefined;
	let thoughtEndedAt = Number.NEGATIVE_INFINITY;
	let active = false;
	let metrics = emptyRunMetrics();
	let phase: ActivePhase = "prep";
	let stepKey = "prep";
	let phaseStartedAt = performance.now();
	let agentStartedAt = phaseStartedAt;
	let lineStartedAt = phaseStartedAt;
	let runEnded = true;
	let renderedPhase: VisualPhase | undefined;
	let stopFrames: (() => void) | undefined;
	let frameMs: number | undefined;
	let lastDrawing: string | undefined;
	let activeTui: TUI | undefined;
	let currentContext: ExtensionContext | undefined;
	let lastDebugAt = performance.now();
	const calls = new LiveCalls();
	/** What the folded line was last told. */
	let toldPhase: FoldPhase | undefined;
	/** What the status line shows, in a folded line's terms; undefined when no run is on. */
	const foldPhase = (): FoldPhase | undefined => {
		if (!active) return undefined;
		// Another extension's label for a wait takes the status line, whatever came before it.
		if (workingStatus) return "peer";
		if (phase === "think") return "think";
		// A reply with no visible words yet still has the folded line live: both say it writes.
		if (phase === "tool" || phase === "text") return "tool";
		if (phase !== "run") return "wait";
		return calls.waits() ? "peer" : "run";
	};
	function tellPhase(): void {
		const next = foldPhase();
		if (next === toldPhase) return;
		toldPhase = next;
		pi.events?.emit(RUN_PHASE_EVENT, { phase: next });
	}
	let pendingToolName: string | undefined;
	let pendingToolArgs: unknown;
	/** The newest tool call has all of its arguments. */
	let callWritten = false;
	// Argument characters of the newest tool call; 0 while its provider holds them back.
	let callArgsChars = 0;
	let lastTotalElapsedMs: number | undefined;
	const editorSlot = new EditorSlot();
	let statusIndicator: StatusIndicator | undefined;
	let statusShownAt = 0;
	// First sighting per status kind, so the timer spans a whole event (every retry attempt).
	let statusEpisodes = new Map<string, number>();
	let workingStatus: { label: string; startedAt: number } | undefined;
	let lastRequestAt = Number.NEGATIVE_INFINITY;
	let topBorder: TopBorderLink | undefined;
	/** This run's row has been drawn over Pi's working loader, so the loader is out of sight. */
	let paintedOver = false;
	/** Where Pi's loader was held still, to let it move again when the run ends. */
	let stillLoader: ExtensionContext | undefined;
	/** Live thinking sits at the end of the transcript; status always stays in the divider. */
	const tailRow = new TailRow();
	let withdrawRow: (() => void) | undefined;
	/** The width the transcript drew at last: a scrollbar can take a column of the terminal's. */
	let transcriptWidth: number | undefined;
	let linePaint: Paint | undefined;
	/** A compaction while it runs, drawn as a live band at the end of the transcript; its session and theme. */
	let compaction: LiveCompaction | undefined;
	let compactionSession: string | undefined;
	let compactionTheme: ExtensionContext["ui"]["theme"] | undefined;
	let compactionContext: ExtensionContext | undefined;
	let compactionSawBusy = false;
	let detachCompactionSignal: (() => void) | undefined;

	function clearCompactionMeta(keepTheme = false): void {
		detachCompactionSignal?.();
		detachCompactionSignal = undefined;
		compactionSawBusy = false;
		compactionContext = undefined;
		if (!keepTheme) {
			compactionSession = undefined;
			compactionTheme = undefined;
		}
	}

	function compactionShown(now: number): boolean {
		if (!compaction) return false;
		if (compaction.cancelledAt === undefined) {
			if (compactionContext && !compactionContext.isIdle()) compactionSawBusy = true;
			if ((compactionSawBusy && compactionContext?.isIdle()) || now - compaction.startedAt >= COMPACT_MAX_MS) {
				compaction = undefined;
				clearCompactionMeta();
				lastDrawing = undefined;
				activeTui?.requestRender();
				return false;
			}
		}
		if (!liveShown(compaction, now)) {
			compaction = undefined;
			clearCompactionMeta();
			// The clock may stop here, and the band is still on screen.
			activeTui?.requestRender();
			return false;
		}
		return true;
	}

	function compactionTail(width: number): string[] {
		const now = performance.now();
		if (!compactionShown(now) || !compactionTheme) return [];
		return ["", ...liveCompactionLines(compaction!, width, compactionTheme as unknown as ThemeLike, now, reduced ? "reduced" : "full")];
	}

	/** The lines at the end of the transcript: a running compaction, then the live thinking. */
	const drawTail = (width: number): string[] => [...compactionTail(width), ...drawThinkingTail(width)];

	/** `draw` as the transcript calls it, which says how wide that is. */
	const inTranscript = (draw: (width: number) => string[]) => (width: number): string[] => {
		transcriptWidth = width;
		return draw(width);
	};

	function endCompaction(cancelled: boolean): void {
		const next = cancelled && compaction
			? (compaction.cancelledAt !== undefined ? compaction : cancelLive(compaction, performance.now()))
			: undefined;
		compaction = next;
		clearCompactionMeta(next !== undefined);
		lastDrawing = undefined;
		releaseTimer();
		activeTui?.requestRender();
	}

	/** Voice records in the top row only while this is false. */
	function announceBusy(now = performance.now()): void {
		topBorder?.set(active || statusView(now) !== undefined || wave !== undefined);
	}

	function ensureTimer(): void {
		const now = performance.now();
		const status = statusView(now);
		if (!active && !status && !wave && !compactionShown(now)) { releaseTimer(); return; }
		const peer = phase === "run" && calls.waits();
		const animation = status?.style.animation ?? MODE_SPINNERS[peer ? "peer" : phase];
		const cadence = spinnerCadence(animation, reduced, rate.rate, !!status && animation.kind === "fraction" && retryDelayMs !== undefined);
		const shimmer = reduced ? 1000 : !status && phase === "api" ? SEND_REFRESH_MS : DISPLAY_REFRESH_MS;
		// Yielding to a folded line, only the clock moves, and the thought under that line while it is written.
		const desired = wave ? PI_WAVE.stepMs : foldLive && thinking.moving(now) ? FRAME_MS : !status && foldLive ? STEP_CLOCK_REFRESH_MS : Math.ceil(Math.min(cadence, shimmer, STEP_CLOCK_REFRESH_MS));
		if (stopFrames && frameMs === desired) return;
		restartFrames(() => {
			frameMs = desired;
			stopFrames = everyFrame(() => tick(), desired);
		});
	}

	/** Stops the old frames only after `start`: a clock that nobody uses starts its wait for the next tick again. */
	function restartFrames(start: () => void): void {
		const stop = stopFrames;
		stopFrames = undefined;
		try { start(); } finally { stop?.(); }
	}

	function releaseTimer(): void {
		if (!stopFrames || active || statusView(performance.now()) || wave || compactionShown(performance.now())) return;
		stopFrames();
		stopFrames = undefined;
	}

	/**
	 * Ends a status when Pi disposes its indicator. Pi tells only the editor it
	 * has mounted now; if another extension replaced ours meanwhile, the clear
	 * never reaches it, and the divider would show the status for good.
	 */
	function endOnDispose(indicator: StatusIndicator): void {
		const target = indicator as StatusIndicator & { dispose?: () => void; [DISPOSE_WATCHED]?: true };
		if (typeof target.dispose !== "function" || target[DISPOSE_WATCHED]) return;
		const dispose = target.dispose;
		target[DISPOSE_WATCHED] = true;
		target.dispose = function (this: unknown) {
			dispose.call(this);
			if (statusIndicator === indicator) noteStatusIndicator(undefined);
		};
	}

	function noteStatusIndicator(indicator: StatusIndicator | undefined): void {
		if (!indicator || indicator.kind === "working") {
			statusIndicator = undefined;
			// Pi clears the slot before every replacement; only a clear that sticks ends the event.
			queueMicrotask(() => {
				if (statusIndicator) return;
				statusEpisodes = new Map();
				releaseTimer();
				announceBusy();
			});
			activeTui?.requestRender();
			return;
		}
		const now = performance.now();
		endOnDispose(indicator);
		statusIndicator = indicator;
		statusShownAt = now;
		cancelWave();
		if (indicator.kind === "retry") {
			const delay = (indicator as StatusIndicator & { delayMs?: unknown }).delayMs;
			retryDelayMs = typeof delay === "number" && Number.isFinite(delay) && delay > 0 ? delay : undefined;
		}
		if (!statusEpisodes.has(indicator.kind)) statusEpisodes = new Map(statusEpisodes).set(indicator.kind, now);
		ensureTimer();
		announceBusy();
		activeTui?.requestRender();
	}

	function resetStatus(): void {
		statusIndicator = undefined;
		statusEpisodes = new Map();
		workingStatus = undefined;
		lastRequestAt = Number.NEGATIVE_INFINITY;
		retryDelayMs = undefined;
	}

	function sanitizeWorkingStatus(raw: unknown): string | undefined {
		if (typeof raw !== "string") return undefined;
		// Strip 7-bit/8-bit terminal sequences, C0/C1 controls, and U+061C bidi mark before parseStatusMessage strips other bidi/whitespace.
		const plain = stripTerminalSequences(raw)
			.replace(/[\x00-\x1f\x7f-\x9f\u061c]/g, " ");
		const { label } = parseStatusMessage(plain);
		if (!label) return undefined;
		return label.length > 120 ? `${label.slice(0, 119)}…` : label;
	}

	function statusView(now: number): StatusView | undefined {
		const indicator = statusIndicator;
		// Pi keeps the retry status up through the retried request; live phases and working-status overrides are more useful there.
		if (indicator && !(indicator.kind === "retry" && lastRequestAt >= statusShownAt)) {
			const style = (STATUS_STYLES as Partial<Record<string, StatusStyle>>)[indicator.kind] ?? FALLBACK_STATUS_STYLE;
			const elapsedMs = Math.max(0, now - (statusEpisodes.get(indicator.kind) ?? statusShownAt));
			const { label, detail } = parseStatusMessage(indicatorText(indicator));
			const fraction = indicator.kind === "retry" && retryDelayMs !== undefined ? Math.max(0, now - statusShownAt) / retryDelayMs : undefined;
			const spinner = slotGlyph(style.animation, motionTime(elapsedMs), { reduced, fraction });
			return { kind: indicator.kind, spinner, elapsedMs, label, detail, style };
		}
		if (active && workingStatus) {
			const style: StatusStyle = { animation: MODE_SPINNERS.peer, tone: "accent" };
			const elapsedMs = Math.max(0, now - workingStatus.startedAt);
			const spinner = slotGlyph(style.animation, motionTime(elapsedMs), { reduced });
			return { kind: "working", spinner, elapsedMs, label: workingStatus.label, style };
		}
		return undefined;
	}

	function visualState(now: number): VisualState {
		const elapsedMs = now - phaseStartedAt;
		if (phase !== "first_token") {
			return { phase, elapsedMs };
		}
		const wait = phaseAfterFirstTokenWait(elapsedMs);
		const visualPhase = wait.tone === "error" ? "stalled" : wait.tone === "warning" ? "slow_api" : "first_token";
		return { phase: visualPhase, elapsedMs };
	}

	function debugState(event: string, ctx: ExtensionContext, now = performance.now(), details?: Record<string, unknown>): void {
		lastDebugAt = now;
		if (!DEBUG_ENABLED) return;
		const state = visualState(now);
		const entry = {
			at: new Date().toISOString(),
			sessionId: ctx.sessionManager.getSessionId(),
			event,
			phase,
			visualPhase: state.phase,
			display: `${formatElapsed(state.elapsedMs)} ${state.phase}`,
			phaseElapsedMs: Math.floor(now - phaseStartedAt),
			totalElapsedMs: Math.floor(now - agentStartedAt),
			runningTools: calls.size,
			provider: ctx.model?.provider,
			model: ctx.model?.id,
			...details,
		};
		try {
			appendFileSync(DEBUG_LOG, `${JSON.stringify(entry)}\n`, "utf8");
		} catch {
			// Debug logging must not interrupt the agent.
		}
	}

	function tick(now = performance.now()): void {
		tellPhase();
		if (wave && now - wave.at >= PI_WAVE_MS) {
			wave = undefined;
			lastDrawing = undefined;
			announceBusy();
			releaseTimer();
			activeTui?.requestRender();
		}
		if (active && currentContext) {
			const state = visualState(now);
			if (renderedPhase !== state.phase) {
				const previousVisualPhase = renderedPhase;
				renderedPhase = state.phase;
				debugState("visual_phase", currentContext, now, { previousVisualPhase });
			}
			if (now - lastDebugAt >= DEBUG_HEARTBEAT_MS) debugState("heartbeat", currentContext, now);
			if (paintedOver && !stillLoader) holdLoaderStill(currentContext);
		} else if (!statusView(now) && !wave && !compactionShown(now)) {
			announceBusy(now);
			releaseTimer();
			return;
		}
		if (!activeTui) return;
		const width = activeTui.terminal?.columns ?? 120;
		const inner = transcriptWidth ?? width;
		// The transcript draws the row under a live folded line, and in an open group the live thinking, by the same clock.
		const tail = [...drawTail(inner), ...(rowShows() ? drawLiveRow(inner) : [])].join("\n");
		// The divider last, as on the screen, for it says what the row does not; by then `now` is a while ago.
		const drawing = tail + thinking.shownLength(now) + borderFingerprint(performance.now(), width);
		ensureTimer();
		if (drawing === lastDrawing) return;
		lastDrawing = drawing;
		activeTui?.requestRender();
	}

	function stepIdentity(next: ActivePhase): string {
		if (next === "tool") return `tool:${pendingToolName ?? "tool"}`;
		if (next !== "run") return next;
		const leaves = calls.leaves();
		return leaves.length > 1 ? `run:count:${leaves.length}` : `run:call:${leaves[0]?.[0] ?? ""}`;
	}

	function setPhase(next: ActivePhase, ctx: ExtensionContext, cause: string, forceLog = false, details?: Record<string, unknown>): void {
		const now = performance.now();
		const previousPhase = phase;
		const previousVisualPhase = visualState(now).phase;
		currentContext = ctx;
		const nextKey = stepIdentity(next);
		if (phase !== next || stepKey !== nextKey || cause === "before_provider_request" || cause === "toolcall_start") {
			if (phase === "think" && next !== "think") {
				thoughtMs = now - phaseStartedAt;
				thoughtEndedAt = now;
				thinking.end(now);
			}
			phase = next;
			stepKey = nextKey;
			phaseStartedAt = now;
			renderedPhase = undefined;
		}
		if (previousPhase !== phase || forceLog) {
			debugState(cause, ctx, now, { previousPhase, previousVisualPhase, ...details });
		}
		if (active || statusIndicator) ensureTimer();
		tick(now);
	}

	/**
	 * Pi's working loader keeps its own timer, and every tick redraws the whole
	 * screen, though this row covers it. With one frame it has no timer; the
	 * row's own spinner is unchanged.
	 */
	function holdLoaderStill(ctx: ExtensionContext): void {
		if (typeof ctx.ui.setWorkingIndicator !== "function") return;
		try {
			ctx.ui.setWorkingIndicator({ frames: [STILL_LOADER_FRAME] });
			stillLoader = ctx;
		} catch {
			// The loader keeps moving; that only costs frames.
		}
	}

	function releaseLoader(): void {
		const ctx = stillLoader;
		stillLoader = undefined;
		paintedOver = false;
		try {
			ctx?.ui.setWorkingIndicator(undefined);
		} catch {
			// A session that has ended resets its loader itself.
		}
	}

	function cancelWave(): void {
		if (!wave) return;
		wave = undefined;
		lastDrawing = undefined;
		announceBusy();
		releaseTimer();
		activeTui?.requestRender();
	}

	function start(ctx: ExtensionContext): void {
		if (compaction) endCompaction(false);
		if (active && reachedAgentEnd && !continuationPending) finishPrompt(ctx, false);
		cancelWave();
		// The last run's thought goes with it, also when this one starts before the screen was drawn.
		if (reachedAgentEnd) thinking.clear();
		reachedAgentEnd = false;
		continuationPending = false;
		endReason = undefined;
		cancelled = false;
		const now = performance.now();
		metrics = updateRunMetrics(metrics, { type: "start" });
		currentContext = ctx;
		workingStatus = undefined;
		phase = "prep";
		stepKey = "prep";
		phaseStartedAt = now;
		renderedPhase = undefined;
		calls.clear();
		pendingToolName = undefined;
		pendingToolArgs = undefined;
		if (!active) {
			lineStartedAt = now;
			runEnded = false;
			verb = verbs.length ? pickVerb(verbs) : undefined;
			streamedChars = 0;
			shownTokens = 0;
			tokensAt = now;
			lastTokenAt = now;
			rate = { at: now, chars: 0, rate: 0, waveMs: 0 };
			thoughtMs = undefined;
			thinking.clear();
			lastDrawing = undefined;
			active = true;
			agentStartedAt = now;
			lastDebugAt = now;
			ensureTimer();
		}
		debugState("agent_start", ctx, now, { resumedActiveRun: active && agentStartedAt !== now });
		ensureTimer();
		announceBusy();
		tick(now);
	}

	function finishPrompt(ctx: ExtensionContext, animate = true): void {
		if (!active || runEnded) return;
		const stopped = cancelled || endReason === "aborted";
		const waveTheme = animate && !stopped && !reduced && activeTui ? ctx.ui.theme : undefined;
		const tps = averageTps(metrics);
		if (ctx.mode === "tui") pi.appendEntry(END_ENTRY, {
			...(verb ? { past: verb.past } : {}), elapsedMs: performance.now() - lineStartedAt,
			doneAt: new Date().toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }),
			...(stopped ? { stopped: true } : {}),
			...(tps !== undefined ? { tps } : {}),
		});
		runEnded = true;
		stop(true);
		if (waveTheme) {
			wave = { at: performance.now(), theme: waveTheme };
			announceBusy(); ensureTimer(); tick();
		}
	}

	function stop(persistLastRun = false): void {
		wave = undefined;
		thinking.clear();
		live = undefined;
		metrics = updateRunMetrics(metrics, { type: persistLastRun ? "settle" : "reset" });
		if (active && persistLastRun) lastTotalElapsedMs = performance.now() - agentStartedAt;
		else if (!persistLastRun) lastTotalElapsedMs = undefined;
		active = false;
		reachedAgentEnd = false;
		continuationPending = false;
		endReason = undefined;
		cancelled = false;
		currentContext = undefined;
		workingStatus = undefined;
		calls.clear();
		pendingToolName = undefined;
		pendingToolArgs = undefined;
		renderedPhase = undefined;
		tellPhase();
		releaseLoader();
		releaseTimer();
		announceBusy();
		activeTui?.requestRender();
	}

	type Paint = (tone: ThemeTone) => PhaseBorderPaint;

	/** The row under the live fold line is there, so it says what a call does. */
	const rowShows = (): boolean => foldRow && liveTailPlace(liveSettings) === "line";

	/** The row has words for the call that is written, or those that run. */
	let rowTells = false;

	/** Tells the row what that call does, or those. Between calls it keeps the last one's words. */
	function noteCalls(now: number): void {
		if (phase === "tool") rowTells = thinking.call(calls.written(pendingToolName, pendingToolArgs, callWritten, callArgsChars), callWritten);
		if (phase !== "run") return;
		const names = calls.names(now);
		// A script between two of its calls has no name: the row still says the last of them, if that had words.
		rowTells = thinking.call(calls.parts(now), true, names) || (names.length === 0 && thinking.saysCall);
	}

	/** Moves the wave and the count of tokens on to `now`. */
	function countTokens(now: number): void {
		rate = streamRate(rate, now, streamedChars);
		const target = Math.round(streamedChars / CHARS_PER_TOKEN);
		shownTokens = reduced ? target : smoothTokens(shownTokens, target, now - tokensAt);
		tokensAt += Math.floor(Math.max(0, now - tokensAt) / 50) * 50;
	}

	function runLine(now: number): RunLine {
		// They hold between two frames, as all motion does: each word that streams in redraws the line.
		if (frameIsDue()) countTokens(now);
		return { verb, phase, elapsedMs: now - lineStartedAt, phaseMs: now - phaseStartedAt,
			tokens: shownTokens, clockMs: now - lineStartedAt, reduced, waitingOnPeers: calls.waits(),
			...(phase === "run" ? { doing: calls.phrase(now) } : {}), told: rowShows() && (rowTells || now - phaseStartedAt < UNNAMED_CALL_MS),
			pendingTool: pendingToolName, pendingArgs: pendingToolArgs, thoughtMs, sinceThoughtMs: now - thoughtEndedAt,
			idleTokenMs: now - lastTokenAt, waveMs: rate.waveMs, tokensPerSecond: rate.rate, heldCall: phase === "tool" && callArgsChars === 0,
			...(foldLive ? { yields: true } : {}) };
	}

	function activeBorder(now: number, width: number, hiddenLineCount: number, paint: Paint): string {
		const model = runLine(now);
		const theme = currentContext!.ui.theme;
		return renderStatusDivider({
			status: renderRunStatus(model, theme),
			withoutTokens: renderRunStatus(model, theme, false),
			compactStatus: renderRunStatus(model, theme, false, true),
			elapsedMs: now - agentStartedAt,
			metrics,
			liveTps: liveTokensPerSecond(live, now),
			hiddenLineCount,
		}, width, paint("accent"));
	}

	function borderFingerprint(now: number, width: number): string {
		if (!linePaint) return "";
		if (wave) return waveBorder(now, width);
		const status = statusView(now);
		if (status) return statusBorder(status, now, width, 0, linePaint);
		if (active && currentContext) return activeBorder(now, width, 0, linePaint);
		return lastTotalElapsedMs === undefined ? "" : renderLastRunBorder(lastTotalElapsedMs, width, linePaint("accent"), 0, metrics);
	}

	function statusBorder(status: StatusView, now: number, width: number, hiddenLineCount: number, paint: Paint): string {
		// An idle status has no prompt total; only its left event clock belongs here.
		const colors = paint(status.style.tone);
		// Pi 0.99.2 owns retry countdown text. Do not put a second clock beside it.
		const countdown = status.kind === "retry" && /\bin\s+\d+(?:\.\d+)?s\b/.test(status.label);
		const clock = countdown ? "" : " " + colors.phase(formatElapsed(status.elapsedMs));
		const caption = colors.phase(status.spinner + " " + status.label) + clock + (status.detail ? colors.dim(" " + status.detail) : "");
		return renderStatusDivider({
			status: caption,
			withoutTokens: caption,
			elapsedMs: active ? now - agentStartedAt : undefined,
			metrics: active ? metrics : undefined,
			hiddenLineCount,
		}, width, colors);
	}

	/**
	 * The live thinking, or what a call after it does, for the row under a live folded line. It is there as long as
	 * that line is, whatever the status line says and before the first words too: a row that comes and goes moves
	 * all below it.
	 */
	function drawLiveRow(width: number): string[] {
		if (!linePaint || !active || runEnded || !currentContext || liveTailPlace(liveSettings) !== "line") return [];
		const now = performance.now();
		noteCalls(now);
		const line = thinking.line(width, currentContext.ui.theme, now, reduced);
		return line.length ? line : [""];
	}

	/**
	 * Only live thinking belongs at the end of the transcript. In folded mode it has its line there, and the row under it.
	 * The editor divider owns every status and sign-off animation.
	 */
	function drawThinkingTail(width: number): string[] {
		if (!linePaint || !active || runEnded || !currentContext) return [];
		const now = performance.now();
		if (liveTailPlace(liveSettings) !== "tail" || statusView(now)) return [];
		const lines = phase === "think" ? thinking.tail(width, currentContext.ui.theme, now, reduced) : [];
		return lines.length ? ["", ...lines] : [];
	}

	function waveBorder(now: number, width: number): string {
		if (!wave) return "";
		const glyph = renderPiWave(now - wave.at, wave.theme, width);
		return truncateToWidth(`─ ${glyph} ${wave.theme.fg("dim", "─".repeat(Math.max(0, width - 7)))}`, width, "");
	}

	function lastRunRow(lines: readonly string[], width: number, paint: Paint, hiddenLineCount: number): readonly string[] {
		// A recording borrows the idle row; the summary returns when it ends.
		if (lastTotalElapsedMs === undefined || topBorder?.peerActive) return lines;
		return [renderLastRunBorder(lastTotalElapsedMs, width, paint("accent"), hiddenLineCount, metrics), ...lines.slice(1)];
	}

	/**
	 * The editor divider owns status, metrics and the one elapsed clock.
	 * Voice uses the bottom border while this row is busy.
	 */
	function drawTopRow(lines: readonly string[], width: number, paint: Paint, editor: WrappedEditor): readonly string[] {
		// Pi draws the editor once it is mounted, so its place in Pi's layout is known by now.
		if (!tailRow.attached && activeTui) tailRow.attach(activeTui, editor, inTranscript(drawTail));
		const match = stripTerminalSequences(lines[0] ?? "").match(/↑\s*(\d+)/);
		const hiddenLineCount = match ? Number.parseInt(match[1] ?? "0", 10) : 0;
		const now = performance.now();
		if (wave && now - wave.at < PI_WAVE_MS) return [waveBorder(now, width), ...lines.slice(1)];
		const status = statusView(now);
		if (status) return [statusBorder(status, now, width, hiddenLineCount, paint), ...lines.slice(1)];
		if (active && currentContext) {
			paintedOver = true;
			return [activeBorder(now, width, hiddenLineCount, paint), ...lines.slice(1)];
		}
		return lastRunRow(lines, width, paint, hiddenLineCount);
	}

	pi.on("session_start", (_event, ctx) => {
		topBorder?.dispose();
		topBorder = new TopBorderLink(pi.events, "phase-spinner", () => activeTui?.requestRender());
		resetStatus();
		compaction = undefined;
		clearCompactionMeta();
		stop();
		foldLive = false;
		foldRow = false;
		transcriptWidth = undefined;
		withdrawRow?.();
		withdrawRow = ctx.mode === "tui" ? offerLiveRow(inTranscript(drawLiveRow)) : undefined;
		verbs = parseVerbs(readSection("phaseSpinner").verbs);
		const display = readSection("toolDisplay");
		reduced = display.motion === "reduced";
		liveSettings = { ...liveSettings, thinking: display.thinking ?? "tail" };
		tailRow.detach();
		const painter = (border: (text: string) => string): Paint => (tone) => {
			const thm = currentContext?.ui.theme ?? ctx.ui.theme;
			return {
				border,
				phase: (text) => thm.fg(tone, text),
				dim: (text) => thm.fg("dim", text),
				total: (text) => thm.fg("muted", text),
				warning: (text) => thm.fg("warning", text),
				error: (text) => thm.fg("error", text),
				measure: visibleWidth,
				truncate: (text, maxWidth) => truncateToWidth(text, maxWidth, ""),
			};
		};
		linePaint = painter((text) => text);
		editorSlot.install(ctx, (tui) => {
			activeTui = tui;
			return {
				render: (lines, width, editor) => drawTopRow(lines, width, painter((text) => editor.borderColor(text)), editor),
				onWorkingStatus: noteStatusIndicator,
				onEscape: () => { if (active && currentContext && !currentContext.isIdle()) cancelled = true; },
				onRenderError: (error) => operationalError(LOG_FILE, "phase-spinner", `top row render failed: ${errorText(error)}`),
			};
		});
		topBorder.hello();
	});

	pi.events?.on(DISPLAY_SETTINGS_EVENT, (value) => {
		const settings = value as (LiveSettings & { motion?: unknown }) | undefined;
		if (settings?.motion !== undefined) reduced = settings.motion === "reduced";
		if (reduced) cancelWave();
		liveSettings = { ...liveSettings, ...settings };
		restartFrames(ensureTimer);
		tick();
	});
	pi.events?.on(FOLD_LIVE_EVENT, (value) => {
		const told = value as { live?: unknown; row?: unknown } | undefined;
		const live = told?.live === true, row = live && told?.row === true;
		if (live === foldLive && row === foldRow) return;
		foldLive = live;
		foldRow = row;
		// Its words belong to that line: something else is the last thing now, or a new line starts with its own.
		if (!live && (reachedAgentEnd || phase !== "think")) thinking.clear();
		restartFrames(ensureTimer);
		tick();
	});
	pi.events?.on(CHAIN_STEP_EVENT, (note) => calls.step(note, performance.now()));
	pi.events?.on(WORKING_STATUS_EVENT, (value) => {
		const payload = value as { sessionId?: unknown; message?: unknown } | undefined;
		if (!payload || typeof payload !== "object") return;
		const currentSessionId = currentContext ? sessionIdOf(currentContext) : undefined;
		if (typeof payload.sessionId === "string" && currentSessionId !== undefined && payload.sessionId !== currentSessionId) return;
		const nextLabel = sanitizeWorkingStatus(payload.message);
		if (!active || !nextLabel) {
			if (!workingStatus) return;
			workingStatus = undefined;
			lastDrawing = undefined;
			if (active || statusIndicator || wave) ensureTimer();
			tick();
			return;
		}
		if (workingStatus?.label === nextLabel) return;
		workingStatus = { label: nextLabel, startedAt: workingStatus?.startedAt ?? performance.now() };
		lastDrawing = undefined;
		ensureTimer();
		tick();
	});
	pi.on("input", (event, ctx) => {
		if (compaction && !event.streamingBehavior && ctx.isIdle()) endCompaction(false);
		if (active && ctx.isIdle()) finishPrompt(ctx, false);
		else if (active) continuationPending = true;
		cancelWave();
	});
	pi.on("before_agent_start", (_event, ctx) => { if (active && ctx.isIdle()) finishPrompt(ctx, false); });
	// Later boundary handlers can request continuation without adding a queued message.
	pi.on("agent_before_settle", () => { continuationPending = true; });
	// Extensions' handlers run in load order, so this one starts the band before Cache Compaction's request.
	pi.on("session_before_compact", (event, ctx) => {
		if (event.reason === "overflow") continuationPending = true;
		const tokens = event.preparation?.tokensBefore;
		if (ctx.mode !== "tui" || typeof tokens !== "number") return;
		clearCompactionMeta();
		if (event.signal?.aborted) {
			compaction = undefined;
			lastDrawing = undefined;
			releaseTimer();
			activeTui?.requestRender();
			return;
		}
		compaction = startLive(event.reason, tokens, performance.now());
		compactionSession = sessionIdOf(ctx);
		compactionTheme = ctx.ui.theme;
		compactionContext = ctx;
		compactionSawBusy = !ctx.isIdle();
		const signal = event.signal;
		if (signal) {
			const onAbort = () => endCompaction(true);
			signal.addEventListener("abort", onAbort, { once: true });
			detachCompactionSignal = () => signal.removeEventListener("abort", onAbort);
		}
		ensureTimer();
	});
	pi.on("session_compact", () => endCompaction(false));
	pi.on("session_compact_failed", (event) => endCompaction(event.aborted === true));
	pi.events?.on(COMPACTION_PROGRESS_EVENT, (data) => {
		const progress = readProgress(data);
		if (!compaction || !progress || (compactionSession !== undefined && progress.sessionId !== compactionSession)) return;
		compaction = noteProgress(compaction, progress.text, progress.chars, performance.now());
	});
	pi.on("agent_start", (_event, ctx) => start(ctx));
	pi.on("turn_start", (_event, ctx) => setPhase("prep", ctx, "turn_start", true));
	pi.on("context", (_event, ctx) => setPhase("prep", ctx, "context", true));
	pi.on("before_provider_request", (_event, ctx) => {
		workingStatus = undefined;
		lastRequestAt = performance.now();
		lastTokenAt = lastRequestAt;
		metrics = updateRunMetrics(metrics, { type: "request", at: lastRequestAt });
		live = emptyLiveRate(lastRequestAt);
		announceBusy(lastRequestAt);
		setPhase("api", ctx, "before_provider_request", true);
	});
	pi.on("after_provider_response", (event, ctx) => setPhase("first_token", ctx, "after_provider_response", true, { status: event.status }));
	pi.on("message_start", (event, ctx) => {
		if (event.message.role === "assistant") setPhase("first_token", ctx, "message_start", true);
	});
	pi.on("message_update", (event, ctx) => {
		if (event.message.role !== "assistant") return;
		const streamEvent = event.assistantMessageEvent;
		const eventType = streamEvent.type;
		// The model works again: another extension's label for the wait is over, though this block may have no text yet.
		if (eventType.endsWith("_start")) workingStatus = undefined;
		if ("delta" in streamEvent && typeof streamEvent.delta === "string" && eventType.endsWith("_delta")) {
			streamedChars += streamEvent.delta.length;
			lastTokenAt = performance.now();
			if (workingStatus) workingStatus = undefined;
			if (live) live = noteArrival(live, lastTokenAt, streamEvent.delta.length);
		}
		metrics = updateRunMetrics(metrics, {
			type: "delta", at: performance.now(), kind: eventType,
			delta: "delta" in streamEvent ? streamEvent.delta : undefined,
		});
		if (eventType === "thinking_end") setPhase("prep", ctx, eventType);
		else if (eventType.startsWith("thinking_")) {
			const text = thinkingRuns(event.message.content).at(-1) ?? thinking.text + ("delta" in streamEvent ? streamEvent.delta : "");
			thinking.arrive(text, performance.now(), reduced);
			setPhase("think", ctx, eventType);
		}
		else if (eventType.startsWith("text_")) {
			// The reply's own words take over from the thought behind them.
			if (streamEvent.type === "text_delta" && streamEvent.delta.trim()) thinking.clear();
			setPhase("text", ctx, eventType);
		}
		else if (eventType.startsWith("toolcall_")) {
			callWritten = eventType === "toolcall_end";
			if (eventType === "toolcall_start") callArgsChars = 0;
			else if (eventType === "toolcall_delta" && "delta" in streamEvent && typeof streamEvent.delta === "string") callArgsChars += streamEvent.delta.length;
			// A provider may send the arguments only in the call's end; after it, silence is a stall again.
			else if (eventType === "toolcall_end") callArgsChars = Math.max(callArgsChars, 1);
			const call = latestToolCall(event.message);
			pendingToolName = call?.name;
			pendingToolArgs = call?.arguments;
			setPhase("tool", ctx, eventType);
		}
	});
	pi.on("message_end", (event, ctx) => {
		if (event.message.role === "assistant") endReason = event.message.stopReason;
		if (event.message.role !== "assistant") return;
		live = undefined;
		if (phase === "think") setPhase("prep", ctx, "thinking_finished");
		// Whole-request throughput includes initial wait and final stream metadata.
		// usage.output already includes reasoning tokens; do not add them again.
		metrics = updateRunMetrics(metrics, {
			type: "end", at: performance.now(),
			output: event.message.usage?.output, stopReason: event.message.stopReason,
		});
		debugState("message_end", ctx, performance.now(), { stopReason: event.message.stopReason });
		tick();
	});
	pi.on("tool_execution_start", (event, ctx) => {
		workingStatus = undefined;
		calls.start(event.toolCallId, event.toolName, event.args, (event as { parentToolCallId?: string }).parentToolCallId);
		setPhase("run", ctx, "tool_execution_start", true, { tool: event.toolName });
	});
	// A call's last output can arrive after its end; by then the model may think already.
	pi.on("tool_execution_update", (event, ctx) => {
		if (calls.has(event.toolCallId)) setPhase("run", ctx, "tool_execution_update");
	});
	pi.on("tool_execution_end", (event, ctx) => {
		calls.end(event.toolCallId);
		if (calls.size === 0) workingStatus = undefined;
		setPhase(calls.size > 0 ? "run" : "prep", ctx, "tool_execution_end", true, {
			tool: event.toolName,
			isError: event.isError,
		});
	});
	onTurnEnd(pi, (_event, ctx) => {
		if (calls.size === 0) {
			workingStatus = undefined;
			setPhase("prep", ctx, "turn_end", true);
		}
	});
	pi.on("agent_end", (_event, ctx) => {
		debugState("agent_end", ctx);
		// Under a line that is still live the thought stays, and goes with it.
		if (!foldLive) thinking.clear();
		reachedAgentEnd = true;
		continuationPending ||= (endReason !== "stop" && endReason !== "toolUse") || ctx.hasPendingMessages();
		if (cancelled || endReason === "aborted") finishPrompt(ctx);
	});
	pi.on("agent_settled", (_event, ctx) => {
		debugState("agent_settled", ctx);
		if (compaction) endCompaction(false);
		if (ctx.isIdle()) finishPrompt(ctx);
	});
	pi.on("session_shutdown", (_event, ctx) => {
		if (active) debugState("session_shutdown", ctx);
		liveSettings = { ...liveSettings, hidesLiveThinking: false };
		compaction = undefined;
		clearCompactionMeta();
		resetStatus();
		stop();
		tailRow.detach();
		withdrawRow?.();
		withdrawRow = undefined;
		linePaint = undefined;
		topBorder?.dispose();
		topBorder = undefined;
		activeTui = undefined;
		editorSlot.restore(ctx);
	});
}
