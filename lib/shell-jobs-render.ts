/**
 * Presentation for the shell job tools and completion messages.
 *
 * A job is a band (band/job-look.ts): the start row is `$ command`, its
 * title and where it is, side by side on a band that holds still, gray while
 * the job runs and the color it ended in once it has. The completion is the
 * same band with its last output lines in a gutter under it. What moves is
 * the job's band above the editor (shell-jobs-widget.ts). A shell_job row is
 * an ordinary call, a band like any other tool's.
 */
import { truncateToWidth, type Component } from "@earendil-works/pi-tui";
import { keyHint, type MessageRenderer, type Theme } from "@earendil-works/pi-coding-agent";
import { renderBand, ROW_MARGIN, type Seg } from "./band/band.ts";
import { paletteFrom } from "./band/palette.ts";
import { bodyBackground, onBackground } from "./band/surface.ts";
import { GUTTER, gutterLines, overwritten } from "./band/job-look.ts";
import { factsOf, jobRow, type JobFacts } from "./shell-jobs-band.ts";
import { DURATION_PATTERN, formatDuration, sanitizeControl, titlePreview } from "./shell-jobs-core.ts";
import type { Job } from "./shell-jobs-process.ts";

// "Job x ended, exit code unknown, after 3.0s" has a comma before the duration.
const TITLE_DURATION_SUFFIX = new RegExp(`,? after ${DURATION_PATTERN}$`);

/** Output lines under a collapsed row; the same as Tool Display's bash row. */
export const PREVIEW_LINES = 4;
/** Output lines a collapsed completion keeps in its gutter: enough to see how it ended. */
export const COMPLETION_PREVIEW_LINES = 3;
/** Output sits under the band's title, which starts after the row's margin. */
export const BODY_INDENT = 2 + ROW_MARGIN;

export type PaintKey = "toolTitle" | "toolOutput" | "muted" | "dim" | "warning" | "success" | "error" | "accent";

export interface Paint {
	fg(key: PaintKey, text: string): string;
	bold(text: string): string;
}

/** A theme missing a key must degrade to plain text, not break the row. */
export function painter(theme: Theme): Paint {
	const safe = (paint: () => string, text: string) => {
		try {
			return paint();
		} catch {
			return text;
		}
	};
	return { fg: (key, text) => safe(() => theme.fg(key, text), text), bold: (text) => safe(() => theme.bold(text), text) };
}

const PI_THEME = Symbol.for("@earendil-works/pi-coding-agent:theme");
const activePiTheme = (): unknown => (globalThis as Record<symbol, unknown>)[PI_THEME];

const EXPAND_HINT_TTL_MS = 2_000;
let cachedExpandHint: { value: string; activeTheme: unknown; at: number } | undefined;

/**
 * `keyHint` reads the live keybinding table, which pi only initializes once the
 * interactive theme exists. Tests and headless runs take the plain fallback.
 */
function expandHint(): string {
	const now = Date.now();
	const activeTheme = activePiTheme();
	if (
		cachedExpandHint !== undefined
		&& cachedExpandHint.activeTheme === activeTheme
		&& now >= cachedExpandHint.at
		&& now - cachedExpandHint.at < EXPAND_HINT_TTL_MS
	) {
		return cachedExpandHint.value;
	}
	let value: string;
	try {
		value = keyHint("app.tools.expand", "to expand");
	} catch {
		value = "ctrl+o to expand";
	}
	cachedExpandHint = { value, activeTheme, at: now };
	return value;
}

/** Lines drawn on demand at the width they are given, cached while their key holds. */
class Lines implements Component {
	private readonly draw: (width: number) => string[];
	private readonly key?: () => string | undefined;
	private cache?: { width: number; key: string; activeTheme: unknown; lines: string[] };
	constructor(draw: (width: number) => string[], key?: () => string | undefined) {
		this.draw = draw;
		this.key = key;
	}
	render(width: number): string[] {
		const safe = Math.max(1, width);
		const key = this.key?.();
		if (key === undefined) {
			this.cache = undefined;
			return this.draw(safe);
		}
		const activeTheme = activePiTheme();
		if (this.cache?.width === safe && this.cache.key === key && this.cache.activeTheme === activeTheme) {
			return this.cache.lines;
		}
		const lines = this.draw(safe);
		this.cache = { width: safe, key, activeTheme, lines };
		return lines;
	}
	invalidate(): void {
		this.cache = undefined;
		cachedExpandHint = undefined;
	}
}

