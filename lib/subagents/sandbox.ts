/**
 * An OS sandbox for a worktree child's bash commands, so a shell command
 * can't write into the parent's checkout any more than an `edit` can. macOS
 * runs each command under sandbox-exec, Linux under bwrap when it is
 * installed; elsewhere commands run unconfined, as before. Every child's bash
 * also gets the paths hidden from subagents (hidden.ts) covered: an empty
 * tmpfs over each folder and /dev/null over each file on Linux, denied reads
 * on macOS. A `readOnlyShell` child's bash runs (on Linux only) with every
 * file read-only, a private /tmp, no network and no view of other processes. A
 * swarm writer's bash runs in that sandbox too, with its worktree writable. A
 * program that runs its own tools for a read-only child (antigravity.ts) runs
 * in that sandbox too, with its own folders and the network.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readlinkSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";
import type { BashSpawnContext } from "@earendil-works/pi-coding-agent";
import type { Worktree } from "./types.ts";
import { bwrapReach, inReach, placeOf, type Reach } from "./reach.ts";
import { unixSocketFilter } from "./seccomp.ts";
import { commonGitDir, realTarget, sourceCheckout, within, worktreeGitDir } from "./worktree.ts";

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const BWRAP = "bwrap";
const PROBE_TIMEOUT_MS = 5_000;
/** The one node_modules entry a worktree child may write: tool caches. The packages, `.bin` shims and package-manager files stay the parent's. */
const CACHE_DIR = join("node_modules", ".cache");
const ARG_VARIABLE = "PI_SUBAGENT_SANDBOX_ARG_";
const COMMAND_VARIABLE = "PI_SUBAGENT_SANDBOX_COMMAND";

export interface Sandbox {
	/** The parent's checkout, named when a write is denied. */
	root: string;
	prefix: Prefix;
}

/** The command that confines the shell and the child's own command after it, made for each command: hidden files come and go while a child works. */
export type Prefix = () => readonly string[];

/** Every checkout the worktree at `path` was made from, nearest first: a nested worktree protects its parent's worktree and main's checkout. */
export function protectedRoots(path: string): string[] {
	const root = sourceCheckout(path);
	return root === undefined ? [] : [root, ...protectedRoots(root)];
}

/**
 * What commits in a worktree write in its repository's git data, which lives
 * in the parent's checkout. The hooks, config, info/ and the other branches stay read-only.
 */
export interface GitWrites {
	/** Written as a whole: the worktree's own git folder and the shared object store. */
	readonly trees: readonly string[];
	/** Its branch's ref and reflog, each replaced through a lock file beside it, in a folder git may have to make again. */
	readonly files: readonly string[];
	/**
	 * Files in the trees above that stay read-only: the worktree's `config.worktree`, which git reads as config,
	 * also for main's git commands, when the repository turns on extensions.worktreeConfig (git sparse-checkout does).
	 */
	readonly readOnly: readonly string[];
}

export const NO_GIT_WRITES: GitWrites = { trees: [], files: [], readOnly: [] };

/** What a child's bash may not read (hidden.ts), as real paths. */
export interface Hiding {
	readonly dirs: readonly string[];
	readonly files: readonly string[];
	/** A read-only shell sees these places alone, and of the hidden ones those in them (reach.ts). */
	readonly only?: Reach;
}

export const NO_HIDING: Hiding = { dirs: [], files: [] };

/** The same all the time, or as it is when a command starts. */
export type HidingSource = Hiding | (() => Hiding);
export const hidingNow = (hiding: HidingSource): Hiding => (typeof hiding === "function" ? hiding() : hiding);

/** Seatbelt rules that deny reads of the hidden paths; last, since the last matching rule wins. */
export function seatbeltHiding(hiding: Hiding): string[] {
	return [...hiding.dirs.map((dir) => `(deny file-read* (subpath ${seatbeltString(dir)}))`), ...hiding.files.map((file) => `(deny file-read* (literal ${seatbeltString(file)}))`)];
}

/** What a cover must fit: a folder or a file. Undefined for a path that is missing, out of reach or something else, such as a socket, which holds nothing to read. */
function kindOf(path: string): "folder" | "file" | undefined {
	const found = existsSync(path) ? statSync(path, { throwIfNoEntry: false }) : undefined;
	return found?.isDirectory() ? "folder" : found?.isFile() ? "file" : undefined;
}

