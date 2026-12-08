/** Session ids keep in-process children and replacement sessions out of the parent's tab. */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export function announceBackground(pi: ExtensionAPI, ctx: ExtensionContext, source: BackgroundWork["source"], count: number, items?: readonly BackgroundItem[]): void {
	pi.events?.emit(BACKGROUND_EVENT, { sessionId: ctx.sessionManager.getSessionId(), source, count, ...(items ? { items } : {}) });
}
export function announceRateWait(pi: ExtensionAPI, ctx: ExtensionContext, active: boolean): void {
	pi.events?.emit(RATE_WAIT_EVENT, { sessionId: ctx.sessionManager.getSessionId(), active });
}
export const BACKGROUND_EVENT = "pi-extras:background-work";
export const BACKGROUND_REQUEST_EVENT = "pi-extras:background-work-request";
export const RATE_WAIT_EVENT = "pi-extras:rate-limit-wait";
/** One live piece of background work. `label` and `state` are short words for a terminal, never a command or a task. */
export interface BackgroundItem { readonly key: string; readonly label: string; readonly state: string }
export interface BackgroundWork { sessionId: string; source: "subagents" | "shell-jobs"; count: number; items?: readonly BackgroundItem[] }
const MAX_ITEMS = 64;
const MAX_TEXT = 200;
const text = (value: unknown): value is string => typeof value === "string" && value.length <= MAX_TEXT;
function backgroundItems(value: unknown): readonly BackgroundItem[] | undefined {
	if (!Array.isArray(value) || value.length > MAX_ITEMS) return undefined;
	const items = value.map((item: Partial<BackgroundItem> | null) => item && text(item.key) && text(item.label) && text(item.state) ? { key: item.key, label: item.label, state: item.state } : undefined);
	return items.every((item) => item !== undefined) ? items as BackgroundItem[] : undefined;
}
export interface RateWait { sessionId: string; active: boolean }

export function backgroundWork(value: unknown): BackgroundWork | undefined {
	if (!value || typeof value !== "object") return undefined;
	const { sessionId, source, count, items: rawItems } = value as Partial<BackgroundWork>;
	if (!(typeof sessionId === "string" && (source === "subagents" || source === "shell-jobs") && typeof count === "number" && Number.isSafeInteger(count) && count >= 0)) return undefined;
	if (rawItems === undefined) return { sessionId, source, count };
	// A bad list loses only the per-item records; the count stays good.
	const items = backgroundItems(rawItems);
	return { sessionId, source, count, ...(items ? { items } : {}) };
}
export function rateWait(value: unknown): RateWait | undefined {
	if (!value || typeof value !== "object") return undefined;
	const v = value as Partial<RateWait>;
	return typeof v.sessionId === "string" && typeof v.active === "boolean" ? { sessionId: v.sessionId, active: v.active } : undefined;
}
