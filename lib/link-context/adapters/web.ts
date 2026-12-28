/**
 * Any other page: its metadata and readable text (page-text.ts). Plain text
 * and JSON are returned as they are. A link whose content-type says it is an
 * image (a download link with no file extension) is the image. When a site
 * refuses plain HTTP clients (403, 429, 503, a bot check, a timeout or a
 * dropped connection), a local headless browser reads the page instead.
 */
import { parse } from "node-html-parser";
import { isChallenge, renderPage } from "../browser.ts";
import { agentsFor } from "../config.ts";
import { BROWSER_UA, get, HttpError, type HttpResult, IMAGE_TYPE, PLAIN_UA, PREVIEW_UA } from "../http.ts";
import { sniffImage } from "../media/image-bytes.ts";
import { MAX_IMAGE_BYTES, prepareImage, UNLOADABLE_IMAGE } from "../media/images.ts";
import { readPage } from "../page-thread.ts";
import { fenced } from "../text.ts";
import type { AdapterContext, Pulled } from "../types.ts";

export { mainText, webFromHtml } from "../page-text.ts";

const BLOCKED = new Set([403, 429, 503]);
/** A name that does not resolve fails in a browser too. */
const NO_NAME = /^(?:ENOTFOUND|EAI_AGAIN|EAI_NONAME|EAI_NODATA)$/;

/** Why a failed plain read may still work in a browser, or nothing when it will not (a 404, a bad name, the caller's abort). */
function blockedReason(error: unknown): string | undefined {
	if (error instanceof HttpError) return BLOCKED.has(error.status) ? `the site refused the plain request (HTTP ${error.status})` : undefined;
	if ((error as Error)?.name === "TimeoutError") return "the plain request timed out";
	if (error instanceof TypeError && error.message === "fetch failed") return NO_NAME.test(String((error.cause as { code?: unknown } | undefined)?.code)) ? undefined : "the site dropped the plain request";
	return undefined;
}

/** More than a browser writes around a lone image; a larger page is not worth a parse on this thread. */
const VIEWER_CHARS = 32 * 1024;

/** The page a browser makes for an image link: no text and one `<img>` of the link itself. */
function imageViewer(html: string, url: string): boolean {
	if (html.length > VIEWER_CHARS) return false;
	const root = parse(html);
	const body = root.querySelector("body") ?? root;
	const images = body.querySelectorAll("img");
	if (images.length !== 1 || body.text.trim()) return false;
	try {
		return new URL(images[0].getAttribute("src") ?? "", url).href === new URL(url).href;
	} catch {
		return false;
	}
}

async function pullWithBrowser(url: string, ctx: AdapterContext, reason: string, failure: Error): Promise<Pulled> {
	const setting = ctx.config.browser;
	if (setting === false) throw failure;
	ctx.progress(`${reason}; reading it with a local browser`);
	let body: string;
	try {
		body = await (ctx.render ?? renderPage)(url, { signal: ctx.signal, allowHost: ctx.allowHost, lookup: ctx.lookup, ...(typeof setting === "string" ? { browser: setting } : {}) });
	} catch (error) {
		ctx.signal?.throwIfAborted();
		throw new Error(`${failure.message}. ${(error as Error).message}`);
	}
	if (isChallenge(body)) throw new Error(`${failure.message}, and the local browser also got a bot check.`);
	if (imageViewer(body, url)) throw new Error(`${failure.message}; the link is an image that the site refused.`);
	return readPage({ html: body, url, note: `_Read with a local browser: ${reason}._` }, ctx.signal);
}

/**
 * The bytes already read are the image, under the same limits as an image link
 * with a file extension. The result names the link that was given: a redirect
 * target can be a signed URL whose token must not reach the transcript.
 */
async function pullImage(page: HttpResult, url: string, ctx: AdapterContext): Promise<Pulled> {
	const pulled: Pulled = { platform: "image", title: url, url, markdown: `Image: ${url}`, photos: [] };
	if (!ctx.options.images) return pulled;
	const image = page.bytes && page.bytes.length <= MAX_IMAGE_BYTES ? await prepareImage(page.bytes) : undefined;
	if (!image) throw new Error(UNLOADABLE_IMAGE);
	return { ...pulled, images: [image] };
}

export async function pullWeb(url: string, ctx: AdapterContext): Promise<Pulled> {
	let page: HttpResult;
	try {
		page = await get(url, { signal: ctx.signal, fetcher: ctx.fetcher, lookup: ctx.lookup, allowHost: ctx.allowHost, agents: agentsFor(ctx.config, "web", [BROWSER_UA, PREVIEW_UA, PLAIN_UA]) });
	} catch (error) {
		ctx.signal?.throwIfAborted();
		const reason = blockedReason(error);
		if (!reason) throw error;
		return pullWithBrowser(url, ctx, reason, error as Error);
	}
	if (/html/i.test(page.contentType) && isChallenge(page.body)) return pullWithBrowser(url, ctx, "the site showed a bot check", new Error(`${new URL(url).hostname} showed a bot check`));
	// A server that does not know the type sends octet-stream or no type; then the bytes decide.
	if (IMAGE_TYPE.test(page.contentType) || (page.bytes && sniffImage(page.bytes))) return pullImage(page, url, ctx);
	if (/json/i.test(page.contentType)) return { platform: "web", title: url, url: page.url, markdown: fenced(page.body, "json"), photos: [] };
	if (/^text\/plain|markdown/i.test(page.contentType)) return { platform: "web", title: url, url: page.url, markdown: page.body, photos: [] };
	if (!/html|xml/i.test(page.contentType) && page.contentType) throw new Error(`This link is ${page.contentType.split(";")[0]}, not a page. Use fetch_content for PDFs and documents.`);
	return readPage({ html: page.body, url: page.url }, ctx.signal);
}
