/**
 * Fold mode: the transcript shows each run of work between replies as one
 * line (see plan.ts and summary.ts). A run of calls hangs under the reply
 * that made them; a reply's thinking alone sits right above its words. A
 * click on the line, or Pi's expand key (ctrl+o), opens the group: its rows
 * show in a rule under the line, and the rule's end closes it again. While a
 * closed line is live, a row under it says what happens now (live-row.ts).
 *
 * Pi has no hook for the transcript as a whole, so this wraps the render of
 * Pi's chat container, the third child of the document Pi mounts first. Live
 * and flashing folded rows still render on every frame so tool rows keep
 * their timing and animation-stop cleanup running; once a closed group and
 * its rows have settled, hidden children skip redundant renders until the
 * group opens or their inputs change. The container's child layout (Pi's
 * `childLines`) is written to match the lines, so clicks land on the rows
 * drawn. Any other layout is left alone.
 */
import { Spacer, stripTerminalSequences, Text, truncateToWidth, visibleWidth, type Component, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import { FLASH_MS } from "../band/band.ts";
import { isBlockingPeer } from "../band/glyph.ts";
import { childLayout, type ChildLayout } from "./child-layout.ts";
import { planFold, type FoldGroup, type FoldPlan, type PlanEntry, type PlanItem } from "./plan.ts";
import { FoldNote, FoldRow, isImage, type FoldRowHost, type FoldTheme } from "./row.ts";
import { foldPhrase, thoughtOnly, type FoldFacts, type FoldPhase, type ToolFact } from "./summary.ts";
import { CHARS_PER_TOKEN } from "../cc-phase.ts";
import { isWebSearch } from "../deed/call.ts";
import { commandsIn, isShell } from "../tool-count.ts";
import { cleanLabel, fileOf } from "../tool-phrase.ts";
import { swarmSource } from "../tool-row.ts";
import { isTail } from "../tail-row.ts";

export { commandsIn };
export { cut, FoldRow, type FoldLook, type FoldTheme } from "./row.ts";

export interface ReplyMessage {
	readonly content: readonly { readonly type: string; readonly text?: unknown; readonly thinking?: unknown; readonly arguments?: unknown }[];
	readonly usage?: { readonly input?: number; readonly output?: number; readonly cacheRead?: number; readonly cacheWrite?: number };
	readonly timestamp?: number;
	readonly stopReason?: string;
	readonly provider?: string;
	readonly model?: string;
}

/** A call made inside another call, as Tool Display keeps it: `args` is the arguments as JSON text. */
export interface NestedFact {
	readonly name: string;
	readonly status: string;
	readonly args?: string;
}

export interface FoldHost extends FoldRowHost {
	enabled(): boolean;
	/** An agent run is going. */
	busy(): boolean;
	/** When a call's result arrived, if known. */
	toolEndedAt(toolCallId: string): number | undefined;
	/** How long a reply thought, if known; `live`: with a run still going, its time so far. */
	thoughtMs(message: ReplyMessage, live?: boolean): number | undefined;
	/** What the model does now, as the phase spinner's status line has it; undefined when it has nothing to say. */
	phase?(): FoldPhase | undefined;
	/** The calls a script (codemode) made inside a call, if any are known. */
	nestedOf(toolCallId: string): readonly NestedFact[] | undefined;
	/** The model has written this call, though Pi completes its arguments only when the reply ends. */
	written?(toolCallId: string): boolean;
	/** Frames are wanted while a line is live, and not after; `row`: the row under it is drawn too. */
	animate(live: boolean, row: boolean): void;
	/** The row under a live line, if there is one to show. */
	liveRow?(width: number): readonly string[];
	/** Pi's expand key (ctrl+o) state; Pi tells only tool rows of it, so without this a group follows its rows. */
	toolsExpanded?(): boolean;
	/** Pi's thinking visibility (ctrl+t): true when hideThinkingBlock is false so thinking shows in full even in closed groups. */
	thinkingVisible?(): boolean;
	/** The reply that streams now went into an open group or out of one: its live thinking shows there, not in the phase spinner's tail. */
	liveOpen?(open: boolean): void;
}

export interface Box {
	children: Component[];
	childLines?: ChildLayout;
	render(width: number): readonly string[];
	invalidate?(): void;
	handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined;
}

/** The parts of Pi's tool row this reads. */
interface ToolRow extends Component {
	readonly toolName: string;
	readonly toolCallId: string;
	readonly isPartial: boolean;
	readonly args?: unknown;
	/** Pi's own flags; absent in an older Pi, where a call never reads as written. */
	readonly argsComplete?: boolean;
	readonly executionStarted?: boolean;
	readonly expanded?: boolean;
	readonly result?: { readonly isError?: boolean; readonly content?: readonly { readonly type?: unknown }[] };
}

/** Count of image blocks in a tool row's result, so closed fold groups never hide screenshots silently. */
function imagesIn(result: ToolRow["result"]): number {
	const content = result?.content;
	if (!Array.isArray(content)) return 0;
	let count = 0;
	for (const block of content) {
		if (block && typeof block === "object" && (block as { type?: unknown }).type === "image") count++;
	}
	return count;
}

/** The parts of Pi's assistant message this reads. */
interface Reply extends Component {
	readonly lastMessage?: ReplyMessage;
	readonly isStreaming: boolean;
	readonly contentContainer: unknown;
}

const isBox = (value: unknown): value is Box =>
	!!value && typeof value === "object" && Array.isArray((value as Box).children) && typeof (value as Box).render === "function";

export const isToolRow = (child: unknown): child is ToolRow =>
	!!child && typeof child === "object" && typeof (child as ToolRow).toolCallId === "string"
	&& typeof (child as ToolRow).toolName === "string" && typeof (child as ToolRow).isPartial === "boolean";

export const isReply = (child: unknown): child is Reply =>
	!!child && typeof child === "object" && "lastMessage" in child && "contentContainer" in child && typeof (child as Reply).isStreaming === "boolean";

/** Pi's layout: seven containers, the document first; the chat is the document's third child. */
const LAYOUT_SIZE = 7;
const DOCUMENT_SIZE = 3;
const CHAT_AT = 2;

/** Pi's chat container, when `tui` holds Pi's layout. */
export function findTranscript(tui: unknown): Box | undefined {
	const children = (tui as { children?: unknown } | undefined)?.children;
	if (!Array.isArray(children) || children.length !== LAYOUT_SIZE) return undefined;
	const document = children[0];
	if (!isBox(document)) return undefined;
	const own = document.children.filter((child) => !isTail(child));
	if (own.length !== DOCUMENT_SIZE || !own.every(isBox)) return undefined;
	return own[CHAT_AT] as unknown as Box;
}

/** Whether a reply thought (and so has thinking to fold). */
export function thought(message: ReplyMessage | undefined): boolean {
	return !!message?.content.some((part) => part.type === "thinking" && typeof part.thinking === "string" && part.thinking.trim() !== "");
}

/** Whether a reply shows anything but thinking: text, or a notice Pi adds for how it ended. */
export function speaks(message: ReplyMessage | undefined): boolean {
	if (!message) return false;
	if (message.content.some((part) => part.type === "text" && typeof part.text === "string" && part.text.trim() !== "")) return true;
	const calls = message.content.some((part) => part.type === "toolCall");
	return message.stopReason === "length" || (!calls && (message.stopReason === "aborted" || message.stopReason === "error"));
}

function kindOf(child: Component): PlanItem["kind"] {
	if (isToolRow(child)) return "tool";
	if (isReply(child)) {
		const message = child.lastMessage;
		return !speaks(message) ? "work" : thought(message) ? "said" : "visible";
	}
	if (child instanceof Spacer) return "spacer";
	// Pi's status lines and notices (ThemedText extends Text) arrive mid-run and must not split a group.
	if (child instanceof Text) return "note";
	return "visible";
}

/** Kinds whose rows join a group; they are drawn once the plan says how wide. */
const FOLDING = new Set<PlanItem["kind"]>(["tool", "work", "said"]);

/** Input tokens a reply sent: fresh input and cache reads and writes. */
export function sentOf(message: ReplyMessage): number {
	const usage = message.usage;
	const sum = (usage?.input ?? 0) + (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0);
	return Number.isFinite(sum) && sum > 0 ? sum : 0;
}

/** The longest name a failed call gets on the line. */
const LABEL_MAX = 32;

/** A call's arguments as an object: a nested call's come as JSON text. */
function argsOf(args: unknown): unknown {
	if (typeof args !== "string") return args;
	try { return JSON.parse(args) as unknown; } catch { return undefined; }
}

/** What a call ran, short enough for the line (`ls node_modules`, `read b.ts`); undefined for a shell call without its command. */
export function callLabel(name: string, args: unknown): string | undefined {
	const given = argsOf(args) as { command?: unknown } | null | undefined;
	const tool = cleanLabel(name).split(/__|\./).at(-1) ?? "";
	const file = fileOf(given);
	const text = isShell(name) ? (typeof given?.command === "string" ? cleanLabel(given.command) : "") : file ? `${tool} ${file}` : tool;
	if (!text) return undefined;
	return text.length > LABEL_MAX ? `${text.slice(0, LABEL_MAX - 1)}…` : text;
}

/** The file a call works on, and what it ran when it failed. */
function namesOf(name: string, args: unknown, failed: boolean): Pick<ToolFact, "file" | "label"> {
	const file = fileOf(argsOf(args));
	const label = failed ? callLabel(name, args) : undefined;
	return { ...(file ? { file } : {}), ...(label ? { label } : {}) };
}

/** Antigravity has one tool for searches of the web and of files; the row under the line tells them apart too. */
const kindName = (name: string, args: unknown): string => (name === "agy_search" && !isWebSearch((argsOf(args) as { title?: unknown } | null | undefined)?.title) ? "agy_file_search" : name);

/** One call as the words count it: a script's own calls in its place, and a chain's steps. */
export function factsOfCall(name: string, args: unknown, failed: boolean, nested: readonly NestedFact[] | undefined, going = false): ToolFact[] {
	if (nested && nested.length > 0) {
		const inner = nested.map((call): ToolFact => ({
			name: call.name,
			failed: call.status === "error",
			// One a call, as the script's own header counts them.
			count: 1,
			...namesOf(call.name, call.args, call.status === "error"),
			...(going && call.status === "running" ? { going } : {}),
		}));
		// The script is counted through its calls; it still says when it fails itself.
		return failed ? [...inner, { name, failed, count: 0 }] : inner;
	}
	return [{ name: kindName(name, args), failed, ...(isShell(name) ? { count: commandsIn(args) } : {}), ...namesOf(name, args, failed), ...(going ? { going } : {}) }];
}

/** Output tokens: the reported count, or an estimate from the characters while it streams. */
export function tokensOf(message: ReplyMessage, streaming: boolean): number {
	const reported = message.usage?.output ?? 0;
	if (!streaming && reported > 0) return reported;
	let chars = 0;
	for (const part of message.content) {
		if (typeof part.text === "string") chars += part.text.length;
		if (typeof part.thinking === "string") chars += part.thinking.length;
		if (part.type === "toolCall" && part.arguments !== undefined) chars += JSON.stringify(part.arguments)?.length ?? 0;
	}
	return Math.max(reported, chars / CHARS_PER_TOKEN);
}


/**
 * A row drawn `dx` columns to the right, without its first `dy` lines (a
 * blank line dropped): clicks reach it where it drew them.
 */
class Placed implements Component {
	private readonly child: Component;
	private readonly dx: number;
	private readonly dy: number;

	constructor(child: Component, dx: number, dy: number) {
		this.child = child;
		this.dx = dx;
		this.dy = dy;
	}

	render(width: number): string[] {
		return this.child.render(Math.max(1, width - this.dx)).slice(this.dy);
	}

	invalidate(): void {
		this.child.invalidate();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		return this.child.handleMouse?.({ ...event, x: event.x - this.dx, y: event.y + this.dy, width: Math.max(1, event.width - this.dx), height: event.height + this.dy });
	}
}

/** Lines without a blank first line; what that line held that draws nothing (Pi's zone marks) moves to the next. */
function withoutLead(lines: readonly string[]): { lines: string[]; dropped: number } {
	const head = lines[0];
	if (lines.length < 2 || head === undefined || visibleWidth(head) !== 0 || isImage(head)) return { lines: [...lines], dropped: 0 };
	return { lines: [head + lines[1]!, ...lines.slice(2)], dropped: 1 };
}

/** Zero-width codes before a row's first drawn cell: color codes and Pi's prompt marks (OSC 133). */
const LEADING_CODES = /^(?:\x1b\[[0-9;:]*m|\x1b\]133;[^\x07\x1b]*(?:\x07|\x1b\\))+/;
const PROMPT_MARK = /\x1b\]133;[^\x07\x1b]*(?:\x07|\x1b\\)/g;

