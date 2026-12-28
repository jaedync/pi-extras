/**
 * What a child may not read: every subagent's sessions and reports, main's
 * session, and for a swarm worker or a read-only shell the user's logins
 * (secrets.ts). An agent asked for an independent opinion must not read the
 * work of the agents beside it, and no child needs main's whole transcript.
 * Its own files, its subagents' and the reports it was given stay readable.
 * A swarm worker with the web tools reads only what its work needs (reach.ts).
 *
 * Pi's read, grep, find and ls tools are checked before and after they run
 * (child.ts), so a symlink made between the two can't take a read past the
 * check. So is a local file that a call gives a fetch tool in place of an
 * address (fetch-address.ts). A child's bash runs with the folder covered by
 * an empty tmpfs where a sandbox tool is available (sandbox.ts).
 */
import { existsSync } from "node:fs";
import { resolve, sep } from "node:path";
import { PI_READ_TOOLS } from "./allowlist.ts";
import type { HostTeam } from "./contract.ts";
import { addressesOf, asUrl, localPaths, spacedAlike } from "./fetch-address.ts";
import { inReach, isLongOutput, type Reach, shownPath } from "./reach.ts";
import type { Hiding } from "./sandbox.ts";
import type { AgentRecord } from "./types.ts";
import { realTarget, toolPlaces } from "./worktree.ts";

/** The tools whose `path` is checked. */
export const HIDDEN_READ_TOOLS: ReadonlySet<string> = new Set(PI_READ_TOOLS);
/** The tools that read everything under their path, so a path that holds a hidden one is refused too. */
const SEARCH_TOOLS: ReadonlySet<string> = new Set(["grep", "find"]);

export interface HiddenPaths {
	/** Real paths of the folders a child may not read. */
	readonly dirs: readonly string[];
	/** Real paths of single files a child may not read. */
	readonly files: readonly string[];
	/** Whether the child may read the real path `path` in a hidden folder: its own files, its subagents', the reports given to it. */
	readable(path: string): boolean;
	/** The user's logins, keys and histories as they are now, for an agent that has no use for them. */
	secrets?(): Hiding;
	/** The only places that the child may read beside its own files; unset, it may read all that is not hidden. */
	readonly only?: Reach;
	/** Whether a read tool's path names a place on a machine of the agent's own (swarm-vm/place.ts), where nothing of the host is. */
	apart?(path: string): boolean;
	/** Hears of each existing place outside them that the child asked for. */
	outside?(path: string): void;
}

export const NOTHING_HIDDEN: HiddenPaths = { dirs: [], files: [], readable: () => true };

/** What `hidden` hides, and the user's logins. */
export function withSecrets(hidden: HiddenPaths | undefined, secrets: () => Hiding): HiddenPaths {
	return { ...(hidden ?? NOTHING_HIDDEN), secrets };
}

/** What `hidden` hides, and everything outside `only`. */
export function withReach(hidden: HiddenPaths | undefined, only: Reach, outside?: (path: string) => void): HiddenPaths {
	return { ...(hidden ?? NOTHING_HIDDEN), only, ...(outside ? { outside } : {}) };
}

/** All of it, for a sandbox that covers it whole. */
export function covered(hidden: HiddenPaths): Hiding {
	const logins = hidden.secrets?.();
	return { dirs: [...hidden.dirs, ...(logins?.dirs ?? [])], files: [...hidden.files, ...(logins?.files ?? [])], ...(hidden.only ? { only: hidden.only } : {}) };
}

/**
 * A program's folder in Linux's /proc, without the parts that tell only about
 * the machine: its `environ` can hold logins, Pi's own among them, and the read
 * tools run in Pi. A sandboxed shell has a /proc of its own.
 */
const PROGRAM = /^\/proc\/(?:\d+|self|thread-self)(?:\/(?!(?:cgroup|io|limits|mountinfo|mounts|net|stat|statm|status)(?:\/|$))|$)/;
const PROGRAMS = "/proc";

const loginsOf = (hidden: HiddenPaths): readonly string[] => {
	const logins = hidden.secrets?.();
	return logins ? [...logins.dirs, ...logins.files] : [];
};

