/** Which sessions stay out of the index. It depends only on the session files as they are, never on what the index held before. */
import { sep } from "node:path";
import { realTarget } from "../real-path.ts";
import type { FileRow } from "./store.ts";

export const within = (path: string, folder: string): boolean => path === folder || path.startsWith(folder.endsWith(sep) ? folder : `${folder}${sep}`);

/**
 * The paths of the sessions that ran in a folder of `exclude` or whose file
 * lies in one, and of all that came from them: their forks, and the subagents
 * that they started, wherever those worked. What can't be told stays out too: a
 * session with no folder of its own, and a subagent whose main session is not
 * here.
 */
export function excludedFiles(exclude: readonly string[], rows: Iterable<Pick<FileRow, "path" | "cwd" | "kind" | "parent" | "session">>): ReadonlySet<string> {
	const out = new Set<string>();
	if (exclude.length === 0) return out;
	const all = [...rows];
	const isNamed = (path: string): boolean => exclude.some((folder) => within(path, folder));
	// Many sessions ran in the same folder, which can have been reached through a link.
	const ranInOne = new Map([...new Set(all.map(({ cwd }) => cwd))].map((cwd) => [cwd, cwd === "" || isNamed(cwd) || isNamed(realTarget(cwd))]));
	const sessions = new Set(all.map(({ session }) => session));
	const cameFrom = new Map<string | null, typeof all>();
	for (const row of all) cameFrom.set(row.parent, [...(cameFrom.get(row.parent) ?? []), row]);
	const found = all.filter(({ path, cwd, kind, parent }) => ranInOne.get(cwd) || isNamed(path) || (kind === "subagent" && !sessions.has(parent ?? "")));
	// It grows while it is read: a fork can have forks and subagents of its own.
	for (const { path, session } of found) {
		if (out.has(path)) continue;
		out.add(path);
		found.push(...(cameFrom.get(session) ?? []));
	}
	return out;
}