/**
 * `prefix` in front of `line`, with the prompt marks Pi puts at the start of
 * a reply's first and last lines kept in column 0. A terminal built on
 * Ghostty (Rex) starts a fresh line at a mark with text before it, so the
 * rest of the row would draw on the next row and be drawn over.
 */
export function prefixRow(prefix: string, line: string): string {
	const lead = LEADING_CODES.exec(line)?.[0];
	if (!lead || !lead.includes("\x1b]133;")) return prefix + line;
	const marks = lead.match(PROMPT_MARK)?.join("") ?? "";
	return marks + prefix + lead.replace(PROMPT_MARK, "") + line.slice(lead.length);
}

/** A group's rows keep the width they have when it opens, so opening it draws nothing again. */
function ruleWidths(plan: FoldPlan, groups: readonly Drawn[], width: number, showThinking: boolean): Map<number, number> {
	const widths = new Map<number, number>();
	groups.forEach((group, at) => {
		// A closed thought-only group shown via ctrl+t draws tucked at full width, matching `said` replies.
		if (!group.open && showThinking && group.facts.tools.length === 0) return;
		const planGroup = plan.groups[at];
		if (!planGroup) return;
		const { members, dropped } = planGroup;
		for (const index of [...members, ...dropped]) widths.set(index, Math.max(1, width - group.row.ruleWidth()));
	});
	return widths;
}

