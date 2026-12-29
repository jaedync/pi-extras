/** The transcript's shape. Most frames change lines, not which rows fold together. */
import { Spacer, Text, type Component } from "@earendil-works/pi-tui";
import { staticText, watchReply } from "./pi-rows.ts";
import { planFold, type FoldPlan, type PlanItem } from "./plan.ts";
import type { Settled } from "./settled.ts";
import type { FoldHost, ReplyMessage } from "./transcript.ts";

/** The parts of Pi's tool row and assistant message that folding reads. */
export interface ToolRow extends Component {
	readonly toolName: string;
	readonly toolCallId: string;
	readonly isPartial: boolean;
	readonly args?: unknown;
	readonly argsComplete?: boolean;
	readonly executionStarted?: boolean;
	readonly expanded?: boolean;
	readonly result?: { readonly isError?: boolean; readonly content?: readonly { readonly type?: unknown }[] };
	readonly toolDefinition?: unknown;
	readonly rendererState?: { readonly row?: { readonly stopFrames?: unknown } };
}

export interface Reply extends Component {
	readonly lastMessage?: ReplyMessage;
	readonly isStreaming: boolean;
	readonly contentContainer: unknown;
	readonly hideThinkingBlock?: unknown;
}

export const isToolRow = (child: unknown): child is ToolRow =>
	!!child && typeof child === "object" && typeof (child as ToolRow).toolCallId === "string"
	&& typeof (child as ToolRow).toolName === "string" && typeof (child as ToolRow).isPartial === "boolean";

export const isReply = (child: unknown): child is Reply =>
	!!child && typeof child === "object" && "lastMessage" in child && "contentContainer" in child && typeof (child as Reply).isStreaming === "boolean";

export function thought(message: ReplyMessage | undefined): boolean {
	return !!message?.content.some((part) => part.type === "thinking" && typeof part.thinking === "string" && part.thinking.trim() !== "");
}

/** Text, or a notice Pi adds for how the reply ended. */
export function speaks(message: ReplyMessage | undefined): boolean {
	if (!message) return false;
	if (message.content.some((part) => part.type === "text" && typeof part.text === "string" && part.text.trim() !== "")) return true;
	return message.stopReason === "length" || ((message.stopReason === "aborted" || message.stopReason === "error") && !message.content.some((part) => part.type === "toolCall"));
}

function replyKind(reply: Reply): PlanItem["kind"] {
	const message = reply.lastMessage;
	return !speaks(message) ? "work" : thought(message) ? "said" : "visible";
}

function kindOf(child: Component): PlanItem["kind"] {
	if (isToolRow(child)) return "tool";
	if (child instanceof Spacer) return "spacer";
	// Pi's notices (ThemedText extends Text) must not split a run of work.
	return child instanceof Text ? "note" : "visible";
}

/** Pi adds a reply's tool rows right after it. */
export function ownerOf(children: readonly Component[], index: number): Reply | undefined {
	for (let at = index - 1; at >= 0; at--) {
		const child = children[at];
		if (isReply(child)) return child;
	}
	return undefined;
}

interface ReplyState {
	built?: "folded" | "visible" | "open" | "plain";
	opened: boolean;
	revealed: boolean;
}

interface ReplySlot {
	readonly child: Reply;
	readonly index: number;
	readonly state: ReplyState;
	group: number;
	member: number;
	readonly edited: () => void;
	watched: boolean;
}

interface Item {
	readonly index: number;
	readonly child: Component;
	readonly reply?: ReplySlot;
	kind: PlanItem["kind"];
	height: number;
	textWidth?: number;
	render?: Component["render"];
	last?: readonly string[];
}

/** Only retain indices in the callback, never the other children. */
function onEdit(queue: Set<number>, index: number): () => void {
	return () => { queue.add(index); };
}

const renderSpacer = Spacer.prototype.render;

