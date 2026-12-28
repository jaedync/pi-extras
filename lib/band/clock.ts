/**
 * One timer for every animated row, and the pace it keeps when Pi is short of time.
 *
 * Every animation in pi-extras (bands, the phase spinner, the jobs widget, the voice row, popups) ticks off
 * one shared grid. Pi redraws the whole screen for each render request that isn't merged with another, so
 * timers of the same rate running out of step would each cost a full redraw.
 *
 * The grid is real time (`performance.now`), not a count of ticks. A stall loses frames, and the first frame
 * after it stands for all of them: nothing is made up for in a burst, a slow animation keeps its beat, and the
 * next frame is back on the grid. Loops draw from `motionTime`, one clock that all of them share and only a frame
 * moves, by the wait that was planned for it: after a freeze they go on from the drawing they stopped at, where
 * real time would throw them to any point of the loop. Clocks and progress show real time.
 *
 * The pace has four cadences, each twice the one before it. Late frames or a busy loop slow it down at once;
 * only a stretch of calm speeds it up, one step at a time. A slower cadence costs less of the CPU that Pi needs
 * and fewer bytes on a slow link, and an even slow beat looks better than an uneven fast one.
 */
import { performance } from "node:perf_hooks";

/** Fast enough for motion to read as smooth: at 120 a spinner's glyphs skip steps and it looks slow. */
export const FRAME_MS = 60;
/**
 * Every rate is a whole number of frames: a faster request (a 40ms sweep)
 * ticks once a frame, and a slower one on the same
 * grid. So the screen redraws at most 1000 / FRAME_MS times a second
 * (16.7) however many animations run, and never between two frames.
 */
export const FRAME_QUANTUM_MS = FRAME_MS;
/** Sixteen frames: about once a second, on the frame grid. */
export const REDUCED_FRAME_MS = 16 * FRAME_MS;

/** Smooth, loaded, heavily loaded, stalling. Loops last a whole number of the slowest, so it shows their key drawings. */
export const CADENCE_MS = [FRAME_MS, 2 * FRAME_MS, 4 * FRAME_MS, 8 * FRAME_MS] as const;
export type MotionTier = 0 | 1 | 2 | 3;
/** From this tier up, light holds still (shimmers, sweeps, pulses): shapes and clocks alone say that work goes on. */
export const STILL_LIGHT_TIER: MotionTier = 2;

/** How one frame went. */
export interface FrameHealth {
	/** Time since the frame before it. */
	readonly spanMs: number;
	/** How long after its time it came. */
	readonly lateMs: number;
	/** The share of the span the event loop was busy, from 0 to 1: Pi's own drawing counts here. */
	readonly busy: number;
}

export interface Pace {
	readonly tier: MotionTier;
	/** The loop's busy share over about the last second. */
	readonly load: number;
	/** Calm time gathered toward the next step up. */
	readonly calmMs: number;
	/** Calm time that step needs. */
	readonly holdMs: number;
	/** Time since the last step up. */
	readonly sinceRiseMs: number;
}

/** A frame this late lost at least one after it; at a slow cadence, three quarters of a beat. */
const SLIP_MS = 1.5 * FRAME_MS;
const SLIP_SHARE = 0.75;
/** A frame less late than this counts as calm. */
const CALM_LATE_MS = FRAME_MS / 2;
/** A loop busier than this has no room for frames. */
const OVERLOAD = 0.7;
/** One step up can at most double what drawing costs, so from under this a rise can't overload the loop by itself. */
const CALM_LOAD = 0.3;
/** Above that it may, or the load may be other work: calm time counts a quarter, and the pace tries the step later. */
const UNSURE_CALM = 0.25;
const LOAD_SMOOTH_MS = 1_000;
const HOLD_MS = 2_400;
const HOLD_MAX_MS = 8 * HOLD_MS;

/** Where every run of animations begins. */
export const CALM_START: Pace = { tier: 0, load: 0, calmMs: 0, holdMs: HOLD_MS, sinceRiseMs: Number.POSITIVE_INFINITY };

const toTier = (value: number): MotionTier => Math.min(3, Math.max(0, value)) as MotionTier;

/** Slips alone go down to here: between them the loop is free, and motion slower still would save it nothing. */
const SLIP_TIER: MotionTier = 2;

