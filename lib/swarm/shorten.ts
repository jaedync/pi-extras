/**
 * A swarm result cut to fit its report. A result that is too long keeps its
 * shape: voter reasons get shorter first, down to nothing (their verdicts
 * stay), then the other long strings, then long lists lose their ends, and
 * last wide objects. The note says what was cut; the journal keeps the whole
 * result.
 */
/** A reason cut to this is only its ellipsis: a few words of one say less than the same room in a finding. */
const NO_REASON = 1;
/** Other strings are never cut below this. */
const MIN_STRING = 40;
/** Longer keys are cut to this: a map by file has long ones that tell its entries apart. */
const MAX_KEY = 200;
/** The script's bridge refuses deeper results (sandbox.ts). */
const MAX_DEPTH = 256;

interface Limits { readonly reason: number; readonly text: number; readonly items: number; readonly keys: number }
interface Cut { reasons: number; texts: number; lists: number; items: number; objects: number; keys: number; longKeys: number }
export interface Fitted { readonly text: string; readonly note?: string }

const ALL = Number.POSITIVE_INFINITY;
const NONE: Limits = { reason: ALL, text: ALL, items: ALL, keys: ALL };
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
/** What vote() gives for one voter (calls.ts Vote). */
const isVote = (value: Record<string, unknown>): boolean => typeof value.verdict === "boolean" && typeof value.reason === "string";
/** `value` as JSON: indented when it can be; a value too deep to indent comes out plain, or as a note (review round 2, H-A). */
export function jsonText(value: unknown, indent?: number): string {
	try {
		return JSON.stringify(value, null, indent) ?? "null";
	} catch (error) {
		if (indent !== undefined) return jsonText(value);
		return JSON.stringify(`(this value can't be shown as JSON: ${error instanceof Error ? error.message : String(error)})`);
	}
}

/** The length of `json`, which has no spaces, once it is indented by two; it can be hundreds of times as long when lists are nested deep. */
function indentedLength(json: string): number {
	let depth = 0, added = 0, quoted = false;
	for (let at = 0; at < json.length; at++) {
		const char = json.charCodeAt(at);
		if (quoted) {
			if (char === BACKSLASH) at++;
			else if (char === QUOTE) quoted = false;
		} else if (char === QUOTE) quoted = true;
		else if (char === COLON) added++;
		else if (char === COMMA) added += 1 + 2 * depth;
		else if (char === OPEN_LIST || char === OPEN_OBJECT) {
			const next = json.charCodeAt(at + 1);
			if (next === CLOSE_LIST || next === CLOSE_OBJECT) at++;
			else added += 1 + 2 * ++depth;
		} else if (char === CLOSE_LIST || char === CLOSE_OBJECT) added += 1 + 2 * --depth;
	}
	return json.length + added;
}
const [QUOTE, BACKSLASH, COLON, COMMA, OPEN_LIST, CLOSE_LIST, OPEN_OBJECT, CLOSE_OBJECT] = [..."\"\\:,[]{}"].map((char) => char.charCodeAt(0));

/** Largest JSON a file gets with indents: a person reads those, and only a program reads more. */
const MAX_INDENTED = 4_000_000;

/** `value` as JSON for a file: indented while that stays small. */
export function fileText(value: unknown): string {
	const plain = jsonText(value);
	return plain.length <= MAX_INDENTED && indentedLength(plain) <= MAX_INDENTED ? jsonText(value, 2) : plain;
}

/** The first `limit` characters, less a half of a pair. */
const firstPart = (text: string, limit: number): string => text.slice(0, /[\uD800-\uDBFF]/.test(text[limit - 1] ?? "") ? limit - 1 : limit);

/** At most `limit` characters, the last one an ellipsis when it was longer. The note gives the limit: a count in each string would cost more than it says. */
const shortText = (text: string, limit: number): string => (text.length > limit ? `${firstPart(text, limit - 1)}…` : text);

type KeysOf = (object: object) => readonly string[];

/** Object.keys that lists each object once: the tries read the same ones, and a wide one takes a while. */
function keysOnce(): KeysOf {
	const known = new WeakMap<object, readonly string[]>();
	return (object) => {
		const keys = known.get(object) ?? Object.keys(object);
		known.set(object, keys);
		return keys;
	};
}

/** Thrown once the text is past its room, so a try that can't fit costs no more than the room, however large the result. */
const FULL = Symbol("full");

/** Writes a value as plain JSON within `limits`, at most `room` characters, and counts what it left out. */
class Writer {
	readonly cut: Cut = { reasons: 0, texts: 0, lists: 0, items: 0, objects: 0, keys: 0, longKeys: 0 };
	private readonly parts: string[] = [];
	private readonly limits: Limits;
	private readonly keysOf: KeysOf;
	private room: number;

	constructor(limits: Limits, room: number, keysOf: KeysOf) {
		this.limits = limits;
		this.room = room;
		this.keysOf = keysOf;
	}

	text(): string { return this.parts.join(""); }

	private put(part: string): void {
		this.room -= part.length;
		if (this.room < 0) throw FULL;
		this.parts.push(part);
	}

	value(value: unknown, depth = 0, ofVote = false): void {
		if (depth > MAX_DEPTH) throw FULL;
		if (Array.isArray(value)) this.list(value, depth, ofVote);
		else if (isRecord(value)) this.object(value, depth, ofVote && isVote(value));
		else if (typeof value === "string") {
			if (value.length > this.limits.text) this.cut.texts++;
			this.put(JSON.stringify(shortText(value, this.limits.text)));
		} else this.put(JSON.stringify(value) ?? "null");
	}

