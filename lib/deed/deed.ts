/**
 * What a tool call does, in a few plain words: "Search for kv_pool in engine,
 * check git status". A call is a list of deeds, each a verb and what it is
 * done to. The plain form says it whether the call is still written, runs or
 * has ended, so a line that shows it never disagrees with the state beside
 * it; the present ("Searching for …") is for a line that says it runs.
 */
import { homedir } from "node:os";
import { cleanLabel } from "../tool-phrase.ts";

export interface Deed {
	/** The verb, with what belongs to it: `search for`, `run the tests`. */
	readonly verb: string;
	readonly things?: readonly string[];
	/** Where, or with what: `in engine`, `with cargo`. */
	readonly where?: string;
	/** The host it is done on; said once, after the last deed done there. */
	readonly host?: string;
	/** Said last: `(2 of 3)`. */
	readonly note?: string;
	/** It says no more than the tool's name does: `run a command`. */
	readonly bare?: true;
	/** A step beside the work, such as checking the load (1) or printing a line (2): said when there is nothing more to say. */
	readonly small?: 1 | 2;
}

/** Things named before the rest are counted. */
const NAMED = 3;
const THING_MAX = 40;

/** Model text for one line: nothing that moves the cursor, no line breaks, and not long. */
export function brief(text: string, max = THING_MAX): string {
	// Only the start can show, and a text can be a whole file.
	const flat = cleanLabel(text.slice(0, max * 8));
	return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** A path's last part: `summary.ts`. */
export const nameOf = (path: string): string => brief(path.replace(/\/+$/, "").split("/").at(-1) || path);

/** An address without what can hold a key: only its host and path. */
export const addressOf = (url: string): string => brief(url.replace(/^\w+:\/\//, "").replace(/^[^/@]*@/, "").replace(/[?#].*$/s, "").replace(/\/$/, ""));

const PLACE_MAX = 24;
/** A folder by enough of its path to know it; a file by its name. */
export function placeOf(path: string): string {
	const home = homedir();
	const whole = (path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path).replace(/(?<=.)\/+$/, "");
	const name = nameOf(whole);
	if (/[^.]\.\w{1,8}$/.test(name)) return name;
	return whole.length <= PLACE_MAX ? brief(whole) : brief(whole.split("/").slice(-2).join("/"));
}

const DOUBLED = new Set(["run", "commit", "stop", "get", "set"]);
/** `run the tests` as `running the tests`. */
function present(verb: string): string {
	const [word = "", ...rest] = verb.split(" ");
	const stem = DOUBLED.has(word) ? word + word.at(-1) : word.endsWith("e") && !word.endsWith("ee") ? word.slice(0, -1) : word;
	return [`${stem}ing`, ...rest].join(" ");
}

function sayOne(deed: Deed, form: "do" | "now"): string {
	const things = deed.things ?? [];
	const named = things.slice(0, NAMED).join(", ") + (things.length > NAMED ? ` +${things.length - NAMED}` : "");
	return [form === "now" ? present(deed.verb) : deed.verb, named, deed.where, deed.host ? `on ${deed.host}` : "", deed.note].filter(Boolean).join(" ");
}

/** The things of a deed, the last with its place. */
const placed = ({ things = [], where }: Deed): readonly string[] => (where ? [...things.slice(0, -1), `${things.at(-1) ?? ""} ${where}`] : things);

/** The deeds worth saying: the small ones go when there are others, a repeat goes, and a run of one verb is said once. */
export function tidy(deeds: readonly Deed[]): readonly Deed[] {
	const rank = Math.min(...deeds.map((deed) => deed.small ?? 0));
	const main = deeds.filter((deed) => (deed.small ?? 0) === rank).slice(0, rank === 2 ? 1 : undefined);
	const seen = new Set<string>();
	return main.reduce<readonly Deed[]>((kept, deed) => {
		const key = sayOne(deed, "do");
		if (seen.has(key)) return kept;
		seen.add(key);
		const last = kept.at(-1);
		if (!last?.things || !deed.things || last.verb !== deed.verb || last.host) return [...kept, deed];
		// `Search for one in a.ts, two in b.ts`: what each is done to keeps its place.
		const together = last.where === deed.where && deed.where === undefined;
		const things = [...new Set([...(together ? last.things : placed(last)), ...(together ? deed.things : placed(deed))])];
		const { where: _where, ...rest } = deed;
		return [...kept.slice(0, -1), { ...rest, things }];
	}, []);
}

/** Nothing in them is worth a line. */
export const isBare = (deeds: readonly Deed[]): boolean => deeds.every((deed) => deed.bare);

const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** The deeds one by one, each as a phrase of its own. */
export const phrases = (deeds: readonly Deed[], form: "do" | "now" = "do"): readonly string[] => tidy(deeds).map((deed) => sayOne(deed, form));

/** The deeds as one line; `now`: in the present. */
export const say = (deeds: readonly Deed[], form: "do" | "now" = "do"): string => capital(phrases(deeds, form).join(", "));
