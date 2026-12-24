/**
 * An HTML page as markdown: title and preview metadata, then readable text from
 * the page's `<article>` or `<main>`, or the body without navigation. A large
 * page takes seconds, so callers go through page-thread.ts. The worker imports
 * this module, so it stays free of Pi and of anything that starts work.
 */
import { parse } from "node-html-parser";
import { plainLine, proseLines } from "./summary.ts";
import { decodeEntities, htmlToText, isoDate, jsonLd, metaTags } from "./text.ts";
import type { Pulled } from "./types.ts";

const DROP = "script, style, noscript, nav, header, footer, aside, form, svg, iframe, [role=navigation], [aria-hidden=true], .sidebar, .advert, .ad, .cookie, .newsletter";

/** Below this share of the page's text, the longest `<article>` is a teaser card, not the content. */
const ARTICLE_SHARE = 0.1;

export function mainText(html: string): string {
	const root = parse(html, { comment: false });
	const outer = root.querySelector("main") ?? root.querySelector("[role=main]") ?? root.querySelector("body") ?? root;
	const article = root.querySelectorAll("article").reduce<ReturnType<typeof root.querySelector>>((best, node) => (!best || node.text.length > best.text.length ? node : best), null);
	const scope = article && article.text.length >= outer.text.length * ARTICLE_SHARE ? article : outer;
	for (const node of scope.querySelectorAll(DROP)) node.remove();
	return htmlToText(scope.innerHTML);
}

type Author = { name?: unknown } | null | undefined;

/** JSON-LD names, which third-party pages ship as one object, a list, or nulls. */
function authorNames(author: Author | Author[]): string | undefined {
	const names = (Array.isArray(author) ? author : [author]).map((a) => a?.name).filter((name): name is string => typeof name === "string" && !!name.trim());
	return names.length ? names.join(", ") : undefined;
}

/** The og:image as an absolute link, or nothing when the page's value is not a URL. */
function previewImage(image: string | undefined, url: string): string[] {
	if (!image) return [];
	try {
		return [new URL(image, url).href];
	} catch {
		return [];
	}
}

/** The line every Wikipedia article starts with; it says nothing about the article. */
const WIKIPEDIA_TAGLINE = /^From Wikipedia, the free encyclopedia$/m;

/** `note` goes under the heading, for example to say how the page was read. */
export function webFromHtml(html: string, url: string, note?: string): Pulled {
	const meta = metaTags(html);
	const tag = /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1]?.trim();
	const title = meta.get("og:title") ?? (tag ? decodeEntities(tag) : undefined) ?? new URL(url).hostname;
	const article = jsonLd(html).find((block) => typeof (block as { articleBody?: unknown }).articleBody === "string") as { articleBody?: string; author?: Author | Author[]; datePublished?: string } | undefined;
	const author = authorNames(article?.author) ?? meta.get("author") ?? meta.get("article:author");
	const date = isoDate(article?.datePublished ?? meta.get("article:published_time") ?? meta.get("date"));
	const description = meta.get("og:description") ?? meta.get("description");
	const body = mainText(html);
	const longer = article?.articleBody && article.articleBody.length > body.length ? article.articleBody : body;
	const head = [`# ${title}`, [meta.get("og:site_name"), author, date].filter(Boolean).join(" · "), url, description && !longer.startsWith(description.slice(0, 60)) ? `> ${description}` : "", note ? `\n${note}` : ""].filter(Boolean).join("\n");
	const byline = plainLine([meta.get("og:site_name"), author, date].filter(Boolean).join(" · "));
	const summary = [byline, ...(description ? [plainLine(description)] : proseLines(longer.replace(WIKIPEDIA_TAGLINE, ""), title, 2))].filter(Boolean);
	return { platform: "web", title, url, markdown: `${head}\n\n${longer || "(no readable text found; the page may need JavaScript)"}`, summary, photos: previewImage(meta.get("og:image"), url) };
}
