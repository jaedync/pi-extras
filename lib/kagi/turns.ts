/**
 * The turns of the machine's one line for Kagi searches. Every agent has a
 * search client of its own, in one Pi process or in several, and they all use
 * the same Kagi subscription, so none of them can keep the pace alone. Time is
 * cut into turns of two seconds, and each turn is a file that only one of them
 * can create: whoever creates it may send one request. There is no lock that a
 * process could leave behind when it dies.
 *
 * `hold.json` beside the turns says that Kagi refused, and until when nobody
 * asks it again. The files hold no query, result or credential.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** One request each two seconds: 30 a minute, whatever number of agents ask. */
export const TURN_MS = 2_000;
/** Turns that nobody took stay free this long, so a batch after a quiet spell starts at once. */
export const TURNS_KEPT = 6;
/** A turn this far from the one just taken is of no use to anybody: its file goes. */
const TURNS_FILED = 60;
/** No hold lasts longer; a file that says so is of a clock that was wrong. */
export const MAX_HOLD_MS = 3_600_000;

export type HoldCode = 'rate' | 'challenge' | 'auth';
const HOLD_CODES: readonly string[] = ['rate', 'challenge', 'auth'];

/** Kagi refused the login `id` (a short hash of the credential) `tries` times in a row, 0 once it has answered again: nobody asks before `until`. */
export interface Hold { readonly code: HoldCode; readonly id: string; readonly until: number; readonly tries: number }

export interface Turns {
  /** Whether the caller has the turn now; true for one caller only. */
  take(turn: number): boolean;
  hold(): Hold | undefined;
  setHold(hold: Hold): void;
}

export function turnsFolder(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return join(env.XDG_STATE_HOME || join(home, '.local', 'state'), 'pi-extras', 'kagi');
}

/** The turns of one process, for when it cannot use the folder: all its agents share them, though each loads its own copy of this file. */
class OwnTurns implements Turns {
  private taken = new Set<number>();
  private held?: Hold;

  take(turn: number): boolean {
    if (this.taken.has(turn)) return false;
    this.taken = new Set([...this.taken, turn].filter(other => useful(other, turn)));
    return true;
  }
  hold(): Hold | undefined { return this.held; }
  setHold(hold?: Hold): void { this.held = hold; }
}

/**
 * Whether the file of `turn` still counts when `now` is taken. Others may already have the turns
 * after an older one, so only a turn far ahead is from before the clock was set back.
 */
const useful = (turn: number, now: number): boolean => Math.abs(turn - now) < TURNS_FILED;

const OWN = Symbol.for('pi-extras.kagi.own-turns.v1');

function ownTurns(dir: string): OwnTurns {
  const shared = globalThis as { [OWN]?: Map<string, OwnTurns> };
  const lines = shared[OWN] ??= new Map();
  const own = lines.get(dir) ?? new OwnTurns();
  lines.set(dir, own);
  return own;
}

const TURN_FILE = /^turn-(\d+)$/;
const codeOf = (error: unknown): unknown => (error as { code?: unknown } | undefined)?.code;

export class FileTurns implements Turns {
  readonly folder: string;
  private readonly dir: string;
  private readonly file: string;
  private readonly own: OwnTurns;

  constructor(dir: string = turnsFolder()) { this.folder = dir; this.dir = dir; this.own = ownTurns(dir); this.file = join(dir, 'hold.json'); }

  take(turn: number): boolean {
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      closeSync(openSync(join(this.dir, `turn-${turn}`), 'wx', 0o600));
      this.clear(turn);
      return true;
    } catch (error) {
      // A file in the folder's place also says EEXIST, and it would refuse every turn for good.
      if (codeOf(error) === 'EEXIST' && statSync(this.dir, { throwIfNoEntry: false })?.isDirectory()) return false;
      return this.own.take(turn);
    }
  }

  /** The one that ends later: another process may have written its own after this one could not. */
  hold(): Hold | undefined {
    const [own, filed] = [this.own.hold(), this.filed()];
    return own && filed ? (own.until > filed.until ? own : filed) : own ?? filed;
  }

  setHold(hold: Hold): void {
    this.own.setHold();
    // A name that nobody can guess, and 'wx': the draft is a new file, never one that a link leads to.
    const draft = `${this.file}.${randomBytes(8).toString('hex')}`;
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      try {
        writeFileSync(draft, JSON.stringify(hold), { flag: 'wx', mode: 0o600 });
        renameSync(draft, this.file);
      } catch (error) {
        rmSync(draft, { force: true });
        throw error;
      }
    } catch {
      // The other processes find out from Kagi itself.
      this.own.setHold(hold);
    }
  }

  private filed(): Hold | undefined {
    try { return parseHold(readFileSync(this.file, 'utf8')); }
    catch (error) {
      // Written whole or not at all, so a file that is no JSON is not ours: without it the line goes on.
      if (error instanceof SyntaxError) rmSync(this.file, { force: true });
      return undefined;
    }
  }

  private clear(now: number): void {
    for (const name of readdirSync(this.dir)) {
      const turn = TURN_FILE.exec(name)?.[1];
      if (turn !== undefined && !useful(Number(turn), now)) rmSync(join(this.dir, name), { force: true });
    }
  }
}

function parseHold(text: string): Hold | undefined {
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== 'object') return undefined;
  const { code, id, until, tries } = value as Record<string, unknown>;
  if (typeof code !== 'string' || !HOLD_CODES.includes(code) || typeof id !== 'string') return undefined;
  if (typeof until !== 'number' || !Number.isFinite(until) || typeof tries !== 'number' || !Number.isInteger(tries) || tries < 0) return undefined;
  return { code: code as HoldCode, id, until, tries };
}
