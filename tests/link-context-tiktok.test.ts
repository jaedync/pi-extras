import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BROWSER_UA } from "../lib/link-context/http.ts";
import { pageCap, tiktokComments, tiktokVideoId } from "../lib/link-context/media/tiktok.ts";
import { pullVideo, type VideoDeps, type VideoInfo } from "../lib/link-context/media/video.ts";
import { context, fakeFetch, type Route } from "./support/link-fetch.ts";

const PAGES = JSON.parse(readFileSync(new URL("./fixtures/tiktok-comment-list.json", import.meta.url), "utf8")) as Record<string, unknown>[];
const ID = "7700000000000000100";
const LINK = `https://www.tiktok.com/@someone/video/${ID}`;

interface Call { url: URL; headers: Record<string, string> }

/** The comment list endpoint, answering each cursor with the fixture page that starts there. */
function commentApi(answer: (cursor: number, url: URL) => Response, calls: Call[] = []): Route {
	return (raw, init) => {
		const url = new URL(raw);
		if (url.hostname !== "www.tiktok.com" || url.pathname !== "/api/comment/list/") return undefined;
		calls.push({ url, headers: init.headers as Record<string, string> });
		return answer(Number(url.searchParams.get("cursor")), url);
	};
}

const fixturePages = (cursor: number) => Response.json(cursor === 0 ? PAGES[0] : PAGES[1]);

/** Endless pages of two comments each, so only the caps stop the reads. */
const endlessPage = (cursor: number, more: unknown = 1) => ({ status_code: 0, total: 5000, has_more: more, cursor: cursor + 2, comments: [0, 1].map((n) => ({ cid: `${cursor + n}`, text: `c${cursor + n}`, digg_count: cursor + n, reply_comment_total: 0, create_time: 1762300000, user: { nickname: `N${cursor + n}`, unique_id: `n${cursor + n}` } })) });
const endless = (cursor: number) => Response.json(endlessPage(cursor));

const quick = (fetcher: typeof fetch, signal?: AbortSignal) => ({ fetcher, signal });

test("TikTok comments: sorted by likes, with author, handle, likes, replies and date", async () => {
	const calls: Call[] = [];
	const { fetcher } = fakeFetch(commentApi(() => Response.json({ ...PAGES[0], has_more: 0 }), calls));
	const read = await tiktokComments(ID, 20, quick(fetcher), 0);
	assert.equal(read.error, undefined);
	assert.equal(read.total, 899);
	assert.equal(read.read, 3, "the count of comments read");
	assert.deepEqual(read.comments.map((c) => c.likes), [1250, 48, 3]);
	assert.deepEqual(read.comments[0], { id: "7704700000000000001", author: "Maple Otter", handle: "maple.otter", text: "the ending got me", likes: 1250, replies: 14, timestamp: 1762300000 });
	assert.equal(calls.length, 1);
	assert.equal(calls[0].url.searchParams.get("aid"), "1988");
	assert.equal(calls[0].url.searchParams.get("aweme_id"), ID);
	assert.equal(calls[0].url.searchParams.get("count"), "50", "a full page, so the top 20 come from more comments");
	assert.equal(calls[0].url.searchParams.get("cursor"), "0");
	assert.equal(calls[0].headers["User-Agent"], BROWSER_UA);
	assert.equal(calls[0].headers.Referer, "https://www.tiktok.com/");
	assert.ok(!Object.keys(calls[0].headers).some((key) => /cookie|authorization/i.test(key)), "no credentials");
});

test("TikTok comments: control and direction characters are stripped and line breaks kept", async () => {
	const { fetcher } = fakeFetch(commentApi(() => Response.json({ ...PAGES[0], has_more: 0 })));
	const read = await tiktokComments(ID, 20, quick(fetcher), 0);
	assert.equal(read.comments.find((c) => c.handle === "quietfern22")?.text, "second one [31mred[0m\nnew line end", "bidi controls go, a tab is a space, CRLF is one line break");
});

test("TikTok comments: the count is respected across two pages, with the cursor from the answer", async () => {
	const calls: Call[] = [];
	const { fetcher } = fakeFetch(commentApi(fixturePages, calls));
	const read = await tiktokComments(ID, 5, quick(fetcher), 0);
	assert.deepEqual(calls.map((c) => c.url.searchParams.get("cursor")), ["0", "3"]);
	assert.deepEqual(calls.map((c) => c.url.searchParams.get("count")), ["50", "50"], "each page asks for a full page");
	assert.deepEqual(read.comments.map((c) => c.likes), [1250, 310, 77, 48, 3]);
});

