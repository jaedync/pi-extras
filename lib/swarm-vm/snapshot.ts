/**
 * A copy of a repository for a swarm's VM: its history, its tracked files as
 * they are now, and new files that git does not ignore. Ignored files
 * (a `.env`, databases, builds) stay out, and so does all that the
 * repository's own git folder says about hooks, remotes and logins.
 */
import { execFile } from "node:child_process";
import { constants, existsSync, type Stats } from "node:fs";
import { copyFile, lstat, mkdir, readlink, realpath, rm, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { errorCode } from "../subagents/worktree.ts";

const run = promisify(execFile);

const MAX_LIST = 256 * 1024 * 1024;
/** The repository's settings could name programs for git to run on the host. */
const QUIET = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];

type Git = (args: readonly string[]) => Promise<string>;
const gitWith = (signal: AbortSignal | undefined): Git => async (args) => {
	try {
		return (await run("git", [...QUIET, ...args], { encoding: "utf8", maxBuffer: MAX_LIST, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" }, ...(signal ? { signal } : {}) })).stdout;
	} catch (error) {
		const detail = String((error as { stderr?: unknown }).stderr || error).trim();
		throw new Error(`Could not take the swarm's snapshot: ${detail.slice(0, 300)}`);
	}
};

const statOf = async (path: string): Promise<Stats | undefined> => {
	try { return await lstat(path); } catch (error) {
		const code = errorCode(error);
		if (code === "ENOENT" || code === "ENOTDIR") return undefined;
		throw error;
	}
};

/** What `name` is now; undefined when it is gone, is no file or link, or when a link has taken the place of a folder above it. */
async function kindOf(root: string, name: string): Promise<"file" | "link" | undefined> {
	const stat = await statOf(join(root, name));
	if (!stat || !(stat.isFile() || stat.isSymbolicLink())) return undefined;
	if (await realpath(join(root, dirname(name))) !== join(root, dirname(name))) return undefined;
	return stat.isFile() ? "file" : "link";
}

/** Copies at once: enough to keep a disk busy, few enough for the limit on open files. */
const COPIES = 32;

async function forEach(names: readonly string[], signal: AbortSignal | undefined, work: (name: string) => Promise<void>): Promise<void> {
	const left = names.values();
	await Promise.all(Array.from({ length: COPIES }, async () => {
		for (const name of left) {
			signal?.throwIfAborted();
			await work(name);
		}
	}));
}

async function copyFiles(root: string, to: string, names: readonly string[], signal: AbortSignal | undefined): Promise<void> {
	const links: string[] = [];
	await forEach(names, signal, async (name) => {
		const kind = await kindOf(root, name);
		if (kind === "link") links.push(name);
		if (kind !== "file") return;
		await mkdir(join(to, dirname(name)), { recursive: true });
		await copyFile(join(root, name), join(to, name), constants.COPYFILE_FICLONE);
	});
	// Links come last: no file is ever written through one.
	await forEach(links, signal, async (name) => {
		await mkdir(join(to, dirname(name)), { recursive: true });
		await symlink(await readlink(join(root, name)), join(to, name));
	});
}

/** Makes the new folder `to` a snapshot of the repository at `repo`, without the files that `hides` names by their real path. They stay in its history. */
export async function takeSnapshot(repo: string, to: string, hides: (path: string) => boolean = () => false, signal?: AbortSignal): Promise<void> {
	if (existsSync(to)) throw new Error(`The swarm's snapshot folder ${to} is there already.`);
	const git = gitWith(signal);
	const root = await realpath((await git(["-C", repo, "rev-parse", "--show-toplevel"])).trim());
	const names = [...new Set((await git(["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"])).split("\0"))].filter((name) => name && !hides(join(root, name)));
	try {
		// A file URL makes git copy the objects by its own protocol: no hard links, no borrowed store.
		await git(["clone", "-q", "--no-checkout", pathToFileURL(root).href, to]);
		await copyFiles(root, to, names, signal);
		if ((await git(["-C", to, "for-each-ref", "--count=1", "--format=x"])).trim()) await git(["-C", to, "reset", "-q"]);
		// The VM's workers are other users than the one who made these. The folder around the snapshot keeps this machine's other users out.
		await run("chmod", ["-R", "a+rX", to], signal ? { signal } : {});
	} catch (error) {
		await rm(to, { recursive: true, force: true });
		throw error;
	}
}
