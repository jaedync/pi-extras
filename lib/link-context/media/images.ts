/**
 * Images for the model: a post's photos, image links in posts and comments
 * (imgur, i.redd.it, direct files), and video thumbnails. Capped in count and
 * size, and fetched through the same checked redirects as every other request.
 * The type and pixel size come from the bytes; Pi's own resizeImage scales a
 * large image down as Pi's read tool does. An image that fails to load stays
 * in the text as a link.
 */
import { resizeImage } from "@earendil-works/pi-coding-agent";
import type { Lookup } from "../browser-guard.ts";
import { isAllowed, isNamed, normalize, type AllowHost } from "../host-guard.ts";
import { deadline, PLAIN_UA, readBytes, request, type Fetcher } from "../http.ts";
import type { ImageBlock } from "../types.ts";
import { IMGUR_ID, tryParsePublicUrl } from "../url.ts";
import { sniffImage } from "./image-bytes.ts";

export const MAX_IMAGES = 6;
/** Base64 adds a third; this keeps each image under the 5 MB that providers accept for one image. */
export const MAX_IMAGE_BYTES = 3_700_000;
/** The side that resizeImage scales to by default, which Pi's read tool uses: providers refuse larger sides in requests with many images. */
export const MAX_IMAGE_SIDE = 2000;
/**
 * Decoding needs 4 bytes a pixel, and up to 6 images decode at the same time;
 * a small file can claim a huge size, so larger claims (about 100 MB decoded) are never decoded.
 */
export const MAX_DECODE_PIXELS = 25_000_000;
export const UNLOADABLE_IMAGE = "The image could not be loaded: it is missing, too large (over 3.7 MB or 25 megapixels), or not a readable JPEG, PNG, WebP or GIF.";
const IMAGE_FILE = /\.(?:jpe?g|png|webp|gif)$/i;
const IMAGE_HOSTS = new Set(["i.imgur.com", "i.redd.it", "preview.redd.it", "pbs.twimg.com", "media.giphy.com", "i.giphy.com"]);
/** Trusted image CDNs safe for auto-fetching links embedded in untrusted posts and comments. */
export const TRUSTED_IMAGE_HOSTS: ReadonlySet<string> = new Set([...IMAGE_HOSTS, "cdn.bsky.app"]);

/** True when an embedded comment/post image URL is safe to auto-fetch (same-site, trusted image CDN, or explicitly allowed). */
export function isAutoFetchableImage(imageUrl: string, sourceUrl: string, allow: readonly string[] = []): boolean {
	const target = tryParsePublicUrl(imageUrl);
	const source = tryParsePublicUrl(sourceUrl);
	if (!target || !source) return false;
	if (target.origin === source.origin) return true;
	const targetHost = normalize(target.hostname);
	const sourceHost = normalize(source.hostname);
	return TRUSTED_IMAGE_HOSTS.has(targetHost) || isNamed(targetHost, new Set([sourceHost])) || isAllowed(targetHost, allow);
}

/** True when a media URL is a public http(s) URL and satisfies host-guard (same-origin or allowed) when active. */
export function allowedMediaUrl(candidateUrl: string, sourceUrl: string | undefined, allowHost: AllowHost | undefined): boolean {
	const target = tryParsePublicUrl(candidateUrl);
	if (!target) return false;
	if (!allowHost) return true;
	const source = sourceUrl ? tryParsePublicUrl(sourceUrl) : undefined;
	if (source && target.origin === source.origin) return true;
	return allowHost(normalize(target.hostname));
}

/** Smaller variants where a host offers them, so an image costs fewer tokens. */
export function sized(url: string): string {
	const parsed = new URL(url);
	if (parsed.hostname === "pbs.twimg.com" && parsed.pathname.startsWith("/media/")) {
		const format = /\.(jpe?g|png|webp)$/i.exec(parsed.pathname)?.[1] ?? parsed.searchParams.get("format") ?? "jpg";
		return `https://pbs.twimg.com${parsed.pathname.replace(/\.(jpe?g|png|webp)$/i, "")}?format=${format === "jpeg" ? "jpg" : format}&name=medium`;
	}
	return url;
}

/** The image file behind a link, when the link is to one image; albums and pages are not. */
export function imageLink(raw: string): string | undefined {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return undefined;
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
	const host = url.hostname.toLowerCase().replace(/^www\./, "");
	// imgur.com/<id> is a page for one image; /a/ and /gallery/ are albums that need imgur's API.
	if ((host === "imgur.com" || host === "m.imgur.com") && IMGUR_ID.test(url.pathname)) return `https://i.imgur.com${url.pathname}.jpg`;
	if (IMAGE_HOSTS.has(host) && (IMAGE_FILE.test(url.pathname) || host === "pbs.twimg.com")) return url.href;
	if (IMAGE_FILE.test(url.pathname)) return url.href;
	return undefined;
}

/** Image links in text, in order, without repeats. */
export function imageLinks(text: string): string[] {
	const found = (text.match(/https?:\/\/[^\s)\]>"'`]+/g) ?? []).map((url) => imageLink(url.replace(/[.,;:!?]+$/, ""))).filter((url): url is string => !!url);
	return [...new Set(found)];
}

/**
 * The image for the model: JPEG, PNG, GIF or WebP by its bytes, decoded and
 * scaled to fit the providers' limits. resizeImage gives null when it cannot
 * decode the bytes (or cannot load its image library); a valid header over a
 * broken body would make the provider refuse the whole request, so the image
 * is dropped, as Pi's own processImage does.
 */
export async function prepareImage(bytes: Buffer, resize: typeof resizeImage = resizeImage): Promise<ImageBlock | undefined> {
	const header = sniffImage(bytes);
	if (!header || header.width * header.height > MAX_DECODE_PIXELS) return undefined;
	const resized = await resize(bytes, header.mimeType, { maxWidth: MAX_IMAGE_SIDE, maxHeight: MAX_IMAGE_SIDE });
	return resized ? { type: "image", data: resized.data, mimeType: resized.mimeType } : undefined;
}

export interface FetchImagesOptions {
	readonly fetcher?: Fetcher;
	readonly signal?: AbortSignal;
	readonly max?: number;
	readonly lookup?: Lookup;
	readonly allowHost?: AllowHost;
	readonly sourceUrl?: string;
	readonly proxy?: string;
}

async function one(url: string, options: FetchImagesOptions, signal: AbortSignal): Promise<ImageBlock | undefined> {
	if (!allowedMediaUrl(url, options.sourceUrl, options.allowHost)) return undefined;
	const { response, url: final } = await request(sized(url), {
		agent: PLAIN_UA,
		headers: { Accept: "image/webp,image/jpeg,image/png,image/*;q=0.8" },
		signal,
		fetcher: options.fetcher,
		lookup: options.lookup,
		allowHost: options.allowHost,
		proxy: options.proxy,
		maxBytes: MAX_IMAGE_BYTES,
	});
	// imgur answers a deleted image with a placeholder instead of an error. The bytes decide the type, not the label.
	if (!response.ok || /\/removed\.png$/.test(final)) {
		void response.body?.cancel();
		return undefined;
	}
	return prepareImage(await readBytes(response, MAX_IMAGE_BYTES));
}

export async function fetchImages(urls: readonly string[], options: FetchImagesOptions = {}): Promise<ImageBlock[]> {
	const unique = [...new Set(urls)].slice(0, options.max ?? MAX_IMAGES);
	const signal = deadline(options.signal);
	const results = await Promise.allSettled(unique.map((url) => one(url, options, signal)));
	return results.flatMap((result) => (result.status === "fulfilled" && result.value ? [result.value] : []));
}
