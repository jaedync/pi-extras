/**
 * Transcript rows for subagent tools and messages. Everything an agent says
 * or does reads like someone in a conversation (band/agent-look.ts): a ◆
 * and its name in its provider's color, no band behind it, the facts close after the name
 * and what it said set in under it. Shell jobs are bands, so the two never
 * look alike.
 *
 * - A `subagent` row is the agent joining: `◆ name joined`, its model, where
 *   it is, and its task under it. It stays still while the agent works in
 *   the background (the widget is what moves). While main waits on it, the
 *   row is the agent's only presence, the same line as its row above the
 *   editor, and its report follows when it ends.
 * - A `message` row says who it went to and what happened to it.
 * - Agent mail reads like the agent speaking; a question keeps its amber `asks`.
 * - A report is the agent speaking last: `◆ name reported`, what the run took,
 *   and the first lines of the report under it; a click shows all of it.
 */
import type { MessageRenderer, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type MarkdownTheme } from "@earendil-works/pi-tui";
import { AGENT_HUE, AVATAR, AVATAR_HOLLOW, agentBody, agentHue, agentLine, avatarOf, spaced } from "../band/agent-look.ts";
import { expandable, expansionMemory, markdownOf, type MarkdownSource } from "../band/message.ts";
import { formatTime, ROW_MARGIN, timeSeg, type Motion, type Seg } from "../band/band.ts";
import { everyFrame, FRAME_MS, REDUCED_FRAME_MS } from "../band/clock.ts";
import { draftPreview, draftRail, flowing, noteDraft, type Draft } from "../band/draft.ts";
import { BULLET_GLYPH, FAILURE_GLYPH, penGlyph } from "../band/glyph.ts";
import { formatMoney } from "../status-plus-logic.ts";
import { formatTokens } from "../status-plus-render.ts";
import type { Delivered, MailDetails, ReportSummary } from "./contract.ts";
import { noReport, reportBody } from "./format.ts";
import { MAIN } from "./names.ts";
import { type AgentRecord, LIVE_STATES, neverStarted } from "./types.ts";
import { modelText, presenceLine, modelWithoutProvider } from "./rows.ts";

export type { MarkdownSource } from "../band/message.ts";

export const REPORT_PREVIEW_LINES = 3;
export const MESSAGE_PREVIEW_LINES = 8;
const SEP: Seg = { text: " · ", color: "dim" };

/** An agent by name, while this session knows it. */
type Lookup = (name: string) => AgentRecord | undefined;
const NOBODY: Lookup = () => undefined;

type RowContext = { state?: unknown; isPartial?: boolean; executionStarted?: boolean; argsComplete?: boolean; isError?: boolean; expanded?: boolean; invalidate?(): void } | undefined;
/** Whether the model is streaming a reply now (lib/run-watch.ts). Absent: always. */
type Streaming = () => boolean;
const ALWAYS: Streaming = () => true;

/** Notes, when Pi first builds a call's row, whether the model is writing it now. */
function noteLive(context: RowContext, streaming: Streaming): void {
	const state = context?.state as { live?: boolean } | undefined;
	if (state && typeof state === "object" && state.live === undefined) state.live = streaming();
}

/** Where text under an agent's name starts: the margin, then two columns. */
const TEXT_INDENT = ROW_MARGIN + 2;

type DraftState = { live?: boolean; draft?: Draft; stopFrames?: () => void };

/**
 * A call the model writes now: its arguments so far, kept in the row's state.
 * The row asks for frames, for its pen and clock, until the call is complete
 * or the message ends; a call rebuilt from history has no draft.
 */
function draftOf(context: RowContext, args: unknown, streaming: Streaming, motion: () => Motion): Draft | undefined {
	const state = context?.state as DraftState | undefined;
	if (!state || typeof state !== "object") return undefined;
	const stop = () => { state.stopFrames?.(); state.stopFrames = undefined; };
	if (state.live !== true || !context?.isPartial || context.executionStarted || context.argsComplete !== false) {
		stop();
		// A complete call keeps no second copy of its arguments.
		state.draft = undefined;
		return undefined;
	}
	state.draft = noteDraft(state.draft, args, Date.now());
	state.stopFrames ??= everyFrame(() => (streaming() ? context.invalidate?.() : stop()), motion() === "reduced" ? REDUCED_FRAME_MS : FRAME_MS);
	return state.draft;
}