const NO_THINKING = "no thinking text";
const NOTHING = "nothing to show";
const EMPTY_LINES: readonly string[] = [];
const PI_THEME = Symbol.for("@earendil-works/pi-coding-agent:theme");
const activePiTheme = (): unknown => (globalThis as Record<symbol, unknown>)[PI_THEME];

type Built = "folded" | "visible" | "open" | "plain";

interface SettledMemberSnap {
	readonly child: Component;
	readonly kind: "tool" | "reply" | "other";
	readonly isPartial?: boolean;
	readonly result?: ToolRow["result"];
	readonly isError?: boolean;
	readonly args?: unknown;
	readonly contentLen?: number;
	readonly endedAt?: number | undefined;
	readonly nested?: readonly NestedFact[] | undefined;
	readonly nestedStatuses?: string;
	readonly owner?: Reply | undefined;
	readonly ownerMessage?: ReplyMessage | undefined;
	readonly ownerStreaming?: boolean;
	readonly isStreaming?: boolean;
	readonly lastMessage?: ReplyMessage | undefined;
}

interface SettledSaidSnap {
	readonly child: Component;
	readonly isStreaming: boolean;
	readonly lastMessage: ReplyMessage | undefined;
	readonly contentLen: number;
}

interface SettledFacts {
	readonly generation: number;
	readonly firstMemberIndex: number | undefined;
	readonly members: readonly SettledMemberSnap[];
	readonly said: readonly SettledSaidSnap[];
	readonly facts: FoldFacts;
}

interface SettledChild {
	readonly generation: number;
	readonly width: number;
	readonly showThinking: boolean;
	readonly expanded: boolean;
	readonly toolsExpanded: boolean | undefined;
	readonly reduced: boolean;
	readonly facts: FoldFacts;
	readonly theme: FoldTheme | undefined;
	readonly activeTheme: unknown;
	readonly groupSize: number;
	readonly built: Built | undefined;
	readonly revealed: boolean;
	readonly hideThinking: unknown;
}

interface SettledRowLines {
	readonly generation: number;
	readonly facts: FoldFacts;
	readonly width: number;
	readonly hung: boolean;
	readonly open: boolean;
	readonly slim: boolean;
	readonly theme: FoldTheme | undefined;
	readonly activeTheme: unknown;
	readonly lines: readonly string[];
}

function nestedStatusKey(nested: readonly NestedFact[] | undefined): string {
	if (!nested || nested.length === 0) return "";
	let out = "";
	for (let i = 0; i < nested.length; i++) {
		const status = nested[i]?.status;
		out += status && status.length > 0 ? status[0] : "?";
	}
	return out;
}

function nestedStatusesMatch(nested: readonly NestedFact[] | undefined, saved: string): boolean {
	if (!nested || nested.length === 0) return saved.length === 0;
	if (nested.length !== saved.length) return false;
	for (let i = 0; i < nested.length; i++) {
		const status = nested[i]?.status;
		const ch = status && status.length > 0 ? status.charCodeAt(0) : 63;
		if (ch !== saved.charCodeAt(i)) return false;
	}
	return true;
}

/** What the view draws for one group this frame. */
interface Drawn {
	readonly row: FoldRow;
	readonly facts: FoldFacts;
	readonly open: boolean;
	readonly hung: boolean;
}

/** Whether a group has a line: not when nothing in it ran, or it only waits for its first thought, which the phase spinner shows. */
const hasLine = ({ open, facts }: Drawn): boolean => (facts.live
	? facts.tools.length > 0 || facts.thoughtMs !== undefined || facts.begun === true
	: open || facts.tools.length > 0 || facts.tokens > 0);

/** The group's first row, folded or not: its line is kept by it. */
const firstOf = (group: FoldGroup): number => Math.min(group.members[0] ?? Infinity, group.said[0] ?? Infinity);


/** A call that is written: whether it waits on another agent, and whether Pi has started it. */
interface Run {
	readonly peer: boolean;
	readonly started: boolean;
}

/**
 * What the model does now in a live group, read from its rows, for when the
 * phase spinner doesn't say: a call that runs; else a call it writes, though
 * calls it wrote before wait for the reply to end; else one about to run;
 * else whether its newest reply thinks, from the block's start, as there.
 */
function phaseOf(runs: readonly Run[], writes: boolean, streaming: Reply | undefined): FoldPhase {
	const started = runs.filter((run) => run.started);
	const shown = started.length > 0 || writes ? started : runs;
	if (shown.length > 0) return shown.every((run) => run.peer) ? "peer" : "run";
	if (writes) return "tool";
	const last = streaming?.lastMessage?.content.at(-1);
	return last?.type === "thinking" ? "think" : "wait";
}

/** The reply each tool row belongs to: Pi adds a reply's rows right after it. */
function ownerOf(children: readonly Component[], index: number): Reply | undefined {
	for (let at = index - 1; at >= 0; at--) {
		const child = children[at];
		if (isReply(child)) return child;
	}
	return undefined;
}

export class FoldView {
	private readonly host: FoldHost;
	/** Each group's line, kept by its first row so a click's choice outlasts the frame. */
	private readonly rows = new WeakMap<Component, FoldRow>();
	/** Replies in this transcript; the subagent inspector draws Pi's replies too, and keeps their thinking. */
	private readonly ours = new WeakSet<object>();
	/** Replies whose group is open, so their live thinking shows inline. */
	private readonly opened = new WeakSet<object>();
	/** Replies whose open or ctrl+t-shown group is a line of thinking alone, so their thinking shows in full. */
	private readonly revealed = new WeakSet<object>();
	/** What each group's replies were last revealed for. */
	private readonly revealedAs = new WeakMap<FoldRow, string>();
	/** What each reply was last built for: folded, visible via ctrl+t, in an open group, or folded mode off. */
	private readonly built = new WeakMap<object, Built>();
	/** What Pi's expand key (ctrl+o) said last, and how many times it changed. */
	private expandKey: { expanded?: boolean; era: number } = { era: 0 };
	/** The live line of a thought that has no group yet (see `thinksOn`). */
	private readonly pending: FoldRow;
	/** The row under the live line, as a child of Pi's container. */
	private readonly below: Component = { render: (width) => [...this.liveRow(width)], invalidate() {} };
	/** What liveOpen last said. */
	private liveShown: boolean | undefined;
	/** A settled group's facts, kept until one of its rows changes. */
	private readonly settled = new WeakMap<FoldRow, SettledFacts>();
	/** Hidden children inside closed settled groups that already rendered once after settling. */
	private readonly settledChild = new WeakMap<Component, SettledChild>();
	/** Tools seen while partial, so post-finish flash duration is honored even without toolEndedAt. */
	private readonly wasLive = new WeakSet<Component>();
	/** First timestamp a previously live tool was observed finished. */
	private readonly finishedAt = new WeakMap<Component, number>();
	/** Cached FoldRow lines for settled groups. */
	private readonly rowLines = new WeakMap<FoldRow, SettledRowLines>();
	/** Bumped on invalidate() to drop settled facts, child skip records, and row lines in O(1). */
	private generation = 0;

