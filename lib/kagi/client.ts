import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { abortable } from './async.js';
import { parseCredential, readCredential } from './credential.js';
import { KagiError, safeError } from './errors.js';
import { validateInput, type SearchInput, type ValidInput } from './input.js';
import { AnswerTime, initialSearchUrl, MAX_REQUESTS, RateLimited, request, type RequestBudget } from './http.js';
import { parsePage, type MarkupDiagnostic, type SearchResult } from './parser.js';
import { formatOutput, type FormattedOutput } from './output.js';
import { REAL_CLOCK, SearchSlots, TurnLine, type Asker, type PacerClock } from './pacing.js';
import { FileTurns, type HoldCode, type Turns } from './turns.js';

interface Options {
  credential?: (signal?: AbortSignal) => Promise<string>;
  fetcher?: typeof fetch;
  /** The turns this client shares; by default those of the machine, with every other agent. */
  turns?: Turns;
  clock?: PacerClock;
  /** How long Kagi may take to answer one search, without the waits for a turn. */
  timeoutMs?: number;
  /** Searches of this client under way at once. */
  concurrency?: number;
  ttlMs?: number;
  cacheSize?: number;
  retries?: number;
  markupCooldownMs?: number;
  /** Path for redacted structural markup diagnostics; defaults beside FileTurns, or false to disable. */
  diagnosticsFile?: string | false;
}

interface CachedSearch {
  expires: number;
  results: SearchResult[];
  nextUrl?: string;
  pagesFetched: number;
  rejectedCount: number;
  knownExhausted: boolean;
  terminalReason?: string;
}

export interface SearchOutput extends FormattedOutput {
  cached: boolean;
  pagesFetched: number;
  /** How long it waited for its turns. */
  waitedMs: number;
}

export interface SearchOptions {
  signal?: AbortSignal;
  bypassCache?: boolean;
  /** A person waits for this one: it goes ahead of the agents' searches. */
  first?: boolean;
  /** Runs once, when the search cannot start at once. */
  onWait?: () => void;
}

/** One search on its way: its login, its place in the line, and what it has used. */
interface Job {
  readonly input: ValidInput;
  readonly token: string;
  readonly identity: string;
  readonly signal: AbortSignal;
  readonly bypass: boolean;
  readonly asker: Asker;
  readonly time: AnswerTime;
  readonly budget: RequestBudget;
  readonly onWait: () => void;
  sentAt: number;
  waitedMs: number;
}

const isHold = (code: string): code is HoldCode => code === 'auth' || code === 'challenge' || code === 'rate';
/** Bound 429 retries per search even when Kagi returns short Retry-After values. */
const MAX_RATE_RETRIES = 3;
/** Cap parser-diagnostics.jsonl growth so unrecognized markup never fills disk. */
const MAX_DIAGNOSTICS_BYTES = 512 * 1024;

/** `run`, the first time only: a search of several pages waits several times. */
function once(run: (() => void) | undefined): () => void {
  let ran = false;
  return () => { if (!ran) { ran = true; run?.(); } };
}

export class KagiClient {
  private readonly slots: SearchSlots;
  private readonly line: TurnLine;
  private queryLocks = new Map<string, Promise<void>>();
  private markupUntil = new Map<string, number>();
  private identity?: string;
  private cache = new Map<string, CachedSearch>();
  private readonly diagnosticsFile?: string;
  private diagnosticError?: string;
  private readonly options: Omit<Required<Options>, 'diagnosticsFile'>;

  constructor(options: Options = {}) {
    const turns = options.turns ?? new FileTurns();
    const { diagnosticsFile, ...rest } = options;
    this.options = { credential: readCredential, fetcher: fetch, turns, clock: REAL_CLOCK, timeoutMs: 20000, concurrency: 4, ttlMs: 300000, cacheSize: 64, retries: 1, markupCooldownMs: 30000, ...rest };
    this.diagnosticsFile = diagnosticsFile === false ? undefined : diagnosticsFile ?? (turns instanceof FileTurns ? join(turns.folder, 'parser-diagnostics.jsonl') : undefined);
    this.slots = new SearchSlots(this.options.concurrency);
    this.line = new TurnLine(this.options.turns, this.options.clock);
  }

  /** Reason the last parser-diagnostics write failed, if any. */
  lastDiagnosticError(): string | undefined { return this.diagnosticError; }

