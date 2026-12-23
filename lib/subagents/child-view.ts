/**
 * What each child of this session can read: which paths are hidden from it
 * (hidden.ts), whether the user's logins are among them (secrets.ts), and for
 * a swarm worker with the web tools the only places that it reads (reach.ts).
 */
import { readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { ReadResources } from "./stamp.ts";
import type { AgentRecord } from "./types.ts";
import { type HiddenPaths, withReach, withSecrets } from "./hidden.ts";
import { type Place, placeOf, type Reach, reachOf, shownPath } from "./reach.ts";
import { hidesSecrets, type Logins, workOf } from "./secrets.ts";
import { privateInSkill } from "./skill-files.ts";
import type { Hiding } from "./sandbox.ts";
import { errorCode, realTarget, within } from "./worktree.ts";

/** What a child's launch adds: the skills that its instructions list, and who hears what else it asked for. */
export interface ChildSide {
	skills(): readonly Place[];
	outside(path: string): void;
}

export interface ChildView {
	/** What the child may not read; undefined hides nothing. */
	hidden(record: AgentRecord, side?: ChildSide): HiddenPaths | undefined;
	/** The user's folders and files that it reads, for its instructions; undefined when it may read all that is not hidden. */
	reads(record: AgentRecord): readonly string[] | undefined;
}

export interface ViewInputs {
	/** Where main works. */
	readonly cwd: string;
	readonly logins: Logins;
	/** Other agents' sessions and main's, when they are hidden. */
	readonly sessions?: ((record: AgentRecord) => HiddenPaths) | undefined;
	readonly get: (name: string) => AgentRecord | undefined;
}

/**
 * Whether the agent reads only some places: a page can mislead it, and an
 * address can carry out what it read. A script can also name what its workers
 * without the web read. The host takes no team that knows neither field (HOST_VERSION).
 */
const isNarrow = (record: AgentRecord): boolean => record.swarm !== undefined && (record.swarmWeb === true || record.swarmRead !== undefined);

export function childView({ cwd, logins, sessions, get }: ViewInputs): ChildView {
	// A run's workers read the same places; each look at a repository asks git.
	const known = new Map<string, Reach>();
	const reach = (record: AgentRecord): Reach => {
		const key = JSON.stringify([record.swarmRead, record.worktree?.path]);
		const found = known.get(key) ?? reachOf({ cwd, ...(record.swarmRead ? { read: record.swarmRead } : {}), ...(record.worktree ? { worktree: record.worktree.path } : {}) });
		known.set(key, found);
		return found;
	};
	return {
		hidden(record, side) {
			const hidden = sessions?.(record);
			if (!hidesSecrets(record, get)) return hidden;
			const works = [cwd, ...workOf(record, get)];
			const safe = withSecrets(hidden, () => logins(works));
			if (!isNarrow(record)) return safe;
			const places = reach(record);
			if (side) {
				const work = places.work.map(realTarget);
				const inSkills = (): Hiding[] => side.skills().filter(({ real }) => !work.some((folder) => within(folder, real))).map(({ real }) => carveWork(privateInSkill(real), work));
				return withReach(withSecrets(hidden, () => together([logins(works), ...inSkills()])), { ...places, now: () => [...places.now(), ...side.skills()] }, side.outside);
			}
			return withReach(safe, places);
		},
		reads: (record) => (isNarrow(record) ? reach(record).work.map((path) => shownPath(path)) : undefined),
	};
}

/** Keeps the session's own work folders readable while hiding sibling entries inside an ignored ancestor folder. */
function carveWork(hiding: Hiding, work: readonly string[]): Hiding {
	const dirs: string[] = [];
	const files: string[] = hiding.files.filter((file) => !work.some((folder) => within(folder, file) || within(folder, realTarget(file))));
	const seen = new Set<string>();
	const expand = (dir: string): void => {
		if (seen.has(dir)) return;
		seen.add(dir);
		let entries;
		try { entries = readdirSync(dir, { withFileTypes: true }); } catch (error) {
			if (["ENOENT", "EACCES", "ENOTDIR", "ELOOP"].includes(errorCode(error) ?? "")) return;
			throw error;
		}
		for (const entry of entries) {
			const child = join(dir, entry.name);
			const real = realTarget(child);
			if (work.some((folder) => within(folder, real))) continue;
			const isDirectory = entry.isDirectory() || (entry.isSymbolicLink() && statSync(child, { throwIfNoEntry: false })?.isDirectory() === true);
			if (isDirectory && work.some((folder) => within(real, folder))) {
				expand(real);
				continue;
			}
			(isDirectory ? dirs : files).push(real);
		}
	};
	for (const dir of hiding.dirs) {
		const real = realTarget(dir);
		if (work.some((folder) => within(folder, real))) continue;
		if (work.some((folder) => within(real, folder))) expand(real);
		else dirs.push(dir);
	}
	return { dirs: [...new Set(dirs)], files: [...new Set(files)] };
}

const together = (all: readonly Hiding[]): Hiding => ({ dirs: all.flatMap(({ dirs }) => dirs), files: all.flatMap(({ files }) => files) });

/** Places outside its reach that a child's record keeps. */
const MAX_OUTSIDE = 20;

/** Gives `changed` the list each time a new place comes in. */
export function outsideList(before: readonly string[] = [], changed: (outside: string[]) => void): (path: string) => void {
	let all = before;
	return (path) => {
		if (all.length >= MAX_OUTSIDE || all.includes(path)) return;
		all = [...all, path];
		changed([...all]);
	};
}

/** The skills that the child's instructions list, each a folder with its SKILL.md or one file. */
export const skillPlaces = (loader: Partial<ReadResources>): Place[] =>
	(loader.getSkills?.().skills ?? []).map(({ filePath }) => placeOf(basename(filePath) === "SKILL.md" ? dirname(filePath) : filePath));