/** The pace after one more frame: down a tier for a slip or an overload, up a tier after a calm hold. */
export function nextPace(pace: Pace, frame: FrameHealth): Pace {
	const spanMs = Math.max(0, frame.spanMs);
	const load = pace.load + (frame.busy - pace.load) * (1 - Math.exp(-spanMs / LOAD_SMOOTH_MS));
	const sinceRiseMs = pace.sinceRiseMs + spanMs;
	const slipped = frame.lateMs >= Math.max(SLIP_MS, SLIP_SHARE * CADENCE_MS[pace.tier]);
	const overloaded = load > OVERLOAD;
	if (slipped || overloaded) {
		// A rise that fails at once was too early, so the next one waits twice as long.
		const holdMs = sinceRiseMs < HOLD_MS ? Math.min(HOLD_MAX_MS, 2 * pace.holdMs) : pace.holdMs;
		const tier = overloaded ? toTier(pace.tier + 1) : toTier(Math.max(pace.tier, Math.min(SLIP_TIER, pace.tier + 1)));
		return { tier, load: overloaded ? (OVERLOAD + CALM_LOAD) / 2 : load, calmMs: 0, holdMs, sinceRiseMs: Number.POSITIVE_INFINITY };
	}
	// Between calm and trouble nothing is gained or lost: noise alone moves the pace neither way.
	const calmMs = pace.calmMs + (frame.lateMs < CALM_LATE_MS ? spanMs * (load < CALM_LOAD ? 1 : UNSURE_CALM) : 0);
	if (calmMs < pace.holdMs) return { ...pace, load, calmMs, sinceRiseMs };
	if (pace.tier > 0) return { ...pace, tier: toTier(pace.tier - 1), load, calmMs: 0, sinceRiseMs: 0 };
	return { ...pace, load, calmMs: 0, holdMs: Math.max(HOLD_MS, pace.holdMs / 2), sinceRiseMs };
}

/** The tier that `PI_EXTRAS_MOTION_CADENCE` holds (60, 120, 240 or 480 ms); undefined leaves the clock to itself. */
export function paceSetting(value: string | undefined): MotionTier | undefined {
	const at = CADENCE_MS.findIndex((ms) => String(ms) === value?.trim());
	return at < 0 ? undefined : toTier(at);
}

export interface Timers {
	setInterval(fn: () => void, ms: number): unknown;
	clearInterval(timer: unknown): void;
}

/** `frames` between two calls when nothing is slow, and the grid line of the last one. */
interface Subscriber { readonly fn: () => void; readonly frames: number; readonly line: number }
type LoopUse = ReturnType<typeof performance.eventLoopUtilization>;
interface Ticker {
	readonly subscribers: Map<symbol, Subscriber>;
	timer: ReturnType<typeof setInterval> | undefined;
	/** Time between two ticks now. */
	period?: number;
	/** What the timer was last armed for: `period`, but for the way back to the grid after a late tick. */
	armedMs: number;
	/** When grid line 0 was. */
	epoch: number;
	/** The callbacks run now; the timer is armed once they are done. */
	ticking: boolean;
	/** The grid lines of the last tick and the next. */
	line: number;
	due: number;
	/** Motion so far, in frames, and what the next tick adds to it: the frames it was to wait, whatever it waits. */
	motion: number;
	advance: number;
	/** When the pace last took in how the loop does, in grid lines. */
	gauged: number;
	pace: Pace;
	fixed: MotionTier | undefined;
	use?: LoopUse;
	failures?: number;
	lastFailure?: string;
}

// On globalThis because each extension loads its own copy of this module; the shape is versioned so an older copy never shares a different one.
const TICKER = Symbol.for("pi-extras.frame-ticker.v7");

function ticker(): Ticker {
	const global = globalThis as Record<symbol, Ticker | undefined>;
	return (global[TICKER] ??= { subscribers: new Map(), timer: undefined, ticking: false, armedMs: 0, epoch: 0, line: Number.NEGATIVE_INFINITY, due: 0, motion: 0, advance: 0, gauged: 0, pace: CALM_START, fixed: undefined });
}

/** How far the clock has slowed down; 0 while nothing moves. */
export const motionTier = (): MotionTier => { const shared = ticker(); return shared.timer ? shared.pace.tier : 0; };
/** Light holds still at this pace. */
export const lightIsStill = (): boolean => motionTier() >= STILL_LIGHT_TIER;

const gcd = (a: number, b: number): number => b ? gcd(b, a % b) : a;
const onCadence = (frames: number, cadence: number): number => Math.ceil(frames / cadence) * cadence;
/** Now, in grid lines. A timer never fires before its time, so a clock that says it did stood still (a test) or rounds. */
const gridNow = (shared: Ticker, atLeast: number): number => Math.max(atLeast, (performance.now() - shared.epoch) / FRAME_MS);
/** Nothing moved for this many lines, a beat: what moves next starts afresh. So it does when time went back (a test's). */
const REST_LINES = 8;
const rested = (shared: Ticker, now: number): boolean => !shared.timer && (now - shared.line > REST_LINES || now < shared.line - 1);
/**
 * Where every loop is now: the time that motion has had, in whole frames. Only a frame moves it, so a redraw that Pi
 * makes in between for its own reasons (a token, a key) shows the same drawings and rewrites none of their rows.
 * While nothing moves it is `ms`, the caller's own time. With frames it can't be: a caller read its clock a moment
 * ago, some read one of whole milliseconds, and some count from their own start, so a loop on the edge of its next
 * drawing would flip back and forth between the two.
 */
