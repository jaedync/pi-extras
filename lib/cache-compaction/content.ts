/**
 * Message content that is compared instead of hashed again.
 *
 * Every request carries the whole conversation in new objects, so neither
 * identity nor a stamp can prove that a message is the one of the turn before.
 * A full comparison with a private copy can, and it costs a small part of
 * writing JSON and hashing it: equal strings compare as bytes, and strings the
 * copy shares with the session compare as pointers. Only content that has
 * changed is copied and hashed.
 */

/**
 * A change of an object's field before it is written, as JSON.stringify's
 * replacer makes; undefined drops the field. A second pass changes nothing more.
 */
export type View = (name: string, value: unknown) => unknown;
type Fields = Readonly<Record<string, unknown>>;

const asIs: View = (_name, value) => value;
const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;
/** An object JSON writes field by field, not one of a class or with a toJSON. */
function plain(value: object): value is Fields {
	const prototype: unknown = Object.getPrototypeOf(value);
	return (prototype === Object.prototype || prototype === null) && !("toJSON" in value && typeof value.toJSON === "function");
}
/** What JSON writes for a value: undefined for one it leaves out, plain data for an object it does not write field by field. */
function data(value: unknown, view: View): unknown {
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	if (typeof value === "function" || typeof value === "symbol") return undefined;
	if (!isObject(value) || Array.isArray(value) || plain(value)) return value;
	const text = JSON.stringify(value, (name, field: unknown) => view(name, field)) as string | undefined;
	return text === undefined ? undefined : JSON.parse(text);
}

function sameFields(value: Fields, copy: Fields, view: View): boolean {
	const kept = Object.keys(copy);
	let next = 0;
	for (const name of Object.keys(value)) {
		const seen = view(name, value[name]);
		// Most fields are equal primitives; a copy holds none that JSON changes or leaves out.
		if (seen !== undefined && kept[next] === name && seen === copy[name]) { next++; continue; }
		const field = data(seen, view);
		if (field === undefined) continue;
		if (kept[next] !== name || !sameData(field, copy[name], view)) return false;
		next++;
	}
	return next === kept.length;
}
/** An index loop, since `every` passes over a hole, which JSON writes as null. */
function sameItems(value: readonly unknown[], copy: readonly unknown[], view: View): boolean {
	if (value.length !== copy.length) return false;
	for (let i = 0; i < value.length; i++) if (!sameData(data(value[i], view) ?? null, copy[i], view)) return false;
	return true;
}
function sameData(value: unknown, copy: unknown, view: View): boolean {
	if (!isObject(value)) return value === copy;
	if (Array.isArray(value)) return Array.isArray(copy) && sameItems(value, copy, view);
	return isObject(copy) && !Array.isArray(copy) && sameFields(value as Fields, copy as Fields, view);
}
/** Whether JSON.stringify writes the same text for `value`, seen through `view`, as for `copy`, which copyJson made. */
export const sameJson = (value: unknown, copy: unknown, view: View = asIs): boolean => sameData(data(value, view), copy, view);

/**
 * A private copy for which JSON.stringify writes the same text. Strings cannot
 * change, so the copy shares them, or takes the one `share` gives: a copy of a
 * whole conversation then holds little more than its objects.
 */
export function copyJson(value: unknown, view: View = asIs, share?: (text: string) => string): unknown {
	const known = data(value, view);
	if (typeof known === "string") return share ? share(known) : known;
	if (!isObject(known)) return known;
	if (Array.isArray(known)) return Array.from(known, (item) => copyJson(item, view, share) ?? null);
	return Object.fromEntries(Object.entries(known).flatMap(([name, field]) => {
		const copy = copyJson(view(name, field), view, share);
		return copy === undefined ? [] : [[name, copy]];
	}));
}