/** bwrap arguments that cover the hidden paths that exist, each by what it is now, since a cover that does not fit makes bwrap fail. */
export function bwrapHiding(hiding: Hiding): string[] {
	const found = [...new Set([...hiding.dirs, ...hiding.files])].flatMap((path) => { const kind = kindOf(path); return kind ? [{ path, kind }] : []; });
	const folders = found.filter(({ kind }) => kind === "folder").map(({ path }) => path);
	// A path in a covered folder is gone with it.
	const outermost = found.filter(({ path }) => !folders.some((folder) => path.startsWith(`${folder}${sep}`)));
	return outermost.flatMap(({ path, kind }) => (kind === "folder" ? ["--tmpfs", path] : ["--ro-bind", "/dev/null", path]));
}

/**
 * What git needs to write for `git add`, `git commit` and `git status` in
 * the worktree, read from `root`, its real source checkout; or why it can't
 * be told. The branch comes from the record, not the worktree's HEAD, which
 * the child can move.
 */
export function gitWrites(worktree: Pick<Worktree, "path" | "branch">, root: string): GitWrites | string {
	const common = commonGitDir(root);
	if ("why" in common) return common.why;
	const own = worktreeGitDir(worktree.path, common.dir);
	if ("why" in own) return own.why;
	const ref = join("refs", "heads", worktree.branch);
	return { trees: [own.dir, join(common.dir, "objects")], files: [join(common.dir, ref), join(common.dir, "logs", ref)], readOnly: [join(own.dir, "config.worktree")] };
}

const seatbeltString = (text: string): string => `"${text.replace(/[\\"]/g, "\\$&")}"`;
const regexLiteral = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

const folders = (files: readonly string[]): string[] => [...new Set(files.map((file) => dirname(file)))];

/** Seatbelt's last matching rule wins, so every denial comes before the exceptions. Paths must be resolved: seatbelt matches real paths. */
export function seatbeltProfile(roots: readonly string[], git: GitWrites, hiding: Hiding = NO_HIDING): string {
	const denials = roots.map((root) => `(deny file-write* (subpath ${seatbeltString(root)}))`);
	const exceptions = [
		...git.trees.map((tree) => `(allow file-write* (subpath ${seatbeltString(tree)}))`),
		...git.files.map((file) => `(allow file-write* (regex ${seatbeltString(`^${regexLiteral(file)}(\\.lock)?$`)}))`),
		// Only the folder itself, so git can make it again after `git pack-refs` removed it; nothing in it beyond the files above.
		...folders(git.files).map((folder) => `(allow file-write* (literal ${seatbeltString(folder)}))`),
		...roots.map((root) => `(allow file-write* (subpath ${seatbeltString(join(root, CACHE_DIR))}))`),
		// After the allows, which it narrows.
		...git.readOnly.map((file) => `(deny file-write* (literal ${seatbeltString(file)}))`),
		...seatbeltHiding(hiding),
	];
	return ["(version 1)", "(allow default)", ...denials, ...exceptions].join("\n");
}

/**
 * bwrap binds need existing paths. A bind over a file would make git's rename
 * of the lock file onto it fail, so the branch's ref and reflog folders are
 * bound whole: there, a child can also move another subagent's branch. Main
 * makes them first, since `git pack-refs` or gc can remove them.
 */
export function bwrapPrefix(roots: readonly string[], git: GitWrites, hiding: Hiding = NO_HIDING): string[] {
	for (const folder of folders(git.files)) mkdirSync(folder, { recursive: true });
	// A read-only bind needs a file to bind; an empty config changes nothing for git.
	for (const file of git.readOnly) if (!existsSync(file)) writeFileSync(file, "", { flag: "wx" });
	const writable = [...git.trees, ...folders(git.files), ...roots.map((root) => join(root, CACHE_DIR))].filter((path) => existsSync(path));
	return [BWRAP, "--dev-bind", "/", "/", ...roots.flatMap((root) => ["--ro-bind", root, root]), ...writable.flatMap((path) => ["--bind", path, path]),
		...git.readOnly.flatMap((file) => ["--ro-bind", file, file]), ...bwrapHiding(hiding)];
}

const onPath = (name: string): boolean => (process.env.PATH ?? "").split(delimiter).some((dir) => dir !== "" && existsSync(join(dir, name)));

