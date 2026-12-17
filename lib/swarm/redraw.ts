/**
 * One gate for every redraw the swarm asks of Pi's terminal (M2): the band
 * line, the /swarm view and its spinners together ask at most once each
 * REDRAW_MS, 8 times a second. A request inside the interval waits for its
 * end and is merged with any others; none is lost.
 */

export const REDRAW_MS = 125;

export interface GateTimers {
	set(fn: () => void, ms: number): unknown;
	clear(handle: unknown): void;
}

const REAL: GateTimers = {
	set: (fn, ms) => { const timer = setTimeout(fn, ms); timer.unref?.(); return timer; },
	clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export class RedrawGate {
	private target: (() => void) | undefined;
	private last = Number.NEGATIVE_INFINITY;
	private waiting: unknown;
	private readonly now: () => number;
	private readonly timers: GateTimers;

	constructor(now: () => number = Date.now, timers: GateTimers = REAL) {
		this.now = now;
		this.timers = timers;
	}

	/** What a redraw calls: the terminal's requestRender, once a component has one. */
	bind(target: (() => void) | undefined): void {
		this.target = target;
	}

	request(): void {
		if (!this.target || this.waiting !== undefined) return;
		const wait = this.last + REDRAW_MS - this.now();
		if (wait <= 0) return this.fire();
		this.waiting = this.timers.set(() => { this.waiting = undefined; this.fire(); }, wait);
	}

	dispose(): void {
		if (this.waiting !== undefined) this.timers.clear(this.waiting);
		this.waiting = undefined;
		this.target = undefined;
	}

	private fire(): void {
		this.last = this.now();
		this.target?.();
	}
}