	/** The live lines of the last frame. */
	private moving: readonly FoldRow[] = [];

	constructor(host: FoldHost) {
		this.host = host;
		this.pending = new FoldRow(host);
	}

	/** Whether a live line would look different now, so its frame is worth a redraw of the screen. */
	moved(): boolean {
		return this.moving.length === 0 || this.moving.some((row) => row.moved());
	}

	invalidate(): void {
		this.generation++;
	}

	/** Asked as a reply is built: leave out its thinking? Yes in this transcript, unless its group is open or ctrl+t shows thinking. */
	foldsThinking(reply: object): boolean {
		if (!this.host.enabled() || !this.ours.has(reply)) {
			this.built.set(reply, "plain");
			return false;
		}
		if (this.opened.has(reply)) {
			this.built.set(reply, "open");
			return false;
		}
		if (this.thinkingVisibleFor(reply)) {
			this.built.set(reply, "visible");
			return false;
		}
		this.built.set(reply, "folded");
		return true;
	}

	/** Asked as a reply is built: is its group open, so it shows its live thinking itself? */
	opensThinking(reply: object): boolean {
		return this.host.enabled() && this.ours.has(reply) && this.opened.has(reply);
	}

	/** Asked as a reply's thinking draws: show it in full? Yes when its open or ctrl+t-shown group is a line of thinking alone. */
	expandsThinking(reply: object): boolean {
		return this.host.enabled() && this.revealed.has(reply);
	}

	render(chat: Box, width: number): readonly string[] {
		const children = chat.children;
		for (const child of children) if (isReply(child)) this.ours.add(child);
		const showThinking = this.thinkingVisible(children);
		const kinds = children.map(kindOf);
		// Rows that fold are drawn once the plan says how wide; the rest now, since their height can split a group.
		const drawn: Array<readonly string[] | undefined> = children.map((child, index) => (FOLDING.has(kinds[index]!) ? undefined : child.render(width)));
		const plan = planFold(kinds.map((kind, index) => ({ kind, height: drawn[index]?.length ?? 0 })));
		const groups = this.groups(children, plan, drawn);
		groups.forEach((group, at) => this.reveal(children, plan.groups[at]!, group.row, (group.open || showThinking) && thoughtOnly(group.facts)));
		const open = plan.groups.flatMap((group, at) => (groups[at]!.open ? [...group.members, ...group.said] : []));
		for (const index of this.rebuild(children, open, showThinking)) {
			drawn[index] = undefined;
			const rebuiltChild = children[index];
			if (rebuiltChild) this.settledChild.delete(rebuiltChild);
		}
		this.tellLive(children);
		const widths = ruleWidths(plan, groups, width, showThinking);
		const hiddenGroup = new Array<number>(children.length).fill(-1);
		for (let at = 0; at < plan.groups.length; at++) {
			const drawnGroup = groups[at];
			const planGroup = plan.groups[at];
			if (!drawnGroup || !planGroup) continue;
			if (drawnGroup.open) {
				for (const index of planGroup.members) {
					const member = children[index];
					if (member) this.settledChild.delete(member);
				}
				continue;
			}
			for (const index of planGroup.members) {
				const member = children[index];
				if (!member) continue;
				if (showThinking && isReply(member) && thought(member.lastMessage)) {
					this.settledChild.delete(member);
				} else {
					hiddenGroup[index] = at;
				}
			}
		}
		const now = this.host.now();
		const reduced = this.host.reduced();
		const theme = this.host.theme();
		const activeTheme = activePiTheme();
		const pi = this.expandKey.expanded;
		const rows: Array<readonly string[]> = children.map((child, index) => {
			const already = drawn[index];
			if (already !== undefined) return already;
			const targetWidth = widths.get(index) ?? width;
			const groupAt = hiddenGroup[index];
			if (groupAt !== undefined && groupAt >= 0) {
				const drawnGroup = groups[groupAt];
				const planGroup = plan.groups[groupAt];
				if (drawnGroup && planGroup) {
					return this.renderHiddenMember(child, targetWidth, drawnGroup.facts, planGroup.members.length, showThinking, pi, now, reduced, theme, activeTheme);
				}
			}
			return child.render(targetWidth);
		});
		const lines: string[] = [];
		const placed: Component[] = [];
		const parts: Array<readonly string[]> = [];
		const put = (component: Component, drawnRows: readonly string[]) => {
			placed.push(component);
			parts.push(drawnRows);
			for (const row of drawnRows) lines.push(row);
		};
		/** Replies right under a line of their thinking alone, which lose their blank line. */
		const tucked = new Set<number>();
		let live = false;
		let hasRow = false;
		const moving: FoldRow[] = [];
		const thinksOn = !showThinking && this.thinksOn(children, plan);
		const newest = thinksOn ? -1 : groups.findLastIndex((group) => group.facts.live && hasLine(group));
		const putRow = () => {
			const row = this.liveRow(width);
			hasRow = row.length > 0;
			if (hasRow) put(this.below, row);
		};
		for (const entry of plan.entries) {
			if (entry.kind === "item") {
				const child = children[entry.index]!;
				const tight = tucked.has(entry.index) ? withoutLead(rows[entry.index]!) : undefined;
				if (tight?.dropped) put(new Placed(child, 0, tight.dropped), tight.lines);
				else put(child, rows[entry.index]!);
				continue;
			}
			const group = plan.groups[entry.group]!;
			const line = groups[entry.group]!;
			if (!hasLine(line)) continue;
			const { row, facts, open: shown, hung } = line;
			// Only a line drawn is live: the phase spinner yields its motion to it.
			live ||= facts.live;
			if (facts.live) moving.push(row);
			const slim = shown && this.isRedundantHeader(group, facts, children, rows);
			row.update(facts, { hung, open: shown, slim });
			put(row, this.renderFoldRow(row, facts, width, hung, shown, slim, theme, activeTheme));
			// An open group's own rows say what happens.
			if (entry.group === newest && !shown) putRow();
			let drewClosedThinking = false;
			if (shown) {
				this.drawRun(row, facts, [...group.members, ...group.dropped].sort((a, b) => a - b), children, rows, width, put);
			} else if (showThinking) {
				const thinkingMembers = group.members.filter((index) => {
					const child = children[index];
					return isReply(child) && thought(child.lastMessage);
				});
				if (thinkingMembers.length > 0) {
					drewClosedThinking = true;
					if (facts.tools.length === 0) this.drawTucked(thinkingMembers, children, rows, put);
					else this.drawRuled(row, thinkingMembers, children, rows, width, put);
				}
			}
			const drewMembers = (shown && group.members.length > 0) || drewClosedThinking;
			if (thoughtOnly(facts) && !drewMembers) for (const index of group.said) tucked.add(index);
		}
		if (thinksOn) {
			live = true;
			this.pending.update({ tools: [], live, tokens: 0, begun: true, phase: this.host.phase?.() ?? "think" });
			put(this.pending, this.pending.render(width));
			moving.push(this.pending);
			putRow();
		}
		this.moving = moving;
		chat.childLines = childLayout(width, placed, parts, lines);
		this.host.animate(live, hasRow);
		return lines;
	}

