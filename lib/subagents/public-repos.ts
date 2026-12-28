/**
 * What a subagent without the user's logins may fetch from GitHub: the
 * repositories and gists that anyone can see. pi-web-access clones a
 * repository with `gh` and so with the user's login, and a page that misleads
 * a subagent could name a private one of theirs. So each is looked up first as
 * someone without a login, and an address that does not say plainly which one
 * it is in is refused.
 */
import { domainToASCII } from "node:url";
import { addressesOf, asUrl, decodings, FETCH_TOOLS } from "./fetch-address.ts";

const LOOK_TIMEOUT_MS = 15_000;

/** The HTTP status of `url` for someone without a login; rejects when there is no answer. */
export type Look = (url: string) => Promise<number>;
/** Why the call may not run, or undefined. */
export type RepoCheck = (tool: string, input: unknown) => Promise<string | undefined>;

const anonymous: Look = async (url) => (await fetch(url, { method: "HEAD", credentials: "omit", signal: AbortSignal.timeout(LOOK_TIMEOUT_MS) })).status;

/** GitHub's names for people and repositories have no other characters. */
const NAME = /^[A-Za-z0-9._-]+$/;
const GIST_ID = /^[0-9a-f]{1,64}$/i;
/** The digits of a gist's revision, which no gist's id has as many of. */
const REVISION_LENGTH = 40;
/** The first parts of API addresses that anyone may ask and that hold no repository's files. */
const OPEN_API: ReadonlySet<string> = new Set(["", "users", "orgs", "search", "rate_limit", "licenses", "gitignore", "emojis", "meta", "zen", "advisories", "events", "codes_of_conduct", "versions"]);

/** An address of GitHub's whose repository or gist can't be told. */
const UNCLEAR = "unclear";
/** The repository or gist that an address is in, as its page without `https://`; undefined for a page in none. */
type Found = string | typeof UNCLEAR | undefined;

const isName = (part: string): boolean => NAME.test(part) && part !== "." && part !== "..";

function repository(owner: string, name: string): Found {
	const bare = name.replace(/\.git$/i, "");
	return isName(owner) && isName(bare) ? `github.com/${owner}/${bare}` : UNCLEAR;
}

/** A person's page has one part, and so do GitHub's own pages. */
function inPath([owner, name]: readonly string[]): Found {
	if (owner !== undefined && name !== undefined) return repository(owner, name);
	return owner === undefined || isName(owner) ? undefined : UNCLEAR;
}

function gist(parts: readonly string[]): Found {
	if (parts.slice(0, 2).some((part) => !isName(part))) return UNCLEAR;
	// Pull Link takes the last part for the id, so there can be no second one.
	const last = parts.at(-1) ?? "";
	if (parts.length > 2 && GIST_ID.test(last) && last.length !== REVISION_LENGTH) return UNCLEAR;
	const id = parts.slice(0, 2).map((part) => part.replace(/\.git$/i, "")).filter((part) => GIST_ID.test(part)).at(-1);
	if (id !== undefined) return `gist.github.com/${id}`;
	return parts.length > 1 ? UNCLEAR : undefined;
}

function inApi([first = "", second = "", third = ""]: readonly string[]): Found {
	const section = first.toLowerCase();
	if (section === "repos") return repository(second, third);
	if (section === "gists" && GIST_ID.test(second)) return gist([second]);
	return OPEN_API.has(section) || (section === "gists" && second === "public") ? undefined : UNCLEAR;
}

const HOSTS: ReadonlyMap<string, (parts: readonly string[]) => Found> = new Map([
	["github.com", inPath], ["www.github.com", inPath], ["raw.githubusercontent.com", inPath], ["raw.github.com", inPath], ["codeload.github.com", inPath],
	["api.github.com", inApi], ["gist.github.com", gist], ["gist.githubusercontent.com", gist],
	// GitHub has no such host, and Pull Link reads it as github.com.
	["www.gist.github.com", () => UNCLEAR],
]);

/** The host as a resolver takes it: in lower case and ASCII, without the closing dot. */
function hostOf(name: string): string {
	const lower = name.toLowerCase();
	return (domainToASCII(lower) || lower).replace(/\.+$/, "");
}

/** The path as it was written, before a parser resolves its dots: what a program that decodes once more would resolve itself. */
const writtenPath = (url: string): string => url.replace(/^[a-z][a-z0-9+.-]*:/i, "").replace(/^[\\/]*[^\\/?#]*/, "").replace(/[?#][^]*$/, "");

/** A part that leads elsewhere once it is decoded: `..`, a backslash, a control character, or more layers than a tool decodes. */
function misleads(part: string): boolean {
	const { last, whole } = decodings(part);
	return !whole || /[\\\0-\x1f]/.test(last) || last.split("/").some((name) => name === "." || name === "..");
}

function foundIn(address: string): Found {
	const url = /^[a-z][a-z0-9+.-]*:/i.test(address) ? address : `https://${address}`;
	if (!URL.canParse(url)) return /github(?:usercontent)?\.com/i.test(url) ? UNCLEAR : undefined;
	const { hostname, pathname } = new URL(url);
	const read = HOSTS.get(hostOf(hostname));
	if (!read) return undefined;
	if (writtenPath(url).split("/").some(misleads)) return UNCLEAR;
	return read(pathname.split("/").filter(Boolean).map((part) => decodings(part).last));
}

const UNCLEAR_REASON = "This GitHub address does not say plainly which repository or gist it is in, so whether anyone can see it can't be checked. Use the plain address, such as https://github.com/owner/name/blob/main/file, without .. parts or encoded slashes in it.";

export function publicRepos(look: Look = anonymous): RepoCheck {
	const known = new Map<string, Promise<string | undefined>>();
	const ask = async (page: string): Promise<string | undefined> => {
		const status = await look(`https://${page}`);
		if (status === 404 || status === 451) return `${page} is private or does not exist. You may fetch only the repositories and gists that anyone can see, since the tool could use the user's own login. If your task needs it, say so in your reply.`;
		if (status >= 200 && status < 400) return undefined;
		throw new Error(`GitHub answered ${status}`);
	};
	const check = async (page: string): Promise<string | undefined> => {
		const key = page.toLowerCase();
		const asked = known.get(key) ?? ask(page);
		known.set(key, asked);
		try { return await asked; }
		catch (error) {
			known.delete(key);
			return `could not check whether ${page} is public: ${error instanceof Error ? error.message : String(error)}. Try again in a moment.`;
		}
	};
	return async (tool, input) => {
		if (!FETCH_TOOLS.has(tool)) return undefined;
		const pages = new Set(addressesOf(input).map(asUrl).map(foundIn).filter((page) => page !== undefined));
		if (pages.has(UNCLEAR)) return UNCLEAR_REASON;
		const answers = await Promise.all([...pages].map(check));
		return answers.find((answer) => answer !== undefined);
	};
}

/** The one that all children of this process share, so a repository is looked up once. */
export const onlyPublicRepos: RepoCheck = publicRepos();
