/** The inputs of a settled group. Pi edits rows through its component methods;
 * host timings, nested calls and result objects can change independently. */
import type { Component } from "@earendil-works/pi-tui";
import { FLASH_MS } from "../band/band.ts";
import { isReply, isToolRow, ownerOf, thought, type Reply, type ToolRow } from "./history.ts";
import { watchReply, watchTool } from "./pi-rows.ts";
import type { FoldGroup } from "./plan.ts";
import type { FoldTheme } from "./row.ts";
import type { FoldFacts } from "./summary.ts";
import type { FoldHost, NestedFact, ReplyMessage } from "./transcript.ts";

export function nestedOf(host: FoldHost, id: string): readonly NestedFact[] | undefined {
	try { return host.nestedOf(id); } catch { return undefined; }
}

/** Nested calls change status in place. The first letter distinguishes their states. */
function sameStatuses(calls: readonly NestedFact[], saved: string): boolean {
	if (calls.length !== saved.length) return false;
	for (let i = 0; i < calls.length; i++) if ((calls[i]?.status?.[0] ?? "?") !== saved[i]) return false;
	return true;
}

interface Call {
	readonly group: Settled;
	readonly id: string;
	readonly ended: number | undefined;
	readonly nested: readonly NestedFact[] | undefined;
	readonly statuses: string;
	readonly result: ToolRow["result"];
	readonly error: boolean;
	readonly length: number;
	animation: ToolRow["rendererState"];
}

interface ToolInput {
	readonly child: ToolRow;
	call: Call;
	readonly partial: boolean;
	readonly args: unknown;
	readonly owner?: ReplyInput;
	expanded?: boolean;
	ready: boolean;
}

interface ReplyInput {
	readonly child: Reply;
	readonly message: ReplyMessage | undefined;
	readonly streaming: boolean;
	readonly length: number;
	hide?: unknown;
	ready: boolean;
}

/** Pi's plain fallback has no tool renderer capable of requesting frames. */
function animationOf(child: ToolRow): ToolRow["rendererState"] {
	return child.rendererState?.row || child.toolDefinition ? child.rendererState : undefined;
}

function replyInput(child: Reply): ReplyInput {
	return { child, streaming: child.isStreaming, message: child.lastMessage, length: child.lastMessage?.content.length ?? 0, ready: false };
}

function sameReply(input: ReplyInput): boolean {
	const reply = input.child;
	return reply.isStreaming === input.streaming && reply.lastMessage === input.message && (reply.lastMessage?.content.length ?? 0) === input.length;
}

export interface Frame {
	readonly now: number;
	readonly showThinking: boolean;
	readonly expanded: boolean | undefined;
	readonly reduced: boolean;
	readonly theme: FoldTheme | undefined;
	readonly activeTheme: unknown;
}

function sameFrame(a: Frame | undefined, b: Frame): boolean {
	return a !== undefined && a.showThinking === b.showThinking && a.expanded === b.expanded
		&& a.reduced === b.reduced && a.theme === b.theme && a.activeTheme === b.activeTheme;
}

/** Start the flash on the first finished drawing of a previously live call
 * when Pi didn't report an end time, even if the call changed groups. */
export class Flashes {
	private readonly finished = new WeakMap<Component, number | undefined>();

	started(child: Component): void {
		this.finished.set(child, undefined);
	}

	active(child: ToolRow, ended: number | undefined, frame: Frame): boolean {
		if (this.finished.has(child) && this.finished.get(child) === undefined) this.finished.set(child, ended ?? frame.now);
		const done = ended ?? this.finished.get(child);
		return !frame.reduced && done !== undefined && frame.now >= done && frame.now - done < FLASH_MS;
	}
}

class Edits {
	changed = false;
	readonly mark = () => { this.changed = true; };
}

/** Keep the inputs that need polling together, out of the much larger
 * collection of members and their drawing state. */
export class Poll {
	private readonly calls: Call[] = [];

	add(group: Settled): void {
		for (const call of group.packedCalls()) this.calls.push(call);
	}

	check(host: FoldHost): void {
		for (let i = 0; i < this.calls.length; i++) {
			const c = this.calls[i]!;
			if (!sameCall(c, host)) c.group.stale = true;
			if (c.animation?.row?.stopFrames !== undefined) c.group.ready = false;
		}
	}
}

function sameCall(call: Call, host: FoldHost): boolean {
	if (host.toolEndedAt(call.id) !== call.ended) return false;
	const nested = nestedOf(host, call.id);
	if (nested !== call.nested || (nested && !sameStatuses(nested, call.statuses))) return false;
	return (call.result?.isError === true) === call.error && (call.result?.content?.length ?? 0) === call.length;
}

export class Settled {
	readonly facts: FoldFacts;
	swarm = false;
	private group: FoldGroup;
	private readonly members: (ToolInput | ReplyInput)[] = [];
	private readonly said: ReplyInput[] = [];
	private samples?: Call[];
	stale = false;
	private readonly edits = new Edits();
	private frame?: Frame;
	private width = 0;
	ready = false;