/** The row's line with a pen in its margin and `writing   1,204 chars   6.2s` in its rail, then the newest lines of the text. */
function draftRows(theme: Theme, segs: readonly Seg[], draft: Draft, width: number, now: number, motion: Motion): string[] {
	const moving = flowing(draft, now);
	const margin: Seg = motion === "reduced" ? { text: `${BULLET_GLYPH} `, color: "dim" }
		: { text: `${penGlyph(now - draft.startedAt, moving)} `, color: moving ? "accent" : "dim" };
	const preview = draftPreview(draft, width - TEXT_INDENT, now, theme, motion).map((line) => " ".repeat(TEXT_INDENT) + line);
	return [agentLine(theme, segs, width, { margin, rail: draftRail(draft, now) }), ...preview];
}

const PI_THEME = Symbol.for("@earendil-works/pi-coding-agent:theme");
const activePiTheme = (): unknown => (globalThis as Record<symbol, unknown>)[PI_THEME];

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
	}
}

function cachedExpandable(
	draw: (width: number, expanded: boolean) => string[],
	globalExpanded: boolean,
	key: object,
	memory: ReturnType<typeof expansionMemory>,
): Component {
	const inner = expandable(draw, globalExpanded, key, memory);
	const expanded = () => memory.overrides.get(key) ?? globalExpanded;
	const lines = new Lines((width) => draw(width, expanded()), () => (expanded() ? "1" : "0"));
	return {
		render: (width: number) => lines.render(width),
		invalidate: () => {
			lines.invalidate();
			inner.invalidate();
		},
		...(inner.handleMouse ? { handleMouse: inner.handleMouse.bind(inner) } : {}),
	};
}

const oneLine = (text: unknown): string => String(text ?? "").replace(/\s+/g, " ").trim();
const joined = (parts: readonly Seg[]): Seg[] => parts.flatMap((part, index) => (index === 0 ? [part] : [SEP, part]));

/** `◆ name` in the agent's color, then a word for what happened and anything after it. */
function who(name: string, word: Seg | undefined, rest: readonly Seg[] = [], avatar = AVATAR, hue = AGENT_HUE): Seg[] {
	return [{ text: `${avatar} `, color: hue, bold: true }, { text: name, color: hue, bold: true }, ...(word ? [{ ...word, text: ` ${word.text}` }] : []), ...rest];
}

/** `→ name`: what you or main send an agent, in the color of the agent it goes to. */
const arrowTo = (name: string, hue: string): Seg[] => [{ text: "→ ", color: hue, bold: true }, { text: name, color: hue, bold: true }];

/** A line under an agent's name, set in to start where the name does. */
function under(theme: Theme, width: number, segs: readonly Seg[]): string {
	return agentLine(theme, [{ text: "  ", color: "dim" }, ...segs], width);
}

/** A shared row-state slot: the result names the agent, the call row reads it. */
export function rememberAgent(context: RowContext, details: unknown): void {
	const state = context?.state;
	const name = (details as { name?: unknown } | undefined)?.name;
	if (state && typeof state === "object" && typeof name === "string") (state as { agent?: string }).agent = name;
}

const agentOf = (context: RowContext): string | undefined => (context?.state as { agent?: string } | undefined)?.agent;

/** Where an agent is, last on the row it joined with; how it ended and the run's time once it has. */
function joinStatus(record: AgentRecord, now: number): Seg[] {
	const took = record.startedAt === undefined ? [] : [SEP, timeSeg((record.endedAt ?? now) - record.startedAt)];
	switch (record.state) {
		case "queued": return [{ text: record.planWait?.pausedAt !== undefined && record.activity ? record.activity : "queued", color: "dim" }];
		case "starting": case "running": return [{ text: "working", color: "muted" }];
		case "asking": return [{ text: record.activity ?? "asking", color: "warning" }];
		case "waiting": return [{ text: record.activity ?? "waiting on its subagents", color: "muted" }];
		case "interrupted": return [{ text: "interrupted", color: "warning" }];
		// Not "reported": its report can still be on its way to main, and this row can't tell.
		case "idle": return [{ text: "finished", color: "muted" }, ...took];
		case "failed": return [{ text: `${FAILURE_GLYPH} failed`, color: "error" }, ...took];
		case "stopped": return neverStarted(record) ? [{ text: "cancelled while queued", color: "muted" }] : [{ text: "stopped", color: "muted" }, ...took];
	}
}

