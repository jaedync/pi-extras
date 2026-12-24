/**
 * What a run's workers may read, settled before it starts. With the web tools
 * they read this session's repository or the folders of `read` in meta, and
 * the system (subagents/reach.ts). A script that names a folder they would
 * not see does not start: main adds it to `read`, or says that the workers
 * need none. So no worker finds a file missing that is there.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { inReach, isWide, type Reach, reachOf, shownPath } from "../subagents/reach.ts";
import { namedPlaces, partsIn } from "../subagents/reach-names.ts";
import { realTarget } from "../subagents/worktree.ts";
import type { ParsedScript } from "./script.ts";

export interface Reading {
	/** meta.read as absolute paths, when the script has it. */
	readonly read?: readonly string[];
	/** What the workers read of the user's files, as a person writes it. */
	readonly shown: readonly string[];
	/** What to tell of it in the plan. */
	readonly warnings: readonly string[];
}

export interface ReadingInput {
	readonly script: Pick<ParsedScript, "web" | "read" | "body">;
	readonly args: unknown;
	/** Where main works. */
	readonly cwd: string;
	/** The workers get a VM (swarm.vm), which has no more than some folders: a script that names none means this session's. */
	readonly vm?: boolean;
	readonly home?: string;
}

/** Undefined when the workers read what the user can, without the logins; throws why the run can't start. */
export function readingOf({ script, args, cwd, vm = false, home = homedir() }: ReadingInput): Reading | undefined {
	const settled = settledReach({ script, cwd, vm, home });
	if (!settled) return undefined;
	const { read, reach } = settled;
	const show = (path: string) => shownPath(path, home);
	const list = (paths: readonly string[]) => paths.map(show).join(", ");
	const line = (paths: readonly string[]) => `read: ${JSON.stringify(paths.map((path) => (path === cwd ? "." : show(path))))}`;
	if (!read && isWide(cwd, home)) throw new Error(`This session works in ${show(cwd)}, which is too wide for workers that have the web. Name in meta what they read, for example read: ["~/project"], or read: [] when they need none of the user's files. With web: false they read all of it, without the logins.`);
	const { needed, passing, partial } = named({ script, args, cwd, vm, home }, reach);
	if (!read && needed.length > 0) throw new Error(`The script names ${list(needed)}, outside what its workers read: ${list(reach.work)}. Add what they need to meta: ${line([cwd, ...needed])}. If they need none of it, write ${line([cwd])}.`);
	const claimed = [...new Set(reach.claimed)];
	const foreign = `Git data of ${list(reach.work)} is in ${list(claimed)}, and nothing there names it back`;
	if (!read && claimed.length > 0) throw new Error(`${foreign}: a project from someone else could name any folder. If it is the user's own and the workers need its git history, add it to meta: ${line([cwd, ...claimed])}. If not, write ${line([cwd])}.`);
	const missed = [...needed, ...passing], them = missed.length === 1 ? "it" : "them";
	return {
		...(read ? { read } : {}), shown: reach.work.map(show),
		warnings: [
			...(read?.includes(cwd) && isWide(cwd, home) ? [`this session works in ${show(cwd)}, so "." gives workers nothing to read: name a folder in it`] : []),
			...(claimed.length > 0 ? [`${foreign}, so workers can't read it, and git may miss history there: add it to meta.read if they need it`] : []),
			...(missed.length > 0 ? [`the script names ${list(missed)}, which its workers can't read: add ${them} to meta.read if they need ${them}`] : []),
			...partial.map((folder) => `the script names ${show(folder)}, of which its workers see only ${list(partsIn(reach, folder))}: add what else they need to meta.read`),
		],
	};
}

/** Whether the workers of a run that may start can read `path`. */
export function readerOf({ script, cwd, vm = false, home = homedir() }: Omit<ReadingInput, "args">): (path: string) => boolean {
	const places = settledReach({ script, cwd, vm, home })?.reach.now();
	return (path) => !places || inReach(places, realTarget(path));
}

function settledReach({ script, cwd, vm, home }: Required<Omit<ReadingInput, "args">>): { read: string[] | undefined; reach: Reach } | undefined {
	const given = script.read ?? (vm && !script.web ? ["."] : undefined);
	if (!script.web && !given) return undefined;
	const read = given?.map((path) => absolute(path, cwd, home));
	return { read, reach: reachOf({ cwd, ...(read ? { read } : {}), home }) };
}

/** An arg that is a path and nothing else. */
const WHOLE_PATH = /^(?:~|\.\.?)?\/[^\n]*$/;
const strings = (value: unknown): string[] => (typeof value === "string" ? [value] : value !== null && typeof value === "object" ? Object.values(value).flatMap(strings) : []);
const STATE = /^\/(?:var|run|boot)\//;
/** Workers read the skills that their instructions list, and get told of any other. */
const isSkill = (path: string): boolean => basename(path) === "SKILL.md" || existsSync(join(path, "SKILL.md"));

/**
 * The places outside that a run names: `needed`, in the script or as an arg,
 * and `passing`, which can be mere words. That is a folder at the top of the
 * disk, since `/run` and `/var` are routes and code too, a path of the running
 * system, as in a deploy file, and one in a longer text of the args, such as a log.
 */
function named({ script, args, cwd, home }: Required<ReadingInput>, reach: Reach): { needed: string[]; passing: string[]; partial: readonly string[] } {
	const files = strings(args).filter((text) => WHOLE_PATH.test(text)).map((path) => JSON.stringify(path));
	const { outside, partial } = namedPlaces([script.body, ...files].join("\n"), reach, { cwd, home });
	const texts = args === undefined ? [] : namedPlaces(JSON.stringify(args), reach, { cwd, home }).outside;
	const needed = outside.filter((path) => dirname(path) !== "/" && !STATE.test(path) && !isSkill(path));
	return { needed, partial, passing: [...new Set([...outside, ...texts])].filter((path) => !needed.includes(path) && !isSkill(path)) };
}

/** An entry of meta.read as an absolute path; throws why it can't be one. */
function absolute(path: string, cwd: string, home: string): string {
	const full = path === "~" || path.startsWith("~/") ? join(home, path.slice(1)) : resolve(cwd, path);
	if (!existsSync(full)) throw new Error(`meta.read names ${JSON.stringify(path)}, and ${shownPath(full, home)} does not exist.`);
	// The dot is this session's folder: one that is too wide gives nothing, so a script that runs anywhere can use it.
	if (full !== cwd && isWide(full, home)) throw new Error(`meta.read names ${JSON.stringify(path)}, which holds the whole home folder. Name the folders that the workers need.`);
	return full;
}