  /** Waits for its turn however long that takes: only its caller, or a long refusal by Kagi, ends the wait. */
  async search(input: SearchInput, options: SearchOptions = {}): Promise<SearchOutput> {
    const validated = validateInput(input);
    const { clock, credential, timeoutMs } = this.options;
    const signal = options.signal ?? new AbortController().signal;
    const time = new AnswerTime(timeoutMs);
    const since = clock.now();
    const releases: Array<() => void> = [];
    try {
      const token = parseCredential(await time.run(signal, live => credential(live)));
      const identity = createHash('sha256').update(token).digest('hex');
      if (identity !== this.identity) { this.cache.clear(); this.identity = identity; }
      // An identical query waits for the one in flight, then answers from its cache entry.
      releases.push(await this.lockQuery(this.cacheKey(token, validated.query), signal));
      const queued = clock.now();
      releases.push(await this.slots.acquire(signal));
      const asker = { id: identity.slice(0, 12), since, first: options.first === true };
      return await this.searchWithToken({ input: validated, token, identity, signal, bypass: options.bypassCache === true, asker, time, budget: { used: 0 }, onWait: once(options.onWait), sentAt: since, waitedMs: clock.now() - queued });
    }
    catch (error) { throw signal.aborted ? new KagiError('cancelled') : safeError(error); }
    finally { for (const release of releases.reverse()) release(); }
  }

  private cacheKey(token: string, query: string): string {
    return createHash('sha256').update(JSON.stringify([token, query])).digest('hex');
  }

  private async lockQuery(key: string, signal: AbortSignal): Promise<() => void> {
    const previous = this.queryLocks.get(key) ?? Promise.resolve();
    let unlock!: () => void;
    const mine = new Promise<void>(resolve => { unlock = resolve; });
    const chained = previous.then(() => mine);
    this.queryLocks.set(key, chained);
    const release = () => { unlock(); if (this.queryLocks.get(key) === chained) this.queryLocks.delete(key); };
    try { await abortable(previous, signal); }
    catch (error) { release(); throw error; }
    return release;
  }

  private async searchWithToken(job: Job): Promise<SearchOutput> {
    const { input, token, identity, signal, bypass, budget } = job;
    const key = this.cacheKey(token, input.query);
    const existing = this.cache.get(key);
    const cached = !bypass && existing && existing.expires > Date.now() ? existing : undefined;
    const state: CachedSearch = cached
      ? { ...cached, results: cached.results.map(result => ({ ...result })) }
      : { expires: 0, results: [], nextUrl: initialSearchUrl(input.query).href, pagesFetched: 0, rejectedCount: 0, knownExhausted: false };
    const usedCache = Boolean(cached);

    while (state.results.length < input.limit && state.nextUrl && !state.knownExhausted) {
      const cooldown = this.markupUntil.get(this.markupKey(identity, input.query)) || 0;
      if (cooldown > Date.now()) {
        if (state.results.length === 0) throw new KagiError('markup');
        state.terminalReason = 'markup';
        break;
      }
      if (budget.used >= MAX_REQUESTS) {
        state.terminalReason = 'request-cap';
        state.nextUrl = undefined;
        break;
      }

      const pageUrl = new URL(state.nextUrl);
      let html: string;
      try {
        html = await this.fetchHtml(pageUrl, job);
        state.pagesFetched++;
        const page = parsePage(html, input.query, token, (diag) => this.recordMarkupDiagnostic(diag));
        this.line.answered(job.asker.id, job.sentAt);
        state.rejectedCount += page.rejectedCount;
        const seen = new Set(state.results.map(result => result.url));
        for (const result of page.results) {
          if (state.results.length >= 20) break;
          if (seen.has(result.url)) continue;
          seen.add(result.url);
          state.results.push({ ...result, rank: state.results.length + 1 });
        }
        state.knownExhausted = page.empty;
        state.nextUrl = page.nextUrl;
        state.terminalReason = page.nextRejected ? 'pagination-link-rejected' : (!page.nextUrl && !page.empty ? 'no-verified-pagination-link' : undefined);
      } catch (error) {
        const safe = this.noted(safeError(error), job);
        if (signal.aborted || safe.code === 'cancelled' || state.results.length === 0) throw safe;
        state.terminalReason = safe.code === 'requestCap' ? 'request-cap' : safe.code;
        // Keep the verified failed cursor for an explicit retry after cooldown.
        // Authentication incidents still block the entire credential above.
        break;
      }
    }

    if (state.results.length < input.limit && state.nextUrl && budget.used >= MAX_REQUESTS) {
      state.terminalReason = 'request-cap';
      state.nextUrl = undefined;
    }
    const retrievalComplete = state.results.length >= input.limit || state.knownExhausted;
    const partialReasons = retrievalComplete || !state.terminalReason ? [] : [state.terminalReason];
    const formatted = formatOutput(state.results, input.limit, { retrievalComplete, pagesFetched: state.pagesFetched, rejectedCount: state.rejectedCount, partialReasons });
    const replacement = '[redacted]'.slice(0, token.length);
    const redact = (value: string) => value.split(token).join(replacement).split(encodeURIComponent(token)).join(replacement);
    const results = formatted.results.map(result => ({ ...result, title: redact(result.title), url: redact(result.url), snippet: redact(result.snippet) }));
    const value = { ...formatted, text: redact(formatted.text), results, cached: usedCache, pagesFetched: state.pagesFetched, waitedMs: job.waitedMs };

    const hardStopped = state.terminalReason !== undefined && isHold(state.terminalReason);
    if (!bypass && !hardStopped) {
      this.pruneCaches();
      this.cache.delete(key);
      this.cache.set(key, { ...state, results: state.results.map(result => ({ ...result })), expires: cached?.expires ?? Date.now() + this.options.ttlMs });
      while (this.cache.size > this.options.cacheSize) this.cache.delete(this.cache.keys().next().value!);
    }
    return value;
  }

