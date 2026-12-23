/**
 * Which GitHub repositories a swarm worker with the web may fetch: those that
 * anyone can see. pi-web-access clones a repository with `gh` and so with the
 * user's login, and a page that misleads a worker could name a private one of
 * theirs. So each repository is looked up first as someone without a login.
 */
/** The tools that take an address, by one or several. */
const FETCH_TOOLS: ReadonlySet<string> = new Set(["fetch_content", "pull_link"]);
const HOSTS: ReadonlySet<string> = new Set(["github.com", "www.github.com"]);
const LOOK_TIMEOUT_MS = 15_000;

/** The HTTP status of `url` for someone without a login; rejects when there is no answer. */
export type Look = (url: string) => Promise<number>;
/** Why the call may not run, or undefined. */
export type RepoCheck = (tool: string, input: unknown) => Promise<string | undefined>;

const anonymous: Look = async (url) => (await fetch(url, { method: "HEAD", credentials: "omit", signal: AbortSignal.timeout(LOOK_TIMEOUT_MS) })).status;

/** GitHub's names for people and repositories have no other characters. */
const NAME = /^[A-Za-z0-9._-]+$/;
const plain = (segment: string): string => segment.replace(/%([0-7][0-9a-f])/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));

/** `owner/name` of the repository that `address` is in, read as loosely as the loosest tool: pull_link takes `<github.com/owner/name>` too. */
function repositoryOf(address: unknown): string | undefined {
	if (typeof address !== "string") return undefined;
	const text = address.trim().replace(/^<|>$/g, "");
	const url = /^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`;
	if (!URL.canParse(url)) return undefined;
	const { hostname, pathname } = new URL(url);
	if (!HOSTS.has(hostname)) return undefined;
	const [owner = "", name = ""] = pathname.split("/").filter(Boolean).map(plain);
	return NAME.test(owner) && NAME.test(name) ? `${owner}/${name.replace(/\.git$/, "")}` : undefined;
}

export function publicRepos(look: Look = anonymous): RepoCheck {
	const known = new Map<string, Promise<string | undefined>>();
	const ask = async (repository: string): Promise<string | undefined> => {
		const status = await look(`https://github.com/${repository}`);
		if (status === 404 || status === 451) return `github.com/${repository} is private or does not exist. A swarm worker fetches only repositories that anyone can see, since the tool would use the user's own login. If your task needs it, say so in your reply.`;
		if (status >= 200 && status < 400) return undefined;
		throw new Error(`GitHub answered ${status}`);
	};
	const check = async (repository: string): Promise<string | undefined> => {
		const key = repository.toLowerCase();
		const asked = known.get(key) ?? ask(repository);
		known.set(key, asked);
		try { return await asked; }
		catch (error) {
			known.delete(key);
			return `could not check whether github.com/${repository} is public: ${error instanceof Error ? error.message : String(error)}. Try again in a moment.`;
		}
	};
	return async (tool, input) => {
		if (!FETCH_TOOLS.has(tool)) return undefined;
		const { url, urls } = (input ?? {}) as { url?: unknown; urls?: unknown };
		const repositories = new Set([url, ...(Array.isArray(urls) ? urls : [])].map(repositoryOf).filter((name) => name !== undefined));
		const answers = await Promise.all([...repositories].map(check));
		return answers.find((answer) => answer !== undefined);
	};
}

/** The one that all workers of this process share, so a repository is looked up once. */
export const onlyPublicRepos: RepoCheck = publicRepos();
