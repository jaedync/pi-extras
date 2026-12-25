/** Where a path really leads, also when a part of it is missing. No Pi imports: a helper process in plain Node uses it too. */
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

const MAX_SYMLINK_DEPTH = 40;

function resolveTarget(path: string, seen: Set<string>, hops: number): string {
	if (seen.has(path) || hops >= MAX_SYMLINK_DEPTH) return path;
	seen.add(path);
	try { return realpathSync(path); }
	catch (error) {
		if (errorCode(error) !== "ENOENT" && errorCode(error) !== "ENOTDIR") return path;
	}
	const parent = dirname(path);
	if (parent === path) return path;
	let link: string | undefined;
	try { link = lstatSync(path).isSymbolicLink() ? readlinkSync(path) : undefined; }
	catch (error) { if (errorCode(error) !== "ENOENT" && errorCode(error) !== "ENOTDIR") return path; }
	return link === undefined ? join(resolveTarget(parent, seen, hops), basename(path)) : resolveTarget(resolve(parent, link), seen, hops + 1);
}

/**
 * Where a write to the absolute `path` lands: the symlinks of its nearest
 * existing ancestor resolved, and a dangling final link followed, as the OS
 * does. A path that can't be resolved (a link loop, no permission) is
 * returned as written; the write fails there anyway.
 */
export function realTarget(path: string): string {
	return resolveTarget(path, new Set(), 0);
}