const SHARED_CHARS = 256;
/** Gives a long string's equal from `sources`, so that a copy does not keep a second one alive. */
export function sharedStrings(sources: readonly unknown[]): (text: string) => string {
	const known = new Map<string, string>();
	const add = (value: unknown): void => {
		if (typeof value === "string") { if (value.length >= SHARED_CHARS && !known.has(value)) known.set(value, value); }
		else if (isObject(value)) Object.values(value).forEach(add);
	};
	sources.forEach(add);
	return (text) => text.length >= SHARED_CHARS ? known.get(text) ?? text : text;
}

type Share = (text: string) => string;
type Hash = (copy: unknown) => string;
export interface Content<T> { readonly copy: T; readonly hash: string }
function contentOf<T>(item: T, hash: Hash, view?: View, share?: Share): Content<T> {
	const copy = copyJson(item, view, share) as T;
	return { copy, hash: hash(copy) };
}

export interface HashedItems { hashes(items: readonly unknown[], view: View, share?: Share): string[]; clear(): void }
/** The hashes of a request's items. An item equal to the last request's at its place keeps the hash it has. */
export function hashedItems(hash: Hash): HashedItems {
	let last: readonly Content<unknown>[] = [];
	return {
		clear: () => { last = []; },
		hashes: (items, view, share) => {
			last = items.map((item, i) => {
				const known = last[i];
				return known && sameJson(item, known.copy, view) ? known : contentOf(item, hash, view, share);
			});
			return last.map((content) => content.hash);
		},
	};
}

/** What two equal messages have in common and most others do not. */
function stampOf(item: object): string {
	return ["role", "timestamp", "toolCallId"].map((name) => { const field: unknown = Reflect.get(item, name); return typeof field === "string" || typeof field === "number" ? field : ""; }).join(" ");
}
/** Contents in conversation order. A search goes on after the last one found, and only then by stamp. */
class Sequence<T extends object> {
	private readonly contents: Content<T>[] = [];
	private readonly places = new Map<string, number[]>();
	private indexed = 0;
	private at = 0;

	push(content: Content<T>): void { this.contents.push(content); }
	next(item: T): Content<T> | undefined {
		const expected = this.contents[this.at];
		if (!expected || !sameJson(item, expected.copy)) return undefined;
		this.at++;
		return expected;
	}
	search(item: T): Content<T> | undefined {
		for (; this.indexed < this.contents.length; this.indexed++) {
			const stamp = stampOf(this.contents[this.indexed].copy);
			const places = this.places.get(stamp);
			if (places) places.push(this.indexed);
			else this.places.set(stamp, [this.indexed]);
		}
		const place = this.places.get(stampOf(item))?.find((candidate) => sameJson(item, this.contents[candidate].copy));
		if (place === undefined) return undefined;
		this.at = place + 1;
		return this.contents[place];
	}
	/** For the next turn's messages, which start again at the first. */
	rewind(): void { this.at = 0; }
}

export interface Turn<T> {
	/** The content of a message: an equal one of this turn or the turn before, else a new one. */
	of(message: T): Content<T>;
	/** The copies made this turn. */
	readonly added: readonly T[];
}
export interface ContentMemo<T> { turn(): Turn<T>; clear(): void }
/**
 * Contents of the last two turns. `hash` gets the private copy. Order and stamps
 * only find candidates: a full comparison decides, so a poor guess costs time alone.
 */
export function contentMemo<T extends object>(hash: Hash): ContentMemo<T> {
	let last = new Sequence<T>();
	return {
		clear: () => { last = new Sequence(); },
		turn: () => {
			const before = last;
			const now = last = new Sequence<T>();
			before.rewind();
			const added: T[] = [];
			return {
				added,
				of(message) {
					const next = now.next(message);
					if (next) return next;
					let content = before.next(message);
					if (!content) {
						const here = now.search(message);
						if (here) return here;
						content = before.search(message);
					}
					if (!content) {
						content = contentOf(message, hash);
						added.push(content.copy);
					}
					now.push(content);
					return content;
				},
			};
		},
	};
}
