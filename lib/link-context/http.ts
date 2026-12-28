/**
 * Bounded HTTP for adapters: a size cap, a timeout joined to the caller's
 * abort signal, a DNS-resolving SSRF guard pinned before every TCP connect,
 * host-guard enforcement on cross-host redirects, and a user-agent chain.
 * Sites differ in which client they serve: Reddit's JSON answers link-preview
 * crawlers but sends a plain client to a login page, so each adapter names
 * the chain it needs and the first answer that passes `accept` wins.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { connect as tlsConnect } from "node:tls";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import type { Lookup } from "./browser-guard.ts";
import { defang, normalize, type AllowHost } from "./host-guard.ts";
import { isPrivateHost, parseUrl } from "./url.ts";

export const MAX_BODY_BYTES = 8_000_000;
export const TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 5;
/** A 429 gets one retry only when the server asks for a wait this short; a longer wait is a block, not a pause. */
const MAX_RETRY_AFTER_MS = 10_000;

/** Identifies the tool honestly; services such as FxTwitter ask for a named client. */
export const PLAIN_UA = "Mozilla/5.0 (compatible; pi-extras-link/1.0; +https://github.com/jaedync/pi-extras)";
/** Link-preview crawlers: many sites serve these the server-rendered page that chat apps unfurl. */
export const PREVIEW_UA = "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)";
export const BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

export type Fetcher = typeof fetch;

export interface HttpResult {
	readonly status: number;
	readonly url: string;
	readonly contentType: string;
	readonly body: string;
	/** The body as read, kept only for a body that may be an image: image/* (not SVG), application/octet-stream or no content-type. */
	readonly bytes?: Buffer;
	/** The server's Retry-After, in milliseconds, when it gave one. */
	readonly retryAfter?: number;
}

export interface GetOptions {
	readonly signal?: AbortSignal;
	readonly agents?: readonly string[];
	readonly headers?: Readonly<Record<string, string>>;
	readonly accept?: (result: HttpResult) => boolean;
	readonly fetcher?: Fetcher;
	readonly lookup?: Lookup;
	readonly allowHost?: AllowHost;
	readonly proxy?: string;
	readonly maxBytes?: number;
}

export class HttpError extends Error {
	readonly status: number;
	constructor(message: string, status: number) {
		super(message);
		this.name = "HttpError";
		this.status = status;
	}
}

/** Refused by URL, DNS SSRF, proxy or host-guard policy; never retried with fallback UAs or a browser. */
export class RefusedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RefusedError";
	}
}

const systemLookup: Lookup = (host) => dnsLookup(host, { all: true, verbatim: true });

/** Resolves `host` once and verifies every returned A/AAAA record is public; rejects if any record is private. */
export async function resolvePublicAddresses(host: string, lookup: Lookup = systemLookup): Promise<ReadonlyArray<{ address: string; family: 4 | 6 }>> {
	const name = host.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
	if (!name || isPrivateHost(name)) throw new RefusedError(`Refusing a private or local address: ${name || host}`);
	const addresses = await lookup(name);
	const refused = addresses.find((entry) => isPrivateHost(entry.address));
	if (refused) throw new RefusedError(`Refusing ${name}: it resolves to the private address ${refused.address}`);
	const ordered = [...addresses]
		.sort((a, b) => a.family - b.family)
		.map((entry): { address: string; family: 4 | 6 } => ({ address: entry.address, family: entry.family === 6 ? 6 : 4 }));
	if (!ordered.length) {
		const error = new Error(`getaddrinfo ENOTFOUND ${name}`) as Error & { code?: string };
		error.code = "ENOTFOUND";
		throw error;
	}
	return ordered;
}

/** Validates an explicit http(s) proxy URL before connecting. */
export function validateProxyUrl(raw: string): URL {
	const trimmed = raw.trim();
	if (!trimmed || !URL.canParse(trimmed)) throw new RefusedError("Invalid proxy URL.");
	const parsed = new URL(trimmed);
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new RefusedError(`Only http and https proxies are supported, not ${parsed.protocol}`);
	}
	if (!parsed.hostname) throw new RefusedError("Proxy URL has no host.");
	if (parsed.port) {
		const port = Number(parsed.port);
		if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RefusedError("Proxy URL has an invalid port.");
	}
	return parsed;
}

// Capture Node's built-in fetch at module load (only when not pre-replaced by an async test stub).
const NATIVE_FETCH = typeof globalThis.fetch === "function"
	&& globalThis.fetch.name === "fetch"
	&& Object.prototype.toString.call(globalThis.fetch) === "[object Function]"
	? globalThis.fetch
	: undefined;

const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

