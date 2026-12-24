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
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { mediaHome } from "../link-context/media/home.ts";
import { type GitSettings, gitSettings } from "./git-settings.ts";
import { type GitData, gitDataOf } from "./reach-git.ts";
import { realTarget, within } from "./worktree.ts";

/** Programs, their libraries and settings, and what tells about the machine. */
const SYSTEM: readonly string[] = [
	"/usr", "/etc", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/opt", "/nix", "/snap", "/home/linuxbrew/.linuxbrew", "/run/current-system", "/sys",
	"/var/lib/pacman/local", "/var/lib/dpkg", "/var/lib/rpm", "/System", "/Library", "/Applications", "/private/etc",
];
/** Linux makes these for each sandbox, so a shell gets its own. */
const KERNEL: readonly string[] = ["/proc", "/dev"];
/** Toolchains in the home folder: programs and downloaded packages, no projects. Logins that lie in them are hidden all the same (secrets.ts). */
const TOOLCHAINS: readonly string[] = [
	".local/bin", ".local/lib", ".local/libexec", ".local/opt", ".local/share/uv", ".local/share/pipx", ".local/pipx", ".local/share/pnpm", ".local/share/mise", ".local/share/fnm", ".local/share/gem",
	".cargo", ".rustup", ".nvm", ".fnm", ".volta", ".asdf", ".pyenv", ".rbenv", ".bun", ".deno", ".sdkman", ".ghcup", ".juliaup", ".julia/juliaup", ".julia/bin", ".julia/packages", ".julia/artifacts", ".julia/compiled", ".julia/registries", ".npm-global", "go/bin", "go/pkg",
	".nix-profile", ".local/state/nix", ".conda", ".mamba", "miniconda3", "miniforge3", "mambaforge", "anaconda3", ".m2/repository", ".gradle/caches", "Library/Python", "Library/pnpm",
];
/** Folders of dependencies, which a second work tree often links to instead of installing them again. */
const DEPENDENCIES: readonly string[] = ["node_modules", ".venv", "venv"];

/** A place by the path that names it and the real one it leads to. */
export interface Place { readonly named: string; readonly real: string }

export interface Reach {
	/** The folders and files of the user's that it may read, as they were named. */
	readonly work: readonly string[];
	/** Git data elsewhere that only these folders' own files name, so that it is not one of the places (reach-git.ts). */
	readonly claimed: readonly string[];
	/** What git in its shell gets of the user's settings. */
	readonly git: GitSettings;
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
function besides(folder: string): GitData {
	if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) return { dirs: [], claimed: [] };
	const git = gitDataOf(folder);
	return { dirs: [...git.dirs, ...linkedDependencies(folder)], claimed: git.claimed };
}

/** The repository that `cwd` is in, also through a link, or `cwd` itself; nothing when that would be the home folder. */
function workplace(cwd: string, home: string): string[] {
	// A link in one repository can lead into another, which is then the one that git works in.
	const place = [workTree(cwd), workTree(realTarget(cwd)), cwd].find((folder) => folder !== undefined && !isWide(folder, home) && within(realTarget(folder), realTarget(cwd)));
	if (place === undefined) return [];
	return within(place, cwd) ? [place] : [place, cwd];
}

/** What the web tools save for an agent to read: long pages, PDF texts, cloned repositories. */
export const savedPages = (): string[] => [join(mediaHome(), "full-text"), join(tmpdir(), "pi-web-pdf"), "/tmp/pi-github-repos"];

/** How long one look at the folders serves: a swarm's workers read many files a second. */
const LOOK_MS = 1_000;

/** The places that an agent may read: its folders are looked up now, and which of all places are there while it works. */
export function reachOf({ cwd, worktree, read = [cwd], home = homedir() }: ReachInput, now: () => number = Date.now): Reach {
	const work = [...new Set([...read.flatMap((path) => (path === cwd ? workplace(cwd, home) : [path])), ...(worktree ? [worktree] : [])])];
	const beside = work.map(besides), git = gitSettings(home);
	const paths = [...work, ...git.files, ...beside.flatMap(({ dirs }) => dirs), ...SYSTEM, ...KERNEL, ...TOOLCHAINS.map((path) => join(home, path))];
	const there = (all: readonly string[]): Place[] => all.filter((path) => existsSync(path)).map(placeOf);
	let last: { at: number; places: readonly Place[] } | undefined;
	const places = (): readonly Place[] => {
		const at = now();
		if (!last || Math.abs(at - last.at) >= LOOK_MS) last = { at, places: there(paths) };
		// A page is read right after it was saved.
		return [...last.places, ...there(savedPages())];
	};
	return { work, git, claimed: beside.flatMap(({ claimed }) => claimed).filter((path) => !inReach(places(), path)), now: places };
}

/** Whether the real path `target` is in one of the places. */
export const inReach = (places: readonly Place[], target: string): boolean => places.some(({ real }) => within(real, target));

/** Pi's file for the whole output of a long command. Only the agent that ran it was told the name, which no one can guess. */
const LONG_OUTPUT = /^pi-(?:bash|output)-[0-9a-f]{16}\.log$/;
export const isLongOutput = (target: string): boolean => LONG_OUTPUT.test(basename(target)) && dirname(target) === realTarget(tmpdir());

const inside = (dir: string, path: string): boolean => path === dir || path.startsWith(`${dir}${sep}`);

/**
 * bwrap arguments that show a shell only `places`, read-only. Each is there
 * once, under its real path, and a name that leads to it is a link, as outside:
 * so what covers a login in it (bwrapHiding) covers it by every name. A path
 * in a folder that is shown is there with it. The kernel's folders and /tmp
 * are the sandbox's own.
 */
export function bwrapReach(places: readonly Place[]): string[] {
	const own = (path: string): boolean => path === "/tmp" || KERNEL.some((dir) => inside(dir, path));
	const shown = places.filter(({ named, real }) => !own(named) && !own(real));
	const mounts = outermost(shown.map(({ real }) => real));
	const links = new Map(shown.filter(({ named, real }) => named !== real).map(({ named, real }) => [named, real]));
	const names = outermost([...links.keys()]).filter((named) => !mounts.some((dir) => inside(dir, named)));
	return [...mounts.flatMap((path) => ["--ro-bind", path, path]), ...names.flatMap((named) => ["--symlink", links.get(named) ?? named, named])];
}

/** `paths` without those that lie in another one, each once. */
const outermost = (paths: readonly string[]): string[] => {
	const all = [...new Set(paths)];
	return all.filter((path) => !all.some((other) => other !== path && inside(other, path)));
};