export function subagentCallRow(args: unknown, theme: Theme, context: RowContext, lookup: Lookup, streaming = ALWAYS, motion: () => Motion = () => "full"): Component {
	noteLive(context, streaming);
	const input = (args ?? {}) as { task?: unknown; name?: unknown; model?: unknown; models?: unknown; thinking?: unknown; wait?: unknown };
	const draft = draftOf(context, args, streaming, motion);
	// A panel's row names its models; each member joins with a row of its own in the widget.
	const panel = Array.isArray(input.models) ? `panel: ${input.models.map((model) => oneLine(model)).join(", ")}` : undefined;
	return new Lines(
		(width) => {
			const now = Date.now();
			const name = agentOf(context);
			const record = name ? lookup(name) : undefined;
			const title = record?.name ?? (oneLine(input.name) || "subagent");
			const model: Seg[] = [{ text: record ? modelText(record) : panel ?? oneLine(input.model), color: "dim" }];
			// Before it joins, a short model name says no provider; the agent takes its color when it does.
			const hue = agentHue(record?.model ?? oneLine(input.model));
			const waited = record?.blocking === true || input.wait === true;
			// Expanded, the row shows the whole task the line under the name cuts short.
			const task = (): string[] => {
				const text = typeof input.task === "string" ? input.task : "";
				if (context?.expanded && text) return agentBody(theme, width, text, "muted", null);
				return text ? [under(theme, width, [{ text: oneLine(text), color: "muted" }])] : [];
			};
			if (context?.isPartial && !context.executionStarted) {
				const head = spaced(who(title, undefined, [], AVATAR_HOLLOW, hue), model);
				// Its message can end before Pi draws the row again; then it is no longer written now.
				return draft && streaming() ? draftRows(theme, head, draft, width, now, motion()) : [agentLine(theme, head, width), ...task()];
			}
			if (!record) {
				const where: Seg[] = context?.isError ? [{ text: `${FAILURE_GLYPH} not started`, color: "error" }] : [{ text: "background", color: "dim" }];
				return [agentLine(theme, spaced(who(title, waited ? undefined : { text: "joined", color: "muted" }, [], AVATAR, hue), model, where), width), ...task()];
			}
			// While main waits, the row is the agent's presence, as above the editor.
			if (waited && LIVE_STATES.has(record.state)) return [presenceLine(theme, { record, depth: 0 }, width, now, motion())];
			const word: Seg | undefined = waited ? undefined : { text: "joined", color: "muted" };
			// A waited-on row's report follows it; its task only shows when asked for.
			const shown = waited && !context?.expanded ? [] : task();
			return [agentLine(theme, spaced(who(record.name, word, [], avatarOf(record), hue), model, joinStatus(record, now)), width), ...shown];
		},
		() => {
			if (context?.isPartial && !context.executionStarted) {
				if (draft && streaming()) return undefined;
				return `p|${context.expanded ? 1 : 0}`;
			}
			const name = agentOf(context);
			const record = name ? lookup(name) : undefined;
			if (!record) return `n|${name ?? ""}|${context?.isError ? 1 : 0}|${context?.expanded ? 1 : 0}`;
			const waited = record.blocking === true || input.wait === true;
			if (waited && LIVE_STATES.has(record.state)) return undefined;
			if (
				(record.state === "idle" || record.state === "failed" || record.state === "stopped")
				&& record.startedAt !== undefined
				&& record.endedAt === undefined
			) {
				return undefined;
			}
			return `r|${record.name}|${record.state}|${record.model}|${record.thinking ?? ""}|${record.blocking ? 1 : 0}|${record.activity ?? ""}|${record.planWait?.pausedAt ?? ""}|${record.startedAt ?? ""}|${record.endedAt ?? ""}|${record.runs}|${context?.expanded ? 1 : 0}`;
		},
	);
}

