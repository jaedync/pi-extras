/**
 * What went between a run's script and its agents, as a stream: each task
 * sent and each reply or failure that came back, in time order. Workers
 * message no one else (subagents/team.ts), so this is all there is to follow.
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
	readonly kind: "task" | "reply" | "end";
	readonly label: string;
	readonly text: string;
}

/** Lines of a message's text the stream shows; the agent's chat has all of it. */
const TEXT_LINES = 2;
/** Enough text to fill those lines on the widest screen. */
const TEXT_CHARS = 2_000;

const replyText = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value) ?? "");

function itemsOf(entry: AgentEntry): FeedItem[] {
	// An earlier run's result came from the journal: nothing was sent.
	if (entry.replay === "reused" || entry.startedAt === undefined) return [];
	const item = (kind: FeedItem["kind"], at: number, text: string): FeedItem => ({ key: `${entry.seq}:${kind}`, seq: entry.seq, at, kind, label: entry.label, text });
	const task = item("task", entry.startedAt, entry.prompt ?? "");
	if (entry.endedAt === undefined) return [task];
	return [task, entry.state === "done" ? item("reply", entry.endedAt, replyText(entry.result)) : item("end", entry.endedAt, entry.reason ?? entry.state)];
}

export function feedItems(run: Pick<ViewRun, "agents">): FeedItem[] {
	return run.agents.flatMap(itemsOf).sort((a, b) => a.at - b.at);
}

function itemLines(item: FeedItem, startedAt: number, selected: boolean, paint: ViewPaint, width: number): string[] {
	const label = paint.bold(paint.fg("text", item.label));
	const script = paint.fg("muted", "script");
	const arrow = paint.fg(item.kind === "end" ? "error" : item.kind === "reply" ? "success" : "accent", "→");
	const time = formatTime(Math.max(0, item.at - startedAt)).padStart(7);
	const head = `${selected ? paint.fg("accent", "›") : " "} ${paint.fg("dim", time)}  ${item.kind === "task" ? `${script} ${arrow} ${label}` : `${label} ${arrow} ${script}`}`;
	const indent = " ".repeat(11);
	const room = Math.max(1, width - indent.length);
	const text = wrapTextWithAnsi(plainText(item.text).slice(0, TEXT_CHARS).replace(/\s+/g, " ").trim(), room);
	const shown = text.slice(0, TEXT_LINES).map((line, index) => (index === TEXT_LINES - 1 && text.length > TEXT_LINES ? `${truncateToWidth(line, room - 1, "")}…` : line));
	return [truncateToWidth(head, width, "…"), ...shown.filter((line) => visibleWidth(line) > 0).map((line) => indent + paint.fg(item.kind === "end" ? "warning" : "muted", line))];
}

export function feedLines(items: readonly FeedItem[], startedAt: number, selected: number, paint: ViewPaint, width: number): Lines {
	if (items.length === 0) return { lines: [paint.fg("dim", "  No agent has started yet.")], items: [undefined] };
	const drawn = items.map((item, index) => itemLines(item, startedAt, index === selected, paint, width));
	const line = drawn.slice(0, Math.max(0, selected)).reduce((sum, lines) => sum + lines.length, 0);
	return { lines: drawn.flat(), items: drawn.flatMap((lines, index) => lines.map(() => index)), focus: { line, rows: drawn[selected]?.length ?? 1 } };
}
