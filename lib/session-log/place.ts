/** Where the index is, without Pi or SQLite imports: the subagents hide this folder (subagents/secrets.ts, subagents/hidden.ts), and the helper process runs in plain Node. */
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

/** Raise it when the tables or what goes into them change: the number is in the file's name, so two versions of pi-extras never share an index. */
const INDEX_VERSION = 3;

/** The folder with every index: `$XDG_CACHE_HOME/pi-extras/session-log`, else under `~/.cache`. */
export function indexFolder(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
	return join(env.XDG_CACHE_HOME || join(home, ".cache"), "pi-extras", "session-log");
}

/** The index of the sessions in these folders: another agent folder, or another `sessionDir` of Pi, has another index. */
export function indexFile({ root, sessionDir }: { readonly root: string; readonly sessionDir?: string }, folder = indexFolder()): string {
	return join(folder, `${createHash("sha256").update([root, ...(sessionDir ? [sessionDir] : [])].join("\n")).digest("hex").slice(0, 12)}-v${INDEX_VERSION}.db`);
}

/** The index and the files that SQLite keeps beside it. */
export const indexFiles = (index: string): string[] => [index, `${index}-wal`, `${index}-shm`];
