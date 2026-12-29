/**
 * What went between a run's script and its agents, as a stream: each task
 * sent, each reply or failure that came back, and each post on a message
 * board (board.ts), in time order. Workers message no one in any other way
 * (subagents/team.ts), so this is all there is to follow.
 */
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { formatTime } from "../band/band.ts";
import type { AgentEntry } from "./report.ts";
import { plainText } from "./text.ts";
import type { Lines, ViewPaint, ViewRun } from "./view-lines.ts";

export interface FeedItem {
	/** Stays the same as new ones come. */
	readonly key: string;
	readonly seq: number;
	readonly at: number;
	readonly kind: "task" | "reply" | "end" | "post";
	readonly label: string;
	/** Who reads a post. */
	readonly to?: string;
	/** Its text, or the value to write as JSON once it is drawn. */
	readonly text: unknown;
}

/** Lines of a message's text the stream shows; the agent's chat has all of it. */
const TEXT_LINES = 2;
/** Enough text to fill those lines on the widest screen. */
const TEXT_CHARS = 2_000;

/** The start of a message's text on one line, cut before the rest: a reply can be millions of characters. */
function startOf(value: unknown): string {
	const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
	return plainText(text.slice(0, TEXT_CHARS)).replace(/\s+/g, " ").trim();
}

function itemsOf(entry: AgentEntry): FeedItem[] {
	// An earlier run's result came from the journal: only its posts were sent.
	if (entry.replay === "reused") return [];
	const item = (kind: FeedItem["kind"], at: number, text: unknown): FeedItem => ({ key: `${entry.seq}:${kind}`, seq: entry.seq, at, kind, label: entry.board?.name ?? entry.label, text });
	const task = entry.startedAt === undefined ? [] : [item("task", entry.startedAt, entry.prompt ?? "")];
	if (entry.endedAt === undefined) return task;
	return [...task, entry.state === "done" ? item("reply", entry.endedAt, entry.result) : item("end", entry.endedAt, entry.reason ?? entry.state)];
}

/** The posts of all agents, by their numbers: two can have one time. */
function postItems(agents: readonly AgentEntry[]): FeedItem[] {
	return agents.flatMap(({ seq, board }) => (board?.posts ?? []).map((post) => ({ seq, board, post }))).sort((a, b) => a.post.n - b.post.n)
		.map(({ seq, board, post: { n, at, to, text } }) => ({ key: `${seq}:post:${n}`, seq, at, kind: "post", label: board?.name ?? "", to: to ?? `all on ${board?.board}`, text }));
}

export function feedItems(run: Pick<ViewRun, "agents">): FeedItem[] {
	return [...run.agents.flatMap(itemsOf), ...postItems(run.agents)].sort((a, b) => a.at - b.at);
}

/** A message's text at one width, kept: a stream redraws eight times a second, and what a message says does not change. */
interface Kept { readonly at: number; readonly width: number; readonly text: unknown; readonly lines: readonly string[] }

export class Feed {
	private readonly kept = new Map<string, Kept>();

	lines(items: readonly FeedItem[], run: Pick<ViewRun, "id" | "startedAt">, selected: number, paint: ViewPaint, width: number): Lines {
		if (items.length === 0) return { lines: [paint.fg("dim", "  No agent has started yet.")], items: [undefined] };
		const drawn = items.map((item, index) => [headLine(item, run.startedAt, index === selected, paint, width), ...this.textLines(run.id, item, paint, width)]);
		const line = drawn.slice(0, Math.max(0, selected)).reduce((sum, lines) => sum + lines.length, 0);
		return { lines: drawn.flat(), items: drawn.flatMap((lines, index) => lines.map(() => index)), focus: { line, rows: drawn[selected]?.length ?? 1 } };
	}

	private textLines(run: string, item: FeedItem, paint: ViewPaint, width: number): readonly string[] {
		const key = `${run}:${item.key}`;
		const known = this.kept.get(key);
		if (known && known.at === item.at && known.width === width && known.text === item.text) return known.lines;
		const lines = textLines(item, paint, width);
		this.kept.set(key, { at: item.at, width, text: item.text, lines });
		return lines;
	}
}

function headLine(item: FeedItem, startedAt: number, selected: boolean, paint: ViewPaint, width: number): string {
	const label = paint.bold(paint.fg("text", item.label));
	const script = paint.fg("muted", "script");
	const arrow = paint.fg(item.kind === "end" ? "error" : item.kind === "reply" ? "success" : "accent", "→");
	const time = formatTime(Math.max(0, item.at - startedAt)).padStart(7);
	const [from, to] = item.kind === "task" ? [script, label] : [label, item.to === undefined ? script : paint.fg("text", item.to)];
	return truncateToWidth(`${selected ? paint.fg("accent", "›") : " "} ${paint.fg("dim", time)}  ${from} ${arrow} ${to}`, width, "…");
}

function textLines(item: FeedItem, paint: ViewPaint, width: number): string[] {
	const indent = " ".repeat(11);
	const room = Math.max(1, width - indent.length);
	const text = wrapTextWithAnsi(startOf(item.text), room);
	const shown = text.slice(0, TEXT_LINES).map((line, index) => (index === TEXT_LINES - 1 && text.length > TEXT_LINES ? `${truncateToWidth(line, room - 1, "")}…` : line));
	return shown.filter((line) => visibleWidth(line) > 0).map((line) => indent + paint.fg(item.kind === "end" ? "warning" : "muted", line));
}
