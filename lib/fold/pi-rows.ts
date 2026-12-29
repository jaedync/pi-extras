/** Pi doesn't notify the transcript when it edits an old row. Observe the
 * writes at the component, not at the agent event that usually caused them.
 * Only Pi's own rows have this contract. Other components are polled. */
import { AssistantMessageComponent, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, type Component } from "@earendil-works/pi-tui";
import type { Reply, ToolRow } from "./history.ts";

/** A listener must not retain the group or view. */
type Changed = () => void;
interface Watches { layout?: Changed; group?: Changed }
type Listeners = WeakMap<object, Watches>;
const SLOT = Symbol.for("pi-extras.fold.changes.v1");

/** As for the thinking patch, leave one pass-through wrapper across reloads. */
function observe(target: object, names: string[]): Listeners | undefined {
	const proto = target as Record<string, (this: object, ...args: unknown[]) => unknown> & { [SLOT]?: Listeners };
	if (proto[SLOT]) return proto[SLOT];
	if (!Object.isExtensible(proto) || names.some((name) => typeof proto[name] !== "function" || !Object.getOwnPropertyDescriptor(proto, name)?.writable)) return;
	const listeners = new WeakMap<object, Watches>();
	for (const name of names) {
		const original = proto[name]!;
		proto[name] = function (...args) {
			const watches = listeners.get(this);
			watches?.layout?.();
			watches?.group?.();
			return original.apply(this, args);
		};
	}
	return proto[SLOT] = listeners;
}

function watch(listeners: Listeners | undefined, child: Component, key: keyof Watches, flag: Changed): boolean {
	if (!listeners) return false;
	let watches = listeners.get(child);
	if (!watches) {
		watches = {};
		listeners.set(child, watches);
	}
	// A row can move to a different group (or even a different view).
	const old = watches[key];
	if (old && old !== flag) old();
	watches[key] = flag;
	return true;
}

const assistant = AssistantMessageComponent.prototype;
const tool = ToolExecutionComponent.prototype;
const replyWrites = ["updateContent", "setHideThinkingBlock"];
const toolWrites = ["updateArgs", "updateResult", "setExpanded", "invalidate"];

export function watchReply(child: Reply, key: keyof Watches, flag: Changed): boolean {
	if (child.isStreaming || Object.getPrototypeOf(child) !== assistant) return false;
	if (replyWrites.some((name) => Object.hasOwn(child, name))) return false;
	return watch(observe(assistant, replyWrites), child, key, flag);
}

export function watchTool(child: ToolRow, flag: Changed): boolean {
	if (child.isPartial || Object.getPrototypeOf(child) !== tool) return false;
	if (toolWrites.some((name) => Object.hasOwn(child, name))) return false;
	return watch(observe(tool, toolWrites), child, "group", flag);
}

/** Pi rebuilds these children on updateContent. Never cache a dynamic child
 * such as a thinking tail, a copy button or another extension's renderer.
 * Tool Display's gutter wraps the text of each reply, so with it on they are polled. */
const renderReply = assistant.render;
export function staticText(child: Reply): boolean {
	const content = child.contentContainer;
	return child.render === renderReply && child instanceof Container && child.children.length === 1 && child.children[0] === content
		&& content instanceof Container && content.render === Container.prototype.render
		&& content.children.every((part) => part.render === Markdown.prototype.render || part.render === Spacer.prototype.render);
}
