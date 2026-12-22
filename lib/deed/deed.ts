/**
 * What a tool call does, in a few plain words: "Search for kv_pool in engine,
 * check git status". A call is a list of deeds, each a verb and what it is
 * done to. The plain form says it whether the call is still written, runs or
 * has ended, so a line that shows it never disagrees with the state beside
 * it; the present ("Searching for …") is for a line that says it runs.
 */
import { homedir } from "node:os";
import { redactSecrets } from "../secret-redact.ts";
import { cleanLabel } from "../tool-phrase.ts";

export interface Deed {
	/** The verb, with what belongs to it: `search for`, `run the tests`. */
	readonly verb: string;
	readonly things?: readonly string[];
	/** Where, or with what: `in engine`, `with cargo`. */
	readonly where?: string;
	/** The host it is done on, when that is not this one. */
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

/** Any text a key can be in; most have none of this, and the search for keys is slow. */
const KEY_LIKE = /[\w~+/=-]{16}|[:=@]|bearer|basic|token/i;

/** Model text for one line: nothing that moves the cursor, no line breaks, nothing that looks like a key, and not long. */
export function brief(text: string, max = THING_MAX): string {
	// Only the start can show, and a text can be a whole file.
	const clean = cleanLabel(text.slice(0, max * 8));
	const flat = KEY_LIKE.test(clean) ? redactSecrets(clean).text : clean;
	return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

const SCHEME = /^[\w+.-]+:\/\//;
export const isAddress = (text: string): boolean => SCHEME.test(text);
const UNKNOWN_ADDRESS = "an address";
/**
 * An address without what can hold a key: only its host and path. A password
 * can hold `/`, `?` and `@` that nobody escaped, so what comes before the
 * last `@` goes when the host does not look like one.
 */
export function addressOf(url: string): string {
	const rest = url.replace(SCHEME, "");
	const [authority = ""] = rest.split(/[/?#]/);
	const after = rest.slice(authority.length);
	const port = /^[^[\]]*:(.*)$/.exec(authority)?.[1];
	const hides = !authority.includes("@") && port !== undefined && after.includes("@");
	if (hides && /^\d*$/.test(port) && !/^(?:localhost|[\d.]+):/.test(authority)) return UNKNOWN_ADDRESS;
	const shown = hides && !/^\d*$/.test(port) ? rest.slice(rest.lastIndexOf("@") + 1) : authority.slice(authority.lastIndexOf("@") + 1) + after;
	return brief(shown.replace(/[?#].*$/s, "").replace(/\/$/, "")) || UNKNOWN_ADDRESS;
}

/** A path's last part: `summary.ts`. */
export const nameOf = (path: string): string => (isAddress(path) ? addressOf(path) : brief(path.replace(/\/+$/, "").split("/").at(-1) || path));

const PLACE_MAX = 24;
/** A folder by enough of its path to know it; a file by its name. */
export function placeOf(path: string): string {
	if (isAddress(path)) return addressOf(path);
	const home = homedir();
	const whole = (path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path).replace(/(?<=.)\/+$/, "");
	const name = nameOf(whole);
	if (/[^.]\.\w{1,8}$/.test(name)) return name;
	return whole.length <= PLACE_MAX ? brief(whole) : brief(whole.split("/").slice(-2).join("/"));
}

const DOUBLED = new Set(["run", "commit", "stop", "get", "set", "reset", "cut"]);
/** `run the tests` as `running the tests`. */
function present(verb: string): string {
	const [word = "", ...rest] = verb.split(" ");
	const stem = DOUBLED.has(word) ? word + word.at(-1) : word.endsWith("e") && !word.endsWith("ee") ? word.slice(0, -1) : word;
	return [`${stem}ing`, ...rest].join(" ");
}

/** The deed without its host. */
function sayOne(deed: Deed, form: "do" | "now"): string {
	const things = deed.things ?? [];
	const named = things.slice(0, NAMED).join(", ") + (things.length > NAMED ? ` +${things.length - NAMED}` : "");
	return [form === "now" ? present(deed.verb) : deed.verb, named, deed.where, deed.note].filter(Boolean).join(" ");
}

/** The things of a deed, the last with its place. */
const placed = ({ things = [], where }: Deed): readonly string[] => (where ? [...things.slice(0, -1), `${things.at(-1) ?? ""} ${where}`] : things);

/** The deeds worth saying: the small ones go when there are others, a repeat goes, and a run of one verb is said once. */
export function tidy(deeds: readonly Deed[]): readonly Deed[] {
	const rank = Math.min(...deeds.map((deed) => deed.small ?? 0));
	const main = deeds.filter((deed) => (deed.small ?? 0) === rank).slice(0, rank === 2 ? 1 : undefined);
	const seen = new Set<string>();
	return main.reduce<readonly Deed[]>((kept, deed) => {
		const key = JSON.stringify([deed.host, sayOne(deed, "do")]);
		if (seen.has(key)) return kept;
		seen.add(key);
		const last = kept.at(-1);
		const alike = last?.verb === deed.verb && last.host === deed.host && last.note === undefined && deed.note === undefined;
		if (!alike || !last.things || !deed.things) return [...kept, deed];
		// `Search for one in a.ts, two in b.ts`: what each is done to keeps its place.
		const together = last.where === deed.where && deed.where === undefined;
		const things = [...new Set([...(together ? last.things : placed(last)), ...(together ? deed.things : placed(deed))])];
		const { where: _where, ...rest } = deed;
		return [...kept.slice(0, -1), { ...rest, things }];
	}, []);
}

/** They say no more than the tools' names do. */
export const isBare = (deeds: readonly Deed[]): boolean => deeds.every((deed) => deed.bare);

const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** A host the command works out itself has no name yet. */
const OTHER_HOST = "another host";
const hostWord = (host: string): string => (/^\S+$/.test(host) ? host : OTHER_HOST);
const HERE = "here: ";
/**
 * The deeds one by one, each as a phrase of its own. Which host each is done
 * on is never left open: `delete a, delete b on prod`, and for several there
 * `on prod: delete b, list c, here: delete a`. Words that go before a phrase
 * hold for those after it, up to the next such words.
 */
export function phrases(deeds: readonly Deed[], form: "do" | "now" = "do"): readonly string[] {
	const all = tidy(deeds);
	return all.reduce<{ readonly said: readonly string[]; readonly lead: string }>(({ said, lead }, deed, at) => {
		const phrase = sayOne(deed, form);
		const before = all[at - 1];
		if (at > 0 && before?.host === deed.host) return { said: [...said, phrase], lead };
		const host = deed.host === undefined ? undefined : hostWord(deed.host);
		// One alone says its host itself, when no words before it hold for another.
		if (host !== undefined && all[at + 1]?.host !== deed.host && (lead === "" || lead === HERE)) return { said: [...said, `${phrase} on ${host}`], lead };
		const next = host === undefined ? (at > 0 ? HERE : "") : `on ${host}: `;
		return { said: [...said, next + phrase], lead: next };
	}, { said: [], lead: "" }).said;
}
const LEAD = new RegExp(`^(?:on (?:${OTHER_HOST}|\\S+)|here): `);
/** The words about the host that hold for the phrase at `at`, for a line that starts with it. */
export function leadOf(said: readonly string[], at: number): string {
	if (LEAD.test(said[at] ?? "")) return "";
	const lead = said.slice(0, at).map((phrase) => LEAD.exec(phrase)?.[0]).findLast((found) => found !== undefined);
	return lead === undefined || lead === HERE ? "" : lead;
}

/** The deeds as one line; `now`: in the present. */
export const say = (deeds: readonly Deed[], form: "do" | "now" = "do"): string => capital(phrases(deeds, form).join(", "));
