/**
 * The Kagi search row (web_search or kagi_search), and the gov_search row,
 * whose results have the same shape. The band says what was searched and how
 * many results came back; under it sit the first results, and the popup lists
 * every result with its address and excerpt.
 */
import { SEP } from "../cc-phase.ts";
import type { Seg } from "../band/band.ts";
import type { SearchResult } from "../kagi/parser.ts";
import { formatDuration, link, type RenderDetails } from "../kagi/render.ts";
import { filterText } from "../gov-search/render.ts";
import { sanitize } from "./format.ts";
import { errorLines, more, mutedSeg, numberArg, plural, resultText, stringArg, textLines, titleSeg, wrapAll } from "./kit.ts";
import type { ToolSpec, View } from "./tool.ts";

/** Results listed under the band before `… N more results`. */
export const SEARCH_PREVIEW_RESULTS = 3;

const flat = (text: string) => sanitize(text).replace(/\s+/g, " ").trim();
const failed = (view: View) => !view.context.isPartial && view.context.isError;

function detailsOf(view: View): RenderDetails | undefined {
	if (!view.result || view.context.isPartial || failed(view)) return undefined;
	const details = view.result.details;
	return details && typeof details === "object" ? (details as RenderDetails) : undefined;
}

/** The results; Kagi leaves the list out when there are none. */
function resultsOf(view: View): SearchResult[] | undefined {
	const details = detailsOf(view);
	if (!details) return undefined;
	if (!Array.isArray(details.results)) return details.resultCount === 0 ? [] : undefined;
	return details.results.filter((result) => !!result && typeof result.title === "string" && typeof result.url === "string");
}

function hostOf(url: string): string {
	try {
		return new URL(url).hostname.replace(/^www\./, "");
	} catch {
		return "";
	}
}

/** All agents of the machine search one after the other (lib/kagi/pacing.ts), and this one is not at the front yet. */
const waits = (view: View): boolean => view.context.isPartial && (view.result?.details as { waiting?: unknown } | undefined)?.waiting === true;

function summary(view: View): Seg[] {
	if (waits(view)) return [mutedSeg(`${SEP}waiting for its turn`)];
	const details = detailsOf(view);
	const results = resultsOf(view);
	if (!details || !results) return [];
	const count = details.resultCount ?? results.length;
	const segs: Seg[] = [mutedSeg(`${SEP}${count === 0 ? "no results" : plural(count, "result")}`)];
	if (details.status === "partial") segs.push({ text: `${SEP}partial`, color: "warning" });
	if (details.cached) segs.push(mutedSeg(`${SEP}cached`));
	return segs;
}

function resultLine(view: View, result: SearchResult, rankWidth: number): string {
	const rank = view.paint.fg("dim", `${String(result.rank).padStart(rankWidth)}.`);
	const host = hostOf(result.url);
	return `${rank} ${view.paint.fg("toolOutput", flat(result.title))}${host ? `  ${link(view.paint.fg("muted", host), result.url)}` : ""}`;
}

/** Before structured details, or when a result carries none: its text. */
function plainLines(view: View, width: number): string[] {
	return wrapAll(textLines(resultText(view.result)).map((line) => view.paint.fg("toolOutput", line)), width);
}

function statusText(details: RenderDetails, results: readonly SearchResult[]): string {
	const shown = details.resultCount ?? results.length;
	const parts = [plural(shown, "result")];
	if (typeof details.requestedCount === "number" && details.requestedCount !== shown) parts.push(`of ${details.requestedCount} requested`);
	if (details.status === "partial") parts.push("partial");
	if (details.cached) parts.push("cached");
	if (typeof details.pagesFetched === "number" && details.pagesFetched > 1) parts.push(`${details.pagesFetched} pages`);
	return parts.join(SEP);
}