	/**
	 * The newest reply spoke and thinks again: its calls will make the next
	 * group. Until the first of them the thought has a live line of its own,
	 * where that group's line will be. An open group's reply shows it itself.
	 */
	private thinksOn(children: readonly Component[], plan: FoldPlan): boolean {
		if (!this.host.busy() || plan.groups.at(-1)?.last) return false;
		const reply = children.findLast(isReply);
		return reply?.isStreaming === true && !this.opened.has(reply) && speaks(reply.lastMessage) && reply.lastMessage?.content.at(-1)?.type === "thinking";
	}

	/** Each group's line, facts and look. ctrl+o expands tool groups without hijacking thought-only groups into full thinking. */
	private groups(children: readonly Component[], plan: FoldPlan, drawn: ReadonlyArray<readonly string[] | undefined>): Drawn[] {
		const before = new Map<number, PlanEntry | undefined>();
		plan.entries.forEach((entry, at) => { if (entry.kind === "group") before.set(entry.group, plan.entries[at - 1]); });
		const pi = this.toolsExpanded();
		if (pi !== undefined && pi !== this.expandKey.expanded) {
			this.expandKey = { expanded: pi, era: this.expandKey.expanded === undefined ? 0 : this.expandKey.era + 1 };
		}
		return plan.groups.map((group, at) => {
			const row = this.rowFor(children[firstOf(group)]!);
			// Calls right after the reply that made them hang under it, when it shows.
			const prior = before.get(at);
			const head = children[group.members[0] ?? -1];
			const hung = !!head && isToolRow(head) && prior?.kind === "item" && isReply(children[prior.index]) && drawn[prior.index]?.length !== 0;
			const facts = this.factsFor(row, children, group);
			const hasTools = facts.tools.length > 0;
			if (hasTools) row.follow(this.expandKey.era);
			// A click on a row's result expands that row alone; only Pi's key opens tool groups.
			// Active swarm calls stay visible in compact mode so live workflow progress is never hidden.
			const hasLiveSwarm = hasTools && group.members.some((index) => {
				const child = children[index];
				if (!isToolRow(child) || child.toolName !== "swarm") return false;
				if (child.isPartial) return true;
				const details = (child as { result?: { details?: { id?: unknown } } }).result?.details;
				const id = typeof details?.id === "string" ? details.id : undefined;
				const run = id ? swarmSource()?.runOf(id) : undefined;
				return run !== undefined && (run.state === "running" || run.state === "stopping");
			});
			const expanded = hasTools ? (hasLiveSwarm || (pi ?? group.members.some((index) => (children[index] as Partial<ToolRow>).expanded === true))) : false;
			const open = row.open !== expanded;
			row.update(facts, { hung, open });
			return { row, facts, open, hung };
		});
	}

	/** True when an open single-tool group's child band already displays the same summary phrase (e.g. a single codemode call). */
	private isRedundantHeader(group: FoldGroup, facts: FoldFacts, children: readonly Component[], rows: ReadonlyArray<readonly string[]>): boolean {
		if (facts.tools.length === 0) return false;
		const toolIndexes = group.members.filter((index) => isToolRow(children[index]));
		if (toolIndexes.length !== 1) return false;
		const toolIndex = toolIndexes[0];
		if (toolIndex === undefined) return false;
		const tool = children[toolIndex];
		if (!isToolRow(tool)) return false;
		const firstLine = rows[toolIndex]?.map((line) => stripTerminalSequences(line).trim()).find((line) => line.length > 0);
		if (!firstLine) return false;
		// A running script's header changes tense between its calls; the group's line must not change shape with it.
		if (facts.live && tool.toolName === "codemode") return true;
		const said = foldPhrase(facts).said.toLowerCase();
		if (said && firstLine.toLowerCase().includes(said)) return true;
		return tool.toolName === "codemode" && firstLine.includes("{}");
	}

	/** Draws thinking replies of a closed thought-only group tucked right under its Thought line (matching `said` replies). */
	private drawTucked(members: readonly number[], children: readonly Component[], rows: ReadonlyArray<readonly string[]>, put: (component: Component, lines: readonly string[]) => void): void {
		let first = true;
		for (const index of members) {
			const child = children[index];
			const own = rows[index];
			if (!child || !own) continue;
			const tight = first && own.length > 0 ? withoutLead(own) : { lines: own, dropped: 0 };
			if (own.length > 0) first = false;
			put(tight.dropped ? new Placed(child, 0, tight.dropped) : child, tight.lines);
		}
	}

	/** Draws thinking replies inside a closed tool group with the group's rule (tools stay folded, no `╰─ close`). */
	private drawRuled(row: FoldRow, members: readonly number[], children: readonly Component[], rows: ReadonlyArray<readonly string[]>, width: number, put: (component: Component, lines: readonly string[]) => void): void {
		const rule = row.rule();
		const dx = row.ruleWidth();
		const ruled = (line: string) => {
			if (isImage(line)) return line;
			const drawn = prefixRow(rule, line);
			return width > dx ? drawn : truncateToWidth(drawn, width, "");
		};
		let first = true;
		for (const index of members) {
			const child = children[index];
			const own = rows[index];
			if (!child || !own) continue;
			const tight = first && own.length > 0 ? withoutLead(own) : { lines: own, dropped: 0 };
			if (own.length > 0) first = false;
			put(new Placed(child, dx, tight.dropped), tight.lines.map(ruled));
		}
	}

	private thinkingVisible(children?: readonly Component[]): boolean {
		if (this.host.thinkingVisible) return this.host.thinkingVisible() === true;
		if (children) {
			for (const child of children) {
				if (isReply(child) && (child as { hideThinkingBlock?: unknown }).hideThinkingBlock === false) return true;
			}
		}
		return false;
	}

	private thinkingVisibleFor(reply: object): boolean {
		if (this.host.thinkingVisible) return this.host.thinkingVisible() === true;
		return (reply as { hideThinkingBlock?: unknown }).hideThinkingBlock === false;
	}

	private reveal(children: readonly Component[], group: FoldGroup, row: FoldRow, shows: boolean): void {
		// A long transcript has many settled groups: only a group that changed is gone through again.
		const key = `${shows}|${group.members.join(",")}|${group.said.join(",")}`;
		if (this.revealedAs.get(row) === key) return;
		this.revealedAs.set(row, key);
		for (const index of [...group.members, ...group.said]) {
			const child = children[index];
			if (!isReply(child)) continue;
			if (shows) this.revealed.add(child);
			else this.revealed.delete(child);
		}
	}