/** What a sandbox runs with to hide what it is given. */
type Confinement = (hiding: Hiding) => string[];

function confinement(roots: readonly string[], git: () => GitWrites): Confinement | undefined {
	if (process.platform === "darwin" && existsSync(SANDBOX_EXEC)) {
		const writes = git();
		return (hiding) => [SANDBOX_EXEC, "-p", seatbeltProfile(roots, writes, hiding)];
	}
	if (process.platform !== "linux" || !onPath(BWRAP)) return undefined;
	const base = bwrapPrefix(roots, git());
	return (hiding) => [...base, ...bwrapHiding(hiding)];
}

/** The prefix that only hides paths, for a child with no worktree; undefined where no sandbox tool is available. */
export function hidingPrefix(hiding: Hiding, platform: NodeJS.Platform = process.platform): string[] | undefined {
	if (platform === "darwin") return existsSync(SANDBOX_EXEC) ? [SANDBOX_EXEC, "-p", ["(version 1)", "(allow default)", ...seatbeltHiding(hiding)].join("\n")] : undefined;
	if (platform === "linux") return onPath(BWRAP) ? [BWRAP, "--dev-bind", "/", "/", ...bwrapHiding(hiding)] : undefined;
	return undefined;
}

/** The bwrap arguments of a read-only shell, before the hidden paths; each command gets a fresh /tmp. */
const READ_ONLY_BWRAP = ["--dev", "/dev", "--unshare-pid", "--unshare-ipc", "--proc", "/proc", "--tmpfs", "/tmp",
	// git status and diff refresh the index when they can take its lock; this tells them not to try.
	"--unshare-net", "--die-with-parent", "--setenv", "GIT_OPTIONAL_LOCKS", "0",
	// Main's TMPDIR, if it has one, is read-only here; the fresh /tmp is the only place that takes writes.
	"--setenv", "TMPDIR", "/tmp"];
/** A program keeps the network: it talks to its own model. */
const readOnlyBwrap = (program?: ProgramNeeds): readonly string[] => (program ? READ_ONLY_BWRAP.filter((arg) => arg !== "--unshare-net") : READ_ONLY_BWRAP);

/** What a program needs that runs in the read-only view as a whole, beside its command's needs. The folders are real paths that exist. */
export interface ProgramNeeds {
	/** Files and folders that it must see. */
	readonly read: readonly string[];
	/** Its own folders: it can write there, but its changes stay in memory and end with it. */
	readonly scratch: readonly string[];
	/** The folders whose changes stay. */
	readonly kept: readonly string[];
}

/** What the shell of a swarm writer may write, in the read-only view: real paths. */
export interface WriterNeeds {
	readonly worktree: string;
	/** Tool caches of the checkouts that its node_modules links into: it gets an empty one of its own for each command. */
	readonly caches: readonly string[];
}

export function writerNeeds(worktree: Pick<Worktree, "path">): WriterNeeds {
	const roots = protectedRoots(worktree.path).filter((root) => existsSync(root));
	return { worktree: realpathSync(worktree.path), caches: roots.map((root) => join(realpathSync(root), CACHE_DIR)) };
}

/** The mounts that let a writer write: its worktree, but not the `.git` file that says where its git data is. */
function writerMounts({ worktree, caches }: WriterNeeds): string[] {
	const git = join(worktree, ".git");
	return ["--bind", worktree, worktree, "--ro-bind", git, git, ...caches.filter((cache) => kindOf(cache) === "folder").flatMap((cache) => ["--tmpfs", cache])];
}

/** With more entries than this, a folder gets covers over its hidden files in place of one bind for each other entry. */
const MAX_BINDS = 1_000;

/**
 * Hides paths from a program that runs for long. A cover (bwrapHiding) goes
 * away when another program replaces the file under it by a rename, as each
 * renewal of a login does. So each folder that holds a hidden path is made
 * again without it, from the other entries that it has now.
 */
