/**
 * The parts the program tables share: a command's options and plain words,
 * the files it names, and the deeds they make.
 */
import { brief, nameOf, placeOf, type Deed } from "./deed.ts";
import type { Simple } from "./shell-words.ts";

/** The words after the program, and the command they are in. */
export interface Call {
	readonly program: string;
	readonly args: readonly string[];
	readonly from: Simple;
	/** Its things come from the command before it: `xargs rm`, `find … -exec rm {}`. */
	readonly fed: boolean;
	/** What a text that it runs as a command does. */
	inside(text: string): readonly Deed[];
	/** What the command it runs does, given as words. */
	run(words: readonly string[]): readonly Deed[];
}
export type Reader = (call: Call) => readonly Deed[];
export type Table = Readonly<Record<string, Reader>>;

export const NONE: readonly Deed[] = [];
export const deed = (verb: string, things: readonly string[] = [], where?: string): readonly Deed[] => [{ verb, ...(things.length > 0 ? { things } : {}), ...(where ? { where } : {}) }];
export const always = (verb: string, ...things: string[]): Reader => () => deed(verb, things);
export const aside = (rank: 1 | 2, deeds: readonly Deed[]): readonly Deed[] => deeds.map((one) => ({ ...one, small: rank }));
export const small = (rank: 1 | 2, verb: string, ...things: string[]): Reader => () => aside(rank, deed(verb, things));
/** Said once the command is all there: until then a word that changes what it does may still come. */
export const once = (call: Call, deeds: readonly Deed[]): readonly Deed[] => (call.from.open ? NONE : deeds);

// ── Options ──

const CLUSTER = /^-[A-Za-z]{2,}/;
/** Whether the option leaves its value to the next word. In `-nA 3` and `-XPUT` the first letter that takes one has the rest. */
function takesNext(arg: string, takes: ReadonlySet<string>): boolean {
	if (takes.has(arg)) return true;
	if (!CLUSTER.test(arg)) return false;
	const at = [...arg].findIndex((letter, index) => index > 0 && takes.has(`-${letter}`));
	return at === arg.length - 1;
}
const setOf = (valued: string): ReadonlySet<string> => new Set(valued.split(" ").filter(Boolean));

/** The options one by one: `-sXPUT` as `-s -X PUT`, `-Tfile` as `-T file`. */
export function apart(args: readonly string[], valued: string): readonly string[] {
	const takes = setOf(valued);
	const out: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		if (!/^-[A-Za-z]./s.test(arg)) {
			out.push(arg);
			if (takes.has(arg)) out.push(...args.slice(++i, i + 1));
			continue;
		}
		const letters = arg.slice(1);
		const at = [...letters].findIndex((letter) => takes.has(`-${letter}`));
		out.push(...[...(at < 0 ? letters : letters.slice(0, at + 1))].map((letter) => `-${letter}`));
		if (at >= 0) out.push(...(letters.length > at + 1 ? [letters.slice(at + 1)] : args.slice(++i, i + 1)));
	}
	return out;
}

/** The words that are no option and no option's value; `valued`: the options that take one. */
export function plain(args: readonly string[], valued = ""): readonly string[] {
	const takes = setOf(valued);
	const out: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		if (arg === "--") return [...out, ...args.slice(i + 1)];
		if (!arg.startsWith("-") || arg === "-") out.push(arg);
		else if (takesNext(arg, takes)) i++;
	}
	return out;
}

/** The words after the leading options and the values of those named in `valued`. */
export function pastOptions(args: readonly string[], valued: string, isOption = /^-/): readonly string[] {
	const takes = setOf(valued);
	let at = 0;
	for (let arg = args[at]; arg !== undefined && isOption.test(arg); arg = args[at]) at += takesNext(arg, takes) ? 2 : 1;
	return args.slice(at);
}

/** The value of the first of `names` among the options: `-m x`, `-am x`, `-XPUT`, `--message=x`. */
export function option(args: readonly string[], ...names: string[]): string | undefined {
	for (const [index, arg] of args.entries()) {
		for (const name of names) {
			if (arg === name) return args[index + 1];
			if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1);
			if (name.length !== 2) continue;
			if (arg.startsWith(name)) return arg.slice(2);
			if (/^-[a-zA-Z]+$/.test(arg) && arg.endsWith(name.slice(1))) return args[index + 1];
		}
	}
	return undefined;
}

/** One of `names` is there, also with a value (`--fix=all`) or among other letters (`-rf`). */
export const has = (args: readonly string[], ...names: string[]): boolean =>
	args.some((arg) => names.some((name) => arg === name || arg.startsWith(`${name}=`) || (name.length === 2 && /^-[A-Za-z]+$/.test(arg) && arg.includes(name.slice(1)))));

// ── Files ──

const SPREAD_MAX = 12;
/** Lists of alternatives in one path that are followed. */
const LISTS_MAX = 3;
/** `a.{h,cc}` as `a.h` and `a.cc`. */
function spread(path: string, depth = 0): readonly string[] {
	const [, before = "", list, after = ""] = depth < LISTS_MAX ? /^([^{]*)\{([^{}]*,[^{}]*)\}(.*)$/s.exec(path) ?? [] : [];
	return list === undefined ? [path] : list.split(",").slice(0, SPREAD_MAX).flatMap((part) => spread(before + part + after, depth + 1)).slice(0, SPREAD_MAX);
}
/** What the command before gave: `xargs -I{} rm {}`. */
export const THEM = "them";
export const placesOf = (paths: readonly string[]): readonly string[] => [...new Set(paths.flatMap((path) => spread(path)).map((path) => (path.includes("{}") ? THEM : placeOf(path))))];
/** What the command is done to: the paths it names, or what the command before gives it. */
export const thingsOf = (call: Call, paths: readonly string[]): readonly string[] => (paths.length > 0 ? placesOf(paths) : call.fed ? [THEM] : []);
/** `verb` done to the files named, from the plain word at `from` on. */
export const files = (verb: string, valued = "", from = 0): Reader => (call) => {
	const named = thingsOf(call, plain(call.args, valued).slice(from));
	return named.length > 0 ? deed(verb, named) : NONE;
};

const PLACES = 2;
export function places(paths: readonly string[]): string | undefined {
	const named = placesOf(paths).filter((place) => place !== "." && place !== THEM);
	if (named.length === 0) return undefined;
	return named.length <= PLACES ? `in ${named.join(" and ")}` : `in ${named.length} places`;
}

/** `Run rex capture`: the program with the words that say what it does. */
export const runs = (...words: readonly string[]): readonly Deed[] => deed("run", [brief(words.filter(Boolean).join(" "), 60)]);
export const names = (paths: readonly string[]): readonly string[] => paths.map(nameOf);
