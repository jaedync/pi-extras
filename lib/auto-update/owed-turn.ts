/**
 * The turn that a restart owes. Pi takes a second or more to end, and a
 * message can still arrive then. A run that starts for it ends with the
 * process: the message is in the session file, and no model replied to it.
 *
 * Subagent mail, shell jobs and the local-server wait start no run while a
 * restart is pending (lib/restart-intent.ts). Each keeps its message, and its
 * part in the next Pi sends it. This is for a message of anything else, such
 * as another package, and for one that 0.56.5 or older let through:
 * the next Pi finds it with no reply, and starts one turn if none starts.
 */
export const OWED_TURN_TYPE = "pi-extras-update-turn";
export const OWED_TURN_TEXT = "Pi restarted for an update. The last message before the restart came while Pi closed, and it has no reply yet. Handle it now.";
/** How long the sources that send their own messages again get to start a run first. Then the same time between two looks while Pi is busy. */
export const OWED_TURN_MS = 2_000;

export interface SessionEntry {
	readonly type: string;
	readonly customType?: string;
	readonly timestamp?: string;
	readonly data?: unknown;
	readonly message?: unknown;
}

/** The roles that start a turn. A `!` command and a tool result do not. */
const asks = (entry: SessionEntry): boolean =>
	entry.type === "custom_message" || (entry.type === "message" && (entry.message as { role?: unknown } | undefined)?.role === "user");

/** A reply that came to its end, not one that was stopped, or that waits for its tools. */
function replies(entry: SessionEntry): boolean {
	const message = entry.type === "message" ? entry.message as { role?: unknown; stopReason?: unknown } | undefined : undefined;
	return message?.role === "assistant" && !["aborted", "error", "toolUse"].includes(String(message.stopReason));
}

/**
 * True when the process that ended for a restart left a message with no reply:
 * one after the restart's "start" entry (of type `updateType`) and from before `startedAt`, when this process started.
 */
export function turnOwed(branch: readonly SessionEntry[], updateType: string, startedAt: number): boolean {
	// A restart that did not reach its target is tried again, so there can be more than one "start" in a row.
	const moves = branch.flatMap((entry, index) => (entry.type === "custom" && entry.customType === updateType ? [{ index, phase: (entry.data as { phase?: unknown } | undefined)?.phase }] : []));
	const since = moves[moves.findLastIndex((move) => move.phase !== "start") + 1];
	if (since === undefined) return false;
	const after = branch.slice(since.index + 1);
	const asked = after.findLastIndex((entry) => asks(entry) && Date.parse(entry.timestamp ?? "") < startedAt);
	return asked >= 0 && !after.slice(asked + 1).some(replies);
}
