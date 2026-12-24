/** Which sessions stay out of the index. It depends only on the session files as they are, never on what the index held before. */
import { sep } from "node:path";
import { realTarget } from "../real-path.ts";
import type { FileRow } from "./store.ts";

export const within = (path: string, folder: string): boolean => path === folder || path.startsWith(folder.endsWith(sep) ? folder : `${folder}${sep}`);

export type Placed = Pick<FileRow, "path" | "session" | "kind" | "cwd" | "parent" | "origin">;

/**
 * The paths of the sessions that ran in a folder of `exclude` or whose file
 * lies in one, and of all that came from them: their forks, and the subagents
 * that they started, wherever those worked. What can't be told stays out too: a
 * session with no folder of its own, and a subagent whose main session is not
 * here. `readHeader` is for the origin of a fork that is not among `rows`.
 */
export function excludedFiles(exclude: readonly string[], rows: Iterable<Placed>, readHeader: (path: string) => Placed | undefined): ReadonlySet<string> {
	const out = new Set<string>();
	if (exclude.length === 0) return out;
	const isNamed = (path: string): boolean => exclude.some((folder) => within(path, folder));
	const all = [...rows];
	const paths = new Set(all.map(({ path }) => path)), sessions = new Set<string>();
	// By the path of an origin and by its id, since its file can have moved.
	const cameFrom = new Map<string, Placed[]>();
	const link = (from: string, row: Placed): void => { cameFrom.set(from, [...(cameFrom.get(from) ?? []), row]); };
	// Many sessions ran in the same folder, which can have been reached through a link.
	const folders = new Map<string, boolean>();
	const isIn = (folder: string): boolean => {
		const known = folders.get(folder) ?? (isNamed(folder) || isNamed(realTarget(folder)));
		folders.set(folder, known);
		return known;
	};
	// It grows while it is read: an origin outside can be a fork too.
	for (const row of all) {
		sessions.add(row.session);
		if (row.parent) link(row.parent, row);
		if (!row.origin) continue;
		const origin = realTarget(row.origin);
		link(origin, row);
		if (paths.has(origin)) continue;
		paths.add(origin);
		const outside = readHeader(origin);
		if (outside) all.push(outside);
	}
	const found = all.filter(({ path, cwd, kind, parent, origin }) => cwd === "" || isIn(cwd) || isNamed(path) || (origin !== null && isIn(origin)) || (kind === "subagent" && !sessions.has(parent ?? "")));
	// It grows too: a fork can have forks and subagents of its own.
	for (const { path, session } of found) {
		if (out.has(path)) continue;
		out.add(path);
		found.push(...(cameFrom.get(session) ?? []), ...(cameFrom.get(path) ?? []));
	}
	return out;
}
