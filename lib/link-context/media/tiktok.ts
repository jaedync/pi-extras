/**
 * TikTok comments from TikTok's own web comment list. yt-dlp reads TikTok's
 * comment count but returns no comments, so pull_link reads the list that the
 * web player reads: no login, no cookies, no signed URL. The list can end
 * before the count it reports, so a result can be partial.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { stripInvisible } from "../../invisible.ts";
import { clean } from "../format.ts";
import { BROWSER_UA, get, type HttpResult } from "../http.ts";
import type { AdapterContext } from "../types.ts";
import type { VideoComment, VideoInfo } from "./video.ts";

const LIST = "https://www.tiktok.com/api/comment/list/";
/** The most comments one page gives. Each page asks for all of them: the most liked of a full page are better top comments. */
const PAGE_SIZE = 50;
/** Pages past this cost more requests than a reader needs: 500 comments. */
const MAX_PAGES = 10;
/** A short wait between pages, so the reads do not look like a flood. */
export const PAGE_DELAY_MS = 300;
const MAX_LIST_BYTES = 4_000_000;

export interface TiktokRead {
	/** The most liked comments read, at most the count asked for. */
	readonly comments: VideoComment[];
	/** All comments read, before the cut to the count asked for. */
	readonly read: number;
	readonly total?: number;
	/** Why the reads stopped early, in words. */
	readonly error?: string;
}

/** Pages for `limit` comments: one more than full pages need, because pages can come back short. */
export function pageCap(limit: number): number {
	return Math.min(MAX_PAGES, Math.ceil(limit / PAGE_SIZE) + 1);
}

const VIDEO_ID = /^\d{8,25}$/;
const VIDEO_PATH = /\/(?:video|photo)\/(\d{8,25})(?:\/|$)/;

/** The video id: yt-dlp's id, or the id in its resolved URL or in the link, so short links work. */
export function tiktokVideoId(info: Pick<VideoInfo, "id" | "webpage_url">, url: string): string | undefined {
	if (info.id && VIDEO_ID.test(info.id)) return info.id;
	for (const link of [info.webpage_url, url]) {
		const id = link && URL.canParse(link) ? VIDEO_PATH.exec(new URL(link).pathname)?.[1] : undefined;
		if (id) return id;
	}
	return undefined;
}

/** Comment text keeps its line breaks and emoji; other control characters, and those that reorder or hide text, go. */
function commentText(value: unknown): string {
	return stripInvisible(String(value ?? "").replace(/\r\n?/g, "\n").replace(/\t/g, " ").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, ""));
}

const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);

interface RawComment {
	cid?: unknown;
	text?: unknown;
	digg_count?: unknown;
	reply_comment_total?: unknown;
	create_time?: unknown;
	user?: { nickname?: unknown; unique_id?: unknown } | null;
}

interface RawList {
	status_code?: unknown;
	total?: unknown;
	has_more?: unknown;
	cursor?: unknown;
	comments?: RawComment[] | null;
}

function toComment(raw: RawComment): VideoComment {
	const nickname = clean(raw.user?.nickname, 80);
	const handle = clean(raw.user?.unique_id, 80);
	const cid = typeof raw.cid === "string" || typeof raw.cid === "number" ? clean(raw.cid, 40) : "";
	const fields: VideoComment = {
		id: cid || undefined,
		author: nickname || handle || "unknown",
		handle: handle || undefined,
		text: commentText(raw.text),
		likes: count(raw.digg_count),
		replies: count(raw.reply_comment_total),
		timestamp: count(raw.create_time),
	};
	return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as VideoComment;
}

/** TikTok sends `has_more` as 1 or 0; a string or a boolean reads the same way. */
function hasMore(value: unknown): boolean {
	return value === true || value === "true" || (typeof value !== "boolean" && Number(value) >= 1);
}

/** A failure that ends the reads with a reason, as opposed to the caller's abort. */
class Refused extends Error {}

/** One page of the list, or a Refused with the reason in words. */
async function readPage(id: string, size: number, cursor: number, ctx: Pick<AdapterContext, "signal" | "fetcher" | "lookup" | "allowHost">): Promise<RawList> {
	const url = `${LIST}?aid=1988&aweme_id=${encodeURIComponent(id)}&count=${size}&cursor=${cursor}`;
	let result: HttpResult;
	try {
		result = await get(url, { signal: ctx.signal, fetcher: ctx.fetcher, lookup: ctx.lookup, allowHost: ctx.allowHost, agents: [BROWSER_UA], headers: { Accept: "application/json, text/plain, */*", Referer: "https://www.tiktok.com/" }, accept: () => true, maxBytes: MAX_LIST_BYTES });
	} catch (error) {
		ctx.signal?.throwIfAborted();
		throw new Refused(`The TikTok comment list could not be read: ${clean(error instanceof Error ? error.message : error, 200).replace(/\.$/, "")}.`);
	}
	if (result.status < 200 || result.status >= 300) throw new Refused(`TikTok refused the comment list: HTTP ${result.status}.`);
	const body = result.body.trim();
	if (!body) throw new Refused("TikTok sent an empty answer instead of the comment list.");
	if (/html/i.test(result.contentType) || body.startsWith("<")) throw new Refused("TikTok sent a web page (probably a bot check) instead of the comment list.");
	let list: unknown;
	try {
		list = JSON.parse(body);
	} catch {
		throw new Refused("TikTok sent a comment list that is not valid JSON.");
	}
	if (!list || typeof list !== "object" || Array.isArray(list)) throw new Refused("TikTok sent an answer that is not a comment list.");
	const code = (list as RawList).status_code;
	if (code !== 0 && code !== undefined) throw new Refused(`TikTok refused the comment list: status_code ${typeof code === "number" ? code : clean(code, 40)}.`);
	return list as RawList;
}

/**
 * Up to `limit` comments, most liked first. Pages follow the list's cursor
 * until there are enough, the list ends, or the page cap is reached. A failure
 * keeps the comments read before it and names the reason; an abort throws.
 */
export async function tiktokComments(id: string, limit: number, ctx: Pick<AdapterContext, "signal" | "fetcher" | "lookup" | "allowHost">, delayMs = PAGE_DELAY_MS): Promise<TiktokRead> {
	const found = new Map<string, VideoComment>();
	let total: number | undefined;
	let error: string | undefined;
	let cursor = 0;
	let unnamed = 0;
	for (let page = 0; page < pageCap(limit) && found.size < limit; page++) {
		if (page > 0 && delayMs > 0) await sleep(delayMs, undefined, { signal: ctx.signal });
		ctx.signal?.throwIfAborted();
		let list: RawList;
		try {
			list = await readPage(id, PAGE_SIZE, cursor, ctx);
		} catch (failure) {
			if (!(failure instanceof Refused)) throw failure;
			error = failure.message;
			break;
		}
		total = count(list.total) ?? total;
		for (const raw of Array.isArray(list.comments) ? list.comments : []) {
			if (!raw || typeof raw !== "object") continue;
			const comment = toComment(raw);
			// A comment without an id cannot repeat one already read, so each gets its own key.
			const key = comment.id ?? `#${unnamed++}`;
			if (!found.has(key)) found.set(key, comment);
		}
		const next = count(list.cursor);
		// A cursor that does not move would read the same page again.
		if (!hasMore(list.has_more) || next === undefined || next <= cursor) break;
		cursor = next;
	}
	const comments = [...found.values()].sort((a, b) => (b.likes ?? 0) - (a.likes ?? 0)).slice(0, limit);
	return { comments, read: found.size, ...(total === undefined ? {} : { total }), ...(error ? { error } : {}) };
}
