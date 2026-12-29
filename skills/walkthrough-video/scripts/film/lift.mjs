/**
 * `wv lift <url>`: takes the brand from the live app, so the film is built
 * from the product's own colours, type, curves and stylesheet, not from a
 * guess. It writes:
 *
 *   tokens.json   the roles (ground, ink, surfaces, accent, fonts, springs)
 *                 and the whole colour palette, with the CSS variable names
 *   brand.css     the app's custom properties and @font-face rules that
 *                 point to the local font files, for the film page
 *   app.css       the app's own stylesheets, transitions removed, so a scene
 *                 can rebuild the UI with the app's markup and class names
 *   fonts/        the font files that the page declares
 *   facts.json    the raw facts (for a second look)
 *   lift.png      the page as lift saw it (lift-<state>.png for each state)
 *   markup-<state>.html  the body of each state, scripts removed, local
 *                 addresses replaced by app.example, with the
 *                 app's class names: paste it into a scene and style it with app.css
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { mkdirSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { basename, extname, join, resolve } from "node:path";
import { Transform } from "node:stream";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { UsageError } from "../lib/args.mjs";
import { launchBrowser, trackBrowser } from "../lib/browser.mjs";
import { loadPlaywright } from "../lib/runtime.mjs";
import { collectPageFacts } from "./lift-page.mjs";
import { assignRoles, inksByGround, scrubMarkup, stripTransitions } from "./tokens.mjs";
import { privateFindings } from "./page-check.mjs";

export const MAX_FONT_COUNT = 20;
export const MAX_FONT_ATTEMPTS = 32;
export const MAX_FONT_BYTES = 5 * 1024 * 1024;
export const MAX_FONT_TOTAL_BYTES = 20 * 1024 * 1024;
export const FONT_TIMEOUT_MS = 10_000;
export const MAX_FONT_REDIRECTS = 3;

const LOCAL_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home", ".home.arpa", ".localdomain", ".intranet", ".corp", ".svc"];

/** @param {number} a @param {number} b @param {number} c @param {number} d */
function privateV4(a, b, c, d) {
	if (a > 255 || b > 255 || c > 255 || d > 255) return true;
	return a === 0 || a === 10 || a === 127 || a >= 224
		|| (a === 192 && b === 0 && (c === 0 || c === 2))
		|| (a === 198 && b === 51 && c === 100)
		|| (a === 203 && b === 0 && c === 113)
		|| (a === 169 && b === 254)
		|| (a === 172 && b >= 16 && b <= 31)
		|| (a === 192 && b === 168)
		|| (a === 100 && b >= 64 && b <= 127)
		|| (a === 198 && (b === 18 || b === 19));
}

/**
 * Expand an IPv6 literal (including embedded IPv4 and zone IDs) to eight 16-bit words.
 * @param {string} raw
 * @returns {number[] | undefined}
 */
