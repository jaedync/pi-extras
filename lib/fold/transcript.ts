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
import { stripTerminalSequences, truncateToWidth, visibleWidth, type Component, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import { isBlockingPeer } from "../band/glyph.ts";
import { Placement, type ChildLayout } from "./child-layout.ts";
import { History, isReply, isToolRow, ownerOf, speaks, thought, type Reply, type ToolRow } from "./history.ts";
import type { FoldGroup, FoldPlan } from "./plan.ts";
import { activePiTheme, FoldNote, FoldRow, isImage, type FoldRowHost } from "./row.ts";
import { Flashes, nestedOf, Poll, Settled, type Frame } from "./settled.ts";
import { foldPhrase, thoughtOnly, type FoldFacts, type FoldPhase, type ToolFact } from "./summary.ts";
import { CHARS_PER_TOKEN } from "../cc-phase.ts";
import { isWebSearch } from "../deed/call.ts";
import { commandsIn, isShell } from "../tool-count.ts";
import { cleanLabel, fileOf } from "../tool-phrase.ts";
import { swarmSource } from "../tool-row.ts";
import { isTail } from "../tail-row.ts";

export { commandsIn, isReply, isToolRow, speaks, thought };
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

const isBox = (value: unknown): value is Box =>
	!!value && typeof value === "object" && Array.isArray((value as Box).children) && typeof (value as Box).render === "function";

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

const NO_THINKING = "no thinking text";
const NOTHING = "nothing to show";
const EMPTY_LINES: readonly string[] = [];

/** What the view draws for one group this frame. */
interface Drawn {
	readonly row: FoldRow;
	readonly settled: Settled | undefined;
	readonly facts: FoldFacts;
	readonly open: boolean;
	readonly hung: boolean;
	readonly shows: boolean;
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

/** Active swarm calls stay visible in compact mode. */
function liveSwarm(child: Component | undefined): boolean {
	if (!isToolRow(child) || child.toolName !== "swarm") return false;
	if (child.isPartial) return true;
	const details = (child as { result?: { details?: { id?: unknown } } }).result?.details;
	const id = typeof details?.id === "string" ? details.id : undefined;
	const run = id ? swarmSource()?.runOf(id) : undefined;
	return run !== undefined && (run.state === "running" || run.state === "stopping");
}

export class FoldView {
	private readonly host: FoldHost;
	private readonly history = new History();
	private plan?: FoldPlan;
	private placement = new Placement();
	private drawn: Drawn[] = [];
	private poll = new Poll();
	/** Each group's line, kept by its first row so a click's choice outlasts the frame. */
	private readonly rows = new WeakMap<Component, FoldRow>();
	private readonly revealedAs = new WeakMap<FoldRow, string>();
	private settled = new WeakMap<FoldRow, Settled>();
	private readonly flashes = new Flashes();
	/** What Pi's expand key (ctrl+o) said last, and how many times it changed. */
	private expandKey: { expanded?: boolean; era: number } = { era: 0 };
	/** The live line of a thought that has no group yet (see `thinksOn`). */
	private readonly pending: FoldRow;
	/** The row under the live line, as a child of Pi's container. */
	private readonly below: Component = { render: (width) => [...this.liveRow(width)], invalidate() {} };
	private liveShown: boolean | undefined;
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
		this.settled = new WeakMap();
		this.plan = undefined;
		this.placement.changed();
		this.history.invalidate();
	}

	/** Let go of the rows. Pi keeps the first view of its transcript as long as it runs, also after a session switch. */
	release(): void {
		this.invalidate();
		this.history.release();
		this.placement = new Placement();
		this.poll = new Poll();
		this.drawn = [];
		this.moving = [];
	}

	/** Asked while Pi builds a reply, including when it rebuilds outside render. */
	foldsThinking(reply: object): boolean {
		const state = this.history.states.get(reply);
		if (!state) return false;
		const built = !this.host.enabled() ? "plain" : state.opened ? "open" : this.thinkingVisibleFor(reply) ? "visible" : "folded";
		if (built !== state.built) this.history.needsRebuild = true;
		state.built = built;
		return state.built === "folded";
	}

	opensThinking(reply: object): boolean {
		return this.host.enabled() && this.history.states.get(reply)?.opened === true;
	}

	expandsThinking(reply: object): boolean {
		return this.host.enabled() && this.history.states.get(reply)?.revealed === true;
	}

	render(chat: Box, width: number): readonly string[] {
		try {
			return this.draw(chat, width);
		} catch (error) {
			// Some edits are already marked as seen, and nothing shows them yet.
			this.release();
			throw error;
		}
	}

	private draw(chat: Box, width: number): readonly string[] {
		const children = chat.children;
		const showThinking = this.history.prepare(children, width, this.host);
		const groups = this.groups(children, showThinking);
		const rebuilt = this.history.rebuild(groups, showThinking);
		this.tellLive(children);
		const frame: Frame = {
			now: this.host.now(), reduced: this.host.reduced(), theme: this.host.theme(), activeTheme: activePiTheme(),
			showThinking, expanded: this.expandKey.expanded,
		};
		this.drawMembers(children, width, frame, groups, rebuilt);
		return this.place(chat, width, groups, frame);
	}

	/** Rows inside a rule draw at the width they will have when opened. A
	 * closed thought-only group shown via ctrl+t instead tucks at full width. */
	private drawMembers(children: readonly Component[], width: number, frame: Frame, groups: readonly Drawn[], rebuilt: readonly number[]): void {
		const { plan, rows } = this.history;
		let next = 0;
		const drawRebuiltBefore = (end: number) => {
			while (next < rebuilt.length && rebuilt[next]! < end) {
				const index = rebuilt[next++]!;
				rows[index] = children[index]!.render(width);
			}
		};
		for (let at = 0; at < groups.length; at++) {
			const group = plan.groups[at]!;
			const { row, facts, open, settled } = groups[at]!;
			drawRebuiltBefore(firstOf(group));
			const tucked = !open && frame.showThinking && facts.tools.length === 0;
			const target = tucked ? width : Math.max(1, width - row.ruleWidth());
			if (open || !settled) {
				settled?.forget();
				for (const i of group.members) rows[i] = children[i]!.render(target);
			} else settled.closed(group, target, rows, frame, this.flashes);
			for (const i of group.said) rows[i] = children[i]!.render(width);
		}
		drawRebuiltBefore(children.length);
	}

	private place(chat: Box, width: number, groups: readonly Drawn[], frame: Frame): readonly string[] {
		const { showThinking } = frame;
		const children = chat.children;
		const { plan, rows, changedAt } = this.history;
		this.placement.changed(changedAt);
		const { start, put, save, finish } = this.placement.begin(width, frame);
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
		let through = -1;
		for (let at = start; at < plan.entries.length; at++) {
			const entry = plan.entries[at]!;
			if (entry.kind === "item") {
				const child = children[entry.index]!;
				if (isReply(child) && child.isStreaming) save(at, through);
				through = Math.max(through, entry.index);
				const tight = tucked.has(entry.index) ? withoutLead(rows[entry.index]!) : undefined;
				if (tight?.dropped) put(new Placed(child, 0, tight.dropped), tight.lines);
				else put(child, rows[entry.index]!);
				continue;
			}
			const group = plan.groups[entry.group]!;
			const line = groups[entry.group]!;
			if (line.open || line.facts.live || group.said.length > 0) save(at, through);
			through = Math.max(through, firstOf(group));
			if (!hasLine(line)) continue;
			const { row, facts, open: shown, hung } = line;
			// Only a line drawn is live: the phase spinner yields its motion to it.
			live ||= facts.live;
			if (facts.live) moving.push(row);
			if (shown) row.update(facts, { hung, open: true, slim: this.isRedundantHeader(group, facts, children, rows) });
			put(row, row.render(width));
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
			if (group.said.length && !drewMembers && thoughtOnly(facts)) for (const index of group.said) tucked.add(index);
		}
		save(plan.entries.length, through);
		if (thinksOn) {
			live = true;
			this.pending.update({ tools: [], live, tokens: 0, begun: true, phase: this.host.phase?.() ?? "think" });
			put(this.pending, this.pending.render(width));
			moving.push(this.pending);
			putRow();
		}
		this.moving = moving;
		const layout = chat.childLines = finish();
		this.host.animate(live, hasRow);
		return layout.lines;
	}

	/**
	 * The newest reply spoke and thinks again: its calls will make the next
	 * group. Until the first of them the thought has a live line of its own,
	 * where that group's line will be. An open group's reply shows it itself.
	 */
	private thinksOn(children: readonly Component[], plan: FoldPlan): boolean {
		if (!this.host.busy() || plan.groups.at(-1)?.last) return false;
		const reply = children.findLast(isReply);
		return reply?.isStreaming === true && !this.history.states.get(reply)?.opened && speaks(reply.lastMessage) && reply.lastMessage?.content.at(-1)?.type === "thinking";
	}

	/** Each group's line, facts and look. ctrl+o expands tool groups without hijacking thought-only groups into full thinking. */
	private groups(children: readonly Component[], showThinking: boolean): Drawn[] {
		const { plan } = this.history;
		const previous = plan === this.plan ? this.drawn : undefined;
		if (!previous) this.placement.changed();
		const pi = this.toolsExpanded();
		if (pi !== undefined && pi !== this.expandKey.expanded) {
			this.expandKey = { expanded: pi, era: this.expandKey.expanded === undefined ? 0 : this.expandKey.era + 1 };
		}
		const drawn = previous ?? [];
		let changed = !previous;
		if (previous) this.poll.check(this.host);
		const busy = this.host.busy();
		for (let at = 0; at < plan.groups.length; at++) {
			const group = plan.groups[at]!;
			const prev = previous?.[at];
			const row = prev?.row ?? this.rowFor(children[firstOf(group)]!);
			const hung = this.history.hung[at]!;
			let settled = prev ? prev.settled : this.settled.get(row);
			let facts: FoldFacts;
			if (settled && !(busy && group.last) && settled.matches(this.host, children, group, busy)) {
				facts = settled.facts;
			} else {
				facts = this.factsFor(row, children, group, busy);
				settled = this.settled.get(row);
				if (settled !== prev?.settled) changed = true;
			}
			const hasTools = facts.tools.length > 0;
			if (hasTools) row.follow(this.expandKey.era);
			// A click on a row's result expands that row alone; only Pi's key opens tool groups.
			const hasLiveSwarm = hasTools && settled?.swarm !== false && group.members.some((index) => liveSwarm(children[index]));
			const expanded = hasTools ? (hasLiveSwarm || (pi ?? group.members.some((index) => (children[index] as Partial<ToolRow>).expanded === true))) : false;
			const open = row.open !== expanded;
			const shows = (open || showThinking) && thoughtOnly(facts);
			if (prev?.facts === facts && prev.open === open && prev.shows === shows) continue;
			if (prev?.shows !== shows) this.reveal(children, group, row, shows);
			if (prev?.open !== open) this.history.needsRebuild = true;
			this.placement.changed(firstOf(group));
			row.update(facts, { hung, open });
			drawn[at] = { row, facts, open, hung, settled, shows };
		}
		if (changed) {
			this.poll = new Poll();
			for (const group of drawn) if (group.settled) this.poll.add(group.settled);
		}
		this.plan = plan;
		this.drawn = drawn;
		return drawn;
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
			this.history.states.get(child)!.revealed = shows;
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
			open = child.isStreaming && this.history.states.get(child)?.opened === true;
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

	/** Live groups change every frame; old groups can still get late results. */
	private factsFor(row: FoldRow, children: readonly Component[], group: FoldGroup, busy: boolean): FoldFacts {
		let changing = false;
		for (const index of group.members) {
			const child = children[index];
			if (isToolRow(child) && child.isPartial) {
				changing = true;
				this.flashes.started(child);
			} else if (isReply(child)) changing ||= child.isStreaming;
		}
		const live = busy && (group.last || changing);
		const facts = this.facts(children, group, live, busy);
		if (live) this.settled.delete(row);
		else this.settled.set(row, new Settled(this.host, children, group, facts));
		return facts;
	}

	private liveRow(width: number): readonly string[] {
		try { return this.host.liveRow?.(width) ?? EMPTY_LINES; } catch { return EMPTY_LINES; }
	}

	private toolsExpanded(): boolean | undefined {
		try { return this.host.toolsExpanded?.(); } catch { return undefined; }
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
			tools.push(...factsOfCall(child.toolName, child.args, !child.isPartial && child.result?.isError === true, nestedOf(this.host, child.toolCallId), running));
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
		if (enabled()) view.invalidate();
		else view.release();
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
		view.release();
		if (owned.draw === draw) owned.draw = undefined;
		if (owned.invalidate === onInvalidate) owned.invalidate = undefined;
	};
}
