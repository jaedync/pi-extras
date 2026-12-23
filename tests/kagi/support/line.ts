import type { Hold, Turns } from '../../../lib/kagi/turns.js';

/** Turns without end, for tests of what a search does once it may go; it keeps a hold as the real ones do. */
export class FreeTurns implements Turns {
  private held?: Hold;
  take(): boolean { return true; }
  hold(): Hold | undefined { return this.held; }
  setHold(hold: Hold): void { this.held = hold; }
}

/** A clock that jumps to the next timer once everything under way has settled, so an hour of waiting takes milliseconds. */
export class SimClock {
  time: number;
  private timers: Array<{ at: number; order: number; go: () => void }> = [];
  private order = 0;
  constructor(time = 1_000_000_000) { this.time = time; }
  now = (): number => this.time;
  wait = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('aborted'));
    const timer = { at: this.time + Math.max(0, ms), order: this.order++, go: resolve };
    signal.addEventListener('abort', () => { this.timers = this.timers.filter(other => other !== timer); reject(new Error('aborted')); }, { once: true });
    this.timers.push(timer);
  });
  /** Runs until `done` settles, or `limitMs` of its own time have passed. */
  async run<T>(done: Promise<T>, limitMs = 24 * 3_600_000): Promise<T> {
    let settled = false;
    const mark = () => { settled = true; };
    done.then(mark, mark);
    const end = this.time + limitMs;
    while (true) {
      await new Promise(resolve => setImmediate(resolve));
      if (settled) return done;
      const next = this.timers.reduce<typeof this.timers[number] | undefined>((first, timer) => (!first || timer.at < first.at || (timer.at === first.at && timer.order < first.order) ? timer : first), undefined);
      if (!next) continue;
      if (next.at > end) throw new Error(`still waiting after ${limitMs} ms`);
      this.timers = this.timers.filter(timer => timer !== next);
      this.time = Math.max(this.time, next.at);
      next.go();
    }
  }
}
