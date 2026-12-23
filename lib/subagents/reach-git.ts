/**
 * The git data that a repository keeps outside its own folder: a linked work
 * tree's or a submodule's is in another repository, and a clone can borrow
 * objects. A project can come from anyone, with a `.git` that names any folder
 * of the user's, also another repository with its whole history. So a folder
 * outside counts only when it names the project back: that note is in the
 * other folder, where the project can't have put it.
 */
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { commonGitDir, realTarget, within, worktreeGitDir } from "./worktree.ts";

export interface GitData {
	/** Outside the project, and named back from there. */
	readonly dirs: readonly string[];
	/** Git data outside that only the project's own files name. */
	readonly claimed: readonly string[];
}

const NONE: GitData = { dirs: [], claimed: [] };
/** Git follows a chain of borrowed stores this far. */
const MAX_LENDERS = 5;

/** Where the git data of the work tree at `top` is: its own `.git` folder, or where its `.git` file or link leads. */
function gitDirOf(top: string): string | undefined {
	const own = join(top, ".git");
	const kind = lstatSync(own, { throwIfNoEntry: false });
	if (!kind) return undefined;
	if (kind.isDirectory()) return own;
	const common = commonGitDir(top);
	return "dir" in common ? common.dir : undefined;
}

/** Whether the settings of the git folder `dir` say that `top` is its work tree, as those of a submodule do. */
function namesSubmodule(dir: string, top: string): boolean {
	const config = join(dir, "config");
	const named = existsSync(config) ? /^\s*worktree\s*=\s*(.+?)\s*$/m.exec(readFileSync(config, "utf8"))?.[1] : undefined;
	return named !== undefined && realTarget(resolve(dir, named)) === top;
}

const isStore = (objects: string): boolean => basename(objects) === "objects" && existsSync(join(dirname(objects), "HEAD"));

/** The object stores that the one at `objects` borrows from (`git clone --shared`), and those that these borrow from. */
function lenders(objects: string, depth = MAX_LENDERS): string[] {
	const list = join(objects, "info", "alternates");
	if (depth === 0 || !existsSync(list)) return [];
	const named = readFileSync(list, "utf8").split("\n").filter((line) => line !== "" && !line.startsWith("#"));
	return named.map((line) => realTarget(resolve(objects, line))).filter(isStore).flatMap((store) => [store, ...lenders(store, depth - 1)]);
}

/** The git data outside the work tree `folder`: what is surely its own, and what its files only claim. */
export function gitDataOf(folder: string): GitData {
	const top = realpathSync(folder);
	const dir = gitDirOf(top);
	if (!dir) return NONE;
	const inside = within(top, dir);
	if (!inside && !("dir" in worktreeGitDir(top, dir)) && !namesSubmodule(dir, top)) return { dirs: [], claimed: [dir] };
	const borrowed = [...new Set(lenders(join(dir, "objects")))].filter((store) => !within(top, store) && !within(dir, store));
	return { dirs: inside ? [] : [dir], claimed: borrowed };
}
