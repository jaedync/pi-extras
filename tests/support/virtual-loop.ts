/**
 * An event loop on virtual time for tests of the shared frame clock: timers, performance.now and the loop's
 * busy share all follow `now`, and a stall holds the thread the way real work does. A timer that comes due in
 * a stall fires once when it ends, as Node's does.
 */
import { performance } from "node:perf_hooks";
import type { TestContext } from "node:test";

interface Timer { at: number; readonly ms: number; readonly fn: () => void }

export class VirtualLoop {
	now = 1_000;
	/** How far the clock moves each time it is read: real time goes on while a row is drawn. */
	readMs = 0;
	/** Timers created, for tests of how often the clock arms one. */
	armed = 0;
	private busyMs = 0;
	private readonly timers = new Map<object, Timer>();

	constructor(t: TestContext) {
		const { setInterval, clearInterval } = globalThis;
		globalThis.setInterval = ((fn: () => void, ms: number) => {
			const handle = { unref() {}, ref() {} };
			this.armed++;
			this.timers.set(handle, { at: this.now + ms, ms, fn });
			return handle;
		}) as unknown as typeof setInterval;
		globalThis.clearInterval = ((handle?: object) => { if (handle) this.timers.delete(handle); }) as typeof clearInterval;
		t.after(() => { globalThis.setInterval = setInterval; globalThis.clearInterval = clearInterval; });
		t.mock.method(performance, "now", () => (this.now += this.readMs));
		type Use = { idle: number; active: number };
		// As Node's: the use so far, since `one`, or from `two` to `one`.
		t.mock.method(performance, "eventLoopUtilization", (one?: Use, two?: Use) => {
			const here = { active: this.busyMs, idle: this.now - this.busyMs };
			const [to, from] = two ? [one!, two] : [here, one];
			const active = to.active - (from?.active ?? 0), idle = to.idle - (from?.idle ?? 0);
			return { active, idle, utilization: active + idle > 0 ? active / (active + idle) : 0 };
		});
	}

	/** The thread does `ms` of work: time passes, and no timer fires. */
	stall(ms: number): void {
		this.now += ms;
		this.busyMs += ms;
	}

	/** Lets `ms` pass, firing each timer that comes due, `late` after its time. */
	run(ms: number, late: () => number = () => 0): void {
		const end = this.now + ms;
		for (;;) {
			const next = [...this.timers.values()].sort((a, b) => a.at - b.at)[0];
			if (!next || next.at > end) break;
			this.now = Math.max(this.now, next.at) + late();
			next.at = this.now + next.ms;
			next.fn();
		}
		this.now = Math.max(this.now, end);
	}

	get pending(): number {
		return this.timers.size;
	}
}

/** Numbers from 0 to 1, the same for the same seed. */
export function seeded(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
		return state / 2 ** 32;
	};
}