export function motionTime(ms: number): number {
	const shared = ticker();
	return rested(shared, (performance.now() - shared.epoch) / FRAME_MS) ? ms : shared.motion * FRAME_MS;
}
/** No frame holds what is drawn now: one is being drawn, the next one is late, or none comes. What a frame counts moves then. */
export function frameIsDue(): boolean {
	const shared = ticker();
	return !shared.timer || shared.ticking || (performance.now() - shared.epoch) / FRAME_MS >= shared.due;
}
const cadenceOf = (shared: Ticker): number => CADENCE_MS[shared.pace.tier] / FRAME_MS;
/** The grid that all subscribers fit on at this pace, in lines. */
function stepOf(shared: Ticker): number | undefined {
	const cadence = cadenceOf(shared);
	return shared.subscribers.size ? [...shared.subscribers.values()].map((entry) => onCadence(entry.frames, cadence)).reduce(gcd) : undefined;
}
/** The first line of the grid from `earliest` on. */
const lineFrom = (earliest: number, step: number): number => Math.ceil(earliest / step - 1e-6) * step;

/** Arms the timer for line `due`. `firedAt` is when it last fired, if it did. */
function arm(shared: Ticker, now: number, due: number, firedAt?: number): void {
	shared.due = due;
	// Rounded up: a frame before its line would draw the step before it twice.
	const waitFrom = (at: number): number => Math.max(1, Math.ceil((due - at) * FRAME_MS - 1e-6));
	// Node counts a repeat from when the timer fired, so one that comes round on the line by itself is left alone.
	if (shared.timer && firedAt !== undefined && waitFrom(firedAt) === shared.armedMs) return;
	const waitMs = waitFrom(now);
	if (shared.timer) clearInterval(shared.timer);
	shared.armedMs = waitMs;
	shared.timer = setInterval(() => tick(shared), waitMs);
	shared.timer.unref?.();
}

function halt(shared: Ticker): void {
	// The rest is counted from here.
	shared.line = gridNow(shared, shared.line);
	if (shared.timer) clearInterval(shared.timer);
	shared.timer = undefined;
	shared.period = undefined;
	shared.use = undefined;
}

/** Fits the timer to who is subscribed now. */
function refreshTicker(shared: Ticker): void {
	if (shared.ticking) return;
	let step = stepOf(shared);
	if (step === undefined) return halt(shared);
	const period = shared.timer ? shared.period : undefined;
	if (period === step * FRAME_MS) return;
	const now = gridNow(shared, shared.line);
	// The slow timer can't be late for a stall that ended before its line; a frame that is late already tells of its own.
	if (period !== undefined && period > step * FRAME_MS && now < shared.due) {
		gauge(shared, now);
		step = stepOf(shared) ?? step;
	}
	shared.period = step * FRAME_MS;
	const next = lineFrom(now + step / 2, step);
	// Who joins a slow animation takes motion on from where it is, by one of its own frames, not by the whole slow wait.
	shared.advance = shared.timer ? Math.min(shared.advance, step) : step;
	// A frame already due keeps its line: whoever comes or goes, it isn't put off, and a stall is still seen as one.
	arm(shared, now, shared.timer ? Math.min(shared.due, next) : next);
}

/** The loop's busy share since the last tick; 0 when the loop's own clock did not run along (timers of a test). */
function busyShare(shared: Ticker, spanMs: number): number {
	const use = performance.eventLoopUtilization();
	const since = shared.use ? performance.eventLoopUtilization(use, shared.use) : undefined;
	shared.use = use;
	return since && since.active + since.idle > spanMs / 2 ? since.utilization : 0;
}

/**
 * Takes into the pace how the loop did since the last time. With no frame to be late, the busy share says it: a loop
 * with no room for frames would have held one up for as long as it was busy.
 */
function gauge(shared: Ticker, now: number, lateMs?: number): void {
	const spanMs = Math.max(0, now - shared.gauged) * FRAME_MS, busy = busyShare(shared, spanMs);
	shared.gauged = now;
	if (shared.fixed !== undefined) return;
	shared.pace = nextPace(shared.pace, { spanMs, lateMs: lateMs ?? (busy > OVERLOAD ? busy * spanMs : 0), busy });
}