/** Output under a band: its last lines while collapsed, all of it expanded. */
export function bodyLines(text: string, paint: Paint, width: number, expanded: boolean): string[] {
	const trimmed = overwritten(text).replace(/\n+$/, "");
	if (trimmed.trim() === "") return [];
	const inner = Math.max(1, width - BODY_INDENT);
	const pad = " ".repeat(BODY_INDENT);
	const all = trimmed.split("\n");
	// One line more shows in the row a hint for it would take.
	const shown = expanded || all.length <= PREVIEW_LINES + 1 ? all : all.slice(-PREVIEW_LINES);
	const hidden = all.length - shown.length;
	const lines = shown.map((line) => pad + truncateToWidth(paint.fg("toolOutput", line), inner, "\u2026"));
	if (hidden === 0) return lines;
	const hint = `${paint.fg("muted", `\u2026 ${hidden} earlier line${hidden === 1 ? "" : "s"} (`)}${paint.fg("dim", expandHint())}${paint.fg("muted", ")")}`;
	return [pad + truncateToWidth(hint, inner, "\u2026"), ...lines];
}

/** Text blocks of a tool result or message content, flattened in order. */
export function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: string; text?: unknown } => typeof part === "object" && part !== null)
		.filter((part) => part.type === "text")
		.map((part) => String(part.text ?? ""))
		.join("\n");
}

export interface CompletionView {
	title: string;
	/** The job's model-supplied label from details; empty when it had none. */
	label: string;
	failed: boolean;
	/** Bounded preview of the command, from details; empty for a message without one. */
	command: string;
	meta: string[];
	body: string;
	notice: string;
	took: string;
}

/**
 * Split a completion message into the parts the renderer styles. The message is
 * built as `head`, blank line, body, blank line, optional notice, so the body may
 * itself contain blank lines and cannot be found by splitting on every `\n\n`.
 */
export function splitCompletionText(text: string): { head: string; body: string; notice: string } {
	const firstBreak = text.indexOf("\n\n");
	if (firstBreak === -1) return { head: text, body: "", notice: "" };
	const head = text.slice(0, firstBreak);
	let rest = text.slice(firstBreak + 2);
	let notice = "";
	if (rest.endsWith("]")) {
		const at = rest.lastIndexOf("\n\n[");
		if (at !== -1 && rest.slice(at).includes("Full output:")) {
			notice = rest.slice(at + 2);
			rest = rest.slice(0, at);
		}
	}
	return { head, body: rest.trimEnd(), notice };
}

export function completionView(content: unknown, details: unknown): CompletionView {
	const text = overwritten(textOf(content));
	const { head: headBlock, body, notice } = splitCompletionText(text);
	const head = headBlock.split("\n");
	const record = (details ?? {}) as { code?: unknown; signal?: unknown; durationMs?: unknown; command?: unknown; title?: unknown };
	const code = typeof record.code === "number" ? record.code : null;
	const signal = typeof record.signal === "string" ? record.signal : null;
	const durationMs = typeof record.durationMs === "number" ? record.durationMs : null;
	// The title line exists for the model; the header shows the label instead.
	const meta = head.slice(1).filter((line) => !line.startsWith("title: "));
	// The message names the log on its own line, so the notice need not repeat the
	// path (which is long enough to wrap the whole line in a narrow terminal).
	const logPath = meta.map((line) => /^log: (.+)$/.exec(line)?.[1]).find((path) => path !== undefined);
	const suffix = logPath === undefined ? "" : `. Full output: ${logPath}]`;
	return {
		// The duration is rendered in the footer, so it leaves the title.
		title: (head[0] ?? "").replace(TITLE_DURATION_SUFFIX, ""),
		label: titlePreview(record.title) ?? "",
		failed: signal !== null || (code !== null && code !== 0),
		command: typeof record.command === "string" ? record.command : "",
		meta,
		body,
		notice: suffix.length > 0 && notice.endsWith(suffix) ? `${notice.slice(0, -suffix.length)}]` : notice,
		took: durationMs === null ? "" : formatDuration(durationMs),
	};
}

interface RowContext {
	readonly isPartial?: boolean;
	readonly executionStarted?: boolean;
	readonly expanded?: boolean;
	readonly isError?: boolean;
}

/** What a start row knows before, or without, the job it started. */
function startFacts(args: unknown): JobFacts {
	const record = (args ?? {}) as { command?: unknown; title?: unknown };
	return {
		title: titlePreview(record.title),
		command: typeof record.command === "string" ? sanitizeControl(record.command) : "",
		state: "unknown",
		code: null,
		signal: null,
	};
}