	/** An open group's rows in a rule under its line, the first without its blank line, then the rule's end. */
	private drawRun(row: FoldRow, facts: FoldFacts, members: readonly number[], children: readonly Component[], rows: ReadonlyArray<readonly string[]>, width: number, put: (component: Component, lines: readonly string[]) => void): void {
		if (members.length === 0) return;
		const rule = row.rule();
		const dx = row.ruleWidth();
		const ruled = (line: string) => {
			if (isImage(line)) return line;
			const drawn = prefixRow(rule, line);
			return width > dx ? drawn : truncateToWidth(drawn, width, "");
		};
		let first = true;
		for (const index of members) {
			const own = rows[index]!;
			const tight = first && own.length > 0 ? withoutLead(own) : { lines: own, dropped: 0 };
			if (own.length > 0) first = false;
			put(new Placed(children[index]!, dx, tight.dropped), tight.lines.map(ruled));
		}
		// A provider can keep its thinking to itself and still spend tokens on it: the rule says so rather than hold nothing.
		if (first) {
			const note = new FoldNote(row, facts.tools.length === 0 ? NO_THINKING : NOTHING);
			put(note, note.render(width));
		}
		put(row.end, row.end.render(width));
	}

	/** Says, when it changes, whether the reply that streams now is in an open group. */
	private tellLive(children: readonly Component[]): void {
		// Only Pi's newest reply streams, so the search stops there.
		let open = false;
		for (let index = children.length - 1; index >= 0; index--) {
			const child = children[index]!;
			if (!isReply(child)) continue;
			open = child.isStreaming && this.opened.has(child);
			break;
		}
		if (open === this.liveShown) return;
		this.liveShown = open;
		try { this.host.liveOpen?.(open); } catch { /* The phase spinner keeps its last word; the transcript still draws. */ }
	}

	private rowFor(first: Component): FoldRow {
		let row = this.rows.get(first);
		if (!row) {
			row = new FoldRow(this.host);
			row.follow(this.expandKey.era);
			this.rows.set(first, row);
		}
		return row;
	}

	/**
	 * Builds again each reply whose thinking should now show or hide: one in a
	 * group that opened or closed, one toggled by ctrl+t, or one Pi built before
	 * it was in the transcript. Returns where they are, to be drawn again.
	 */
	private rebuild(children: readonly Component[], open: readonly number[], showThinking: boolean): number[] {
		const opening = new Set(open.map((index) => children[index]));
		const rebuilt: number[] = [];
		children.forEach((child, index) => {
			if (!isReply(child)) return;
			if (opening.has(child)) this.opened.add(child);
			else this.opened.delete(child);
			// Distinguish an open group (which renders live thinking inline) from a closed group revealed via ctrl+t.
			const wanted: Built = opening.has(child) ? "open" : showThinking ? "visible" : "folded";
			if (this.built.get(child) === wanted) return;
			// Noted first: a reply the thinking patch passes over (an unexpected shape) is then not built again every frame.
			this.built.set(child, wanted);
			child.invalidate();
			rebuilt.push(index);
		});
		return rebuilt;
	}

	/**
	 * Skips rendering hidden children inside closed, settled groups once they have
	 * rendered at least once after settling (so animation-stop cleanup has run).
	 */
	private renderHiddenMember(
		child: Component,
		targetWidth: number,
		facts: FoldFacts,
		groupSize: number,
		showThinking: boolean,
		toolsExpanded: boolean | undefined,
		now: number,
		reduced: boolean,
		theme: FoldTheme | undefined,
		activeTheme: unknown,
	): readonly string[] {
		if (facts.live) {
			if (isToolRow(child) && child.isPartial) {
				this.wasLive.add(child);
				this.finishedAt.delete(child);
			}
			this.settledChild.delete(child);
			return child.render(targetWidth);
		}
		if (isToolRow(child)) {
			if (child.isPartial) {
				this.wasLive.add(child);
				this.finishedAt.delete(child);
				this.settledChild.delete(child);
				return child.render(targetWidth);
			}
			const hasActiveFrames = () => {
				const state = (child as { rendererState?: { row?: { stopFrames?: unknown } } }).rendererState;
				return state?.row?.stopFrames !== undefined;
			};
			const expanded = child.expanded === true;
			const prev = this.settledChild.get(child);
			// factsFor already verified result, args, error, content length, endedAt and nested calls.
			if (
				prev !== undefined
				&& !hasActiveFrames()
				&& prev.generation === this.generation
				&& prev.width === targetWidth
				&& prev.showThinking === showThinking
				&& prev.expanded === expanded
				&& prev.toolsExpanded === toolsExpanded
				&& prev.reduced === reduced
				&& prev.facts === facts
				&& prev.theme === theme
				&& prev.activeTheme === activeTheme
				&& prev.groupSize === groupSize
			) {
				return EMPTY_LINES;
			}
			const endedAt = this.host.toolEndedAt(child.toolCallId);
			if (this.wasLive.has(child) && !this.finishedAt.has(child)) {
				this.finishedAt.set(child, endedAt ?? now);
			}
			const doneAt = endedAt ?? this.finishedAt.get(child);
			const flashing = !reduced && doneAt !== undefined && now >= doneAt && now - doneAt < FLASH_MS;
			if (flashing) {
				this.settledChild.delete(child);
				return child.render(targetWidth);
			}
			const rendered = child.render(targetWidth);
			if (hasActiveFrames()) {
				this.settledChild.delete(child);
				return rendered;
			}
			this.settledChild.set(child, {
				generation: this.generation,
				width: targetWidth,
				showThinking,
				expanded,
				toolsExpanded,
				reduced,
				facts,
				theme,
				activeTheme,
				groupSize,
				built: undefined,
				revealed: false,
				hideThinking: undefined,
			});
			return rendered;
		}
		if (isReply(child)) {
			if (child.isStreaming) {
				this.settledChild.delete(child);
				return child.render(targetWidth);
			}
			const prev = this.settledChild.get(child);
			const built = this.built.get(child);
			const revealed = this.revealed.has(child);
			const hideThinking = (child as { hideThinkingBlock?: unknown }).hideThinkingBlock;
			if (
				prev !== undefined
				&& prev.generation === this.generation
				&& prev.width === targetWidth
				&& prev.showThinking === showThinking
				&& prev.toolsExpanded === toolsExpanded
				&& prev.reduced === reduced
				&& prev.facts === facts
				&& prev.theme === theme
				&& prev.activeTheme === activeTheme
				&& prev.groupSize === groupSize
				&& prev.built === built
				&& prev.revealed === revealed
				&& prev.hideThinking === hideThinking
			) {
				return EMPTY_LINES;
			}
			const rendered = child.render(targetWidth);
			this.settledChild.set(child, {
				generation: this.generation,
				width: targetWidth,
				showThinking,
				expanded: false,
				toolsExpanded,
				reduced,
				facts,
				theme,
				activeTheme,
				groupSize,
				built,
				revealed,
				hideThinking,
			});
			return rendered;
		}
		return child.render(targetWidth);
	}