function parseIPv6(raw) {
	const noZone = raw.split("%")[0] ?? "";
	if (!noZone.includes(":")) return undefined;
	const v4Match = /:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(noZone);
	let input = noZone;
	/** @type {number[]} */
	let tail = [];
	if (v4Match) {
		const octets = [Number(v4Match[1]), Number(v4Match[2]), Number(v4Match[3]), Number(v4Match[4])];
		if (octets.some((octet) => octet < 0 || octet > 255)) return undefined;
		tail = [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
		const prefix = noZone.slice(0, v4Match.index);
		input = prefix.endsWith(":") ? `${prefix}:` : prefix;
	}
	const halves = input.split("::");
	if (halves.length > 2) return undefined;
	/** @param {string} part @returns {number[] | undefined} */
	const parsePart = (part) => {
		if (!part) return [];
		/** @type {number[]} */
		const out = [];
		for (const group of part.split(":")) {
			if (!/^[0-9a-f]{1,4}$/.test(group)) return undefined;
			out.push(Number.parseInt(group, 16));
		}
		return out;
	};
	const left = parsePart(halves[0] ?? "");
	const right = halves.length === 2 ? parsePart(halves[1] ?? "") : [];
	if (!left || !right) return undefined;
	const needed = 8 - tail.length;
	if (halves.length === 1) return left.length === needed ? [...left, ...tail] : undefined;
	const zeros = needed - left.length - right.length;
	if (zeros < 1) return undefined;
	return [...left, ...Array(zeros).fill(0), ...right, ...tail];
}

/** @param {readonly number[]} words */
function privateV6(words) {
	if ((words[0] & 0xe000) !== 0x2000) return true;
	if (words[0] === 0x2002) return true;
	if (words[0] === 0x2001 && (words[1] === 0 || (words[1] === 2 && words[2] === 0) || (words[1] & 0xfff0) === 0x0010 || (words[1] & 0xfff0) === 0x0020 || words[1] === 0x0db8)) return true;
	if (words[0] === 0x3fff && words[1] <= 0x0fff) return true;
	return false;
}

/**
 * Return true when a host or IP literal is local, private, loopback, link-local, multicast, reserved, or non-canonical.
 * @param {string} host
 */
export function isPrivateHost(host) {
	const raw = String(host ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
	if (!raw) return true;
	if (raw.includes(":")) {
		const words = parseIPv6(raw);
		return !words || privateV6(words);
	}
	const urlCandidate = `http://${raw}`;
	if (!URL.canParse(urlCandidate)) return true;
	const parsed = new URL(urlCandidate);
	if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "" || parsed.username !== "" || parsed.password !== "" || parsed.port !== "") {
		return true;
	}
	const name = parsed.hostname.replace(/\.+$/, "").toLowerCase();
	if (!name || name === "localhost" || LOCAL_SUFFIXES.some((suffix) => name.endsWith(suffix)) || (!name.includes(".") && !name.includes(":"))) return true;
	const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(name);
	if (v4) {
		if (name !== raw) return true;
		return privateV4(Number(v4[1]), Number(v4[2]), Number(v4[3]), Number(v4[4]));
	}
	return false;
}

/** @param {string} host */
const defaultLookup = (host) => dnsLookup(host, { all: true, verbatim: true });

/** @typedef {{ address: string, family: 4 | 6 }} ValidatedAddress */

/**
 * Validate a font URL before requesting it: http(s) only, no embedded credentials,
 * and no private literal or DNS-resolved host outside allowedLocalOrigin.
 * Returns validated resolved IP addresses for socket pinning.
 * @param {unknown} raw
 * @param {{ lookup?: (host: string) => Promise<Array<{ address: string, family?: number }>>, allowedLocalOrigin?: string | null }} [options]
 * @returns {Promise<{ ok: true, url: string, hostname: string, addresses: ValidatedAddress[] } | { ok: false, reason: string }>}
 */
export async function validateFontUrl(raw, { lookup = defaultLookup, allowedLocalOrigin = null } = {}) {
	if (typeof raw !== "string" || raw.trim() === "" || !URL.canParse(raw)) {
		return { ok: false, reason: "invalid URL" };
	}
	const parsed = new URL(raw);
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return { ok: false, reason: `disallowed protocol ${parsed.protocol}` };
	}
	if (parsed.username || parsed.password) {
		return { ok: false, reason: "embedded credentials are not allowed" };
	}
	const host = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
	if (!host) return { ok: false, reason: "empty host" };
	const isAllowedLocal = allowedLocalOrigin !== null && parsed.origin === allowedLocalOrigin;
	if (!isAllowedLocal && isPrivateHost(host)) {
		return { ok: false, reason: `private or local host ${host}` };
	}
	const literalFamily = isIP(host);
	if (literalFamily === 4 || literalFamily === 6) {
		return { ok: true, url: parsed.href, hostname: host, addresses: [{ address: host, family: literalFamily }] };
	}
	let records;
	try {
		records = await lookup(host);
	} catch (error) {
		return { ok: false, reason: `DNS lookup failed: ${error instanceof Error ? error.message : String(error)}` };
	}
	if (!Array.isArray(records) || records.length === 0) {
		return { ok: false, reason: `DNS lookup returned no addresses for ${host}` };
	}
	/** @type {ValidatedAddress[]} */
	const addresses = [];
	for (const entry of records) {
		const addr = typeof entry?.address === "string" ? entry.address : "";
		const family = isIP(addr);
		if (family !== 4 && family !== 6) {
			return { ok: false, reason: `host ${host} resolved to invalid address ${addr || "(empty)"}` };
		}
		if (!isAllowedLocal && isPrivateHost(addr)) {
			return { ok: false, reason: `host ${host} resolved to private address ${addr}` };
		}
		addresses.push({ address: addr, family });
	}
	return { ok: true, url: parsed.href, hostname: host, addresses };
}

