/**
 * The update hold: any extension can keep a session on its current set while
 * it runs work that a reload or a restart would end. It emits
 * UPDATE_HOLD_EVENT with a few words on what the update waits for, and again
 * without them when the work ended. UPDATE_HOLD_REQUEST_EVENT asks for the
 * current state at each session start.
 */
export const UPDATE_HOLD_EVENT = "pi-extras:update-hold";
export const UPDATE_HOLD_REQUEST_EVENT = "pi-extras:update-hold-request";

export interface UpdateHold {
	readonly sessionId: string;
	/** The extension that holds; each source has one hold. */
	readonly source: string;
	/** For the status line, after "waits for"; nothing ends the hold. */
	readonly waitsFor: string | undefined;
}

const MAX_CHARS = 60;

/** Another extension's words, as one line without control characters; undefined when there are none. */
function oneLine(text: string): string | undefined {
	return [...text.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ").trim()].slice(0, MAX_CHARS).join("") || undefined;
}

export function updateHold(value: unknown): UpdateHold | undefined {
	if (!value || typeof value !== "object") return undefined;
	const { sessionId, source, waitsFor } = value as Partial<Record<keyof UpdateHold, unknown>>;
	if (typeof sessionId !== "string" || typeof source !== "string" || !source) return undefined;
	if (waitsFor !== undefined && waitsFor !== null && typeof waitsFor !== "string") return undefined;
	return { sessionId, source, waitsFor: oneLine(waitsFor ?? "") };
}

/** The holds on one session, by source. */
export class HoldList {
	private holds: ReadonlyMap<string, string> = new Map();

	/** Takes an event for `sessionId`; true when it changed a hold. */
	note(value: unknown, sessionId: string | undefined): boolean {
		const hold = updateHold(value);
		if (!hold || hold.sessionId !== sessionId || this.holds.get(hold.source) === hold.waitsFor) return false;
		const others = [...this.holds].filter(([source]) => source !== hold.source);
		this.holds = new Map(hold.waitsFor === undefined ? others : [...others, [hold.source, hold.waitsFor]]);
		return true;
	}

	waitsFor(): string | undefined {
		return [...this.holds.values()][0];
	}

	clear(): void {
		this.holds = new Map();
	}
}
