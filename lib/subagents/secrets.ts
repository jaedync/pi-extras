/**
 * The user's logins, keys and shell histories, and the index of all sessions
 * (lib/session-log), which no swarm worker and no read-only shell may read. Such an agent has nothing to log in to: its shell
 * has no network. What it reads goes to its model's provider, and a page that
 * misleads a worker with web tools could have it put a key into an address.
 * Other subagents keep them, since their work can need `ssh` or `gh`.
 *
 * It is a list of known places, copies beside them and names that say what
 * they hold, not a proof that nothing else is secret: `subagents.hidePaths`
 * adds to it, and a `.env` in the repository stays readable, because the
 * repository is what the agents work on.
 */
import { type Dirent, existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { indexFolder } from "../session-log/place.ts";
import type { AgentRecord } from "./types.ts";
import type { Hiding } from "./sandbox.ts";
import { errorCode, realTarget, within } from "./worktree.ts";

/** Folders in the home folder, each with its copies: `.ssh.bak`. */
const FOLDERS: readonly string[] = [
	".ssh", ".gnupg", ".aws", ".azure", ".kube", ".secrets", ".password-store", ".config/gcloud", ".config/gh", ".config/op", ".config/sops", ".config/rclone",
	".local/share/keyrings", ".local/share/uv/credentials", ".julia/servers", ".mozilla", ".config/google-chrome", ".config/chromium", "Library/Keychains", "Library/Application Support/Google/Chrome",
];
/** Files in the home folder, each with its copies: `.npmrc.bak`, `.bash_history-123.tmp`. */
const FILES: readonly string[] = [
	".netrc", ".npmrc", ".pypirc", ".pgpass", ".my.cnf", ".s3cfg", ".boto", ".vault-token", ".git-credentials", ".config/git/credentials", ".docker/config.json",
	".cargo/credentials", ".gem/credentials", ".bundle/config", ".gradle/gradle.properties", ".m2/settings.xml", ".m2/settings-security.xml", ".composer/auth.json", ".config/composer/auth.json", ".terraform.d/credentials.tfrc.json", ".cache/huggingface/token", ".cache/huggingface/stored_tokens", ".huggingface/token",
	".claude/.credentials.json", ".claude.json", ".codex/auth.json", ".gemini/oauth_creds.json", ".gemini/antigravity-cli/antigravity-oauth-token", ".local/share/opencode/auth.json", ".pi/web-search.json", ".config/pi/web-search.json",
	".bash_history", ".zsh_history", ".local/share/fish/fish_history", ".python_history", ".node_repl_history", ".julia/logs/repl_history.jl", ".psql_history", ".sqlite_history",
];
/** Pi's own logins, with their copies; models.json and web-search.json can hold a provider's key. */
const AGENT_FILES: readonly string[] = ["auth.json", "models.json", "web-search.json"];
/** `tokenfold-api-key`, `token`, `client_secret.json`: a file in a program's settings folder that says what it holds. */
const LOGIN_FILE = /(?:^|[-_.])(?:api[-_]?key|token|secret|credential|password|passwd)s?(?:[-_.]|$)/i;

/** How long one look at the folders serves: a swarm's workers read many files a second. */
const LOOK_MS = 1_000;

export interface SecretPlaces {
	readonly agentDir: string;
	/** `subagents.hidePaths`: more of them, absolute or from `~/`. */
	readonly more?: readonly string[];
	readonly home?: string;
	readonly env?: NodeJS.ProcessEnv;
}

/** What is hidden from an agent now that works in the folders `works`. */
export type Logins = (works: readonly string[]) => Hiding;

type Asked = Pick<AgentRecord, "swarm" | "readOnlyShell" | "parent" | "cwd" | "worktree">;
type Team = (name: string) => Asked | undefined;

/** Whether this agent goes without them: it, or an agent it works under, is a swarm worker or a read-only shell. */
export function hidesSecrets(record: Asked, get: Team): boolean {
	if (record.swarm !== undefined || record.readOnlyShell === true) return true;
	const parent = get(record.parent);
	return parent !== undefined && hidesSecrets(parent, get);
}

/**
 * The folders that such an agent was given to work on, beside main's. Under
 * another one it is that one's: an agent without the logins could else start a
 * subagent in `~/.ssh`. The worktree is Pi's own choice, so it counts always.
 */
export function workOf(record: Asked, get: Team): string[] {
	const parent = get(record.parent);
	const given = parent && hidesSecrets(parent, get) ? workOf(parent, get) : record.cwd === undefined ? [] : [record.cwd];
	return record.worktree ? [...given, record.worktree.path] : given;
}

/** A login by the path that names it and the real one it leads to. */
interface Login { readonly named: string; readonly real: string }

interface Look {
	readonly folders: readonly string[];
	readonly files: readonly Login[];
	/** Files that a name or a variable gives away. */
	readonly guessed: readonly string[];
}

/** A folder that is missing or can't be read has no entry that an agent could read either. */
function entries(folder: string): Dirent[] {
	try { return readdirSync(folder, { withFileTypes: true }); }
	catch (error) {
		if (["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes(errorCode(error) ?? "")) return [];
		throw error;
	}
}

/** `auth.json.bak`, `.bash_history-123.tmp`, and what an editor leaves: `.auth.json.swp`, `#auth.json#`. */
const isFileCopy = (name: string, of: string): boolean => [name, name.replace(/^[.#]/, "")].some((spelled) => spelled.startsWith(of) && /^[^A-Za-z0-9]/.test(spelled.slice(of.length)));
/** `.ssh.bak`, `.aws-old`, `.gnupg.2024`; another program's `gh-dash` is none. */
const isFolderCopy = (name: string, of: string): boolean => name.startsWith(of) && /^[^A-Za-z0-9]+(?:bak|backup|copy|old|orig|prev|save|\d)/i.test(name.slice(of.length));
const login = (path: string): Login => ({ named: join(realTarget(dirname(path)), basename(path)), real: realTarget(path) });

/** The paths themselves, also when they don't exist yet, and their copies. */
function withCopies(paths: readonly string[], isCopy: (name: string, of: string) => boolean): string[] {
	const folders = [...new Set(paths.map((path) => dirname(path)))];
	return folders.flatMap((folder) => {
		const own = paths.filter((path) => dirname(path) === folder);
		const copies = entries(folder).filter(({ name }) => own.some((path) => isCopy(name, basename(path)))).map(({ name }) => join(folder, name));
		return [...own, ...copies];
	});
}

/** The files of `folder` and of the folders in it whose names say login. */
function namedLogins(folder: string): string[] {
	const files = (dir: string, inside: readonly Dirent[]) => inside.filter((entry) => !entry.isDirectory() && LOGIN_FILE.test(entry.name)).map(({ name }) => join(dir, name));
	const top = entries(folder);
	return [...files(folder, top), ...top.filter((entry) => entry.isDirectory() || entry.isSymbolicLink()).flatMap(({ name }) => files(join(folder, name), entries(join(folder, name))))];
}

const isPlace = (path: string): boolean => path === "~" || path.startsWith("~/") || isAbsolute(path);

/** What to tell the user about entries of `subagents.hidePaths` that name no fixed place, or undefined. */
export function hidePathsProblem(paths: readonly string[]): string | undefined {
	const loose = paths.filter((path) => !isPlace(path)).map((path) => JSON.stringify(path));
	return loose.length > 0 ? `subagents.hidePaths: ${loose.join(", ")} ${loose.length === 1 ? "hides" : "hide"} nothing. Give an absolute path or one from ~/.` : undefined;
}

function look({ agentDir, more = [], home = homedir(), env = process.env }: SecretPlaces): Look {
	const own = more.filter(isPlace).map((path) => (path.startsWith("~") ? join(home, path.slice(1)) : path));
	const fromEnv = Object.entries(env).flatMap(([name, value]) => (value && SECRET_NAME.test(name) && isAbsolute(value) && existsSync(value) && statSync(value, { throwIfNoEntry: false })?.isFile() ? [value] : []));
	return {
		folders: [...withCopies(FOLDERS.map((path) => join(home, path)), isFolderCopy), indexFolder(env, home), ...own].map(realTarget),
		files: withCopies([...FILES.map((path) => join(home, path)), ...AGENT_FILES.map((name) => join(agentDir, name))], isFileCopy).map(login),
		guessed: [...namedLogins(join(home, ".config")), ...fromEnv].map(realTarget),
	};
}

/**
 * The logins as real paths, looked up as they are when asked, so one made
 * while an agent works is hidden too. What the agent works on stays readable:
 * a hidden folder that holds its working folder, and a file in its repository
 * that the home folder only links to, as with dotfiles. A folder that it links
 * to, such as `~/.ssh`, stays hidden, since keys can lie in it unversioned.
 */
export function loginsIn(places: SecretPlaces, now: () => number = Date.now): Logins {
	const home = realTarget(places.home ?? homedir());
	let last: { at: number; look: Look } | undefined;
	return (works) => {
		const at = now();
		if (!last || Math.abs(at - last.at) >= LOOK_MS) last = { at, look: look(places) };
		const { folders, files, guessed } = last.look;
		const mine = works.map(realTarget);
		// The home folder is no repository: a run that was started there is no reason to read them.
		const inRepository = (path: string): boolean => mine.some((dir) => within(dir, path) && !within(dir, home));
		return {
			dirs: [...new Set(folders.filter((dir) => !mine.some((work) => within(dir, work))))],
			files: [...new Set([...files.filter(({ named, real }) => inRepository(named) || !inRepository(real)).map(({ real }) => real), ...guessed.filter((path) => !inRepository(path))])],
		};
	};
}

/** `GITHUB_TOKEN`, `AWS_SECRET_ACCESS_KEY`, `KAGI_TOKEN_FILE`, `npm_config_authToken`, `PGPASSWORD`: the name says so. */
const SECRET_NAME = /(?:^|_)(?:(?:api|access|private|secret|auth)?keys?|tokens?|secrets?|pass|pat|passw(?:or)?d|passphrase|credentials?|auth(?:token|orization)?)(?:_|$)|(?:password|passwd|(?<!com|by|ask)pass|_pwd)$/i;
/** `postgres://user:password@host`. */
const LOGIN_IN_URL = /:\/\/[^/\s:@]*:[^/\s@]+@/;

/** The environment without the variables that look like a login. */
export function withoutSecrets(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return Object.fromEntries(Object.entries(env).filter(([name, value]) => !SECRET_NAME.test(name) && !LOGIN_IN_URL.test(value ?? "")));
}