	constructor(host: FoldHost, children: readonly Component[], group: FoldGroup, facts: FoldFacts) {
		this.facts = facts;
		this.group = group;
		let own: Reply | undefined;
		for (const index of group.members) {
			const child = children[index];
			if (isToolRow(child)) {
				this.swarm ||= child.toolName === "swarm";
				const id = child.toolCallId;
				const nested = nestedOf(host, id);
				const call = {
					group: this, id, ended: host.toolEndedAt(id), nested, statuses: nested?.map((c) => c.status?.[0] ?? "?").join("") ?? "",
					result: child.result, error: child.result?.isError === true, length: child.result?.content?.length ?? 0, animation: animationOf(child),
				};
				// An owner outside this group can change without a change to our members.
				const caller = ownerOf(children, index);
				const owner = caller && caller !== own ? replyInput(caller) : undefined;
				this.members.push({ child, call, partial: child.isPartial, args: child.args, owner, ready: false });
			} else if (isReply(child)) {
				own = child;
				this.members.push(replyInput(child));
			}
		}
		for (const index of group.said) this.said.push(replyInput(children[index] as Reply));
		this.watch();
	}

	/** Pack the hot records once, together with the other groups' records.
	 * Keeping them scattered among the much larger Pi trees costs a cache
	 * miss per tool. The members keep the very same records, not a copy. */
	packedCalls(): readonly Call[] {
		if (!this.samples) {
			this.samples = [];
			for (const input of this.members) {
				if (!("call" in input)) continue;
				input.call = { ...input.call };
				this.samples.push(input.call);
			}
		}
		return this.samples;
	}

	/** With a partial, a non-Pi member, or an outside owner, keep polling. */
	private watch(): void {
		this.edits.changed = false;
		for (const input of this.members) {
			const watched = "call" in input ? !input.owner && watchTool(input.child, this.edits.mark) : watchReply(input.child, "group", this.edits.mark);
			if (!watched) {
				this.edits.changed = true;
				return;
			}
		}
		for (const input of this.said) if (!watchReply(input.child, "group", this.edits.mark)) this.edits.changed = true;
	}

	matches(host: FoldHost, children: readonly Component[], group: FoldGroup, busy: boolean): boolean {
		if (this.stale) return false;
		if (!this.edits.changed && this.group === group) return true;
		if (!this.sameMembers(children, group, busy)) return false;
		if (this.group !== group && !this.packedCalls().every((call) => sameCall(call, host))) return false;
		this.group = group;
		this.watch();
		return true;
	}

	private sameMembers(children: readonly Component[], group: FoldGroup, busy: boolean): boolean {
		if (this.group.members[0] !== group.members[0] || this.members.length !== group.members.length || this.said.length !== group.said.length) return false;
		for (let i = 0; i < this.members.length; i++) {
			const input = this.members[i]!;
			if (input.child !== children[group.members[i]!]) return false;
			if ("call" in input) {
				const tool = input.child;
				if (tool.isPartial !== input.partial || (busy && input.partial) || tool.result !== input.call.result || tool.args !== input.args) return false;
				const owner = input.owner;
				if (owner && (owner.child.isStreaming !== owner.streaming || owner.child.lastMessage !== owner.message)) return false;
				if ((tool.expanded === true) !== input.expanded) input.ready = false;
				input.call.animation = animationOf(tool);
				if (input.call.animation?.row?.stopFrames !== undefined) input.ready = false;
			} else {
				if (!sameReply(input) || (busy && input.streaming)) return false;
				if (input.child.hideThinkingBlock !== input.hide) input.ready = false;
			}
			if (!input.ready) this.ready = false;
		}
		for (let i = 0; i < this.said.length; i++) {
			const input = this.said[i]!;
			if (input.child !== children[group.said[i]!] || !sameReply(input)) return false;
		}
		return true;
	}

	rebuilt(member: number): void {
		this.members[member]!.ready = this.ready = false;
	}

	/** Opening a group retires its hidden drawing. */
	forget(): void {
		this.frame = undefined;
	}

	closed(group: FoldGroup, width: number, rows: (readonly string[])[], frame: Frame, flashes: Flashes): void {
		const same = width === this.width && sameFrame(this.frame, frame);
		if (same && this.ready && !frame.showThinking) return;
		this.frame = frame;
		this.width = width;
		this.ready = true;
		for (let i = 0; i < this.members.length; i++) {
			const input = this.members[i]!;
			const index = group.members[i]!;
			if ("call" in input) {
				const tool = input.child;
				if (same && input.ready && tool.rendererState?.row?.stopFrames === undefined) continue;
				input.expanded = tool.expanded === true;
				const flashing = !tool.isPartial && flashes.active(tool, input.call.ended, frame);
				tool.render(width);
				input.ready = !tool.isPartial && !flashing && tool.rendererState?.row?.stopFrames === undefined;
			} else {
				const shown = frame.showThinking && thought(input.message);
				if (!shown && same && input.ready) continue;
				input.hide = input.child.hideThinkingBlock;
				rows[index] = input.child.render(width);
				input.ready = !shown && !input.streaming;
			}
			if (!input.ready) this.ready = false;
		}
	}
}
