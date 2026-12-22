/**
 * What the one line under a closed fold group says of a tool call: what the
 * call does, step by step ("Search for kv_pool in engine, check git status"),
 * as many steps as fit. While a long call is still written the line goes on
 * to its next steps; a call that is all there keeps what the line holds.
 */
import { visibleWidth } from "@earendil-works/pi-tui";
import { leadOf } from "../deed/deed.ts";
import { cutLine, LAG_CHARS, type Stretch } from "./thought-words.ts";

export interface CallWords {
	/** Its steps, each a phrase of its own. */
	readonly parts: readonly string[];
	/** All of the call is there. */
	readonly whole: boolean;
}

const SEP = ", ";
const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** The steps from `from` on that fit in `room` columns, and the start of the next; `to` is the first that does not show whole. */
export function pageAt({ parts, whole }: CallWords, from: number, room: number): Stretch {
	const lead = leadOf(parts, from);
	const line = (to: number): string => capital(lead + parts.slice(from, to).join(SEP));
	const fits = (to: number): boolean => visibleWidth(line(to)) < room;
	let to = from + 1;
	if (!fits(to)) return { said: cutLine(line(to), room), to, whole: true };
	while (to < parts.length && fits(to + 1)) to++;
	return to < parts.length ? { said: cutLine(line(to + 1), room), to, whole: true } : { said: line(to), to, whole };
}

/** Where the line goes on after a page that ended at `to`: the next step, or the newest ones when the call is far ahead. */
export function pageAfter({ parts, whole }: CallWords, to: number, room: number): number | undefined {
	if (whole || to >= parts.length) return undefined;
	if (parts.slice(to).join(SEP).length <= LAG_CHARS) return to;
	let from = parts.length - 1;
	while (from > to && visibleWidth(parts.slice(from - 1).join(SEP)) < room) from--;
	return from;
}

/** `now` says what `before` said and goes on; the mark of a cut line aside. */
export function goesOn(before: string, now: string): boolean {
	const [old, next] = [before.replace(/…$/, ""), now.replace(/…$/, "")];
	return next.startsWith(old) || old.startsWith(next);
}