/** @param {readonly ValidatedAddress[]} addresses */
function pinnedLookup(addresses) {
	/** @type {import("node:net").LookupFunction} */
	return (_hostname, opts, cb) => {
		const callback = typeof opts === "function" ? opts : cb;
		const wantAll = typeof opts === "object" && opts !== null && opts.all === true;
		if (wantAll) {
			callback(null, addresses.map((entry) => ({ address: entry.address, family: entry.family })));
			return;
		}
		const first = addresses[0];
		if (!first) callback(new Error("no validated address"), "", 4);
		else callback(null, first.address, first.family);
	};
}

/** @param {string} encoding */
function createDecoder(encoding) {
	const opts = { chunkSize: 16 * 1024 };
	if (encoding === "gzip" || encoding === "x-gzip") return createGunzip(opts);
	if (encoding === "deflate") return createInflate(opts);
	if (encoding === "br") return createBrotliDecompress(opts);
	return null;
}

/**
 * Execute one pinned HTTP/HTTPS GET hop with streaming wire and decompressed byte caps.
 * @param {URL} parsed
 * @param {string} hostname
 * @param {readonly ValidatedAddress[]} addresses
 * @param {{ maxBytes: number, remainingMs: number, timeoutMs: number, request?: typeof httpRequest }} options
 * @returns {Promise<{ ok: true, redirect: true, status: number, location: string } | { ok: true, redirect: false, body: Buffer } | { ok: false, reason: string }>}
 */
