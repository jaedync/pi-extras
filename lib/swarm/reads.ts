/**
 * What a run's workers may read, settled before it starts. With the web tools
 * they read this session's repository or the folders of `read` in meta, and
 * the system (subagents/reach.ts). A script that names a folder they would
 * not see does not start: main adds it to `read`, or says that the workers
 * need none. So no worker finds a file missing that is there.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isWide, reachOf, shownPath } from "../subagents/reach.ts";
import { namedOutside } from "../subagents/reach-names.ts";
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
	readonly home?: string;
}

/** Undefined when the workers read what the user can, without the logins; throws why the run can't start. */
export function readingOf({ script, args, cwd, home = homedir() }: ReadingInput): Reading | undefined {
	if (!script.web && !script.read) return undefined;
	const show = (path: string) => shownPath(path, home);
	const list = (paths: readonly string[]) => paths.map(show).join(", ");
	const line = (paths: readonly string[]) => `read: ${JSON.stringify(paths.map((path) => (path === cwd ? "." : show(path))))}`;
	const read = script.read?.map((path) => absolute(path, cwd, home));
	if (!read && isWide(cwd, home)) throw new Error(`This session works in ${show(cwd)}, which is too wide for workers that have the web. Name in meta what they read, for example read: ["~/project"], or read: [] when they need none of the user's files. With web: false they read all of it, without the logins.`);
	const reach = reachOf({ cwd, ...(read ? { read } : {}), home });
	const outside = namedOutside(`${script.body}\n${args === undefined ? "" : JSON.stringify(args)}`, reach, { cwd, home });
	if (!read && outside.length > 0) throw new Error(`The script names ${list(outside)}, outside what its workers read: ${list(reach.work)}. Add what they need to meta: ${line([cwd, ...outside])}. If they need none of it, write ${line([cwd])}.`);
	const claimed = [...new Set(reach.claimed)];
	const foreign = `Git data of ${list(reach.work)} is in ${list(claimed)}, and nothing there names it back`;
	if (!read && claimed.length > 0) throw new Error(`${foreign}: a project from someone else could name any folder. If it is the user's own and the workers need its git history, add it to meta: ${line([cwd, ...claimed])}. If not, write ${line([cwd])}.`);
	return {
		...(read ? { read } : {}), shown: reach.work.map(show),
		warnings: [
			...(read?.includes(cwd) && isWide(cwd, home) ? [`this session works in ${show(cwd)}, so "." gives workers nothing to read: name a folder in it`] : []),
			...(claimed.length > 0 ? [`${foreign}, so workers can't read it, and git may miss history there: add it to meta.read if they need it`] : []),
			...(outside.length > 0 ? [`the script names ${list(outside)}, which its workers can't read: meta.read does not have ${outside.length === 1 ? "it" : "them"}`] : []),
		],
	};
}

/** An entry of meta.read as an absolute path; throws why it can't be one. */
function absolute(path: string, cwd: string, home: string): string {
	const full = path === "~" || path.startsWith("~/") ? join(home, path.slice(1)) : resolve(cwd, path);
	if (!existsSync(full)) throw new Error(`meta.read names ${JSON.stringify(path)}, and ${shownPath(full, home)} does not exist.`);
	// The dot is this session's folder: one that is too wide gives nothing, so a script that runs anywhere can use it.
	if (full !== cwd && isWide(full, home)) throw new Error(`meta.read names ${JSON.stringify(path)}, which holds the whole home folder. Name the folders that the workers need.`);
	return full;
}