function decodeStream(res: IncomingMessage, headers: Headers): Readable {
	const encoding = (res.headers["content-encoding"] ?? "").split(",")[0]?.trim().toLowerCase();
	if (encoding === "gzip" || encoding === "x-gzip") {
		headers.delete("content-encoding");
		headers.delete("content-length");
		const gunzip = createGunzip();
		res.on("error", (error) => gunzip.destroy(error));
		return res.pipe(gunzip);
	}
	if (encoding === "deflate") {
		headers.delete("content-encoding");
		headers.delete("content-length");
		const inflate = createInflate();
		res.on("error", (error) => inflate.destroy(error));
		return res.pipe(inflate);
	}
	if (encoding === "br") {
		headers.delete("content-encoding");
		headers.delete("content-length");
		const brotli = createBrotliDecompress();
		res.on("error", (error) => brotli.destroy(error));
		return res.pipe(brotli);
	}
	return res;
}

function toWebResponse(res: IncomingMessage, req: ClientRequest): Response {
	const status = res.statusCode ?? 500;
	const headers = new Headers();
	for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) {
		const key = res.rawHeaders[i];
		const value = res.rawHeaders[i + 1];
		if (key !== undefined && value !== undefined) headers.append(key, value);
	}
	if (NULL_BODY_STATUSES.has(status)) {
		res.resume();
		return new Response(null, { status, statusText: res.statusMessage ?? "", headers });
	}
	const stream = decodeStream(res, headers);
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			stream.on("data", (chunk: Buffer | Uint8Array) => {
				controller.enqueue(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
			});
			stream.on("end", () => controller.close());
			stream.on("error", (error) => controller.error(error));
		},
		cancel() {
			stream.destroy();
			res.destroy();
			req.destroy();
		},
	});
	return new Response(body, { status, statusText: res.statusMessage ?? "", headers });
}

function wrapTransportError(error: unknown, signal: AbortSignal): unknown {
	if (signal.aborted) return signal.reason ?? error;
	if (error instanceof RefusedError) return error;
	if (error instanceof Error && error.cause instanceof RefusedError) return error.cause;
	return new TypeError("fetch failed", { cause: error });
}

