/**
 * One link in, one result out: route to the adapter, fall back to the web
 * page when an adapter cannot read the link, then attach photos and, when a
 * post carries a video and the caller asked for it, the video's transcript
 * and frames.
 */
import { pullBluesky } from "./adapters/bluesky.ts";
import { NotHandled, pullGist, pullGithub } from "./adapters/github.ts";
import { pullHackerNews } from "./adapters/hackernews.ts";
import { pullMastodon } from "./adapters/mastodon.ts";
import { pullReddit } from "./adapters/reddit.ts";
import { pullLinkedin, pullThreads } from "./adapters/social-pages.ts";
import { pullWeb } from "./adapters/web.ts";
import { pullX } from "./adapters/x.ts";
import { defang, normalize } from "./host-guard.ts";
import { HttpError, RefusedError } from "./http.ts";
import { allowedMediaUrl, fetchImages, imageLinks, isAutoFetchableImage, UNLOADABLE_IMAGE } from "./media/images.ts";
import { pullVideo } from "./media/video.ts";
import type { AdapterContext, Pulled } from "./types.ts";
import { classify, parseUrl, type Target } from "./url.ts";

/** Posts and comments, where an image link is part of what was said; pages and READMEs link images for decoration. */
const LINKED_IMAGES = new Set(["x", "bluesky", "threads", "mastodon", "reddit", "hackernews", "linkedin"]);

export interface PullDeps {
	readonly video: typeof pullVideo;
	readonly images: typeof fetchImages;
}

const DEFAULT_DEPS: PullDeps = { video: pullVideo, images: fetchImages };

async function route(target: Target, url: string, ctx: AdapterContext, deps: PullDeps): Promise<Pulled> {
	switch (target.kind) {
		case "x": return pullX(target.id, ctx);
		case "bluesky": return pullBluesky(target.actor, target.rkey, ctx);
		case "threads": return pullThreads(target.url, ctx);
		case "reddit": return pullReddit({ path: target.path }, ctx);
		case "reddit-share": return pullReddit({ share: target.url }, ctx);
		case "hackernews": return pullHackerNews(target.id, ctx);
		case "github": return pullGithub(target.owner, target.repo, target.rest, ctx);
		case "gist": return pullGist(target.id, ctx);
		case "linkedin": return pullLinkedin(target.url, ctx);
		case "mastodon": return pullMastodon(target.origin, target.id, ctx);
		case "video": return deps.video(target.url, target.site, ctx);
		case "image": return { platform: "image", title: target.url, url: target.url, markdown: `Image: ${target.url}`, photos: [target.url] };
		case "web": return pullWeb(target.url, ctx);
		default: return pullWeb(url, ctx);
	}
}

/** Without a login GitHub's API allows 60 requests an hour for the whole machine; its pages have no such limit. */
const atApiLimit = (target: Target, error: unknown): boolean =>
	(target.kind === "github" || target.kind === "gist") && error instanceof HttpError && (error.status === 403 || error.status === 429);

/** Adapters whose failure means "not this kind of page" rather than "the site refused". */
function fallsBack(target: Target, error: unknown): boolean {
	if (error instanceof RefusedError) return false;
	if (error instanceof NotHandled) return true;
	if (target.kind === "mastodon") return true;
	if (atApiLimit(target, error)) return true;
	// Instagram photo posts and other pages yt-dlp has no video for.
	return target.kind === "video" && target.site !== "file" && /unsupported url|no video|no media|not a video|there is no video/i.test(String((error as Error)?.message));
}

/** Transcript and frames of a video inside a post, with the video's own heading dropped. */
async function attachVideo(pulled: Pulled, sourceUrl: string, ctx: AdapterContext, deps: PullDeps): Promise<Pulled> {
	if (!pulled.videoUrl) return pulled;
	try {
		// The URL comes from the post's third-party JSON, so it gets the same check as a link the user gave.
		const checked = parseUrl(pulled.videoUrl);
		if (ctx.allowHost && !allowedMediaUrl(checked.href, sourceUrl, ctx.allowHost)) {
			return { ...pulled, markdown: `${pulled.markdown}\n\n_The attached video was not read because host-guard refused ${defang(normalize(checked.hostname))}._` };
		}
		const video = await deps.video(checked.href, "file", { ...ctx, options: { ...ctx.options, comments: 0, images: false } });
		const sections = video.markdown.split(/\n(?=## )/).filter((part) => /^## (Transcript|Frames)/.test(part)).map((part) => part.trim());
		return { ...pulled, markdown: [pulled.markdown, "# Attached video", ...sections].join("\n\n"), images: [...(pulled.images ?? []), ...(video.images ?? [])], files: video.files };
	} catch (error) {
		ctx.signal?.throwIfAborted();
		const message = error instanceof Error ? error.message : String(error);
		return { ...pulled, markdown: `${pulled.markdown}\n\n_The attached video could not be read: ${message}_` };
	}
}

export async function pull(raw: string, ctx: AdapterContext, deps: PullDeps = DEFAULT_DEPS, wantsVideo = false): Promise<Pulled> {
	const url = parseUrl(raw);
	const target = classify(url);
	let pulled: Pulled;
	try {
		pulled = await route(target, url.href, ctx, deps);
	} catch (error) {
		ctx.signal?.throwIfAborted();
		if (!fallsBack(target, error)) throw error;
		try {
			pulled = await pullWeb(url.href, ctx);
		} catch (pageError) {
			ctx.signal?.throwIfAborted();
			// The page of a private repository says "not found", which hides that the limit was the cause.
			throw atApiLimit(target, error) ? error : pageError;
		}
	}
	const linked = LINKED_IMAGES.has(pulled.platform)
		? imageLinks(pulled.markdown).filter((img) => isAutoFetchableImage(img, url.href, ctx.config.hostGuardAllow))
		: [];
	const photos = [...new Set([...(pulled.photos ?? []), ...linked])].filter((img) => allowedMediaUrl(img, url.href, ctx.allowHost));
	// The attached video is read while the photos download. If the photos fail, the video read is stopped,
	// and a no-op catch keeps its rejection handled.
	const stopVideo = new AbortController();
	const videoCtx = { ...ctx, signal: ctx.signal ? AbortSignal.any([ctx.signal, stopVideo.signal]) : stopVideo.signal };
	const video = target.kind !== "video" && wantsVideo ? attachVideo(pulled, url.href, videoCtx, deps) : undefined;
	video?.catch(() => {});
	let images: Awaited<ReturnType<PullDeps["images"]>> | undefined;
	const wantImages = ctx.options.images && (pulled.platform !== "web" || ctx.options.imagesExplicit === true);
	try {
		images = wantImages && photos.length
			? await deps.images(photos, { fetcher: ctx.fetcher, signal: ctx.signal, lookup: ctx.lookup, allowHost: ctx.allowHost, sourceUrl: url.href })
			: undefined;
		if (images && target.kind === "image" && !images.length) throw new Error(UNLOADABLE_IMAGE);
	} catch (error) {
		stopVideo.abort();
		throw error;
	}
	if (video) pulled = await video;
	// The photos come first, before the post's own images and the video's frames.
	if (images?.length) pulled = { ...pulled, images: [...images, ...(pulled.images ?? [])] };
	return pulled;
}