	private renderFoldRow(
		row: FoldRow,
		facts: FoldFacts,
		width: number,
		hung: boolean,
		open: boolean,
		slim: boolean,
		theme: FoldTheme | undefined,
		activeTheme: unknown,
	): readonly string[] {
		if (facts.live) {
			this.rowLines.delete(row);
			return row.render(width);
		}
		const cached = this.rowLines.get(row);
		if (
			cached !== undefined
			&& cached.generation === this.generation
			&& cached.facts === facts
			&& cached.width === width
			&& cached.hung === hung
			&& cached.open === open
			&& cached.slim === slim
			&& cached.theme === theme
			&& cached.activeTheme === activeTheme
		) {
			return cached.lines;
		}
		if (cached !== undefined && (cached.activeTheme !== activeTheme || cached.generation !== this.generation)) {
			row.invalidate();
		}
		const lines = row.render(width);
		this.rowLines.set(row, { generation: this.generation, facts, width, hung, open, slim, theme, activeTheme, lines });
		return lines;
	}

	/** The facts again only while the group is live or one of its rows changed; a long transcript has many settled groups. */
	private factsFor(row: FoldRow, children: readonly Component[], group: FoldGroup): FoldFacts {
		const busy = this.host.busy();
		if (!(busy && group.last)) {
			const kept = this.settled.get(row);
			if (kept !== undefined && kept.generation === this.generation && this.settledMatches(kept, children, group, busy)) {
				return kept.facts;
			}
		}
		let changing = false;
		for (const index of group.members) {
			const child = children[index];
			if (isToolRow(child)) {
				if (child.isPartial) {
					changing = true;
					this.wasLive.add(child);
					this.finishedAt.delete(child);
				}
			} else if (isReply(child)) {
				changing ||= child.isStreaming;
			}
		}
		const live = busy && (group.last || changing);
		const facts = this.facts(children, group, live, busy);
		if (live) this.settled.delete(row);
		else this.settled.set(row, this.snapshotSettled(children, group, facts));
		return facts;
	}

	private settledMatches(kept: SettledFacts, children: readonly Component[], group: FoldGroup, busy: boolean): boolean {
		if (kept.firstMemberIndex !== group.members[0]) return false;
		if (kept.members.length !== group.members.length || kept.said.length !== group.said.length) return false;
		for (let i = 0; i < group.members.length; i++) {
			const snap = kept.members[i];
			const idx = group.members[i];
			const child = idx !== undefined ? children[idx] : undefined;
			if (!snap || child !== snap.child) return false;
			if (snap.kind === "tool") {
				if (!isToolRow(child)) return false;
				if (child.isPartial !== snap.isPartial) return false;
				if (busy && child.isPartial) return false;
				if (child.result !== snap.result) return false;
				if ((child.result?.isError === true) !== snap.isError) return false;
				if (child.args !== snap.args) return false;
				if ((child.result?.content?.length ?? 0) !== snap.contentLen) return false;
				if (this.host.toolEndedAt(child.toolCallId) !== snap.endedAt) return false;
				const nested = this.nestedOf(child.toolCallId);
				if (nested !== snap.nested || !nestedStatusesMatch(nested, snap.nestedStatuses ?? "")) return false;
				if (snap.owner !== undefined && (snap.owner.isStreaming !== snap.ownerStreaming || snap.owner.lastMessage !== snap.ownerMessage)) return false;
			} else if (snap.kind === "reply") {
				if (!isReply(child)) return false;
				if (child.isStreaming !== snap.isStreaming) return false;
				if (busy && child.isStreaming) return false;
				if (child.lastMessage !== snap.lastMessage) return false;
				if ((child.lastMessage?.content.length ?? 0) !== snap.contentLen) return false;
			}
		}
		for (let i = 0; i < group.said.length; i++) {
			const snap = kept.said[i];
			const idx = group.said[i];
			const child = idx !== undefined ? children[idx] : undefined;
			if (!snap || child !== snap.child || !isReply(child)) return false;
			if (child.isStreaming !== snap.isStreaming) return false;
			if (child.lastMessage !== snap.lastMessage) return false;
			if ((child.lastMessage?.content.length ?? 0) !== snap.contentLen) return false;
		}
		return true;
	}

	private snapshotSettled(children: readonly Component[], group: FoldGroup, facts: FoldFacts): SettledFacts {
		const members: SettledMemberSnap[] = [];
		for (const index of group.members) {
			const child = children[index];
			if (!child) continue;
			if (isToolRow(child)) {
				const nested = this.nestedOf(child.toolCallId);
				const owner = ownerOf(children, index);
				members.push({
					child,
					kind: "tool",
					isPartial: child.isPartial,
					result: child.result,
					isError: child.result?.isError === true,
					args: child.args,
					contentLen: child.result?.content?.length ?? 0,
					endedAt: this.host.toolEndedAt(child.toolCallId),
					nested,
					nestedStatuses: nestedStatusKey(nested),
					owner,
					ownerMessage: owner?.lastMessage,
					ownerStreaming: owner?.isStreaming ?? false,
				});
			} else if (isReply(child)) {
				members.push({
					child,
					kind: "reply",
					isStreaming: child.isStreaming,
					lastMessage: child.lastMessage,
					contentLen: child.lastMessage?.content.length ?? 0,
				});
			} else {
				members.push({ child, kind: "other" });
			}
		}
		const said: SettledSaidSnap[] = [];
		for (const index of group.said) {
			const child = children[index];
			if (!isReply(child)) continue;
			said.push({
				child,
				isStreaming: child.isStreaming,
				lastMessage: child.lastMessage,
				contentLen: child.lastMessage?.content.length ?? 0,
			});
		}
		return { generation: this.generation, firstMemberIndex: group.members[0], members, said, facts };
	}

	private liveRow(width: number): readonly string[] {
		try { return this.host.liveRow?.(width) ?? EMPTY_LINES; } catch { return EMPTY_LINES; }
	}

	private toolsExpanded(): boolean | undefined {
		try { return this.host.toolsExpanded?.(); } catch { return undefined; }
	}

	private nestedOf(toolCallId: string): readonly NestedFact[] | undefined {
		try { return this.host.nestedOf(toolCallId); } catch { return undefined; }
	}

	private thoughtOf(message: ReplyMessage, live = false): number | undefined {
		try { return this.host.thoughtMs(message, live); } catch { return undefined; }
	}