function proxyAuthHeader(proxy: URL): string | undefined {
	if (!proxy.username && !proxy.password) return undefined;
	const user = decodeURIComponent(proxy.username);
	const pass = decodeURIComponent(proxy.password);
	return `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
}

function requestViaProxy(target: URL, proxy: URL, headers: Record<string, string>, signal: AbortSignal): Promise<Response> {
	const auth = proxyAuthHeader(proxy);
	const baseHeaders: Record<string, string> = { "Accept-Encoding": "gzip, deflate, br", ...headers };
	const proxyHost = proxy.hostname.replace(/^\[|\]$/g, "");
	const targetHost = target.hostname.replace(/^\[|\]$/g, "");
	const proxyPort = Number(proxy.port) || (proxy.protocol === "https:" ? 443 : 80);
	const proxyFn = proxy.protocol === "https:" ? httpsRequest : httpRequest;
	if (target.protocol === "http:") {
		return new Promise<Response>((resolve, reject) => {
			const reqHeaders: Record<string, string> = { ...baseHeaders, Host: target.host, ...(auth ? { "Proxy-Authorization": auth } : {}) };
			const req = proxyFn({ hostname: proxyHost, port: proxyPort, method: "GET", path: target.href, headers: reqHeaders, signal, agent: false }, (res) => resolve(toWebResponse(res, req)));
			req.on("error", (error) => reject(wrapTransportError(error, signal)));
			req.end();
		});
	}
	const targetPort = Number(target.port) || 443;
	const authority = `${targetHost.includes(":") ? `[${targetHost}]` : targetHost}:${targetPort}`;
	return new Promise<Response>((resolve, reject) => {
		const connectHeaders: Record<string, string> = { Host: authority, ...(auth ? { "Proxy-Authorization": auth } : {}) };
		const tunnel = proxyFn({ hostname: proxyHost, port: proxyPort, method: "CONNECT", path: authority, headers: connectHeaders, signal, agent: false });
		tunnel.on("error", (error) => reject(wrapTransportError(error, signal)));
		tunnel.on("connect", (res, socket) => {
			if (res.statusCode !== 200) {
				socket.destroy();
				reject(new TypeError("fetch failed", { cause: new Error(`Proxy CONNECT returned HTTP ${res.statusCode ?? 0}`) }));
				return;
			}
			const req = httpsRequest({
				createConnection: () => tlsConnect({ socket, servername: targetHost }),
				method: "GET",
				path: `${target.pathname}${target.search}`,
				headers: { ...baseHeaders, Host: target.host },
				signal,
				agent: false,
			}, (answer) => resolve(toWebResponse(answer, req)));
			req.on("error", (error) => reject(wrapTransportError(error, signal)));
			req.end();
		});
		tunnel.end();
	});
}

/**
 * Direct HTTP/HTTPS GET pinned to DNS answers validated right before TCP connect.
 * Eliminates TOCTOU and DNS rebinding across every request and redirect hop.
 */
function pinnedFetch(target: URL, headers: Record<string, string>, signal: AbortSignal, lookup: Lookup, proxy?: string): Promise<Response> {
	if (proxy) return requestViaProxy(target, validateProxyUrl(proxy), headers, signal);
	const pinnedLookup: LookupFunction = (hostname, opts, cb) => {
		resolvePublicAddresses(hostname, lookup).then(
			(addresses) => {
				if (typeof opts === "object" && opts?.all) {
					cb(null, addresses.map((entry) => ({ address: entry.address, family: entry.family })));
					return;
				}
				const first = addresses[0];
				if (!first) cb(new RefusedError(`Refusing ${hostname}: no public address`), "", 4);
				else cb(null, first.address, first.family);
			},
			(error: unknown) => {
				const err = error instanceof Error ? error : new Error(String(error));
				if (typeof opts === "object" && opts?.all) cb(err, []);
				else cb(err, "", 4);
			},
		);
	};
	const send = target.protocol === "https:" ? httpsRequest : httpRequest;
	const hasEncoding = Object.keys(headers).some((key) => key.toLowerCase() === "accept-encoding");
	const reqHeaders = hasEncoding ? headers : { "Accept-Encoding": "gzip, deflate, br", ...headers };
	return new Promise<Response>((resolve, reject) => {
		const req = send(target, { method: "GET", headers: reqHeaders, signal, lookup: pinnedLookup, agent: false }, (res) => resolve(toWebResponse(res, req)));
		req.on("error", (error) => reject(wrapTransportError(error, signal)));
		req.end();
	});
}

/** The body as bytes, refused past `maxBytes` whether or not the server sent a length. */
export async function readBytes(response: Response, maxBytes: number): Promise<Buffer> {
	if (Number(response.headers.get("content-length")) > maxBytes) {
		void response.body?.cancel();
		throw new HttpError(`Response is larger than ${Math.round(maxBytes / 1e6)} MB`, response.status);
	}
	const reader = response.body?.getReader();
	if (!reader) return Buffer.alloc(0);
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	try {
		while (true) {
			const part = await reader.read();
			if (part.done) break;
			bytes += part.value.byteLength;
			if (bytes > maxBytes) throw new HttpError(`Response is larger than ${Math.round(maxBytes / 1e6)} MB`, response.status);
			chunks.push(part.value);
		}
	} finally {
		void reader.cancel().catch(() => {});
	}
	return Buffer.concat(chunks);
}

const CREDENTIAL_HEADERS = /^(?:authorization|cookie|proxy-authorization)$/i;

export interface Checked {
	readonly response: Response;
	readonly url: string;
}

export interface RequestInitOptions {
	readonly agent: string;
	readonly headers?: Readonly<Record<string, string>>;
	readonly signal: AbortSignal;
	readonly fetcher?: Fetcher;
	readonly lookup?: Lookup;
	readonly allowHost?: AllowHost;
	readonly proxy?: string;
}

function parseCheckedUrl(raw: string): URL {
	try {
		return parseUrl(raw);
	} catch (error) {
		throw new RefusedError(error instanceof Error ? error.message : String(error));
	}
}

function resolveRedirectUrl(location: string, base: string): URL {
	let resolved: string;
	try {
		resolved = new URL(location, base).href;
	} catch {
		throw new RefusedError(`Invalid redirect target from ${base}`);
	}
	return parseCheckedUrl(resolved);
}

/**
 * One GET that follows redirects by hand, so every hop passes the same
 * public-address, DNS SSRF and host-guard checks as the first, and credentials
 * never go to another origin.
 */
export async function request(url: string, init: RequestInitOptions): Promise<Checked> {
	const first = parseCheckedUrl(url);
	const firstHost = normalize(first.hostname);
	let current = first;
	let headers: Record<string, string> = { "User-Agent": init.agent, "Accept-Language": "en-US,en;q=0.8", ...init.headers };
	const usePinned = !init.fetcher && (init.lookup !== undefined || init.proxy !== undefined || (NATIVE_FETCH !== undefined && globalThis.fetch === NATIVE_FETCH));
	if (init.proxy) validateProxyUrl(init.proxy);
	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		let response: Response;
		if (usePinned) {
			response = await pinnedFetch(current, headers, init.signal, init.lookup ?? systemLookup, init.proxy);
		} else {
			if (init.lookup) await resolvePublicAddresses(current.hostname, init.lookup);
			const fetcher = init.fetcher ?? globalThis.fetch;
			response = await fetcher(current.href, { redirect: "manual", signal: init.signal, headers });
		}
		const location = response.headers.get("location");
		if (response.status >= 300 && response.status < 400 && location) {
			void response.body?.cancel();
			const next = resolveRedirectUrl(location, current.href);
			const nextHost = normalize(next.hostname);
			if (init.allowHost && nextHost !== firstHost && !init.allowHost(nextHost)) {
				throw new RefusedError(`Refused cross-host redirect to unnamed host: ${defang(nextHost)}`);
			}
			if (next.origin !== first.origin) headers = Object.fromEntries(Object.entries(headers).filter(([key]) => !CREDENTIAL_HEADERS.test(key)));
			current = next;
			continue;
		}
		return { response, url: current.href };
	}
	throw new HttpError(`Too many redirects from ${url}`, 310);
}

async function once(url: string, agent: string, options: GetOptions, signal: AbortSignal): Promise<HttpResult> {
	const { response, url: final } = await request(url, {
		agent,
		headers: options.headers,
		signal,
		fetcher: options.fetcher,
		lookup: options.lookup,
		allowHost: options.allowHost,
		proxy: options.proxy,
	});
	const bytes = await readBytes(response, options.maxBytes ?? MAX_BODY_BYTES);
	const retryAfter = retryDelay(response.headers.get("retry-after"));
	const contentType = response.headers.get("content-type") ?? "";
	const image = IMAGE_TYPE.test(contentType);
	const kept = image || MAYBE_IMAGE.test(contentType) ? { bytes } : {};
	return { status: response.status, url: final, contentType, body: image ? "" : bytes.toString("utf8"), ...kept, ...(retryAfter === undefined ? {} : { retryAfter }) };
}

/** Retry-After as milliseconds from now: delay seconds or an HTTP date. */
export function retryDelay(header: string | null, now = Date.now()): number | undefined {
	if (!header?.trim()) return undefined;
	if (/^\d+$/.test(header.trim())) return Number(header.trim()) * 1000;
	const at = Date.parse(header);
	return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/** An image content-type; SVG is XML text, so it is not one. */
export const IMAGE_TYPE = /^\s*image\/(?!svg)/i;
/** A server that does not know the type of a file sends one of these. */
const MAYBE_IMAGE = /^\s*(?:application\/octet-stream\s*(?:;|$)|$)/i;

const okay = (result: HttpResult) => result.status >= 200 && result.status < 300;

/** The caller's signal joined to a timeout. */
export function deadline(signal: AbortSignal | undefined, ms = TIMEOUT_MS): AbortSignal {
	return signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);
}

const STATUS_NOTES: Readonly<Record<number, string>> = { 404: " (page not found)", 410: " (page not found)", 429: " (rate limited; try again later)" };
/** Terminal statuses where trying additional user agents wastes requests (403 keeps fallback). */
const TERMINAL_STATUSES = new Set([404, 410, 451]);

/**
 * GET with each user agent in turn; the last failure is thrown when none is
 * accepted. A connection that one agent drops can still answer the next, so
 * only the caller's abort, a policy refusal or the time limit ends the chain early.
 */
export async function get(url: string, options: GetOptions = {}): Promise<HttpResult> {
	const agents = options.agents?.length ? options.agents : [PLAIN_UA];
	const accept = options.accept ?? okay;
	const signal = deadline(options.signal);
	let last: HttpResult | undefined;
	let failure: unknown;
	let retried = false;
	for (const agent of agents) {
		try {
			last = await once(url, agent, options, signal);
		} catch (error) {
			if (signal.aborted || error instanceof HttpError || error instanceof RefusedError) throw error;
			failure = error;
			continue;
		}
		if (accept(last)) return last;
		if (TERMINAL_STATUSES.has(last.status)) break;
		if (!retried && last.status === 429 && last.retryAfter !== undefined && last.retryAfter <= MAX_RETRY_AFTER_MS) {
			retried = true;
			await sleep(last.retryAfter, undefined, { signal });
			last = await once(url, agent, options, signal);
			if (accept(last)) return last;
		}
	}
	if (!last) throw failure;
	const status = last.status;
	throw new HttpError(`${new URL(url).hostname} answered HTTP ${status}${STATUS_NOTES[status] ?? ""}`, status);
}

export async function getJson<T = unknown>(url: string, options: GetOptions = {}): Promise<T> {
	const result = await get(url, { ...options, headers: { Accept: "application/json", ...options.headers }, accept: options.accept ?? ((r) => okay(r) && looksJson(r)) });
	try {
		return JSON.parse(result.body) as T;
	} catch {
		throw new HttpError(`${new URL(url).hostname} did not return JSON`, result.status);
	}
}

export function looksJson(result: HttpResult): boolean {
	return /json/i.test(result.contentType) || /^\s*[[{]/.test(result.body);
}
