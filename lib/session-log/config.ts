/**
 * The `sessionLog` section of pi-extras.json: `enabled` (default false) and
 * `exclude`. The tool is off until the user turns it on, because it makes a
 * second copy of what they said in every session, which outlives a session
 * file until the next refresh, and because it lets a session read all others.
 */
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { CONFIG_FILE, readSection } from "../extras-config.ts";
import { readJsonObject, UnreadableJsonError } from "../json-file.ts";
import type { Source } from "./refresh.ts";

export const SECTION = "sessionLog";

/** Read at load; a change applies at the next /reload. */
export const isEnabled = (file = CONFIG_FILE): boolean => readSection(SECTION, file).enabled === true;

const real = (path: string): string => (existsSync(path) ? realpathSync(path) : path);

/**
 * The folders of `exclude`, as they are written and as real paths. It throws
 * when it can't tell what they are: a typo must not put sessions into the
 * index that the user wanted out.
 */
export function excludedFolders(file = CONFIG_FILE, home = homedir()): string[] {
	let section: unknown;
	try {
		section = readJsonObject(file)[SECTION];
	} catch (error) {
		if (error instanceof UnreadableJsonError) throw new Error(`session_log can't tell which sessions to leave out, because ${file} does not parse. Correct the file.`);
		throw error;
	}
	const listed = section && typeof section === "object" && "exclude" in section ? section.exclude : undefined;
	if (listed === undefined) return [];
	const wrong = (what: string): Error => new Error(`${SECTION}.exclude in pi-extras.json must be a list of folders, each an absolute path or one from ~/. ${what}`);
	if (!Array.isArray(listed)) throw wrong("It is no list.");
	const folders = listed.map((entry: unknown) => {
		const path = typeof entry === "string" ? entry.trim() : "";
		const full = path === "~" || path.startsWith("~/") ? join(home, path.slice(1)) : path;
		if (!isAbsolute(full)) throw wrong(`This entry is not: ${JSON.stringify(entry)}.`);
		return resolve(full);
	});
	return [...new Set(folders.flatMap((folder) => [folder, real(folder)]))];
}

/** Where Pi keeps the sessions, and which of them stay out. Read at each call. */
export function sessionSource(agentDir = getAgentDir(), file = CONFIG_FILE): Source {
	return { root: real(join(agentDir, "sessions")), exclude: excludedFolders(file) };
}