function lastingHiding({ dirs, files }: Hiding): { readonly mounts: string[]; readonly readOnly: string[] } {
	const hidden = new Set([...dirs, ...files]);
	const listed = (folder: string) => {
		if (folder === "/" || folder === "/tmp" || dirs.some((dir) => within(dir, folder)) || !statSync(folder, { throwIfNoEntry: false })?.isDirectory()) return [];
		const entries = readdirSync(folder, { withFileTypes: true });
		return entries.length > MAX_BINDS ? [] : [{ folder, entries }];
	};
	// The outer folder first: its new mount would cover those in it.
	const made = [...new Set([...hidden].map((path) => dirname(path)))].sort().flatMap(listed);
	const mounts = made.flatMap(({ folder, entries }) => ["--tmpfs", folder, ...entries.flatMap((entry) => {
		const path = join(folder, entry.name);
		if (hidden.has(path)) return [];
		if (entry.isSymbolicLink()) return ["--symlink", readlinkSync(path), path];
		// An entry can go away before bwrap comes to it.
		return entry.isDirectory() || entry.isFile() ? ["--ro-bind-try", path, path] : [];
	})]);
	const left = (paths: readonly string[]) => paths.filter((path) => !made.some(({ folder }) => folder === dirname(path)));
	return { mounts: [...mounts, ...bwrapHiding({ dirs: left(dirs), files: left(files) })], readOnly: made.flatMap(({ folder }) => ["--remount-ro", folder]) };
}

/** The mounts of a program in its view: what it may not see, then its own folders, and in those again what it may not see. */
function programView({ scratch, kept }: ProgramNeeds, hiding: Hiding, seen: Hiding = hiding): string[] {
	const own = (path: string): boolean => scratch.some((folder) => within(folder, path));
	const { mounts, readOnly } = lastingHiding({ dirs: seen.dirs.filter((dir) => !own(dir)), files: seen.files.filter((file) => !own(file)) });
	return [...mounts, ...scratch.flatMap((folder) => ["--overlay-src", folder, "--tmp-overlay", folder]), ...kept.flatMap((folder) => ["--bind", folder, folder]),
		// A cover on an overlay stays when the file below it is replaced.
		...bwrapHiding({ dirs: hiding.dirs.filter(own), files: hiding.files.filter(own) }), ...readOnly];
}

/**
 * The fresh /tmp would hide a working folder under /tmp, so the top folder
 * of `cwd` there is bound back, read-only, with the git data above `cwd`.
 */
function keptUnderTmp(cwd: string | undefined): string[] {
	const top = cwd?.match(/^\/tmp\/[^/]+/)?.[0];
	return top && existsSync(top) ? ["--ro-bind", top, top] : [];
}

/** Each byte as a printf octal escape, so the filter travels in the command line itself: no file that another child could change. */
const printfBytes = (bytes: Buffer): string => [...bytes].map((byte) => `\\${byte.toString(8).padStart(3, "0")}`).join("");

/**
 * The prefix of a read-only shell in `cwd`, or undefined where no sandbox
 * runs: Linux with bwrap and a seccomp filter for this architecture
 * (seccomp.ts). A shell pipes the filter into bwrap on descriptor 3 and
 * keeps its own stdin for the command. macOS has none yet: sandbox-exec with
 * `(allow default)` leaves Mach and XPC services, which can write for it.
 */
export function readOnlyShellPrefix(hiding: Hiding, platform: NodeJS.Platform = process.platform, cwd?: string, arch: string = process.arch, program?: ProgramNeeds, writer?: WriterNeeds): string[] | undefined {
	if (platform !== "linux" || !onPath(BWRAP)) return undefined;
	const filter = unixSocketFilter(arch);
	if (!filter) return undefined;
	// Before the hidden paths, which stay hidden in what it writes.
	const writes = writer ? writerMounts(writer) : [];
	const view = hiding.only ? onlyView(hiding, hiding.only, writes, program)
		: ["--ro-bind", "/", "/", ...readOnlyBwrap(program), ...[cwd, ...(program?.read ?? [])].flatMap(keptUnderTmp), ...writes, ...(program ? programView(program, hiding) : bwrapHiding(hiding))];
	return ["/bin/sh", "-c", `exec 4<&0; printf '${printfBytes(filter)}' | { exec "$0" "$@" 3<&0 0<&4 4<&-; }`, BWRAP, "--seccomp", "3", ...view];
}