function fetchFontHop(parsed, hostname, addresses, { maxBytes, remainingMs, timeoutMs, request }) {
	const send = request ?? (parsed.protocol === "https:" ? httpsRequest : httpRequest);
	const port = parsed.port ? Number(parsed.port) : (parsed.protocol === "https:" ? 443 : 80);
	const reqOptions = {
		protocol: parsed.protocol,
		hostname,
		port,
		path: `${parsed.pathname}${parsed.search}`,
		method: "GET",
		agent: false,
		lookup: pinnedLookup(addresses),
		headers: {
			Host: parsed.host,
			"Accept-Encoding": "identity",
		},
		...(parsed.protocol === "https:" && isIP(hostname) === 0 ? { servername: hostname } : {}),
	};
	return new Promise((resolvePromise) => {
		let settled = false;
		/** @type {import("node:stream").Transform | null} */
		let wireGuard = null;
		/** @type {import("node:stream").Transform | null} */
		let decoder = null;
		/** @type {import("node:http").IncomingMessage | null} */
		let activeRes = null;
		let req;
		const finish = (result) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (!result.ok || ("redirect" in result && result.redirect)) {
				if (decoder) decoder.destroy();
				if (wireGuard) wireGuard.destroy();
				if (activeRes) activeRes.destroy();
				if (req) req.destroy();
			}
			resolvePromise(result);
		};
		const timer = setTimeout(() => {
			finish({ ok: false, reason: `font download timed out after ${timeoutMs} ms` });
		}, Math.max(1, remainingMs));
		try {
			req = send(reqOptions, (res) => {
				activeRes = res;
				res.on("error", (error) => {
					finish({ ok: false, reason: error instanceof Error ? error.message : String(error) });
				});
				res.on("aborted", () => {
					finish({ ok: false, reason: "font response aborted" });
				});
				const status = res.statusCode ?? 0;
				if (status >= 300 && status < 400) {
					const locHeader = res.headers?.location;
					const location = Array.isArray(locHeader) ? (locHeader[0] ?? "") : String(locHeader ?? "");
					finish({ ok: true, redirect: true, status, location });
					return;
				}
				if (status < 200 || status >= 300) {
					finish({ ok: false, reason: `HTTP ${status}` });
					return;
				}
				const lengthHeader = res.headers?.["content-length"];
				if (lengthHeader !== undefined) {
					const declared = Number(Array.isArray(lengthHeader) ? lengthHeader[0] : lengthHeader);
					if (Number.isFinite(declared) && declared > maxBytes) {
						finish({ ok: false, reason: `font exceeds max size (${declared} > ${maxBytes} bytes)` });
						return;
					}
				}
				const rawEnc = String(res.headers?.["content-encoding"] ?? "").trim().toLowerCase();
				const encodings = rawEnc ? rawEnc.split(",").map((part) => part.trim()).filter((part) => part && part !== "identity") : [];
				if (encodings.length > 1) {
					finish({ ok: false, reason: `unsupported stacked content-encoding ${rawEnc}` });
					return;
				}
				const encoding = encodings[0] ?? "";
				/** @type {Buffer[]} */
				const chunks = [];
				let wireBytes = 0;
				if (!encoding) {
					res.on("data", (chunk) => {
						if (settled) return;
						const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
						wireBytes += buf.byteLength;
						if (wireBytes > maxBytes) {
							finish({ ok: false, reason: `font exceeds max size (> ${maxBytes} bytes)` });
							return;
						}
						chunks.push(buf);
					});
					res.on("end", () => {
						if (!res.complete) {
							finish({ ok: false, reason: "truncated font response" });
							return;
						}
						finish({ ok: true, redirect: false, body: Buffer.concat(chunks) });
					});
					res.on("close", () => {
						if (!settled && !res.complete) finish({ ok: false, reason: "font response closed early" });
					});
					return;
				}
				decoder = createDecoder(encoding);
				if (!decoder) {
					finish({ ok: false, reason: `unsupported content-encoding ${encoding}` });
					return;
				}
				wireGuard = new Transform({
					transform(chunk, _enc, cb) {
						const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
						wireBytes += buf.byteLength;
						if (wireBytes > maxBytes) {
							cb(new Error(`font wire stream exceeds max size (> ${maxBytes} bytes)`));
							return;
						}
						cb(null, buf);
					},
				});
				let decodedBytes = 0;
				wireGuard.on("error", (error) => {
					finish({ ok: false, reason: error instanceof Error ? error.message : String(error) });
				});
				decoder.on("error", (error) => {
					finish({ ok: false, reason: error instanceof Error ? error.message : String(error) });
				});
				decoder.on("data", (chunk) => {
					if (settled) return;
					const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
					decodedBytes += buf.byteLength;
					if (decodedBytes > maxBytes) {
						finish({ ok: false, reason: `decompressed font exceeds max size (> ${maxBytes} bytes)` });
						return;
					}
					chunks.push(buf);
				});
				decoder.on("end", () => {
					if (!res.complete) {
						finish({ ok: false, reason: "truncated font response" });
						return;
					}
					finish({ ok: true, redirect: false, body: Buffer.concat(chunks) });
				});
				res.pipe(wireGuard).pipe(decoder);
			});
			req.on("error", (error) => {
				finish({ ok: false, reason: error instanceof Error ? error.message : String(error) });
			});
			req.end();
		} catch (error) {
			finish({ ok: false, reason: error instanceof Error ? error.message : String(error) });
		}
	});
}

/**
 * Fetch a font via direct pinned HTTP/HTTPS with per-hop URL and DNS validation,
 * one shared per-font deadline, bounded redirects, and streaming wire/decompressed byte caps.
 * @param {string} rawUrl
 * @param {{ lookup?: (host: string) => Promise<Array<{ address: string, family?: number }>>, allowedLocalOrigin?: string | null, maxBytes?: number, timeoutMs?: number, maxRedirects?: number, now?: () => number, request?: typeof httpRequest }} [options]
 * @returns {Promise<{ ok: true, url: string, body: Buffer } | { ok: false, reason: string }>}
 */
