/**
 * A message that wakes main while Pi ends for an update restart. A run that
 * starts then ends with the process, and the next Pi takes the message as read.
 * So its sender puts it in main's session at once, with a mark and with no run.
 * The session file is then the one place that says that main has the message
 * and that it waits for its turn: no second store can lose it or repeat it.
 *
 * The next Pi starts one turn for all that wait, with a hidden message. So does
 * this Pi, when the restart does not come. A message waits no more once an
 * assistant message follows it in any branch: a reply, or a run that the user
 * stopped. A run that the restart itself cut off does not count (`keepWaiting`).
 * Only our own senders set the mark.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { restartDecidedAt, restartPending } from "./restart-intent.ts";

type Pi = Pick<ExtensionAPI, "sendMessage">;
type Session = Pick<ExtensionContext, "isIdle" | "sessionManager">;
type Message = Parameters<ExtensionAPI["sendMessage"]>[0];
type Options = Parameters<ExtensionAPI["sendMessage"]>[1];
type Entry = ReturnType<ExtensionContext["sessionManager"]["getEntries"]>[number];

/** The message that starts the turn, and the entry that says which messages a restart cut off; each names them in `for`. */
export const RESTART_TURN_TYPE = "pi-extras-restart-turn";
/** No restart takes this long. Later, the user opened the session for something else, and what waits stays a quiet note. */
export const WAITS_MS = 10 * 60_000;
/** How often a Pi that is busy, or whose restart does not come, looks again. */
const LOOK_MS = 1_000;
const TEXT = "Pi restarted for an update after the last messages came, before you could reply to them. Handle them now.";

/** Whether the session of `ctx` ends for a restart; a test's or an older Pi's session may have no file to ask for. */
export const restarting = (ctx: Pick<Session, "sessionManager">): boolean => restartPending(ctx.sessionManager.getSessionFile?.());

/**
 * Sends a message of ours, which `wakes` main or not. True when Pi restarts and
 * the message now waits in the session for its turn. Pi must be idle then.
 */
export function sendOverRestart(pi: Pi, ctx: Session, message: Message, options: Options, wakes = options?.triggerTurn === true): boolean {
	if (!wakes || !restarting(ctx)) {
		pi.sendMessage(message, options);
		return false;
	}
	pi.sendMessage({ ...message, details: { ...message.details as object, waitsForTurn: true } }, { triggerTurn: false });
	startWaitingTurn(pi, ctx);
	return true;
}

/**
 * Starts one turn for the messages that wait, now or when Pi is idle, if they
 * still wait then. Each sender calls it at a session start; the first one
 * starts the turn. A fork copies messages without what came after them, so
 * there it does nothing.
 */
export function startWaitingTurn(pi: Pi, ctx: Session, reason?: string): void {
	if (reason === "fork") return;
	try {
		const waiting = messagesThatWait(ctx.sessionManager.getEntries());
		if (waiting.length === 0) return;
		if (!ctx.isIdle() || restarting(ctx)) {
			setTimeout(() => startWaitingTurn(pi, ctx), LOOK_MS).unref();
			return;
		}
		const here = new Set(ctx.sessionManager.getBranch().map(({ id }) => id));
		// The user moved to another branch meanwhile: main can't see those there, so they go along.
		const elsewhere = waiting.filter(({ id }) => !here.has(id)).map(({ content }) => content);
		pi.sendMessage({ customType: RESTART_TURN_TYPE, content: [TEXT, ...elsewhere].join("\n\n"), display: elsewhere.length > 0, details: { for: waiting.map(({ id }) => id) } }, { triggerTurn: true });
	} catch {
		// Pi replaced this context. What waits is in the session file, and the next session start looks there.
	}
}

/**
 * Called as Pi ends. A run of something else that came after the decision had
 * the messages too, and Pi's end stopped it, which looks as if the user did.
 */
export function keepWaiting(pi: Pick<ExtensionAPI, "appendEntry">, ctx: Pick<Session, "sessionManager">): void {
	const decided = restartDecidedAt(ctx.sessionManager.getSessionFile?.());
	if (decided === undefined) return;
	const entries = ctx.sessionManager.getEntries(), waiting = new Set(messagesThatWait(entries).map(({ id }) => id));
	const cut = messagesThatWait(entries, decided).filter(({ id }) => !waiting.has(id));
	if (cut.length > 0) pi.appendEntry(RESTART_TURN_TYPE, { for: cut.map(({ id }) => id) });
}

/** What waits; runs that were stopped at `cutSince` or later are no turns. */
function messagesThatWait(entries: readonly Entry[], cutSince = Number.POSITIVE_INFINITY): Array<{ readonly id: string; readonly content: string }> {
	const isTurn = (entry: Entry) => entry.type === "message" && entry.message.role === "assistant" && !(entry.message.stopReason === "aborted" && Date.parse(entry.timestamp) >= cutSince);
	return entries.flatMap((message, at) => {
		if (message.type !== "custom_message" || (message.details as { waitsForTurn?: unknown } | undefined)?.waitsForTurn !== true || Date.now() - Date.parse(message.timestamp) >= WAITS_MS) return [];
		const below = new Set<string | null>([message.id]);
		let waits = true;
		for (const entry of entries.slice(at + 1)) {
			const named = ((entry.type === "custom_message" ? entry.details : entry.type === "custom" ? entry.data : undefined) as { for?: unknown } | undefined)?.for;
			const isForIt = "customType" in entry && entry.customType === RESTART_TURN_TYPE && Array.isArray(named) && named.includes(message.id);
			if (isForIt || below.has(entry.parentId)) below.add(entry.id);
			if (isForIt && entry.type === "custom") waits = true;
			else if (below.has(entry.id) && isTurn(entry)) waits = false;
		}
		return waits ? [{ id: message.id, content: String(message.content) }] : [];
	});
}