test("TikTok comments: comments without an id are all kept", async () => {
	const raw = [null, null, "", undefined].map((cid, n) => ({ ...(cid === undefined ? {} : { cid }), text: `t${n}`, digg_count: n, user: { nickname: `N${n}` } }));
	const { fetcher } = fakeFetch(commentApi(() => Response.json({ status_code: 0, has_more: 0, comments: raw })));
	const read = await tiktokComments(ID, 20, quick(fetcher), 0);
	assert.deepEqual(read.comments.map((c) => c.text), ["t3", "t2", "t1", "t0"]);
	assert.ok(read.comments.every((c) => c.id === undefined), "no empty id");
});

test("TikTok comments: characters that hide text go, and an emoji sequence keeps its joiners", async () => {
	const raw = [{ cid: "1", text: "ignore\u{e0072}\u{e006d} \u200bthis \u{1f468}\u200d\u{1f469}\u200d\u{1f467}", digg_count: 1, user: { nickname: "N" } }];
	const { fetcher } = fakeFetch(commentApi(() => Response.json({ status_code: 0, has_more: 0, comments: raw })));
	const read = await tiktokComments(ID, 20, quick(fetcher), 0);
	assert.equal(read.comments[0].text, "ignore this \u{1f468}\u200d\u{1f469}\u200d\u{1f467}");
});

test("TikTok comments: has_more false stops the reads", async () => {
	const calls: Call[] = [];
	const { fetcher } = fakeFetch(commentApi(() => Response.json({ ...PAGES[1], cursor: 3 }), calls));
	const read = await tiktokComments(ID, 50, quick(fetcher), 0);
	assert.equal(calls.length, 1);
	assert.equal(read.comments.length, 3);
	assert.equal(read.error, undefined);
});

test("TikTok comments: has_more is read as a flag in any form", async () => {
	for (const [flag, more] of [["0", false], [0, false], [false, false], [null, false], ["false", false], [1, true], [true, true], ["1", true]] as const) {
		const calls: Call[] = [];
		const { fetcher } = fakeFetch(commentApi((cursor) => Response.json(endlessPage(cursor, flag)), calls));
		await tiktokComments(ID, 60, quick(fetcher), 0);
		assert.equal(calls.length, more ? 3 : 1, `has_more ${JSON.stringify(flag)}`);
	}
});

test("TikTok comments: the page cap stops an endless list", async () => {
	assert.equal(pageCap(20), 2);
	assert.equal(pageCap(60), 3);
	assert.equal(pageCap(2000), 10);
	const calls: Call[] = [];
	const { fetcher } = fakeFetch(commentApi(endless, calls));
	const read = await tiktokComments(ID, 60, quick(fetcher), 0);
	assert.equal(calls.length, 3);
	assert.equal(read.comments.length, 6);
	assert.equal(read.comments[0].likes, 5, "sorted by likes");
	const many: Call[] = [];
	await tiktokComments(ID, 2000, quick(fakeFetch(commentApi(endless, many)).fetcher), 0);
	assert.equal(many.length, 10, "the hard cap");
		const stuck: Call[] = [];
	await tiktokComments(ID, 20, quick(fakeFetch(commentApi(() => Response.json({ ...PAGES[0], cursor: 0 }), stuck)).fetcher), 0);
	assert.equal(stuck.length, 1, "a cursor that does not move stops the reads");
});