export async function fetchValidatedFont(
	rawUrl,
	{ lookup = defaultLookup, allowedLocalOrigin = null, maxBytes = MAX_FONT_BYTES, timeoutMs = FONT_TIMEOUT_MS, maxRedirects = MAX_FONT_REDIRECTS, now = Date.now, request } = {},
) {
	const deadlineAt = now() + timeoutMs;
	let currentUrl = rawUrl;
	for (let hop = 0; hop <= maxRedirects; hop++) {
		if (deadlineAt - now() <= 0) {
			return { ok: false, reason: `font download timed out after ${timeoutMs} ms` };
		}
		const check = await validateFontUrl(currentUrl, { lookup, allowedLocalOrigin });
		if (!("addresses" in check)) return { ok: false, reason: check.reason };
		const remainingMs = deadlineAt - now();
		if (remainingMs <= 0) {
			return { ok: false, reason: `font download timed out after ${timeoutMs} ms` };
		}
		const parsed = new URL(check.url);
		const hopRes = await fetchFontHop(parsed, check.hostname, check.addresses, { maxBytes, remainingMs, timeoutMs, request });
		if (!hopRes.ok) return { ok: false, reason: "reason" in hopRes ? hopRes.reason : "font download failed" };
		if ("redirect" in hopRes && hopRes.redirect) {
			if (!hopRes.location) return { ok: false, reason: `HTTP ${hopRes.status} redirect without location` };
			if (hop === maxRedirects) return { ok: false, reason: `too many redirects (max ${maxRedirects})` };
			if (!URL.canParse(hopRes.location, check.url)) return { ok: false, reason: "invalid redirect URL" };
			currentUrl = new URL(hopRes.location, check.url).href;
			continue;
		}
		return { ok: true, url: check.url, body: "body" in hopRes ? hopRes.body : Buffer.alloc(0) };
	}
	return { ok: false, reason: `too many redirects (max ${maxRedirects})` };
}

/**
 * Download lifted font files with deduplication, negative caching for failures,
 * and hard caps on total attempts, downloaded files, and total bytes.
 * @param {Array<{ family: string, src: string | null, weight: string, style: string }>} fontFaces
 * @param {{ out: string, url: string, log: (line: string) => void, fetchFont?: typeof fetchValidatedFont, maxCount?: number, maxAttempts?: number, maxBytes?: number, maxTotalBytes?: number }} options
 */
export async function downloadLiftedFonts(
	fontFaces,
	{
		out,
		url,
		log,
		fetchFont = fetchValidatedFont,
		maxCount = MAX_FONT_COUNT,
		maxAttempts = MAX_FONT_ATTEMPTS,
		maxBytes = MAX_FONT_BYTES,
		maxTotalBytes = MAX_FONT_TOTAL_BYTES,
	},
) {
	mkdirSync(join(out, "fonts"), { recursive: true });
	const pageUrl = URL.canParse(url) ? new URL(url) : null;
	const allowedLocalOrigin = pageUrl && (pageUrl.protocol === "http:" || pageUrl.protocol === "https:") && isPrivateHost(pageUrl.hostname) ? pageUrl.origin : null;
	/** @type {Array<{ family: string, src: string, weight: string, style: string, file: string }>} */
	const faces = [];
	/** @type {Map<string, string | null>} */
	const seen = new Map();
	let attempts = 0;
	let downloaded = 0;
	let totalBytes = 0;
	for (const face of fontFaces) {
		if (!face.src) continue;
		if (seen.has(face.src)) {
			const cachedFile = seen.get(face.src);
			if (cachedFile) faces.push({ ...face, src: face.src, file: cachedFile });
			continue;
		}
		if (attempts >= maxAttempts) {
			log(`lift: skipping font ${face.src} (max ${maxAttempts} font fetch attempts reached)`);
			continue;
		}
		if (downloaded >= maxCount) {
			log(`lift: skipping font ${face.src} (max ${maxCount} font files reached)`);
			continue;
		}
		const remaining = maxTotalBytes - totalBytes;
		if (remaining <= 0) {
			log(`lift: skipping font ${face.src} (max ${maxTotalBytes} total font bytes reached)`);
			continue;
		}
		attempts += 1;
		const fetched = await fetchFont(face.src, {
			allowedLocalOrigin,
			maxBytes: Math.min(maxBytes, remaining),
		});
		if (!("body" in fetched)) {
			seen.set(face.src, null);
			log(`lift: font ${face.src} did not download (${fetched.reason})`);
			continue;
		}
		const file = fontFile(fetched.url, new Set(faces.map((taken) => taken.file)));
		writeFileSync(join(out, "fonts", file), fetched.body);
		seen.set(face.src, file);
		downloaded += 1;
		totalBytes += fetched.body.byteLength;
		faces.push({ ...face, src: face.src, file });
	}
	return faces;
}

