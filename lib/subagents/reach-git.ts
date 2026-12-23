/**
 * The git data that a repository keeps outside its own folder: a linked work
 * tree's or a submodule's is in another repository, and a clone can borrow
 * objects. A project can come from anyone, with a `.git` that names any folder
 * of the user's, also another repository with its whole history. So a folder
 * outside counts only when it names the project back: that note is in the
 * other folder, where the project can't have put it.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { commonGitDir, realTarget, within } from "./worktree.ts";

export interface GitData {
	/** Outside the project, and named back from there. */
	readonly dirs: readonly string[];
	/** Git data outside that only the project's own files name. */
	readonly claimed: readonly string[];
}

const NONE: GitData = { dirs: [], claimed: [] };
/** What git reads of a git folder that has another name than git gives one, such as a bare repository with its work trees in it. */
const GIT_FILES: readonly string[] = ["HEAD", "config", "packed-refs", "shallow", "info/exclude"];
const GIT_FOLDERS: readonly string[] = ["objects", "refs", "reftable"];
/** `.git`, `project.git` and what lies in one, such as a submodule's. */
const OWN_NAME = /\.git(?:\/|$)/;
/** Where git keeps the settings of a work tree; a sparse checkout moves them to the second. */
const CONFIGS: readonly string[] = ["config", "config.worktree"];
/** At most this many stores that a repository borrows from are looked up. */
const MAX_LENDERS = 50;

const isFolder = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
const isFile = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;

/** Where the git data of the work tree at `top` is: its own `.git` folder, or where its `.git` file or link leads. */
function gitDirOf(top: string): string | undefined {
	const own = join(top, ".git");
	if (!existsSync(own)) return undefined;
	if (isFolder(own)) return own;
	const common = commonGitDir(top);
	return "dir" in common ? common.dir : undefined;
}

/** The folder in `dir/worktrees` that names the linked work tree at `top`. */
function workTreeEntry(dir: string, top: string): string | undefined {
	const all = join(dir, "worktrees");
	if (!isFolder(all)) return undefined;
	return readdirSync(all).map((name) => join(all, name)).find((entry) => {
		const names = join(entry, "gitdir");
		// By where it leads: the folder that holds both can have moved, with a link in its place.
		return isFolder(entry) && isFile(names) && realTarget(dirname(resolve(entry, readFileSync(names, "utf8").trim()))) === top;
	});
}

/** Whether the settings of the git folder `dir` say that `top` is its work tree, as those of a submodule do. */
function namesSubmodule(dir: string, top: string): boolean {
	return CONFIGS.map((name) => join(dir, name)).filter(isFile).some((config) => {
		const named = /^\s*worktree\s*=\s*(.+?)\s*$/m.exec(readFileSync(config, "utf8"))?.[1];
		return named !== undefined && realTarget(resolve(dir, named)) === top;
	});
}

/** The git data in `dir`. Of a folder with any name only what git reads there: an archive can leave a git folder's parts in one of the user's. */
function partsOf(dir: string, top: string, entry: string | undefined): string[] {
	if (OWN_NAME.test(dir) && !within(dir, top)) return [dir];
	return [...GIT_FILES.map((name) => join(dir, name)).filter(isFile), ...GIT_FOLDERS.map((name) => join(dir, name)).filter(isFolder), ...(entry ? [entry] : [])];
}

const isStore = (objects: string): boolean => basename(objects) === "objects" && existsSync(join(dirname(objects), "HEAD"));

/** The object stores that `objects` names as lenders (`git clone --shared`). */
function lendersOf(objects: string): string[] {
	const list = join(objects, "info", "alternates");
	if (!isFile(list)) return [];
	const named = new Set(readFileSync(list, "utf8").split("\n").filter((line) => line !== "" && !line.startsWith("#")));
	return [...named].slice(0, MAX_LENDERS).map((line) => realTarget(resolve(objects, line))).filter(isStore);
}

/** All stores that the one at `objects` borrows from, also through another one, each once. */
function lenders(objects: string, found: readonly string[] = [], next: readonly string[] = [objects]): string[] {
	const fresh = [...new Set(next.flatMap(lendersOf))].filter((store) => store !== objects && !found.includes(store)).slice(0, MAX_LENDERS - found.length);
	return fresh.length === 0 ? [...found] : lenders(objects, [...found, ...fresh], fresh);
}

/** The git data outside the work tree `folder`: what is surely its own, and what its files only claim. */
export function gitDataOf(folder: string): GitData {
	const top = realpathSync(folder);
	const dir = gitDirOf(top);
	if (!dir) return NONE;
	const inside = within(top, dir);
	const entry = inside ? undefined : workTreeEntry(dir, top);
	if (!inside && !entry && !namesSubmodule(dir, top)) return { dirs: [], claimed: [dir] };
	const borrowed = lenders(join(dir, "objects")).filter((store) => !within(top, store) && !within(dir, store));
	return { dirs: inside ? [] : partsOf(dir, top, entry), claimed: borrowed };
}
