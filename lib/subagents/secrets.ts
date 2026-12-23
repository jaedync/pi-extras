/**
 * The user's logins, keys and shell histories, which no swarm worker and no
 * read-only shell may read. Such an agent has nothing to log in to: its shell
 * has no network. What it reads goes to its model's provider, and a page that
 * misleads a worker with web tools could have it put a key into an address.
 * Other subagents keep them, since their work can need `ssh` or `gh`.
 *
 * It is a list of known places, not a proof that nothing else is secret:
 * `subagents.hidePaths` adds to it, and a `.env` in the repository stays
 * readable, because the repository is what the agents work on.
 */
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import type { AgentRecord } from "./types.ts";
import type { Hiding } from "./sandbox.ts";
import { realTarget } from "./worktree.ts";

/** Folders in the home folder. */
const FOLDERS: readonly string[] = [
	".ssh", ".gnupg", ".aws", ".azure", ".kube", ".secrets", ".password-store", ".config/gcloud", ".config/gh", ".config/op", ".config/sops", ".config/rclone",
	".local/share/keyrings", ".mozilla", ".config/google-chrome", ".config/chromium", "Library/Keychains", "Library/Application Support/Google/Chrome",
];
/** Files in the home folder. */
const FILES: readonly string[] = [
	".netrc", ".npmrc", ".pypirc", ".pgpass", ".my.cnf", ".s3cfg", ".boto", ".vault-token", ".git-credentials", ".config/git/credentials", ".docker/config.json",
	".cargo/credentials", ".cargo/credentials.toml", ".gem/credentials", ".cache/huggingface/token", ".cache/huggingface/stored_tokens", ".huggingface/token",
	".claude/.credentials.json", ".claude.json", ".codex/auth.json", ".gemini/oauth_creds.json", ".local/share/opencode/auth.json",
	".bash_history", ".zsh_history", ".local/share/fish/fish_history", ".python_history", ".node_repl_history", ".psql_history", ".sqlite_history",
];
/** Pi's own logins; models.json can hold a provider's key. */
const AGENT_FILES: readonly string[] = ["auth.json", "models.json"];

export interface SecretPlaces {
	readonly agentDir: string;
	/** Where the agent works: a folder that holds it stays readable, since the user started it there. */
	readonly cwd: string;
	/** `subagents.hidePaths`: more of them, absolute or from `~/`. */
	readonly more?: readonly string[];
	readonly home?: string;
}

/** Whether this agent goes without them. */
export const hidesSecrets = (record: Pick<AgentRecord, "swarm" | "readOnlyShell">): boolean => record.swarm !== undefined || record.readOnlyShell === true;

/** Their real paths. One that does not exist is hidden too, for when it is made later. */
export function secretPaths({ agentDir, cwd, more = [], home = homedir() }: SecretPlaces): Hiding {
	const own = more.map((path) => (path === "~" || path.startsWith("~/") ? join(home, path.slice(1)) : path)).filter((path) => isAbsolute(path));
	const at = realTarget(cwd);
	const outside = (dir: string): boolean => at !== dir && !at.startsWith(`${dir}${sep}`);
	const isFile = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isFile() === true;
	const dirs = [...FOLDERS.map((path) => join(home, path)), ...own.filter((path) => !isFile(path))].map(realTarget).filter(outside);
	const files = [...FILES.map((path) => join(home, path)), ...AGENT_FILES.map((name) => join(agentDir, name)), ...own.filter(isFile)].map(realTarget);
	return { dirs: [...new Set(dirs)], files: [...new Set(files)] };
}

/** `GITHUB_TOKEN`, `AWS_SECRET_ACCESS_KEY`, `KAGI_TOKEN_FILE`, `npm_config_authToken`: a word of the name says so. */
const SECRET_NAME = /(?:^|_)(?:(?:api|access|private|secret|auth)?keys?|tokens?|secrets?|pass|passw(?:or)?d|passphrase|credentials?|auth(?:token|orization)?)(?:_|$)/i;
/** `postgres://user:password@host`. */
const LOGIN_IN_URL = /:\/\/[^/\s:@]*:[^/\s@]+@/;

/** The environment without the variables that look like a login. */
export function withoutSecrets(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return Object.fromEntries(Object.entries(env).filter(([name, value]) => !SECRET_NAME.test(name) && !LOGIN_IN_URL.test(value ?? "")));
}