/**
 * The `shell_job_start` row: `$ command`, the job's title and where it is
 * (jobRow). It follows the job it started while this session owns it; a
 * resumed row, whose job belongs to an earlier session, just says it ran in
 * the background.
 */
export function renderStartCall(args: unknown, theme: Theme, context?: RowContext, job: () => Job | undefined = () => undefined, now: () => number = Date.now): Component {
	return new Lines(
		(width) => {
			const live = job();
			if (live !== undefined) return [jobRow(theme, factsOf(live), { width, now: now() })];
			const facts = startFacts(args);
			if (context?.isPartial && !context.executionStarted) return [jobRow(theme, facts, { width, now: now(), state: "writing" })];
			if (context?.isError) return [jobRow(theme, facts, { width, now: now(), state: "unstarted" })];
			return [jobRow(theme, facts, { width, now: now() })];
		},
		() => {
			const live = job();
			if (live !== undefined) {
				if (live.state === "stopping") return undefined;
				if ((live.state === "done" || live.deliveryFailed) && live.startedAt !== undefined && live.endedAt == null) return undefined;
				return `j|${live.state}|${live.code ?? ""}|${live.signal ?? ""}|${live.startedAt ?? ""}|${live.endedAt ?? ""}|${live.deliveryFailed ? 1 : 0}|${live.claimed ? 1 : 0}|${(live.killRequested ?? live.claimed) ? 1 : 0}|${live.title ?? ""}|${live.command}`;
			}
			if (context?.isPartial) return undefined;
			return `s|${context?.isError ? 1 : 0}`;
		},
	);
}

/** The start result says where the job runs and logs; the row shows it only for an error, or expanded. */
export function renderStartResult(result: unknown, theme: Theme, context?: RowContext): Component {
	const text = textOf((result as { content?: unknown } | null)?.content).trimEnd();
	const paint = painter(theme);
	return new Lines(
		(width) => {
			if (context?.isError) return onBackground(bodyLines(text, { ...paint, fg: (key, line) => paint.fg(key === "toolOutput" ? "error" : key, line) }, width, true), width, bodyBackground(theme));
			return context?.expanded ? onBackground(bodyLines(text, paint, width, true), width, bodyBackground(theme)) : [];
		},
		() => (context?.isPartial ? undefined : `${context?.isError ? 1 : 0}|${context?.expanded ? 1 : 0}`),
	);
}

/** `shell_job logs`, and the job it addressed by title where this session knows it. */
export function jobCallSegs(args: unknown, titleOf: (id: string) => string | null = () => null): Seg[] {
	const record = (args ?? {}) as { op?: unknown; id?: unknown; offset?: unknown; tail?: unknown; bytes?: unknown; limit?: unknown };
	const op = typeof record.op === "string" ? sanitizeControl(record.op) : "";
	const id = typeof record.id === "string" ? sanitizeControl(record.id) : "";
	const extras: string[] = [];
	if (typeof record.offset === "number") extras.push(`offset ${record.offset}`);
	if (record.tail === true) extras.push("tail");
	if (typeof record.bytes === "number") extras.push(`${record.bytes} bytes`);
	if (typeof record.limit === "number") extras.push(`limit ${record.limit}`);
	const title = id ? titleOf(id) : null;
	const target: Seg[] = id ? [{ text: ` ${title ?? id}`, color: title === null ? "accent" : "text" }] : [];
	return [
		{ text: "shell_job", color: "accent", bold: true },
		{ text: op ? ` ${op}` : "", color: "text" },
		...target,
		...(extras.length > 0 ? [{ text: ` (${extras.join(", ")})`, color: "muted" }] : []),
	];
}

/** The shell_job row's band: still while it runs (it takes milliseconds), then its result's color. */
export function renderJobCall(args: unknown, theme: Theme, context?: RowContext, titleOf?: (id: string) => string | null, now: () => number = Date.now): Component {
	const rawId = (args as { id?: unknown } | null | undefined)?.id;
	const id = typeof rawId === "string" ? sanitizeControl(rawId) : "";
	return new Lines(
		(width) => {
			const done = context?.isPartial === false;
			const phase = done ? { kind: "done" as const, outcome: context?.isError ? "fail" as const : "ok" as const, sinceMs: Number.POSITIVE_INFINITY } : { kind: "queued" as const };
			const rail: Seg[] = done && context?.isError ? [{ text: "failed", color: "error" }] : [];
			return [renderBand(theme, paletteFrom(theme), { width, phase, segs: jobCallSegs(args, titleOf), rail, clockMs: now(), margin: true })];
		},
		() => {
			if (context?.isPartial === true) return undefined;
			const done = context?.isPartial === false;
			const title = id && titleOf ? (titleOf(id) ?? "") : "";
			return `${done ? 1 : 0}|${context?.isError ? 1 : 0}|${title}`;
		},
	);
}