const USAGE = `wv lift <url> [--flow <states.mjs>] [--out <dir>] [--width 1920] [--height 1080] [--wait <ms>] [--json]

Takes the brand tokens from the live page: ground, inks, surfaces, accent,
fonts (with the font files), springs and keyframes, and the app's stylesheet
without transitions. Writes tokens.json, brand.css, app.css, fonts/,
facts.json, lift.png and markup-start.html to --out (default ./lift).

--flow takes the app to more states, so the tokens cover the app as well
as the landing page. It default-exports async (page, lift) => { ... }: drive
the Playwright page, then call await lift.state("room") at each state. Each
state adds its grounds and inks (tokens.states, tokens.inksByGround), a
screenshot lift-<name>.png and its markup markup-<name>.html.`;

/** Runs in the page: the body markup without scripts, with the form values written into it. */
function pageMarkup() {
	const body = /** @type {HTMLElement} */ (document.body.cloneNode(true));
	const live = document.body.querySelectorAll("input, textarea");
	body.querySelectorAll("input, textarea").forEach((el, i) => {
		const value = /** @type {HTMLInputElement} */ (live[i]).value;
		if (el.tagName === "TEXTAREA") el.textContent = value;
		else el.setAttribute("value", value);
	});
	body.querySelectorAll("script, noscript").forEach((el) => el.remove());
	return body.outerHTML;
}

/** Short text for the terminal: one line for each role. */
export function formatTokens(t) {
	const c = (x) => (x ? `${x.color}${x.var ? ` (${x.var})` : ""}` : "none");
	const lines = [
		`ground      ${c(t.ground)}${t.ground?.selector ? ` on ${t.ground.selector}, ${Math.round(t.ground.share * 100)} % of the screen` : ""}`,
		`ink         ${c(t.ink)}`,
		`ink 2nd     ${t.inkSecondary.map(c).join(", ") || "none"}`,
		`surfaces    ${t.surfaces.map(c).join(", ") || "none"}`,
		`accent      ${c(t.accent)}`,
		...t.fonts.map((f) => `font        ${f.family} ${f.weight}${f.variation ? ` ${f.variation}` : ""} (${f.role}, weights ${f.weights.join("/")}, up to ${f.maxSize}px)`),
		...Object.entries(t.inksByGround ?? {}).map(([ground, inks]) => `on ${ground}  ${inks.slice(0, 6).map(c).join(", ")}`),
		...t.motion.springs.map((s) => `spring      ${s.value} x${s.uses}`),
		...t.motion.eases.slice(0, 3).map((s) => `ease        ${s.value} x${s.uses}`),
		`keyframes   ${t.motion.keyframes.join(", ") || "none"}`,
		`palette     ${Object.keys(t.palette).length} colour variables`,
	];
	return lines.join("\n");
}

/**
 * The name of a lifted font file: its own name without the query string, made
 * safe for a path, and never the name another face already took.
 */
export function fontFile(url, taken = new Set()) {
	let base = "";
	try {
		base = decodeURIComponent(basename(new URL(url).pathname));
	} catch {
		base = "";
	}
	base = base.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^[.-]+/, "") || "font";
	const ext = extname(base);
	const stem = ext ? base.slice(0, base.length - ext.length) : base;
	let file = base;
	for (let n = 2; taken.has(file); n++) file = `${stem}-${n}${ext}`;
	return file;
}

/** The CSS format() hint for a font file, or null when its extension says nothing. */
export function fontFormat(file) {
	const ext = extname(String(file)).toLowerCase();
	if (ext === ".woff2") return "woff2";
	if (ext === ".woff") return "woff";
	if (ext === ".ttf") return "truetype";
	if (ext === ".otf") return "opentype";
	return null;
}

