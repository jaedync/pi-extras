import { delay } from './async.js';
import { KagiError } from './errors.js';
import { MAX_HOLD_MS, TURN_MS, TURNS_KEPT, type Hold, type HoldCode, type Turns } from './turns.js';

/** Time source and sleep, injectable so a test can run an hour of waiting at once. */
export interface PacerClock {
  now: () => number;
  wait: (ms: number, signal: AbortSignal) => Promise<void>;
}

export const REAL_CLOCK: PacerClock = { now: Date.now, wait: delay };

/** How many searches of one agent are under way at once; the others wait in the order they came. */
export class SearchSlots {
  private active = 0;
  private waiters: Array<() => void> = [];
  private readonly size: number;

  constructor(size: number) { this.size = size; }

  /** Waits for a place; the returned function frees it exactly once. */
  async acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) throw new KagiError('cancelled');
    if (this.active < this.size) this.active++;
    else {
      await new Promise<void>((resolve, reject) => {
        const grant = () => { signal.removeEventListener('abort', abort); resolve(); };
        const abort = () => { this.waiters = this.waiters.filter(waiter => waiter !== grant); reject(new KagiError('cancelled')); };
        this.waiters = [...this.waiters, grant];
        signal.addEventListener('abort', abort, { once: true });
      });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const [next, ...rest] = this.waiters;
      this.waiters = rest;
      // Hand the place straight to the next waiter so a new arrival cannot take it first.
      if (next) next(); else this.active--;
    };
  }
}

/** Who asks for a turn: the login, since when it waits, and whether a person waits for it. */
export interface Asker { readonly id: string; readonly since: number; readonly first: boolean }

/** A new search tries for a turn this long after it began. The longer it has waited, the sooner it tries, so the oldest gets it. */
const NEWEST_MS = 1_000;
const OLDEST_MS = 20;
const AGE_MS = 180_000;

const triesAfter = ({ since, first }: Asker, now: number): number =>
  (first ? 0 : OLDEST_MS + (NEWEST_MS - OLDEST_MS) * Math.exp(-Math.max(0, now - since) / AGE_MS));

/** The first wait after a refusal that names no time; each refusal in a row doubles it. */
const HOLD_MS: Readonly<Record<HoldCode, number>> = { rate: 60_000, challenge: 900_000, auth: 600_000 };
/** A search waits out a rate limit up to this long (never below HOLD_MS.rate). When it takes longer, the agent hears the time and goes on with other work. */
const WAITED_OUT_MS = 120_000;

/** The machine's line: each request to Kagi, of any agent in any process, waits here for its turn. */
export class TurnLine {
  private readonly turns: Turns;
  private readonly clock: PacerClock;

  constructor(turns: Turns, clock: PacerClock = REAL_CLOCK) {
    this.turns = turns;
    this.clock = clock;
  }

  /** Resolves when the asker may send one request. `onWait` runs once, when that is not at once. */
  async turn(asker: Asker, signal: AbortSignal, onWait?: () => void): Promise<void> {
    for (let waited = false; ; waited = true) {
      if (signal.aborted) throw new KagiError('cancelled');
      const wait = this.ask(asker);
      if (wait === 0) return;
      if (!waited) onWait?.();
      await this.clock.wait(wait, signal);
    }
  }

  /** 0 when the asker has a turn, else how long until it asks again. */
  private ask(asker: Asker): number {
    const now = this.clock.now();
    const hold = this.held(asker.id);
    if (hold && now < hold.until) {
      if (hold.code !== 'rate' || hold.until - now > WAITED_OUT_MS) throw new KagiError(hold.code, hold.until);
      return hold.until - now + triesAfter(asker, now);
    }
    const turn = Math.floor(now / TURN_MS);
    // After a hold only new turns count: the ones that nobody took during it would all go at once.
    const free = Math.max(turn - TURNS_KEPT, hold ? Math.ceil(hold.until / TURN_MS) : 0);
    // While others wait they take each turn as it comes, so an older one is free only when nobody does.
    for (let old = free; old < turn; old++) if (this.turns.take(old)) return 0;
    const tries = turn * TURN_MS + triesAfter(asker, now);
    if (now < tries) return tries - now;
    if (free <= turn && this.turns.take(turn)) return 0;
    return (turn + 1) * TURN_MS + triesAfter(asker, now) - now;
  }

  private held(id: string): Hold | undefined {
    const hold = this.turns.hold();
    return hold?.id === id && hold.until - this.clock.now() <= MAX_HOLD_MS ? hold : undefined;
  }

  /** Kagi refused a request that was sent at `sentAt`: nobody asks again before the time returned. */
  refused(id: string, code: HoldCode, sentAt: number, retryAfterMs = 0): number {
    const now = this.clock.now();
    const last = this.held(id);
    // Requests that were under way together are refused together: that is one refusal.
    const same = last?.code === code && sentAt < last.until;
    const tries = last?.code === code ? Math.max(1, last.tries + (same ? 0 : 1)) : 1;
    const own = same ? last.until : now + HOLD_MS[code] * 2 ** (tries - 1);
    const until = Math.min(now + MAX_HOLD_MS, Math.max(own, now + retryAfterMs));
    // The answer to a request from before the hold changes nothing about a longer one.
    if (last && last.until > until) return last.until;
    this.turns.setHold({ code, id, until, tries });
    return until;
  }

  /** Kagi answered a request that was sent at `sentAt`: the next refusal is a first one. The hold's end stays, since the turns that passed during it are gone. */
  answered(id: string, sentAt: number): void {
    const hold = this.held(id);
    if (hold && hold.tries > 0 && sentAt >= hold.until) this.turns.setHold({ ...hold, tries: 0 });
  }
}