/** Result body for `shell_job`, collapsed to the tail like bash output. */
export function renderJobResult(result: unknown, options: { expanded: boolean }, theme: Theme): Component {
	const text = textOf((result as { content?: unknown } | null)?.content);
	const paint = painter(theme);
	const hasHidden = overwritten(text).replace(/\n+$/, "").split("\n").length > PREVIEW_LINES + 1;
	return new Lines(
		(width) => onBackground(bodyLines(text, paint, width, options.expanded), width, bodyBackground(theme)),
		() => (options.expanded ? "1" : hasHidden ? `0|${expandHint()}` : "0"),
	);
}

/**
 * Renderer for `shell-job-complete` messages: the job's terminal line with
 * how it ended and how long it took, and its last output lines in a gutter
 * under it. A click (or expanding everything) shows the log, the rest of the
 * output and any notice.
 *
 * Expansion is tracked per message because the interactive mode owns the
 * global expand flag; toggling that flag (ctrl+O) clears the per-message
 * choice so the global one keeps winning.
 */
export function createCompletionRenderer(): MessageRenderer {
	const overrides = new WeakMap<object, boolean>();
	const globalSeen = new WeakMap<object, boolean>();
	return (message, options, theme) => {
		const view = completionView(message.content, message.details);
		if (view.title.length === 0) return undefined;
		const key = message as object;
		if (globalSeen.get(key) !== options.expanded) {
			overrides.delete(key);
			globalSeen.set(key, options.expanded);
		}
		const isExpanded = (): boolean => overrides.get(key) ?? options.expanded;
		const paint = painter(theme);
		const facts = completionFacts(view, message.details);
		const output = view.body.replace(/\n+$/, "");
		const all = output.trim() === "" ? [] : output.split("\n");
		const hasHidden = all.length > COMPLETION_PREVIEW_LINES + 1;
		const lines = new Lines(
			(width) => {
				const head = jobRow(theme, facts, { width, now: 0 });
				if (!isExpanded()) {
					// One line more shows in the row a hint for it would take.
					const shown = all.length <= COMPLETION_PREVIEW_LINES + 1 ? all : all.slice(-COMPLETION_PREVIEW_LINES);
					const hidden = all.length - shown.length;
					const said = `${paint.fg("muted", `\u2026 ${hidden} earlier line${hidden === 1 ? "" : "s"} (`)}${paint.fg("dim", expandHint())}${paint.fg("muted", ")")}`;
					const hint = hidden === 0 ? [] : [truncateToWidth(`${" ".repeat(ROW_MARGIN)}${theme.fg("border", GUTTER)} ${truncateToWidth(said, Math.max(1, width - BODY_INDENT), "\u2026")}`, width, "\u2026")];
					return [head, ...hint, ...gutterLines(theme, shown, width)];
				}
				const notice = view.notice.length > 0 ? gutterLines(theme, [view.notice], width, "warning") : [];
				return [head, ...gutterLines(theme, view.meta, width, "dim"), ...gutterLines(theme, all, width), ...notice];
			},
			() => (isExpanded() ? "1" : hasHidden ? `0|${expandHint()}` : "0"),
		);
		return {
			render: (width: number) => lines.render(width),
			invalidate: () => lines.invalidate(),
			handleMouse: (event: { type: string; button: string }) => {
				if (event.type !== "click" || event.button !== "left") return undefined;
				overrides.set(key, !isExpanded());
				return { handled: true };
			},
		} as Component;
	};
}

/** The band facts of a completion, from the details the message was sent with. */
export function completionFacts(view: CompletionView, details: unknown): JobFacts {
	const record = (details ?? {}) as { code?: unknown; signal?: unknown; durationMs?: unknown; command?: unknown; title?: unknown; killRequested?: unknown };
	const durationMs = typeof record.durationMs === "number" ? record.durationMs : undefined;
	return {
		title: view.label.length > 0 ? view.label : view.command.length > 0 ? null : view.title,
		command: view.command,
		state: "done",
		code: typeof record.code === "number" ? record.code : null,
		signal: typeof record.signal === "string" ? record.signal : null,
		...(record.killRequested === true ? { killRequested: true } : {}),
		...(durationMs === undefined ? {} : { startedAt: 0, endedAt: durationMs }),
	};
}
