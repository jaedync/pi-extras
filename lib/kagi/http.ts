import { abortable } from './async.js';
import { KagiError } from './errors.js';
import { parseRetryAfter } from '../rate-limit-recovery/retry-hint.js';

export const ORIGIN = 'https://kagi.com';
export const MAX_BODY_BYTES = 2_000_000;
export const MAX_REQUESTS = 3;

export interface RequestBudget { used: number }

/** A 429, with the wait that Kagi asked for. */
export class RateLimited extends KagiError {
  readonly retryAfterMs: number;
  constructor(headers: Headers) { super('rate'); this.retryAfterMs = (parseRetryAfter(headers) ?? 0) * 1000; }
}

/** The time that Kagi may take to answer one search, over all of its requests; the waits between them do not count. */
export class AnswerTime {
  private left: number;
  constructor(ms: number) { this.left = ms; }

  async run<T>(signal: AbortSignal, step: (live: AbortSignal) => Promise<T>): Promise<T> {
    if (signal.aborted) throw new KagiError('cancelled');
    if (this.left <= 0) throw new KagiError('timeout');
    const started = performance.now();
    const over = new AbortController();
    const timer = setTimeout(() => over.abort(), this.left);
    const live = AbortSignal.any([signal, over.signal]);
    try { return await abortable(step(live), live); }
    catch (error) {
      if (over.signal.aborted && !signal.aborted) throw new KagiError('timeout');
      throw error;
    }
    finally { clearTimeout(timer); this.left = Math.max(0, this.left - (performance.now() - started)); }
  }
}

export function initialSearchUrl(query: string): URL {
  const url = new URL('/html/search', ORIGIN);
  url.searchParams.set('q', query);
  return url;
}

function validatedSearchUrl(raw: string, base: URL, query: string): URL {
  let url: URL;
  try { url = new URL(raw, base); } catch { throw new KagiError('redirect'); }
  const keys = [...url.searchParams.keys()];
  if (url.origin !== ORIGIN || url.username || url.password || url.hash) throw new KagiError('redirect');
  if (/^\/(?:signin|login|welcome|signup)(?:\/|$)/i.test(url.pathname)) throw new KagiError('auth');
  if (!['/html/search', '/search'].includes(url.pathname)) throw new KagiError('redirect');
  if (keys.some(key => key !== 'q' && key !== 'batch') || url.searchParams.getAll('q').length !== 1 || url.searchParams.get('q') !== query || url.searchParams.getAll('batch').length > 1) throw new KagiError('redirect');
  const batch = url.searchParams.get('batch');
  if (batch !== null && (!/^[1-9]\d*$/.test(batch) || !Number.isSafeInteger(Number(batch)))) throw new KagiError('redirect');
  return url;
}

export async function readBody(response: Response, signal: AbortSignal): Promise<string> {
  if (Number(response.headers.get('content-length')) > MAX_BODY_BYTES) { void response.body?.cancel(); throw new KagiError('body'); }
  if (!/^text\/html(?:\s*;|$)/i.test(response.headers.get('content-type') || '')) { void response.body?.cancel(); throw new KagiError('content'); }
  const reader = response.body?.getReader();
  if (!reader) throw new KagiError('markup');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const part = await abortable(reader.read(), signal);
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > MAX_BODY_BYTES) throw new KagiError('body');
      chunks.push(part.value);
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
}

function redirected(response: Response): { location: string | null } {
  void response.body?.cancel();
  return { location: response.headers.get('location') };
}

/** The response when Kagi took the request; throws what its status means otherwise. */
function accepted(response: Response): Response {
  if (response.ok) return response;
  void response.body?.cancel();
  if (response.status === 429) throw new RateLimited(response.headers);
  if ([401, 403].includes(response.status)) throw new KagiError('auth');
  if ([502, 503, 504].includes(response.status)) throw new KagiError('network');
  throw new KagiError('http');
}

interface RequestParts {
  readonly query: string;
  readonly token: string;
  readonly signal: AbortSignal;
  readonly fetcher: typeof fetch;
  /** Waits until the next request may go. */
  readonly beforeRequest: () => Promise<void>;
  readonly budget: RequestBudget;
  readonly time: AnswerTime;
}

export async function request(startUrl: URL, { query, token, signal, fetcher, beforeRequest, budget, time }: RequestParts): Promise<string> {
  let url = validatedSearchUrl(startUrl.href, startUrl, query);
  while (true) {
    if (budget.used >= MAX_REQUESTS) throw new KagiError('requestCap');
    await beforeRequest();
    budget.used++;
    const from = url;
    const answer = await time.run(signal, async live => {
      const response = await fetcher(from, { redirect: 'manual', signal: live, headers: { Cookie: `kagi_session=${token}`, Accept: 'text/html', 'User-Agent': 'pi-kagi-session/0.1' } });
      return response.status >= 300 && response.status < 400 ? redirected(response) : readBody(accepted(response), live);
    });
    if (typeof answer === 'string') return answer;
    if (!answer.location || budget.used >= MAX_REQUESTS) throw new KagiError('redirect');
    url = validatedSearchUrl(answer.location, url, query);
  }
}