/** A font family as a CSS string: a family with an apostrophe must not end the string. */
function cssFamily(family) {
	return `'${String(family).replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

/** brand.css: the custom properties, and @font-face rules for the local files. */
export function brandCss(tokens, faces) {
	const vars = Object.entries(tokens.palette).map(([name, value]) => `  ${name}: ${value};`);
	const roles = [
		tokens.ground && `  --wv-ground: ${tokens.ground.color};`,
		tokens.ink && `  --wv-ink: ${tokens.ink.color};`,
		...tokens.inkSecondary.map((ink, i) => `  --wv-ink-${i + 2}: ${ink.color};`),
		tokens.accent && `  --wv-accent: ${tokens.accent.color};`,
		tokens.motion.springs[0] && `  --wv-spring: ${tokens.motion.springs[0].value};`,
		...["display", "body"].flatMap((role) => {
			const font = tokens.fonts.find((f) => f.role === role);
			return font ? [`  --wv-font-${role}: '${font.family}', sans-serif;`, `  --wv-font-${role}-weight: ${font.weight};`] : [];
		}),
	].filter(Boolean);
	const fontFaces = faces.map((f) => {
		const format = fontFormat(f.file);
		return `@font-face {\n  font-family: ${cssFamily(f.family)};\n  src: url('fonts/${f.file}')${format ? ` format('${format}')` : ""};\n  font-weight: ${f.weight};\n  font-style: ${f.style};\n}`;
	});
	// No source URL here: this file goes into the film page, and the app often runs on a local address.
	return `/* Lifted by wv lift (tokens.json names the source). */\n${fontFaces.join("\n")}\n:root {\n${[...vars, ...roles].join("\n")}\n}\n`;
}

export async function lift({ url, out, flow = null, width = 1920, height = 1080, waitMs = 1500, log = (_line) => {} }) {
	const { chromium } = await loadPlaywright();
	const browser = await launchBrowser(chromium);
	const untrack = trackBrowser(browser);
	try {
		const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
		const page = await context.newPage();
		await page.goto(url, { waitUntil: "networkidle", timeout: 30000 });
		await page.evaluate(() => document.fonts.ready);
		// Intro animations finish first, so the facts describe the page at rest.
		await page.waitForTimeout(waitMs);
		const facts = await page.evaluate(collectPageFacts);
		mkdirSync(join(out, "fonts"), { recursive: true });
		await page.screenshot({ path: join(out, "lift.png") });
		const saveMarkup = async (slug) => {
			const { html, replaced } = scrubMarkup(await page.evaluate(pageMarkup), page.url());
			writeFileSync(join(out, `markup-${slug}.html`), `${html}\n`);
			if (replaced) log(`markup-${slug}.html: ${replaced} local address(es) replaced by app.example`);
			const left = privateFindings(html.replace(/<[^>]*>/g, " "));
			if (left.length) log(`markup-${slug}.html: private data to replace before a scene uses it: ${[...new Set(left.map((f) => `${f.kind} ${f.match}`))].slice(0, 5).join(", ")}`);
		};
		await saveMarkup("start");
		const states = [{ name: "start", facts }];
		if (flow) {
			const run = (await import(pathToFileURL(resolve(flow)).href)).default;
			if (typeof run !== "function") throw new UsageError(`lift: ${flow} must default-export async (page, lift) => {}`);
			await run(page, {
				state: async (name) => {
					await page.evaluate(() => document.fonts.ready);
					await page.waitForTimeout(waitMs);
					states.push({ name: String(name), facts: await page.evaluate(collectPageFacts) });
					const slug = String(name).replace(/[^\w-]+/g, "_");
					await page.screenshot({ path: join(out, `lift-${slug}.png`) });
					await saveMarkup(slug);
				},
			});
		}
		// The stylesheet facts can grow as the app opens views; take them from the last state.
		const last = states.at(-1).facts;
		Object.assign(facts, { vars: last.vars, fontFaces: last.fontFaces, easings: last.easings, keyframes: last.keyframes, literals: last.literals, css: last.css, skippedSheets: last.skippedSheets });
		const faces = await downloadLiftedFonts(facts.fontFaces, { out, url, log });
		const tokens = assignRoles(facts);
		// The shortest variable name wins, as in assignRoles: --accent before --accent-hover.
		const varOf = Object.fromEntries(Object.entries(tokens.palette).sort((a, b) => b[0].length - a[0].length).map(([name, hex]) => [hex, name]));
		tokens.inksByGround = inksByGround(states.flatMap((st) => st.facts.texts), varOf);
		tokens.states = states.map(({ name, facts: f }) => {
			const roles = assignRoles({ ...facts, grounds: f.grounds, texts: f.texts });
			return { name, ground: roles.ground, ink: roles.ink, inkSecondary: roles.inkSecondary, fonts: roles.fonts.map(({ family, weight, weights }) => ({ family, weight, weights })) };
		});
		tokens.fontFiles = faces.map((f) => ({ family: f.family, file: `fonts/${f.file}`, weight: f.weight }));
		// The font roles point to the local copies, not to the app's server.
		for (const font of tokens.fonts) {
			const face = faces.find((f) => f.family === font.family);
			if (face) font.src = `fonts/${face.file}`;
			else delete font.src;
		}
		let appCss = facts.css.map((s) => `/* ${s.href ?? "inline <style>"} */\n${s.text}`).join("\n\n");
		for (const face of faces) appCss = appCss.split(face.src).join(`fonts/${face.file}`).split(new URL(face.src).pathname).join(`fonts/${face.file}`);
		writeFileSync(join(out, "tokens.json"), `${JSON.stringify(tokens, null, 1)}\n`);
		writeFileSync(join(out, "brand.css"), brandCss(tokens, faces));
		writeFileSync(join(out, "app.css"), `${stripTransitions(appCss)}\n`);
		writeFileSync(join(out, "facts.json"), `${JSON.stringify({ ...facts, css: undefined, states: states.map((st) => ({ name: st.name, grounds: st.facts.grounds, texts: st.facts.texts })) }, null, 1)}\n`);
		if (facts.skippedSheets.length) log(`lift: ${facts.skippedSheets.length} cross-origin stylesheet(s) could not be read`);
		return tokens;
	} finally {
		untrack();
		await browser.close().catch(() => {});
	}
}

/** The smaller size for one more try when the page crashed (a WebGL page needs RAM), or null. */
export function crashRetrySize(error, { width, height }) {
	if (!/(Target|Page) crashed/i.test(String(error?.message ?? error))) return null;
	if (width <= 1280 && height <= 720) return null;
	return { width: 1280, height: 720 };
}

export async function main(argv) {
	if (argv.includes("--help") || argv.includes("-h")) {
		process.stdout.write(`${USAGE}\n`);
		return 0;
	}
	let parsed;
	try {
		parsed = parseArgs({ args: argv, allowPositionals: true, strict: true, options: { out: { type: "string" }, flow: { type: "string" }, width: { type: "string" }, height: { type: "string" }, wait: { type: "string" }, json: { type: "boolean" } } });
	} catch (error) {
		throw new UsageError(`lift: ${error.message}`);
	}
	const { values, positionals } = parsed;
	if (positionals.length !== 1) throw new UsageError("wv lift needs one URL");
	const number = (v, name, d) => {
		if (v === undefined) return d;
		const n = Number(v);
		if (!Number.isInteger(n) || n < 0) throw new UsageError(`lift: ${name} must be a whole number`);
		return n;
	};
	const out = resolve(values.out ?? "lift");
	const log = (line) => process.stderr.write(`${line}\n`);
	const options = { url: positionals[0], out, flow: values.flow ?? null, width: number(values.width, "--width", 1920), height: number(values.height, "--height", 1080), waitMs: number(values.wait, "--wait", 1500), log };
	let tokens;
	try {
		tokens = await lift(options);
	} catch (error) {
		const smaller = crashRetrySize(error, options);
		if (!smaller) throw error;
		log(`lift: the page crashed at ${options.width}x${options.height} (a WebGL page needs RAM); trying once more at ${smaller.width}x${smaller.height}`);
		tokens = await lift({ ...options, ...smaller });
	}
	process.stdout.write(values.json ? `${JSON.stringify(tokens, null, 1)}\n` : `${formatTokens(tokens)}\n\nwrote ${out}\n`);
	return 0;
}