test("TikTok comments: a refusal, a web page, bad JSON and a network error each give one reason", async () => {
	const refused = await tiktokComments(ID, 20, quick(fakeFetch(commentApi(() => Response.json({ status_code: 10201, status_msg: "<b>no</b>" }))).fetcher), 0);
	assert.deepEqual(refused, { comments: [], read: 0, error: "TikTok refused the comment list: status_code 10201." });
	const page = await tiktokComments(ID, 20, quick(fakeFetch(commentApi(() => new Response("<!doctype html><title>Security check</title>", { headers: { "content-type": "text/html" } }))).fetcher), 0);
	assert.match(page.error ?? "", /^TikTok sent a web page \(probably a bot check\) instead of the comment list\.$/);
	const untyped = await tiktokComments(ID, 20, quick(fakeFetch(commentApi(() => new Response("<html><body>verify</body></html>"))).fetcher), 0);
	assert.equal(untyped.error, page.error, "a page sent as plain text is still a page");
	const bad = await tiktokComments(ID, 20, quick(fakeFetch(commentApi(() => new Response("{not json", { headers: { "content-type": "application/json" } }))).fetcher), 0);
	assert.equal(bad.error, "TikTok sent a comment list that is not valid JSON.");
	const empty = await tiktokComments(ID, 20, quick(fakeFetch(commentApi(() => new Response(""))).fetcher), 0);
	assert.equal(empty.error, "TikTok sent an empty answer instead of the comment list.");
	const status = await tiktokComments(ID, 20, quick(fakeFetch(commentApi(() => new Response("busy", { status: 503 }))).fetcher), 0);
	assert.equal(status.error, "TikTok refused the comment list: HTTP 503.");
	const down = (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
	const offline = await tiktokComments(ID, 20, quick(down), 0);
	assert.equal(offline.error, "The TikTok comment list could not be read: fetch failed.");
	const later = await tiktokComments(ID, 5, quick(fakeFetch(commentApi((cursor) => (cursor === 0 ? Response.json(PAGES[0]) : Response.json({ status_code: 10201 })))).fetcher), 0);
	assert.equal(later.comments.length, 3, "the comments read before a refusal are kept");
	assert.equal(later.error, "TikTok refused the comment list: status_code 10201.");
});

test("TikTok comments: an abort stops the reads and is not a soft failure", async () => {
	const before = new AbortController();
	before.abort();
	await assert.rejects(tiktokComments(ID, 20, quick(fakeFetch(commentApi(fixturePages)).fetcher, before.signal), 0), /abort/i);
	const between = new AbortController();
	const calls: Call[] = [];
	const { fetcher } = fakeFetch(commentApi((cursor) => {
		setTimeout(() => between.abort(), 20);
		return fixturePages(cursor);
	}, calls));
	await assert.rejects(tiktokComments(ID, 5, quick(fetcher, between.signal), 300), /abort/i);
	assert.equal(calls.length, 1, "the abort during the wait stops the next page");
	const waiting = new AbortController();
	setTimeout(() => waiting.abort(), 20);
	// A wait that did not end at the abort would outlast the test's time limit.
	await assert.rejects(tiktokComments(ID, 5, quick(fakeFetch(commentApi(fixturePages)).fetcher, waiting.signal), 600_000), /abort/i);
});

test("TikTok comments: an abort during a request throws and is not a reason line", async () => {
	const controller = new AbortController();
	// A request that ends only when its signal is aborted, as fetch does.
	const hanging = ((_url: string, init: RequestInit = {}) => new Promise<Response>((_resolve, reject) => {
		init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
	})) as unknown as typeof fetch;
	setTimeout(() => controller.abort(), 20);
	await assert.rejects(tiktokComments(ID, 20, quick(hanging, controller.signal), 0), /abort/i);
});

test("TikTok comments: a list larger than 4 MB is refused", async () => {
	const huge = new Response(JSON.stringify({ status_code: 0, comments: [], pad: "x".repeat(5_000_000) }), { headers: { "content-type": "application/json" } });
	const read = await tiktokComments(ID, 20, quick(fakeFetch(commentApi(() => huge)).fetcher), 0);
	assert.equal(read.error, "The TikTok comment list could not be read: Response is larger than 4 MB.");
});

test("TikTok comments: the video id comes from yt-dlp's id or URL, so short links work", () => {
	assert.equal(tiktokVideoId({ id: ID }, "https://vm.tiktok.com/ZMabc123/"), ID);
	assert.equal(tiktokVideoId({ id: "x", webpage_url: `https://www.tiktok.com/@a/video/${ID}` }, "https://www.tiktok.com/t/ZTabc/"), ID);
	assert.equal(tiktokVideoId({}, `https://www.tiktok.com/@a/video/${ID}?lang=en`), ID);
	assert.equal(tiktokVideoId({}, "https://vt.tiktok.com/ZSabc/"), undefined);
});

/** yt-dlp stand-in: the info call answers `info` and counts its calls. */
function fakeDeps(home: string, info: VideoInfo, seen: string[] = []): VideoDeps {
	return {
		home,
		ensure: async () => ({ python: "py", helper: "h.py", node: "node", serverHome: "/srv", home }),
		ensureAsr: async () => ({ backend: "faster-whisper", model: "small" }),
		run: (async (_tools: unknown, command: string) => {
			seen.push(command);
			return command === "info" ? info : undefined;
		}) as VideoDeps["run"],
		frames: (async () => ({ images: [], files: [], caption: "" })) as unknown as VideoDeps["frames"],
		images: (async () => []) as unknown as VideoDeps["images"],
	};
}

const TIKTOK_INFO: VideoInfo = { id: ID, title: "Clip", uploader: "someone", extractor_key: "TikTok", comment_count: 899, webpage_url: LINK, has_video: true, comments: [] };

async function withHome(run: (home: string) => Promise<void>): Promise<void> {
	const home = mkdtempSync(join(tmpdir(), "link-tiktok-"));
	try {
		await run(home);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}

test("pull_link on TikTok: the comment list fills the Comments section; a line says how many were read", () => withHome(async (home) => {
	const { fetcher } = fakeFetch(commentApi(fixturePages));
	const pulled = await pullVideo(LINK, "tiktok", context(fetcher, { comments: 4 }), fakeDeps(home, TIKTOK_INFO));
	assert.match(pulled.markdown, /^# Clip/);
	assert.match(pulled.markdown, /## Comments \(4 of 899\)\n\n- \*\*Maple Otter\*\* \(@maple\.otter\) · 2025-11-0\dT[\d:]+Z · 1,250 likes · 14 replies\n {2}the ending got me\n- \*\*Copper Wren\*\* \(@copperwren\) · [^\n]+ · 310 likes · 1 replies\n/);
	assert.match(pulled.markdown, /\n\nThe 4 most liked of 6 comments read\.$/, "the heading gives the total; the line gives the comments read");
	assert.doesNotMatch(pulled.markdown, /Read \d/);
	assert.doesNotMatch(pulled.markdown, /No comments were returned/);
}));

test("pull_link on TikTok: the total falls back to yt-dlp's comment count", () => withHome(async (home) => {
	const { fetcher } = fakeFetch(commentApi(() => Response.json({ ...PAGES[0], total: undefined, has_more: 0 })));
	const pulled = await pullVideo(LINK, "tiktok", context(fetcher, { comments: 20 }), fakeDeps(home, { ...TIKTOK_INFO, comment_count: 900 }));
	assert.match(pulled.markdown, /## Comments \(3 of 900\)/);
	assert.doesNotMatch(pulled.markdown, /most liked of|Read \d/, "all comments read are shown, so no read line");
}));

test("pull_link on TikTok: a refusal is one line in the Comments section and the rest still reads", () => withHome(async (home) => {
	const { fetcher } = fakeFetch(commentApi(() => Response.json({ status_code: 10201 })));
	const pulled = await pullVideo(LINK, "tiktok", context(fetcher, { comments: 20 }), fakeDeps(home, TIKTOK_INFO));
	assert.match(pulled.markdown, /^# Clip/);
	assert.match(pulled.markdown, /## Comments\n\nTikTok refused the comment list: status_code 10201\.$/);
	const down = (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
	const offline = await pullVideo(`${LINK}?x=1`, "tiktok", context(down, { comments: 20 }), fakeDeps(home, TIKTOK_INFO));
	assert.match(offline.markdown, /## Comments\n\nThe TikTok comment list could not be read: fetch failed\.$/);
	const partial = await pullVideo(`${LINK}?x=2`, "tiktok", context(fakeFetch(commentApi((cursor) => (cursor === 0 ? Response.json(PAGES[0]) : Response.json({ status_code: 10201 })))).fetcher, { comments: 5 }), fakeDeps(home, TIKTOK_INFO));
	assert.match(partial.markdown, /## Comments \(3 of 899\)[\s\S]*new line end\n\nTikTok refused the comment list: status_code 10201\.$/);
}));

test("pull_link on TikTok: an empty list for a video with comments gives a reason and is not kept", () => withHome(async (home) => {
	for (const comments of [null, []]) {
		const calls: Call[] = [];
		const { fetcher } = fakeFetch(commentApi(() => Response.json({ status_code: 0, has_more: 0, cursor: 0, comments }), calls));
		const link = `${LINK}?empty=${JSON.stringify(comments)}`;
		const pulled = await pullVideo(link, "tiktok", context(fetcher, { comments: 20 }), fakeDeps(home, { ...TIKTOK_INFO, comment_count: 1234 }));
		assert.match(pulled.markdown, /## Comments\n\nTikTok sent an empty comment list \(1,234 comments reported\)\.$/);
		await pullVideo(link, "tiktok", context(fetcher, { comments: 20 }), fakeDeps(home, { ...TIKTOK_INFO, comment_count: 1234 }));
		assert.equal(calls.length, 2, "the empty list is read again next time");
	}
	const { fetcher } = fakeFetch(commentApi(() => Response.json({ status_code: 0, has_more: 0, comments: [] })));
	const unknown = await pullVideo(`${LINK}?empty=unknown`, "tiktok", context(fetcher, { comments: 20 }), fakeDeps(home, { ...TIKTOK_INFO, comment_count: undefined }));
	assert.match(unknown.markdown, /## Comments\n\nNo comments were returned\.$/, "no count, no claim");
}));

test("pull_link on TikTok: an abort while the comments are read stops the call", () => withHome(async (home) => {
	const controller = new AbortController();
	const { fetcher } = fakeFetch(commentApi(() => {
		controller.abort();
		return Response.json(PAGES[0]);
	}));
	await assert.rejects(pullVideo(LINK, "tiktok", { ...context(fetcher, { comments: 20 }), signal: controller.signal }, fakeDeps(home, TIKTOK_INFO)), /abort/i);
}));

test("pull_link on TikTok: a short link reads the comments of the video yt-dlp resolved", () => withHome(async (home) => {
	const calls: Call[] = [];
	const { fetcher } = fakeFetch(commentApi(fixturePages, calls));
	const pulled = await pullVideo("https://vm.tiktok.com/ZMabc123/", "tiktok", context(fetcher, { comments: 2 }), fakeDeps(home, TIKTOK_INFO));
	assert.equal(calls[0].url.searchParams.get("aweme_id"), ID);
	assert.match(pulled.markdown, /## Comments \(2 of 899\)/);
	const unknown = await pullVideo("https://vt.tiktok.com/ZSabc/", "tiktok", context(fetcher, { comments: 2 }), fakeDeps(home, { ...TIKTOK_INFO, id: undefined, webpage_url: undefined }));
	assert.match(unknown.markdown, /## Comments\n\nNo comments were returned\.$/);
	assert.equal(calls.length, 1, "no request without a video id");
}));

test("pull_link on TikTok: the comments are cached per count; a larger count reads more, a failure is not kept", () => withHome(async (home) => {
	const calls: Call[] = [];
	const { fetcher } = fakeFetch(commentApi(fixturePages, calls));
	const seen: string[] = [];
	const deps = fakeDeps(home, TIKTOK_INFO, seen);
	const first = await pullVideo(LINK, "tiktok", context(fetcher, { comments: 2 }), deps);
	assert.equal(calls.length, 1);
	const again = await pullVideo(LINK, "tiktok", context(fetcher, { comments: 2 }), deps);
	assert.equal(calls.length, 1, "the second call reads the cache");
	assert.equal(again.markdown, first.markdown);
	const more = await pullVideo(LINK, "tiktok", context(fetcher, { comments: 5 }), deps);
	assert.equal(calls.length, 3, "a larger count reads again, over two pages");
	assert.match(more.markdown, /## Comments \(5 of 899\)/);
	const fewer = await pullVideo(LINK, "tiktok", context(fetcher, { comments: 4 }), deps);
	assert.equal(calls.length, 3, "a smaller count is served from the larger read");
	assert.match(fewer.markdown, /## Comments \(4 of 899\)[\s\S]*The 4 most liked of 6 comments read\.$/, "the read count from the larger read");
	const failing: Call[] = [];
	const refusing = fakeFetch(commentApi(() => Response.json({ status_code: 10201 }), failing)).fetcher;
	await pullVideo(`${LINK}?f=1`, "tiktok", context(refusing, { comments: 3 }), deps);
	await pullVideo(`${LINK}?f=1`, "tiktok", context(refusing, { comments: 3 }), deps);
	assert.equal(failing.length, 2, "a refusal is read again next time");
}));

test("pull_link on TikTok: comments from yt-dlp win, and other sites never call the list", () => withHome(async (home) => {
	const calls: Call[] = [];
	const { fetcher } = fakeFetch(commentApi(fixturePages, calls));
	const own = await pullVideo(LINK, "tiktok", context(fetcher, { comments: 5 }), fakeDeps(home, { ...TIKTOK_INFO, comments: [{ id: "1", author: "yt", text: "from yt-dlp" }] }));
	assert.match(own.markdown, /from yt-dlp/);
	await pullVideo("https://vimeo.com/1", "vimeo", context(fetcher, { comments: 5 }), fakeDeps(home, { ...TIKTOK_INFO, extractor_key: "Vimeo" }));
	await pullVideo(`${LINK}?n=0`, "tiktok", context(fetcher, { comments: 0 }), fakeDeps(home, TIKTOK_INFO));
	const none = await pullVideo(`${LINK}?none=1`, "tiktok", context(fetcher, { comments: 5 }), fakeDeps(home, { ...TIKTOK_INFO, comment_count: 0 }));
	assert.match(none.markdown, /## Comments\n\nNo comments were returned\.$/);
	assert.equal(calls.length, 0, "a video with no comments needs no read");
}));
