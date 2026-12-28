/**
 * How the fetch tools read the addresses of a call, as loosely as the loosest
 * of them: the guards (hidden.ts, public-repos.ts) must see each file and each
 * repository that any of them could open.
 */

/** The tools that take an address, by one or several. */
export const FETCH_TOOLS: ReadonlySet<string> = new Set(["fetch_content", "pull_link", "web_fetch"]);

/** No tool decodes an address this often; more layers only hide what it names. */
const MAX_LAYERS = 8;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
/** `file:`, also behind another scheme: `view-source:file:`. */
const FILE = /^(?:[a-z][a-z0-9+.-]*:)*file:/i;
/** A path that only a file can have, not a host without its scheme. */
const PATH = /^(?:[\\/~]|\.\.?(?:[\\/]|$))/;
/** White space, control characters and angle brackets, which the tools and the URL parser take off the ends. */
const EDGE = /[\s\0-\x1f<>]/;

/** The addresses in a call's `url` and `urls`; some models write the list as JSON text. */
export function addressesOf(input: unknown): string[] {
	const { url, urls } = (input ?? {}) as { url?: unknown; urls?: unknown };
	return [url, urls].flatMap(listed).filter((each): each is string => typeof each === "string").map(bare).filter((each) => each !== "");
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

/** The address without what stands around it, and without the tabs and line ends that the URL parser drops. */
function bare(address: string): string {
	let [start, end] = [0, address.length];
	while (start < end && EDGE.test(address.charAt(start))) start++;
	while (end > start && EDGE.test(address.charAt(end - 1))) end--;
	return address.slice(start, end).replace(/[\t\n\r]/g, "");
}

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

/** Every local file that `address` can name for one of the tools; none for an address on the web. */
export function localPaths(address: string): LocalPath[] {
	const sure = PATH.test(address);
	const all = decodings(address).readings.flatMap((reading): LocalPath[] => {
		if (FILE.test(reading)) return filePaths(reading.replace(FILE, ""));
		if (SCHEME.test(reading)) return [];
		return [reading, withoutQuery(reading)].map((path) => ({ path, sure }));
	});
	// What is still an address of its own after `file:` is no path, and no tool reads it a second time.
	const paths = all.filter(({ path }) => path !== "" && !FILE.test(path));
	return [...new Map(paths.map((each) => [`${each.sure} ${each.path}`, each])).values()];
}

const withoutQuery = (path: string): string => path.replace(/[?#][^]*$/, "");

/** What `file:` and `rest` name: as the URL parser reads it, and as a program that only cuts off the scheme or takes a missing slash for a slip. */
function filePaths(rest: string): LocalPath[] {
	const url = `file:${rest}`;
	const parsed = URL.canParse(url) ? decodings(new URL(url).pathname).readings.map((path) => ({ path, sure: true })) : [];
	const cut = decodings(withoutQuery(rest)).readings.flatMap((path) => [path, `/${path.replace(/^[\\/]+/, "")}`]).map((path) => ({ path, sure: false }));
	return [...parsed, ...cut];
}