export function webSearchSpec(name: string): ToolSpec {
	return {
		name,
		label: () => name,
		title(view) {
			const query = stringArg(view.context.args, "query");
			const domain = stringArg(view.context.args, "domain");
			return [
				titleSeg(name),
				{ text: ` ${query ? flat(query) : "…"}`, color: query ? "accent" : "toolOutput" },
				...(domain ? [{ text: ` site:${flat(domain)}`, color: "toolOutput" }] : []),
				...summary(view),
			];
		},
		body(view, width) {
			if (failed(view)) return wrapAll(errorLines(view.paint, resultText(view.result)), width);
			if (!view.result || view.context.isPartial) return [];
			const results = resultsOf(view);
			if (!results) return plainLines(view, width).slice(0, SEARCH_PREVIEW_RESULTS);
			// One result more shows in the row a hint for it would take.
			const shown = view.context.expanded || results.length <= SEARCH_PREVIEW_RESULTS + 1 ? results : results.slice(0, SEARCH_PREVIEW_RESULTS);
			const rankWidth = String(Math.max(0, ...shown.map((result) => result.rank))).length;
			const lines = wrapAll(shown.map((result) => resultLine(view, result, rankWidth)), width);
			const hidden = results.length - shown.length;
			return hidden > 0 ? [...lines, more(view.paint, view.kit, plural(hidden, "more result"))] : lines;
		},
		details(view) {
			const limit = numberArg(view.context.args, "limit");
			const took = detailsOf(view)?.durationMs;
			return ["Kagi search", ...(limit !== undefined ? [`limit ${limit}`] : []), ...(typeof took === "number" ? [`took ${formatDuration(took)}`] : [])].join(SEP);
		},
		head(view, width) {
			const query = stringArg(view.context.args, "query");
			return query ? wrapAll([view.paint.fg("accent", flat(query))], width) : [];
		},
		outputLabel: () => "results",
		output(view, width) {
			if (failed(view)) return wrapAll(errorLines(view.paint, resultText(view.result)), width);
			if (!view.result || view.context.isPartial) return [view.paint.fg("dim", waits(view) ? "(waiting for its turn…)" : "(searching…)")];
			const results = resultsOf(view);
			if (!results) return plainLines(view, width);
			if (results.length === 0) return [view.paint.fg("dim", "(no results)")];
			const rankWidth = String(Math.max(...results.map((result) => result.rank))).length;
			const pad = " ".repeat(rankWidth + 2);
			const blocks = results.map((result) => wrapAll([
				resultLine(view, result, rankWidth),
				`${pad}${link(view.paint.fg("dim", flat(result.url)), result.url)}`,
				...(result.snippet ? [`${pad}${view.paint.fg("muted", flat(result.snippet))}`] : []),
			], width));
			return [...blocks.flatMap((block) => [...block, ""]), view.paint.fg("muted", statusText(detailsOf(view)!, results))];
		},
	};
}

/** gov_search: the Kagi row with its filters in the band and its own name in the popup. */
export function govSearchSpec(name: string): ToolSpec {
	const base = webSearchSpec(name);
	return {
		...base,
		title(view) {
			const query = stringArg(view.context.args, "query");
			return [
				titleSeg(name),
				{ text: ` ${query ? flat(query) : "…"}`, color: query ? "accent" : "toolOutput" },
				...filterText(view.context.args).map((filter) => ({ text: ` ${flat(filter)}`, color: "toolOutput" })),
				...summary(view),
			];
		},
		details(view) {
			const k = numberArg(view.context.args, "k");
			const details = detailsOf(view) as (RenderDetails & { duplicateCount?: number; proxied?: boolean }) | undefined;
			const took = details?.durationMs;
			return [
				"Firecrawl Government Index",
				...(k !== undefined ? [`k ${k}`] : []),
				...(details?.duplicateCount ? [plural(details.duplicateCount, "duplicate") + " removed"] : []),
				...(details?.proxied ? ["through proxy"] : []),
				...(typeof took === "number" ? [`took ${formatDuration(took)}`] : []),
			].join(SEP);
		},
	};
}
