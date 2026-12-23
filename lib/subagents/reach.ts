/**
 * What a swarm worker with the web tools may read, and nothing beside it: its
 * repository or the folders that its script names, the system and the usual
 * toolchains, and what the web tools save for it. A page can mislead a worker,
 * and an address that it opens can carry text out, so the user's other
 * projects, notes and transcripts are not there for it to find. Hiding the
 * known logins (secrets.ts) can't promise that: it is a list of what is
 * secret, and this is a list of what is needed.
 *
 * The read tools ask `inReach` (hidden.ts); a shell gets only these places as
 * mounts (`bwrapReach`), so there all else does not exist.
 */
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { mediaHome } from "../link-context/media/home.ts";
import { commonGitDir, realTarget, within } from "./worktree.ts";

/** Programs, their libraries and settings, and what tells about the machine. */
const SYSTEM: readonly string[] = [
	"/usr", "/etc", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/opt", "/nix", "/snap", "/home/linuxbrew/.linuxbrew", "/run/current-system", "/sys",
	"/var/lib/pacman/local", "/var/lib/dpkg", "/var/lib/rpm", "/System", "/Library", "/Applications", "/private/etc",
];
/** Linux makes these for each sandbox, so a shell gets its own. */
const KERNEL: readonly string[] = ["/proc", "/dev"];
/** Toolchains in the home folder: programs and downloaded packages, no projects. */
const TOOLCHAINS: readonly string[] = [
	".local/bin", ".local/lib", ".local/libexec", ".local/opt", ".local/share/uv", ".local/share/pnpm", ".local/share/mise", ".local/share/fnm", ".local/share/gem",
	".cargo", ".rustup", ".nvm", ".fnm", ".volta", ".asdf", ".pyenv", ".rbenv", ".bun", ".deno", ".sdkman", ".ghcup", ".juliaup", ".julia", ".npm-global", "go/bin", "go/pkg",
	".conda", ".mamba", "miniconda3", "miniforge3", "mambaforge", "anaconda3", ".m2/repository", ".gradle/caches", "Library/Python", "Library/pnpm",
];
/** Folders of dependencies, which a second work tree often links to instead of installing them again. */
const DEPENDENCIES: readonly string[] = ["node_modules", ".venv", "venv"];

/** A place by the path that names it and the real one it leads to. */
export interface Place { readonly named: string; readonly real: string }

export interface Reach {
	/** The folders and files of the user's that it may read, as they were named. */
	readonly work: readonly string[];
	/** Every place that it may read and that is there now. */
	now(): readonly Place[];
}

export interface ReachInput {
	/** Where the agent works. */
	readonly cwd: string;
	/** Its own worktree, when it has one. */
	readonly worktree?: string;
	/** The folders and files that its script names, absolute, in place of the repository that `cwd` is in; `cwd` itself stands for that. */
	readonly read?: readonly string[];
	readonly home?: string;
}

export const placeOf = (named: string): Place => ({ named, real: realTarget(named) });

/** Whether `folder` is the home folder or holds it, which is too much to give for a place to work in. */
export const isWide = (folder: string, home = homedir()): boolean => within(realTarget(folder), realTarget(home));

/** The path as a person writes it. */
export function shownPath(path: string, home = homedir()): string {
	if (path === home) return "~";
	return within(home, path) ? `~/${relative(home, path)}` : path;
}

/** The top of the work tree that `folder` is in: the nearest folder with a `.git`. */
function workTree(folder: string): string | undefined {
	if (existsSync(join(folder, ".git"))) return folder;
	const parent = dirname(folder);
	return parent === folder ? undefined : workTree(parent);
}

/** The repository's git data: `.git` itself, or where a linked work tree's `.git` file leads. */
function gitData(folder: string): string | undefined {
	const own = join(folder, ".git");
	const kind = statSync(own, { throwIfNoEntry: false });
	if (kind?.isDirectory()) return own;
	const common = kind?.isFile() ? commonGitDir(folder) : undefined;
	return common && "dir" in common ? common.dir : undefined;
}