function sameChildren(a: readonly Component[], b: readonly Component[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
	return true;
}

export class History {
	/** Only replies in this transcript take part, not e.g. the subagent inspector's. */
	readonly states = new WeakMap<object, ReplyState>();
	private children: Component[] = [];
	private items: Item[] = [];
	private replies: ReplySlot[] = [];
	private edited = new Set<number>();
	private readonly visible = new Set<number>();
	private plain: Item[] = [];
	private invalid = false;
	private lastThinking?: boolean;
	needsRebuild = false;
	plan: FoldPlan = planFold([]);
	/** Groups of calls hanging under the preceding reply. */
	hung: boolean[] = [];
	rows: (readonly string[])[] = [];
	/** No layout from the previous frame is valid at or after this index. */
	changedAt = 0;

	invalidate(): void {
		this.invalid = true;
	}

	/** Forget the rows, but not which replies were opened. */
	release(): void {
		this.index([]);
		this.plain = [];
		this.plan = planFold([]);
		this.hung = [];
		this.invalid = true;
	}

	private index(children: readonly Component[]): void {
		// Container mutates its array in place, including on removal and insertion.
		this.children = children.slice();
		this.rows = new Array(children.length);
		this.replies = [];
		this.edited = new Set();
		this.visible.clear();
		this.items = children.map((child, index) => {
			if (isReply(child)) {
				let state = this.states.get(child);
				if (!state) {
					state = { opened: false, revealed: false };
					this.states.set(child, state);
				}
				const reply = { child, index, state, group: -1, member: -1, edited: onEdit(this.edited, index), watched: false };
				this.edited.add(index);
				this.replies.push(reply);
				return { child, index, kind: "work", height: 0, reply };
			}
			return { child, index, kind: kindOf(child), height: 0 };
		});
	}

	/** Draw non-folding rows first, even when nothing was invalidated. An extension
	 * can change its lines at any time. Only crossing zero changes the plan. */
	prepare(children: readonly Component[], width: number, host: FoldHost): boolean {
		this.changedAt = children.length;
		const changed = this.invalid || !sameChildren(this.children, children);
		if (changed) this.index(children);
		this.invalid = false;
		const visible = host.thinkingVisible?.();
		const regroup = this.scan() || changed;
		const showThinking = host.thinkingVisible ? visible === true : this.visible.size > 0;
		if (regroup) this.plain = this.items.filter(({ kind }) => kind === "visible" || kind === "note" || kind === "spacer");
		if (this.plainRows(width) || regroup) this.replan();
		return showThinking;
	}

	/** A streaming or unfamiliar reply stays in the queue for the next frame. */
	private scan(): boolean {
		let changed = false;
		// A row moved to another view can re-queue an earlier slot.
		for (const index of [...this.edited]) {
			const item = this.items[index]!;
			const slot = item.reply!;
			slot.watched = watchReply(slot.child, "layout", slot.edited);
			if (slot.watched) this.edited.delete(index);
			if (slot.child.hideThinkingBlock === false) this.visible.add(index);
			else this.visible.delete(index);
			item.textWidth = undefined;
			const kind = replyKind(slot.child);
			if (kind !== item.kind) {
				item.kind = kind;
				changed = true;
			}
		}
		return changed;
	}

	private plainRows(width: number): boolean {
		let changed = false;
		for (const item of this.plain) {
			const { child, index } = item;
			const render = child.render;
			if (render === item.render) {
				if (item.textWidth === width) continue;
				// Spacer.setLines changes the height; width doesn't affect a blank line.
				if (render === renderSpacer && (child as { lines?: unknown }).lines === item.height) continue;
			}
			const lines = child.render(width);
			this.rows[index] = lines;
			// An extension can edit its last array in place, so compare against a private copy.
			if (item.last?.length !== lines.length || lines.some((line, i) => item.last![i] !== line)) {
				this.changedAt = Math.min(this.changedAt, index);
				item.last = lines.slice();
			}
			item.textWidth = item.reply?.watched && staticText(item.reply.child) ? width : undefined;
			item.render = render;
			if (item.kind === "visible" && (lines.length === 0) !== (item.height === 0)) changed = true;
			item.height = lines.length;
		}
		return changed;
	}

	private replan(): void {
		const plan = this.plan = planFold(this.items);
		this.hung = [];
		plan.entries.forEach((entry, i) => {
			if (entry.kind !== "group") return;
			const prior = plan.entries[i - 1];
			const above = prior?.kind === "item" ? this.items[prior.index] : undefined;
			const first = plan.groups[entry.group]!.members[0];
			// A `said` reply's words draw only after planning, so count it as visible.
			this.hung.push(first !== undefined && this.items[first]!.kind === "tool" && !!above?.reply && (above.kind === "said" || above.height > 0));
		});
		for (const slot of this.replies) slot.group = slot.member = -1;
		plan.groups.forEach((group, at) => {
			group.members.forEach((index, member) => {
				const slot = this.items[index]!.reply;
				if (slot) { slot.group = at; slot.member = member; }
			});
			for (const index of group.said) this.items[index]!.reply!.group = at;
		});
		this.needsRebuild = true;
	}

	/** Pi may have built a reply before it was ours, or with different thinking
	 * visibility. Invalidate after setting the flags the thinking patch reads. */
	rebuild(groups: readonly { open: boolean; settled?: Settled }[], showThinking: boolean): number[] {
		const rebuilt: number[] = [];
		if (!this.needsRebuild && showThinking === this.lastThinking) return rebuilt;
		this.lastThinking = showThinking;
		this.needsRebuild = false;
		for (const { child, index, group, member, state } of this.replies) {
			state.opened = group >= 0 && groups[group]!.open;
			const wanted = state.opened ? "open" : showThinking ? "visible" : "folded";
			if (state.built === wanted) continue;
			state.built = wanted;
			try {
				child.invalidate();
			} catch (error) {
				state.built = undefined;
				throw error;
			}
			this.changedAt = Math.min(this.changedAt, index);
			this.items[index]!.last = undefined;
			if (group < 0) rebuilt.push(index);
			else if (member >= 0) groups[group]!.settled?.rebuilt(member);
		}
		return rebuilt;
	}
}