	private facts(children: readonly Component[], group: FoldGroup, live: boolean, busy: boolean): FoldFacts {
		const tools: ToolFact[] = [];
		const replies = new Set<Reply>();
		const callers = new Set<Reply>();
		/** The group's own replies, as against those whose calls it holds; the newest one streaming. */
		const own: Reply[] = [];
		let streaming: Reply | undefined;
		const runs: Run[] = [];
		let writes = false;
		let ended: number | undefined;
		let imageCount = 0;
		for (const index of group.members) {
			const child = children[index]!;
			if (isReply(child)) {
				replies.add(child);
				own.push(child);
				if (child.isStreaming) streaming = child;
				continue;
			}
			if (!isToolRow(child)) continue;
			const owner = ownerOf(children, index);
			// A reply that thought and spoke counts once, in the group that holds its thinking;
			// here its calls start when it stopped thinking.
			if (owner && speaks(owner.lastMessage) && thought(owner.lastMessage)) callers.add(owner);
			else if (owner) replies.add(owner);
			const running = child.isPartial && busy;
			const writing = running && child.argsComplete === false && child.executionStarted !== true && this.host.written?.(child.toolCallId) !== true;
			// An older Pi has no executionStarted; its written calls read as started.
			if (running && !writing) runs.push({ peer: isBlockingPeer(child.toolName, child.args), started: child.executionStarted !== false });
			writes ||= writing;
			imageCount += imagesIn(child.result);
			tools.push(...factsOfCall(child.toolName, child.args, !child.isPartial && child.result?.isError === true, this.nestedOf(child.toolCallId), running));
			const at = this.host.toolEndedAt(child.toolCallId);
			if (at !== undefined) ended = Math.max(ended ?? at, at);
		}
		for (const index of group.said) {
			const child = children[index];
			if (isReply(child)) replies.add(child);
		}
		const { tokens, sent, started, ended: last } = this.spanOf(callers, replies, ended);
		const end = live ? this.host.now() : last;
		const elapsedMs = started !== undefined && end !== undefined && end > started ? end - started : undefined;
		const timed = {
			tools, live, tokens, sent,
			...(elapsedMs !== undefined ? { elapsedMs } : {}),
			...(imageCount > 0 ? { imageCount } : {}),
		};
		// A line of thinking alone says how long it thought, as the replies' own labels do.
		const thoughtMs = live ? this.thinkingSoFar(own, true) : tools.length === 0 ? this.thinkingSoFar([...replies], false) : undefined;
		const thinking = thoughtMs !== undefined ? { thoughtMs } : {};
		if (!live) return { ...timed, ...thinking };
		// The status line speaks of the newest work; an earlier group is live only for a call of its own that still runs.
		const phase = (group.last ? this.host.phase?.() : undefined) ?? phaseOf(runs, writes, streaming);
		const begun = streaming?.lastMessage?.content.some((part) => part.type === "thinking") === true;
		return { ...timed, phase, ...(begun ? { begun } : {}), ...thinking };
	}

	/** The replies' tokens, and when the group's work started and ended (`ended` so far: its last call's end). */
	private spanOf(callers: ReadonlySet<Reply>, replies: ReadonlySet<Reply>, ended: number | undefined): { tokens: number; sent: number; started?: number; ended?: number } {
		let tokens = 0;
		let sent = 0;
		let started: number | undefined;
		for (const caller of callers) {
			const message = caller.lastMessage;
			if (typeof message?.timestamp !== "number") continue;
			const at = message.timestamp + (this.thoughtOf(message) ?? 0);
			started = Math.min(started ?? at, at);
		}
		for (const reply of replies) {
			const message = reply.lastMessage;
			if (!message) continue;
			tokens += tokensOf(message, reply.isStreaming);
			sent += sentOf(message);
			if (typeof message.timestamp !== "number") continue;
			started = Math.min(started ?? message.timestamp, message.timestamp);
			// A reply ends its share of the work when it stops thinking; without a time, where it started.
			const thoughtFor = this.thoughtOf(message);
			const at = message.timestamp + (thoughtFor ?? 0);
			if (!reply.isStreaming || thoughtFor !== undefined) ended = Math.max(ended ?? at, at);
		}
		return { tokens, sent, started, ended };
	}

	/** How long the replies thought, counting only thinking with text: a provider can open a block and send none. */
	private thinkingSoFar(replies: readonly Reply[], live: boolean): number | undefined {
		let total: number | undefined;
		for (const reply of replies) {
			const message = reply.lastMessage;
			if (!message || !thought(message)) continue;
			const ms = this.thoughtOf(message, live);
			if (ms !== undefined) total = (total ?? 0) + ms;
		}
		return total;
	}
}

interface Slot {
	/** Lines for the transcript, or undefined for Pi's own; replaced, never wrapped again, by a reload. */
	draw: ((width: number) => readonly string[] | undefined) | undefined;
	invalidate: (() => void) | undefined;
	readonly own: (width: number) => readonly string[];
	readonly ownInvalidate: (() => void) | undefined;
}

// On the container and keyed globally, so a reloaded copy of this module takes over the one patch.
const SLOT = Symbol.for("pi-extras.fold.v1");
/** Apart from the slot, which a copy from before the mouse guard may have made. */
const MOUSE = Symbol.for("pi-extras.fold.mouse.v1");

interface MouseGuard {
	/** Takes an error from the folded rows; false leaves it to Pi, whose own rows are on screen. */
	failed: ((error: unknown) => boolean) | undefined;
}

/** What folded mode was doing when it threw. */
export type FoldFault = "draw" | "mouse";
type Failed = (error: unknown, where: FoldFault) => void;

/** An error in a mouse event over the transcript ends Pi, so while folded rows are on screen it goes to `failed` instead. */
function guardMouse(chat: Box, failed: (error: unknown) => boolean): () => void {
	const hooked = chat as Box & { [MOUSE]?: MouseGuard };
	let guard = hooked[MOUSE];
	if (!guard) {
		const own = chat.handleMouse?.bind(chat);
		if (!own) return () => undefined;
		const created: MouseGuard = { failed: undefined };
		guard = created;
		hooked[MOUSE] = created;
		chat.handleMouse = (event) => {
			if (!created.failed) return own(event);
			try {
				return own(event);
			} catch (error) {
				if (!created.failed(error)) throw error;
				return undefined;
			}
		};
	}
	const owned = guard;
	owned.failed = failed;
	return () => { if (owned.failed === failed) owned.failed = undefined; };
}

/**
 * Draws `chat` through `view` while `enabled`, until the returned undo is
 * called; Pi's own render stays underneath. When the view throws, that frame
 * is Pi's own and `failed` hears of it.
 */
export function installFold(chat: Box, view: FoldView, enabled: () => boolean, failed: Failed = () => undefined): () => void {
	const hooked = chat as Box & { [SLOT]?: Slot };
	let slot = hooked[SLOT];
	if (!slot) {
		const ownInvalidate = typeof chat.invalidate === "function" ? chat.invalidate.bind(chat) : undefined;
		const created: Slot = { draw: undefined, invalidate: undefined, own: chat.render.bind(chat), ownInvalidate };
		slot = created;
		hooked[SLOT] = created;
		chat.render = (width: number) => {
			let lines: readonly string[] | undefined;
			try {
				lines = created.draw?.(width);
			} catch {
				// Pi's transcript must still draw.
				lines = undefined;
			}
			return lines ?? created.own(width);
		};
		if (ownInvalidate) {
			chat.invalidate = () => {
				created.invalidate?.();
				ownInvalidate();
			};
		}
	}
	let folded = false;
	const draw = (width: number) => {
		folded = false;
		if (!enabled()) return undefined;
		try {
			const lines = view.render(chat, width);
			folded = lines !== undefined;
			return lines;
		} catch (error) {
			failed(error, "draw");
			return undefined;
		}
	};
	const onInvalidate = () => {
		view.invalidate();
	};
	slot.draw = draw;
	slot.invalidate = onInvalidate;
	const owned = slot;
	const unguard = guardMouse(chat, (error) => {
		if (folded) failed(error, "mouse");
		return folded;
	});
	return () => {
		unguard();
		if (owned.draw === draw) owned.draw = undefined;
		if (owned.invalidate === onInvalidate) owned.invalidate = undefined;
	};
}