/** The object stores that a repository borrows from (`git clone --shared`). */
function borrowed(gitDir: string): string[] {
	const file = join(gitDir, "objects", "info", "alternates");
	return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(isAbsolute) : [];
}

/** Where the links to dependencies at the top of `folder` lead. */
function linkedDependencies(folder: string): string[] {
	return DEPENDENCIES.flatMap((name) => {
		const link = join(folder, name);
		if (!lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() || !existsSync(link)) return [];
		const real = realpathSync(link);
		return basename(real) === name ? [real] : [];
	});
}

/** What a folder needs beside itself: the git data that it keeps elsewhere, and linked dependencies. */
function besides(folder: string): string[] {
	if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) return [];
	const common = gitData(folder);
	return [...(common ? [common, ...borrowed(common)] : []), ...linkedDependencies(folder)];
}

/** The repository that `cwd` is in, or `cwd` itself; nothing when that would be the home folder. */
function workplace(cwd: string, home: string): string[] {
	const top = workTree(cwd);
	return [top, cwd].filter((folder) => folder !== undefined && !isWide(folder, home)).slice(0, 1) as string[];
}

/** What the web tools save for an agent to read: long pages, PDF texts, cloned repositories. */
const savedPages = (): string[] => [join(mediaHome(), "full-text"), join(tmpdir(), "pi-web-pdf"), "/tmp/pi-github-repos"];

/** How long one look at the folders serves: a swarm's workers read many files a second. */
const LOOK_MS = 1_000;

/** The places that an agent may read: its folders are looked up now, and which of all places are there while it works. */
export function reachOf({ cwd, worktree, read = [cwd], home = homedir() }: ReachInput, now: () => number = Date.now): Reach {
	const work = [...new Set([...read.flatMap((path) => (path === cwd ? workplace(cwd, home) : [path])), ...(worktree ? [worktree] : [])])];
	const paths = [...work, ...work.flatMap(besides), ...SYSTEM, ...KERNEL, ...TOOLCHAINS.map((path) => join(home, path))];
	const there = (all: readonly string[]): Place[] => all.filter((path) => existsSync(path)).map(placeOf);
	let last: { at: number; places: readonly Place[] } | undefined;
	return {
		work,
		now() {
			const at = now();
			if (!last || Math.abs(at - last.at) >= LOOK_MS) last = { at, places: there(paths) };
			// A page is read right after it was saved.
			return [...last.places, ...there(savedPages())];
		},
	};
}

/** Whether the real path `target` is in one of the places. */
export const inReach = (places: readonly Place[], target: string): boolean => places.some(({ real }) => within(real, target));

/** Pi's file for the whole output of a long command. Only the agent that ran it was told the name, which no one can guess. */
const LONG_OUTPUT = /^pi-(?:bash|output)-[0-9a-f]{16}\.log$/;
export const isLongOutput = (target: string): boolean => LONG_OUTPUT.test(basename(target)) && dirname(target) === realTarget(tmpdir());

const inside = (dir: string, path: string): boolean => path === dir || path.startsWith(`${dir}${sep}`);

/**
 * bwrap arguments that show a shell only `places`, read-only, each under its
 * own path and under the one that names it. A path in a folder that is shown
 * is there with it. The kernel's folders and /tmp are the sandbox's own.
 */
export function bwrapReach(places: readonly Place[]): string[] {
	const mounts = places.flatMap(({ named, real }) => [{ from: real, to: real }, { from: real, to: named }])
		.filter(({ to }) => !KERNEL.some((dir) => inside(dir, to)) && to !== "/tmp")
		.sort((a, b) => a.to.length - b.to.length);
	const outermost = mounts.filter(({ to }, index) => !mounts.some((other, at) => inside(other.to, to) && (other.to !== to || at < index)));
	return outermost.flatMap(({ from, to }) => ["--ro-bind", from, to]);
}