  private async fetchHtml(url: URL, job: Job): Promise<string> {
    const { input, token, signal, time, budget } = job;
    for (let failures = 0, rateRetries = 0; ;) {
      try {
        return await request(url, { query: input.query, token, signal, fetcher: this.options.fetcher, beforeRequest: () => this.turn(job), budget, time });
      } catch (error) {
        if (error instanceof RateLimited) {
          // The next turn waits out the hold, or says when searches start again if that is long.
          const until = this.line.refused(job.asker.id, 'rate', job.sentAt, error.retryAfterMs);
          // A refused request brought nothing, so it is not one of the search's own.
          budget.used--;
          if (++rateRetries >= MAX_RATE_RETRIES) throw new KagiError('rate', until);
          continue;
        }
        const safe = safeError(error);
        if (signal.aborted || safe.code !== 'network' || failures++ >= Math.min(this.options.retries, 1) || budget.used >= MAX_REQUESTS) throw safe;
        await this.options.clock.wait(250, signal);
      }
    }
  }

  private recordMarkupDiagnostic(diag: MarkupDiagnostic): void {
    const file = this.diagnosticsFile;
    if (!file) return;
    try {
      const existing = statSync(file, { throwIfNoEntry: false });
      if (existing && existing.size >= MAX_DIAGNOSTICS_BYTES) return;
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      appendFileSync(file, `${JSON.stringify(diag)}\n`, { mode: 0o600 });
      this.diagnosticError = undefined;
    } catch (error) {
      this.diagnosticError = error instanceof Error ? error.message : String(error);
    }
  }

  private async turn(job: Job): Promise<void> {
    const { clock } = this.options;
    const asked = clock.now();
    await this.line.turn(job.asker, job.signal, job.onWait);
    job.sentAt = clock.now();
    job.waitedMs += job.sentAt - asked;
  }

  /** What a failure means for later searches: a refusal holds the line, unknown markup pauses its query. */
  private noted(error: KagiError, { asker, sentAt, identity, input }: Job): KagiError {
    if (isHold(error.code)) {
      if (error.code !== 'rate') this.cache.clear();
      // One with a time comes from the line, which holds already.
      return error.until === undefined ? new KagiError(error.code, this.line.refused(asker.id, error.code, sentAt)) : error;
    }
    if (error.code === 'markup') {
      this.markupUntil.set(this.markupKey(identity, input.query), Date.now() + this.options.markupCooldownMs);
      while (this.markupUntil.size > this.options.cacheSize) this.markupUntil.delete(this.markupUntil.keys().next().value!);
    }
    return error;
  }

  private markupKey(identity: string, query: string): string {
    return createHash('sha256').update(`${identity}\0${query}`).digest('hex');
  }

  private pruneCaches(): void {
    const now = Date.now();
    for (const [key, value] of this.cache) if (value.expires <= now) this.cache.delete(key);
    for (const [key, expires] of this.markupUntil) if (expires <= now) this.markupUntil.delete(key);
  }
}