export function subagentResultRow(result: unknown, theme: Theme, context: RowContext, markdown?: MarkdownSource): Component {
	const details = (result as { details?: { wait?: unknown; report?: unknown; detached?: unknown; asked?: unknown } } | null)?.details;
	rememberAgent(context, details);
	const text = ((result as { content?: Array<{ text?: string }> } | null)?.content ?? []).map((part) => part.text ?? "").join("\n");
	return new Lines(
		(width) => {
			if (context?.isError) return agentBody(theme, width, text, "error", null);
			// Progress is drawn live in the call row; a partial result would lag behind it.
			if (context?.isPartial) return [];
			// The row above already says who, model, cost and time; the model's header would repeat it.
			if (details?.detached === true) {
				const why = details.asked === true ? "It asked you something, so the wait ended. Its report will arrive as a message."
					: "You stopped waiting. It keeps running, and its report will arrive as a message.";
				return agentBody(theme, width, why, "muted", null);
			}
			if (details?.wait === true) {
				const report = typeof details.report === "string" ? details.report : reportBody(text);
				return agentBody(theme, width, report, "customMessageText", context?.expanded ? null : REPORT_PREVIEW_LINES + 2, markdownOf(markdown));
			}
			// What a background start says is for the model; the call row carries everything the user needs.
			return [];
		},
		() => (context?.isPartial ? undefined : `${context?.isError ? 1 : 0}|${context?.expanded ? 1 : 0}`),
	);
}

const DELIVERED: Record<Delivered | "sent", string> = { sent: "sent", steered: "delivered", resumed: "resumed", queued: "queued", inbox: "for its next run", replied: "answered", main: "delivered" };

/** What the result tells the call row. `warning`: a message that waits, or an agent that did not wake. `failed`: how far an error came. */
interface MessageState { delivered?: string; warning?: string; failed?: string }

/** An error is not always "nothing left": a part can be there, or nobody knows. */
const failedWord = (text: string) => /^Sent to /m.test(text) ? "not sent to all" : /can be there already/.test(text) ? "not confirmed" : "not delivered";

export function messageCallRow(args: unknown, theme: Theme, context: RowContext, streaming = ALWAYS, lookup: Lookup = NOBODY, motion: () => Motion = () => "full"): Component {
	noteLive(context, streaming);
	const input = (args ?? {}) as { to?: unknown; text?: unknown; expectReply?: unknown };
	const draft = draftOf(context, args, streaming, motion);
	const targetName = oneLine([input.to].flat().join(", "));
	return new Lines(
		(width) => {
			const to = arrowTo(targetName, agentHue(lookup(targetName)?.model));
			const text: Seg[] = [{ text: oneLine(input.text), color: "muted" }];
			// While written, the text goes under the line, as its newest lines.
			if (draft && streaming()) return draftRows(theme, draft.text ? to : spaced(to, text), draft, width, Date.now(), motion());
			if (context?.isPartial && !context.executionStarted) return [agentLine(theme, spaced(to, text), width)];
			const { delivered, warning, failed } = (context?.state ?? {}) as MessageState;
			// Row state is untyped: any string can be there.
			const word = (!warning && delivered && (DELIVERED as Record<string, string | undefined>)[delivered]) || "";
			// What became of it comes before the text, so a long message is what gets cut. A problem also comes before the names: a list of them can be long.
			const problem: Seg[] = context?.isError ? [{ text: failed || "not delivered", color: "error" }] : warning ? [{ text: warning, color: "warning" }] : [];
			const status: Seg[] = context?.isError ? []
				: [...(word ? [{ text: word, color: "dim" as const }] : []), ...(input.expectReply ? [{ text: `${word ? " · " : ""}awaits answer`, color: "warning" as const }] : [])];
			return [agentLine(theme, spaced(problem, to, status, text), width)];
		},
		() => {
			if (draft && streaming()) return undefined;
			const { delivered = "", warning = "", failed = "" } = (context?.state ?? {}) as MessageState;
			const model = lookup(targetName)?.model ?? "";
			return `${context?.isPartial ? 1 : 0}|${context?.executionStarted ? 1 : 0}|${context?.isError ? 1 : 0}|${delivered}|${warning}|${failed}|${model}`;
		},
	);
}

export function messageResultRow(result: unknown, theme: Theme, context: RowContext): Component {
	const details = (result as { details?: { delivered?: unknown; warning?: unknown } } | null)?.details;
	const text = ((result as { content?: Array<{ text?: string }> } | null)?.content ?? []).map((part) => part.text ?? "").join("\n");
	if (context?.state && typeof context.state === "object") {
		const state = context.state as MessageState;
		if (typeof details?.delivered === "string") state.delivered = details.delivered;
		if (typeof details?.warning === "string") state.warning = oneLine(details.warning);
		if (context.isError) state.failed = failedWord(text);
	}
	return new Lines(
		(width) => (context?.isError ? agentBody(theme, width, text, "error", null) : context?.expanded ? agentBody(theme, width, text, "muted", null) : []),
		() => (context?.isPartial ? undefined : `${context?.isError ? 1 : 0}|${context?.expanded ? 1 : 0}`),
	);
}