const within = (path: string, dir: string): boolean => path === dir || path.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`);

/**
 * Why a call may not have the local file that it gives a tool in place of an
 * address: pi-web-access's `fetch_content` reads films and PDFs from the disk,
 * from Pi's own folder. A place that the address only may mean, such as
 * `example.com/a` in the child's folder, is held to what is hidden; to the
 * places that a narrow child reads only when it is there.
 */
function hiddenFile(hidden: HiddenPaths, input: unknown, cwd: string): string | undefined {
	const addresses = addressesOf(input);
	if (addresses.length === 0) return undefined;
	const logins = loginsOf(hidden);
	const { only: _only, ...anywhere } = hidden;
	const reasonFor = (address: string, place: string, sure: boolean) => hiddenPath(sure || existsSync(place) ? hidden : anywhere, logins, place, asUrl(address));
	// The path as written too: Pi's file tools make its spaces plain, and a fetch tool does not.
	const placesFrom = (folder: string, path: string, sure: boolean) => [resolve(folder, path), ...toolPlaces(folder, path)].map((place) => ({ place, sure }));
	return addresses.flatMap((address) => {
		const named = localPaths(address).flatMap(({ path, sure }) => [...placesFrom(cwd, path, sure), ...placesFrom(process.cwd(), path, false)]);
		const alike = spacedAlike(named.map(({ place }) => place)).map((place) => ({ place, sure: false }));
		return [...named, ...alike].map(({ place, sure }) => reasonFor(address, place, sure));
	}).find((reason) => reason !== undefined);
}

/** Why the child may not run `tool` with `input` from `cwd`, or undefined when it may. */
export function hiddenReason(hidden: HiddenPaths, tool: string, input: unknown, cwd: string): string | undefined {
	if (!HIDDEN_READ_TOOLS.has(tool)) return hiddenFile(hidden, input, cwd);
	const raw = (input as { path?: unknown } | undefined)?.path;
	// A malformed path fails in the tool itself.
	if (raw !== undefined && typeof raw !== "string") return undefined;
	const shown = raw ?? ".";
	if (hidden.apart?.(shown)) return undefined;
	const logins = loginsOf(hidden);
	for (const place of toolPlaces(cwd, shown)) {
		const target = realTarget(place);
		const refused = hiddenPath(hidden, logins, place, shown);
		if (refused) return refused;
		if (!SEARCH_TOOLS.has(tool)) continue;
		if (hidden.dirs.some((dir) => within(dir, target) && dir !== target && existsSync(dir))) return `${shown} holds a folder hidden from subagents (other agents' sessions and reports). Search a narrower folder.`;
		if (hidden.files.some((file) => within(file, target))) return `${shown} holds a file hidden from subagents (main's session). Search a narrower folder.`;
		if (hidden.secrets && within(PROGRAMS, target)) return `${shown} holds the environment of other programs, which is hidden from you. Search a narrower folder.`;
		if (logins.some((path) => within(path, target) && existsSync(path))) return `${shown} holds logins or keys, which are hidden from you. Search a narrower folder, or use grep in bash if you have it: there they are left out.`;
	}
	return undefined;
}

/** Why the absolute path `place` (shown as `shown`) is hidden from the child, or undefined when it may use it. */
function hiddenPath(hidden: HiddenPaths, logins: readonly string[], place: string, shown: string): string | undefined {
	const target = realTarget(place);
	if (hidden.secrets && [place, target].some((path) => PROGRAM.test(path))) return `${shown} is hidden from you: it shows the environment of other programs, which can hold logins.`;
	if (logins.some((path) => within(target, path))) return `${shown} is hidden from you: it holds logins, keys or a history of commands. If your task needs it, say so in your reply.`;
	const session = hidden.dirs.some((dir) => within(target, dir));
	if (!hidden.files.includes(target) && !(session && !hidden.readable(target))) return session ? undefined : outsideReach(hidden, place, target, shown);
	return `${shown} is hidden from subagents: it holds other agents' sessions and reports, or main's session. Use your own files, your subagents' and the reports you were given; ask your parent for anything else.`;
}

/** Why a child that may read only some places may not read `target`, or undefined when it is in one. */
function outsideReach({ only, outside }: HiddenPaths, place: string, target: string, shown: string): string | undefined {
	if (!only || inReach(only.now(), target) || isLongOutput(target)) return undefined;
	if (existsSync(place)) outside?.(place);
	const may = only.work.length > 0 ? `They read ${only.work.map((path) => shownPath(path)).join(", ")}, the system and its tools` : "They read the system and its tools";
	return `${shown} is outside the folders that this swarm's workers read. ${may}. If your task needs it, say so in your reply, with its path.`;
}

/** Why an `edit` or `write` of `path` from `cwd` is refused: a child may change no file it may not read. */
export function hiddenEdit(hidden: HiddenPaths, path: unknown, cwd: string): string | undefined {
	if (typeof path !== "string") return undefined;
	const logins = loginsOf(hidden);
	for (const place of toolPlaces(cwd, path)) {
		const refused = hiddenPath(hidden, logins, place, path);
		if (refused) return refused;
	}
	return undefined;
}

/** The files of the agent whose session is `sessionFile`: the session itself and each `<base>.<anything>` beside it, such as its run reports. */
export function ownsFile(sessionFile: string, path: string): boolean {
	const real = realTarget(sessionFile);
	return path === real || path.startsWith(`${real.replace(/\.jsonl$/, "")}.`);
}

/**
 * What a child may not read: `folders` (every session's subagent folder, and
 * the index of all sessions that session_log keeps) and main's session file. It may read its own files, those of agents under it,
 * and the reports of the agents it started after, unless it was told not to
 * get them (afterReports: false) or its parent may not read them either: a
 * subagent's `after` can't reach past what its spawner sees. Read from the
 * team at each call, so a subagent it starts later counts.
 */
export function hiddenFrom(folders: readonly string[], mainSession: string | undefined, team: () => Pick<HostTeam, "get" | "list" | "under">): (record: AgentRecord) => HiddenPaths {
	const dirs = folders.map(realTarget);
	const files = mainSession ? [realTarget(mainSession)] : [];
	return (record) => ({
		dirs, files,
		readable(path) {
			const now = team();
			const mayRead = (self: AgentRecord): boolean => {
				const given = self.afterReports === false ? [] : self.after ?? [];
				const parent = now.get(self.parent);
				return now.list().some((other) => other.sessionFile !== undefined && ownsFile(other.sessionFile, path)
					&& (other.name === self.name || now.under(other.name, self.name) || (given.includes(other.name) && (!parent || mayRead(parent)))));
			};
			return mayRead(now.get(record.name) ?? record);
		},
	});
}