/** A shell that sees some places alone: the root is empty but for them, and read-only once they are there. */
function onlyView({ dirs, files }: Hiding, only: Reach, writes: readonly string[], program?: ProgramNeeds): string[] {
	// A place in a hidden folder is hidden with it, as for the read tools.
	const places = [...only.now(), ...(program?.read ?? []).map(placeOf)].filter(({ real }) => !files.includes(real) && !dirs.some((dir) => within(dir, real)));
	const seen = (paths: readonly string[]) => paths.filter((path) => inReach(places, path));
	const git = Object.entries(only.git.env).flatMap(([name, value]) => ["--setenv", name, value]);
	const hiding = { dirs: seen(dirs), files: seen(files) };
	return [...readOnlyBwrap(program), ...git, ...bwrapReach(places), ...writes, ...(program ? programView(program, { dirs, files }, hiding) : bwrapHiding(hiding)), "--remount-ro", "/"];
}

function readOnlyShellMissing(): string {
	if (process.platform === "darwin") return "macOS has no sandbox for it yet: sandbox-exec can't keep a shell from asking system services to write.";
	if (process.platform !== "linux") return `No sandbox tool is known for ${process.platform}.`;
	return onPath(BWRAP) ? `No seccomp filter is known for ${process.arch}.` : "bwrap is not installed.";
}

/** Tools that failed once (Pi itself sandboxed, user namespaces off) aren't tried or reported again in this process. */
const broken = new Set<string>();

function probe(prefix: readonly string[]): string | undefined {
	try {
		execFileSync(prefix[0]!, [...prefix.slice(1), "true"], { stdio: ["ignore", "ignore", "pipe"], timeout: PROBE_TIMEOUT_MS });
		return undefined;
	} catch (error) {
		const detail = String((error as { stderr?: unknown }).stderr || (error as Error).message).replace(/\s+/g, " ").trim().slice(0, 200);
		return `${prefix[0]} failed: ${detail}`;
	}
}

/**
 * The sandbox for bash in `worktree`, or undefined where none is available.
 * `onUnavailable` hears once why an installed sandbox tool failed;
 * `onNoGit` why the sandbox keeps all git data read-only, so commits fail.
 */
export function sandboxFor(worktree: Pick<Worktree, "path" | "branch">, onUnavailable?: (why: string) => void, onNoGit?: (why: string) => void, hiding: HidingSource = NO_HIDING): Sandbox | undefined {
	const roots = protectedRoots(worktree.path).filter((root) => existsSync(root)).map((root) => realpathSync(root));
	const git = (): GitWrites => {
		// The first checkout, not a parent worktree, whose .git the parent child can write.
		const found = gitWrites(worktree, roots.at(-1)!);
		if (typeof found !== "string") return found;
		onNoGit?.(found);
		return NO_GIT_WRITES;
	};
	const confined = roots.length > 0 ? confinement(roots, git) : undefined;
	if (!confined || !works(confined(NO_HIDING), onUnavailable)) return undefined;
	return { root: roots[0]!, prefix: () => confined(hidingNow(hiding)) };
}

/**
 * Whether the sandbox tool of `prefix` runs here; the first failure is told
 * once and the tool is not tried again. Asked with nothing hidden: a hidden
 * path that the tool can't cover fails a command, not every later child's shell. `key` keeps apart the uses that need
 * more of the tool: bwrap can hide paths where it can't take the network away.
 */
function works(prefix: readonly string[], onUnavailable?: (why: string) => void, key = prefix[0]!): boolean {
	if (broken.has(key)) return false;
	const failure = probe(prefix);
	if (failure === undefined) return true;
	broken.add(key);
	onUnavailable?.(failure);
	return false;
}

/**
 * The prefix that hides paths from the bash of a child with no worktree, or
 * undefined where no sandbox tool runs; `onUnavailable` hears once why one failed.
 */
export function hidingFor(hiding: HidingSource, onUnavailable?: (why: string) => void): Prefix | undefined {
	const { dirs, files } = hidingNow(hiding);
	if (dirs.length === 0 && files.length === 0) return undefined;
	const bare = hidingPrefix(NO_HIDING);
	return bare && works(bare, onUnavailable) ? () => hidingPrefix(hidingNow(hiding)) ?? bare : undefined;
}

/**
 * The prefix of a read-only shell, or undefined where no sandbox runs; then
 * `onUnavailable` hears why, once if a tool failed. With `worktree` it is a
 * swarm writer's, which writes that worktree and nothing else.
 */
