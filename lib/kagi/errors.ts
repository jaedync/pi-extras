export type ErrorCode = 'input' | 'credential' | 'auth' | 'challenge' | 'markup' | 'redirect' | 'rate' | 'body' | 'content' | 'network' | 'http' | 'requestCap' | 'timeout' | 'cancelled';
const messages: Record<ErrorCode, string> = {
  input: 'Kagi input is invalid. Check query (1-512 characters), limit (1-20), domain, and unsupported fields.',
  credential: 'Kagi credential is unavailable or invalid. Check the token file exists, is readable and contains a raw token or Kagi session link; never paste credentials into chat.',
  auth: 'Kagi authentication expired or rejected. Requests stopped for this credential. Open https://kagi.com/settings?p=browser in your browser, obtain a new session link, edit the token FILE locally (never paste it into chat), then retry.',
  challenge: 'Kagi challenge detected. Searches stopped on this machine; no bypass attempted.',
  markup: 'Kagi markup is unrecognized. Cannot confirm results or an empty search. Live retries for this query pause briefly; unrelated queries remain available.',
  redirect: 'Kagi redirect rejected. Credentials were not forwarded.',
  rate: 'Kagi rate limit reached. Searches stopped on this machine. Go on with what you have, or fetch a page whose address you know.',
  body: 'Kagi response body exceeds the safety limit.',
  content: 'Kagi response content type is not HTML.',
  network: 'Kagi network failure.',
  http: 'Kagi HTTP request failed.',
  requestCap: 'Kagi request cap reached.',
  timeout: 'Kagi search timed out waiting for a response.',
  cancelled: 'Kagi search cancelled.',
};
const clockTime = (at: number): string => new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
export class KagiError extends Error {
  readonly code: ErrorCode;
  /** When searches start again, for a refusal by Kagi that stops them for a while. */
  readonly until?: number;
  constructor(code: ErrorCode, until?: number) {
    super(until === undefined ? messages[code] : `${messages[code]} Searches start again at ${clockTime(until)}.`);
    this.name = 'KagiError';
    this.code = code;
    if (until !== undefined) this.until = until;
  }
}
export function safeError(error: unknown): KagiError {
  return error instanceof KagiError ? error : new KagiError('network');
}