	private list(list: readonly unknown[], depth: number, votes: boolean): void {
		const left = list.length - this.limits.items;
		const more = `(${left} more items left out)`;
		// A line that says what is gone can be longer than what is gone.
		const cut = left > 0 && !fits(list.slice(this.limits.items, this.limits.items + more.length), more.length);
		this.put("[");
		for (let at = 0; at < (cut ? this.limits.items : list.length); at++) {
			if (at > 0) this.put(",");
			this.value(list[at], depth + 1, votes);
		}
		if (cut) {
			this.cut.lists++;
			this.cut.items += left;
			this.put(`,${JSON.stringify(more)}`);
		}
		this.put("]");
	}

	private object(object: Record<string, unknown>, depth: number, vote: boolean): void {
		const keys = this.keysOf(object);
		const left = keys.length - this.limits.keys;
		this.put("{");
		for (let at = 0; at < Math.min(keys.length, this.limits.keys); at++) {
			const key = keys[at] as string;
			this.put(`${at > 0 ? "," : ""}${JSON.stringify(this.key(key, at))}:`);
			if (vote && key === "reason") this.reason(object.reason as string);
			else this.value(object[key], depth + 1, key === "votes" && Array.isArray(object.votes));
		}
		if (left > 0) {
			this.cut.objects++;
			this.cut.keys += left;
			this.put(`,"…":${JSON.stringify(`(${left} more keys left out)`)}`);
		}
		this.put("}");
	}

	/** A key cut short has its number, so two that start the same stay two. */
	private key(key: string, at: number): string {
		if (this.limits.keys === ALL || key.length <= MAX_KEY) return key;
		this.cut.longKeys++;
		return `${firstPart(key, MAX_KEY)}… (key ${at + 1})`;
	}

	private reason(reason: string): void {
		if (reason.length > this.limits.reason) this.cut.reasons++;
		this.put(JSON.stringify(shortText(reason, this.limits.reason)));
	}
}

/** `value` within `limits`, when that takes at most `room` characters. */
function write(value: unknown, limits: Limits, room: number, keysOf: KeysOf = Object.keys): Writer | undefined {
	const writer = new Writer(limits, room, keysOf);
	try {
		writer.value(value);
		return writer;
	} catch (error) {
		if (error !== FULL) throw error;
		return undefined;
	}
}

const fits = (value: unknown, room: number): boolean => write(value, NONE, room) !== undefined;

const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;
const ends = (left: string, whose: string, owners: number, first: number): string => `${left} left out of ${count(owners, whose)}, which ${owners === 1 ? "keeps its" : "keep their"} first ${first}`;

function noteOf(cut: Cut, limits: Limits): string {
	return [
		...(cut.reasons > 0 ? [`${count(cut.reasons, "voter reason")} ${limits.reason === NO_REASON ? "left out" : `cut to ${limits.reason} characters`}`] : []),
		...(cut.texts > 0 ? [`${count(cut.texts, cut.reasons > 0 ? "other string" : "string")} cut to ${limits.text} characters`] : []),
		...(cut.longKeys > 0 ? [`${count(cut.longKeys, "long key")} cut`] : []),
		...(cut.items > 0 ? [ends(count(cut.items, "item"), "list", cut.lists, limits.items)] : []),
		...(cut.keys > 0 ? [ends(count(cut.keys, "key"), "object", cut.objects, limits.keys)] : []),
	].join(", ");
}

/** What `attempt` writes at the largest limit from `low` to `high` that fits; undefined when even `low` does not. */
function largest(attempt: (limits: Limits) => Writer | undefined, low: number, high: number, limits: (at: number) => Limits): Fitted | undefined {
	let best = attempt(limits(low));
	if (!best) return undefined;
	let at = low;
	for (let from = low + 1, to = high; from <= to;) {
		const middle = Math.floor((from + to) / 2);
		const next = attempt(limits(middle));
		if (next) { best = next; at = middle; from = middle + 1; } else to = middle - 1;
	}
	return { text: best.text(), note: noteOf(best.cut, limits(at)) };
}

const cutText = (text: string, max: number): Fitted => (text.length <= max ? { text } : { text: firstPart(text, max), note: `cut to the first ${max} of its ${text.length} characters` });

/** The result as the report shows it, at most `max` characters, and what was cut to fit it. */
export function fitResult(result: unknown, max: number): Fitted {
	if (result === undefined) return { text: "(The script returned nothing.)" };
	if (typeof result === "string") return cutText(result, max);
	const plain = jsonText(result);
	if (plain.length <= max) return { text: indentedLength(plain) <= max ? jsonText(result, 2) : plain };
	const keysOf = keysOnce();
	const attempt = (limits: Limits): Writer | undefined => write(result, limits, max, keysOf);
	const least = { reason: NO_REASON, text: MIN_STRING };
	// No string, list or object can show more than `max` of anything, so no search looks past it.
	const shorter = largest(attempt, NO_REASON, max, (reason) => ({ ...NONE, reason }))
		?? largest(attempt, MIN_STRING, max, (text) => ({ ...NONE, reason: NO_REASON, text }))
		?? largest(attempt, 1, max, (items) => ({ ...NONE, ...least, items }))
		?? largest(attempt, 1, max, (first) => ({ ...least, items: first, keys: first }));
	return shorter ?? cutText(plain, max);
}