export function readOnlyShellFor(hiding: HidingSource, onUnavailable?: (why: string) => void, cwd?: string, worktree?: Pick<Worktree, "path">): Prefix | undefined {
	const place = cwd && existsSync(cwd) ? realpathSync(cwd) : cwd;
	const bare = readOnlyShellPrefix(NO_HIDING, process.platform, place);
	if (!bare) {
		onUnavailable?.(readOnlyShellMissing());
		return undefined;
	}
	if (broken.has(READ_ONLY_KEY)) { onUnavailable?.(`${bare[0]} failed before.`); return undefined; }
	const writer = worktree && writerNeeds(worktree);
	return works(bare, onUnavailable, READ_ONLY_KEY) ? () => readOnlyShellPrefix(hidingNow(hiding), process.platform, place, process.arch, undefined, writer) ?? bare : undefined;
}

/** Why a read-only shell can't run here, or undefined when it can; for the spawn, before a child starts. */
export function readOnlyShellProblem(): string | undefined {
	let why: string | undefined;
	return readOnlyShellFor(NO_HIDING, (reason) => { why = reason; }) ? undefined : why ?? "The sandbox tool failed.";
}

const READ_ONLY_KEY = "read-only shell";

/** The command that a program runs under to be read-only; it throws where none does (readOnlyProgramProblem). */
export function readOnlyProgramPrefix(program: ProgramNeeds, hiding: Hiding, cwd: string): string[] {
	const prefix = readOnlyShellPrefix(hiding, process.platform, realTarget(cwd), process.arch, program);
	if (!prefix) throw new Error(readOnlyShellMissing());
	return prefix;
}

/**
 * Why a program can't run read-only here, or undefined when it can. Its overlays need more of bwrap and the kernel than a shell
 * does, so one is tried: over agy's folder, the one that needs it, or where that is missing over one that each Linux has.
 */
export function readOnlyProgramProblem(): string | undefined {
	const tried = [join(homedir(), ".gemini"), "/usr"].filter((folder) => existsSync(folder)).slice(0, 1).map(realTarget);
	const bare = readOnlyShellPrefix(NO_HIDING, process.platform, undefined, process.arch, { read: [], scratch: tried, kept: [] });
	if (!bare) return readOnlyShellMissing();
	let why: string | undefined;
	return works(bare, (reason) => { why = reason; }, "read-only program") ? undefined : why ?? "The sandbox tool failed before.";
}

/**
 * A spawn hook that runs the command under `prefix`. The prefix and the
 * command travel in environment variables, so the shell line is fixed text
 * with nothing to quote, and the variables are gone before the command runs.
 * `$0` is the shell Pi started, which then runs the child's own command.
 */
export function confine(prefix: Prefix): (context: BashSpawnContext) => BashSpawnContext {
	return (context) => {
		const args = prefix();
		const names = args.map((_, index) => `${ARG_VARIABLE}${index}`);
		const command = names.length <= 64
			? `set -- ${names.map((name) => `"$${name}"`).join(" ")} "$0" -c "$${COMMAND_VARIABLE}"; unset ${[...names, COMMAND_VARIABLE].join(" ")}; exec "$@"`
			: `_n=${names.length}; _i=0; set --; while [ "$_i" -lt "$_n" ]; do eval "_v=\\\${${ARG_VARIABLE}$_i}"; set -- "$@" "$_v"; unset "${ARG_VARIABLE}$_i"; _i=$((_i + 1)); done; set -- "$@" "$0" -c "$${COMMAND_VARIABLE}"; unset _n _i _v ${COMMAND_VARIABLE}; exec "$@"`;
		return {
			...context,
			command,
			env: { ...context.env, ...Object.fromEntries(names.map((name, index) => [name, args[index]])), [COMMAND_VARIABLE]: context.command },
		};
	};
}

const DENIED_WRITE = /Operation not permitted|Read-only file system/;

/** The line a command's result gets when its output shows the sandbox denied a write, whatever its exit code. */
export function deniedWriteNote(sandbox: Sandbox, output: string): string | undefined {
	if (!DENIED_WRITE.test(output)) return undefined;
	return `Writes outside your worktree are blocked. ${sandbox.root} is your parent's checkout, and node_modules links into it. Change files only in your worktree, or tell your parent what to change there.`;
}
