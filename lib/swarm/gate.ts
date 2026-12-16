/**
 * Who may start a swarm: only a person, on the approval card, in an
 * interactive Pi. The model proposes with the swarm tool; a session with no
 * terminal UI (print, JSON, RPC) and every subagent at any depth get a
 * refusal that says why, before any card or worker.
 */
import { isChildSession } from "../child-session.ts";
import { painter } from "../computer-use/paint.ts";
import { type Card, type CardAnswer, SwarmCard } from "./card.ts";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";

export interface GateContext {
	readonly hasUI: boolean;
	readonly mode?: string;
	readonly sessionManager?: unknown;
	readonly ui?: Partial<Pick<ExtensionUIContext, "custom">>;
}

/** Why this session may not start a swarm, or undefined when a person can approve one here. */
export function gateRefusal(ctx: GateContext): string | undefined {
	if (isChildSession(ctx.sessionManager)) return "A subagent cannot start a swarm. Only the main session may propose one, and a person approves it there. Report what you would run to your parent instead.";
	if (!ctx.hasUI || ctx.mode !== "tui") {
		return `A swarm starts only after a person approves its card in Pi's terminal UI, and this session has none (mode ${ctx.mode ?? "unknown"}). Do not start one another way. Tell the user to run it from an interactive Pi.`;
	}
	return undefined;
}

/** Shows the card and waits for the person: "run" only from a key press on Run. */
export async function approveCard(ctx: GateContext, card: Card, signal?: AbortSignal): Promise<CardAnswer> {
	if (signal?.aborted || !ctx.ui?.custom) return "cancel";
	const answer = await ctx.ui.custom<CardAnswer>((tui, theme, _keybindings, done) => {
		const component = new SwarmCard(card, painter(theme), done, () => tui.terminal.rows);
		// A listener added after the abort never fires, so check again once the card is up.
		signal?.addEventListener("abort", () => component.finish("cancel"), { once: true });
		if (signal?.aborted) queueMicrotask(() => component.finish("cancel"));
		return component;
	});
	return answer === "run" ? "run" : "cancel";
}