function tick(shared: Ticker): void {
	const now = gridNow(shared, shared.due);
	gauge(shared, now, (now - shared.due) * FRAME_MS);
	const cadence = cadenceOf(shared), line = Math.floor(now + 1e-6);
	shared.line = line;
	shared.motion += shared.advance;
	shared.ticking = true;
	let drew = false;
	for (const [id, entry] of [...shared.subscribers]) {
		if (shared.subscribers.get(id) !== entry) continue;
		const frames = onCadence(entry.frames, cadence);
		if (Math.floor(line / frames) <= Math.floor(entry.line / frames)) continue;
		shared.subscribers.set(id, { ...entry, line });
		drew = true;
		try { entry.fn(); } catch (error) {
			// Keep the owner's handle alive so transient failures recover. Console output would corrupt Pi's screen.
			shared.failures = Math.min(Number.MAX_SAFE_INTEGER, (shared.failures ?? 0) + 1);
			shared.lastFailure = error instanceof Error ? error.name.replace(/[^\w.-]/g, "").slice(0, 80) : "NonErrorThrow";
		}
	}
	shared.ticking = false;
	const step = stepOf(shared);
	if (step === undefined) return halt(shared);
	shared.period = step * FRAME_MS;
	// Half a step after a frame at least, so two never crowd.
	const after = gridNow(shared, now), due = lineFrom(Math.max(now + (drew ? step / 2 : 0.5), after), step);
	// The callbacks took time too, and whole frames of it are lost to motion as a stall's are.
	shared.advance = due - line - Math.floor(after - now + 1e-6);
	arm(shared, after, due, now);
}

/** Gets an empty ticker ready for its first subscriber. */
function begin(shared: Ticker): void {
	const at = performance.now(), fresh = rested(shared, (at - shared.epoch) / FRAME_MS);
	shared.epoch = at;
	shared.line = 0;
	shared.gauged = 0;
	// The loop's use counts from here, so that the first look at it has a span.
	shared.use = performance.eventLoopUtilization();
	// One line that settles as the next one starts is a single run of motion: it goes on, at the pace it had.
	if (!fresh) return;
	shared.motion = 0;
	shared.fixed = paceSetting(process.env.PI_EXTRAS_MOTION_CADENCE);
	shared.pace = shared.fixed === undefined ? CALM_START : { ...CALM_START, tier: shared.fixed };
}

/** Calls `fn` on the shared grid, every `ms` rounded up to whole frames, or slower while the clock has slowed down. */
export function everyFrame(fn: () => void, ms = FRAME_MS): () => void {
	const shared = ticker(), id = Symbol("frame");
	if (shared.subscribers.size === 0 && !shared.ticking) begin(shared);
	const frames = Math.max(1, Math.ceil((Number.isFinite(ms) ? ms : FRAME_MS) / FRAME_QUANTUM_MS));
	const line = Math.floor(gridNow(shared, shared.line) + 1e-6);
	// Who joins while a frame is overdue is in that frame.
	shared.subscribers.set(id, { fn, frames, line: shared.timer ? Math.min(line, shared.due - 1) : line });
	refreshTicker(shared);
	return () => { if (shared.subscribers.delete(id)) refreshTicker(shared); };
}

const systemTimers: Timers = {
	setInterval: (fn, ms) => everyFrame(fn, ms),
	clearInterval: (stop) => (stop as () => void)(),
};

export class AnimationClock {
	private readonly timers: Timers;
	private readonly subscribers = new Set<() => void>();
	private timer: unknown;
	private reduced = false;

	constructor(timers: Timers = systemTimers) {
		this.timers = timers;
	}

	/** Calls `tick` on every frame until the returned function is called. */
	add(tick: () => void): () => void {
		const entry = () => tick();
		this.subscribers.add(entry);
		this.ensure();
		return () => {
			this.subscribers.delete(entry);
			if (this.subscribers.size === 0) this.halt();
		};
	}

	setReduced(reduced: boolean): void {
		if (this.reduced === reduced) return;
		this.reduced = reduced;
		if (this.timer !== undefined) {
			this.halt();
			this.ensure();
		}
	}

	get size(): number {
		return this.subscribers.size;
	}

	stop(): void {
		this.subscribers.clear();
		this.halt();
	}

	private ensure(): void {
		if (this.timer !== undefined || this.subscribers.size === 0) return;
		this.timer = this.timers.setInterval(() => {
			for (const tick of [...this.subscribers]) {
				try {
					tick();
				} catch {
					// A row that fails to redraw must not stop the others.
				}
			}
		}, this.reduced ? REDUCED_FRAME_MS : FRAME_MS);
	}

	private halt(): void {
		if (this.timer === undefined) return;
		this.timers.clearInterval(this.timer);
		this.timer = undefined;
	}
}
