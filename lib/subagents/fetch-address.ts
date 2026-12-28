/**
 * How the fetch tools read the addresses of a call, as loosely as the loosest
 * of them: the guards (hidden.ts, public-repos.ts) must see each file and each
 * repository that any of them could open.
 */
import { readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** The tools that take an address, by one or several. */
export const FETCH_TOOLS: ReadonlySet<string> = new Set(["fetch_content", "pull_link", "web_fetch"]);

/** No tool decodes an address this often; more layers only hide what it names. */
const MAX_LAYERS = 8;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
/** `file:`, also behind another scheme: `view-source:file:`. */
const FILE = /^(?:[a-z][a-z0-9+.-]*:)*file:/i;
/** A Windows drive, no scheme: `fetch_content` takes such a path for a file on every system, and elsewhere looks for a folder `c:`. */
const DRIVE = /^[a-z]:[\\/]/i;
/** A path that only a file can have, not a host without its scheme. */
const PATH = /^(?:[\\/~]|\.\.?(?:[\\/]|$)|[a-z]:[\\/])/i;
/** White space, control characters and angle brackets, which the tools and the URL parser take off the ends. */
const EDGE = /[\s\0-\x1f<>]/;

/** The addresses in a call's `url` and `urls`, as they were written; some models write the list as JSON text. */
export function addressesOf(input: unknown): string[] {
	const { url, urls } = (input ?? {}) as { url?: unknown; urls?: unknown };
	return [url, urls].flatMap(listed).filter((each): each is string => typeof each === "string" && asUrl(each) !== "");
}

function listed(value: unknown): unknown[] {
	if (Array.isArray(value)) return value;
	if (typeof value !== "string" || !value.trimStart().startsWith("[")) return [value];
	try {
		const list: unknown = JSON.parse(value);
		return Array.isArray(list) ? list : [value];
	} catch {
		// No list, so an address as it stands.
		return [value];
	}
}

/** The address without what stands around it. */
function bare(address: string): string {
	let [start, end] = [0, address.length];
	while (start < end && EDGE.test(address.charAt(start))) start++;
	while (end > start && EDGE.test(address.charAt(end - 1))) end--;
	return address.slice(start, end);
}

/** The address as the URL parser reads it: without what stands around it, and without tabs and line ends. */
export const asUrl = (address: string): string => bare(address).replace(/[\t\n\r]/g, "");

function decodedOnce(text: string): string {
	try { return decodeURIComponent(text); }
	// One bad escape must not keep the others from being read.
	catch { return text.replace(/%([0-7][0-9a-f])/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))); }
}

export interface Decodings {
	/** The text, then each reading of it with one more layer of its percent-escapes decoded. */
	readonly readings: readonly string[];
	readonly last: string;
	/** Whether the last reading has no layer left. */
	readonly whole: boolean;
}

export function decodings(text: string): Decodings {
	const readings = [text];
	let last = text;
	for (let layer = 0; layer < MAX_LAYERS; layer++) {
		const next = decodedOnce(last);
		if (next === last) return { readings, last, whole: true };
		readings.push(next);
		last = next;
	}
	return { readings, last, whole: false };
}

/** A local file that an address can name; `sure` when it can name nothing else. */
export interface LocalPath { readonly path: string; readonly sure: boolean }

/**
 * Every local file that `address` can name for one of the tools; none for an
 * address on the web. A path keeps the tabs and line ends that a URL loses,
 * and `a/<tab>/..` leads elsewhere than `a//..`, so both forms count.
 */
export function localPaths(address: string): LocalPath[] {
	// What is still an address of its own after `file:` is no path, and no tool reads it a second time.
	const paths = [bare(address), asUrl(address)].flatMap(pathsIn).filter(({ path }) => path !== "" && !FILE.test(path));
	return [...new Map(paths.map((each) => [`${each.sure} ${each.path}`, each])).values()];
}

function pathsIn(address: string): LocalPath[] {
	const sure = PATH.test(address);
	return decodings(address).readings.flatMap((reading): LocalPath[] => {
		// Pi's file tools drop an `@` before a path (worktree.ts), so it hides no file URL.
		const named = reading.replace(/^@/, "");
		if (FILE.test(named)) return filePaths(named.replace(FILE, ""));
		if (SCHEME.test(reading) && !DRIVE.test(reading)) return [];
		return [reading, withoutQuery(reading)].map((path) => ({ path, sure }));
	});
}

const withoutQuery = (path: string): string => path.replace(/[?#][^]*$/, "");

/** What `file:` and `rest` name: as the URL parser reads it, and as a program that only cuts off the scheme or takes a missing slash for a slip. */
function filePaths(rest: string): LocalPath[] {
	const url = `file:${rest}`;
	// Windows reads `/C:/a` in a file URL as `C:/a`.
	const parsed = URL.canParse(url) ? decodings(new URL(url).pathname).readings.flatMap((path) => [path, path.replace(/^\/(?=[a-z]:)/i, "")]).map((path) => ({ path, sure: true })) : [];
	const cut = decodings(withoutQuery(rest)).readings.flatMap((path) => [path, `/${path.replace(/^[\\/]+/, "")}`]).map((path) => ({ path, sure: false }));
	return [...parsed, ...cut];
}

/** Every space that `fetch_content` takes for a plain one in the name of a file. */
const SPACES = /[\u00A0\u2000-\u200B\u202F\u205F\u3000\uFEFF]/g;
const plainSpaces = (name: string): string => name.replace(SPACES, " ");

/**
 * The files whose names differ from those of `paths` only in the kind of
 * their spaces: where a path names nothing, `fetch_content` opens one of
 * these. A folder is listed once for each such name.
 */
export function spacedAlike(paths: readonly string[]): string[] {
	const spaced = new Set(paths.map((path) => join(dirname(path), plainSpaces(basename(path)))));
	return [...spaced].flatMap((path) => {
		const [dir, name] = [dirname(path), basename(path)];
		if (!name.includes(" ")) return [];
		try { return [path, ...readdirSync(dir).filter((each) => plainSpaces(each) === name).map((each) => join(dir, each))]; }
		// Where the folder can't be listed, the tool finds no other name in it either.
		catch { return [path]; }
	});
}