export function createMessageRenderer(markdown?: MarkdownSource, lookup: Lookup = NOBODY): MessageRenderer {
	const memory = expansionMemory();
	return (message, options, theme) => {
		const details = message.details as MailDetails | undefined;
		// A reminder is hidden: it only points main at mail already on screen.
		if (!details || details.kind === "report" || details.kind === "reminder") return undefined;
		const question = details.kind === "question";
		const to = details.kind === "relay" ? details.to : MAIN;
		const said = question ? "asks" : details.kind === "reply" ? "answers" : details.kind === "relay" ? (details.answered ? "you answered" : "you wrote") : "note";
		// You are no agent: what you wrote to one reads like main's own messages, an arrow to it.
		const hueOf = (name: string) => agentHue(lookup(name)?.model);
		const left: Seg[] = details.kind === "relay" ? arrowTo(to, hueOf(to))
			: who(details.from, undefined, [{ text: ` → ${to}`, color: "dim" }], AVATAR, hueOf(details.from));
		return cachedExpandable((width, expanded) => [agentLine(theme, spaced(left, [{ text: said, color: question ? "warning" : "dim" }]), width),
			...agentBody(theme, width, details.text, "customMessageText", expanded ? null : MESSAGE_PREVIEW_LINES, markdownOf(markdown))],
			options.expanded, message as object, memory);
	};
}

function reportWord(report: ReportSummary): Seg {
	if (report.state === "failed") return { text: `${FAILURE_GLYPH} failed`, color: "error" };
	if (report.state === "stopped") return report.stopReason ? { text: `stopped ${report.stopReason}`, color: "warning" } : { text: "stopped", color: "muted" };
	if (report.state === "idle" && report.budgetEnd) return { text: "reported at budget", color: "warning" };
	return { text: report.state === "idle" ? "reported" : report.state, color: "muted" };
}

function reportLines(theme: Theme, width: number, report: ReportSummary, expanded: boolean, markdown?: MarkdownTheme): string[] {
	const took = report.startedAt !== undefined && report.endedAt !== undefined ? formatTime(report.endedAt - report.startedAt) : "";
	const head = spaced(
		who(report.name, reportWord(report), [], AVATAR, agentHue(report.model)),
		took ? [{ text: took, color: "text" }] : [],
		[{ text: modelWithoutProvider(report.model), color: "dim" }],
		joined([
			...(report.cost > 0 ? [{ text: `$${formatMoney(report.cost)}`, color: "dim" }] : []),
			...(report.tokens ? [{ text: `${formatTokens(report.tokens.input)} in · ${formatTokens(report.tokens.output)} out`, color: "dim" }] : []),
		]),
		report.answered ? [{ text: "answered above", color: "dim" }] : [],
	);
	// An answered run with no final text has nothing to unfold.
	const text = report.state === "failed" ? report.error ?? "failed" : report.report ?? (report.answered ? "" : noReport(report.state));
	// An answered run's text is already on screen as its reply; the header alone says what the run took.
	const limit = expanded ? null : report.answered ? 0 : REPORT_PREVIEW_LINES;
	const said = agentBody(theme, width, text, report.state === "failed" ? "error" : "customMessageText", limit, report.state === "failed" ? undefined : markdown);
	const session = expanded && report.sessionFile ? [under(theme, width, [{ text: `session ${report.sessionFile}`, color: "dim" }])] : [];
	return [agentLine(theme, head, width), ...said, ...session];
}

export function createReportRenderer(markdown?: MarkdownSource): MessageRenderer {
	const memory = expansionMemory();
	return (message, options, theme) => {
		const details = message.details as MailDetails | undefined;
		if (!details || details.kind !== "report" || !Array.isArray(details.reports)) return undefined;
		// With no band to tell them apart, reports that arrive together keep a blank line between them.
		return cachedExpandable((width, expanded) => details.reports.flatMap((report, index) => [...(index > 0 ? [""] : []), ...reportLines(theme, width, report, expanded, markdownOf(markdown))]),
			options.expanded, message as object, memory);
	};
}
