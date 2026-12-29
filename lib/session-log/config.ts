/**
 * The `sessionLog` section of pi-extras.json: `enabled` (default false) and
 * `exclude`. The tool is off until the user turns it on, because it makes a
 * second copy of what they said in every session, which outlives a session
 * file until the next refresh, and because it lets a session read all others.
 */
import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { CONFIG_FILE, readSection } from "../extras-config.ts";
import { readJsonObject, UnreadableJsonError } from "../json-file.ts";
import { realTarget } from "../real-path.ts";
import type { Source } from "./refresh.ts";

export const SECTION = "sessionLog";

/** Read at load; a change applies at the next /reload. */
export const isEnabled = (file = CONFIG_FILE): boolean => readSection(SECTION, file).enabled === true;

const isSection = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** The entries of `exclude` as absolute paths. It throws when it can't tell what they are: a typo must not put sessions into the index that the user wanted out. */
function excludeEntries(file: string, home: string): string[] {
	let section: unknown;
	try {
		section = readJsonObject(file)[SECTION];
	} catch (error) {
		if (error instanceof UnreadableJsonError) throw new Error(`session_log can't tell which sessions to leave out, because ${file} does not parse. Correct the file.`);
		throw error;
	}
	const listed = isSection(section) ? section.exclude : undefined;
	if (listed === undefined) return [];
	const wrong = (what: string): Error => new Error(`${SECTION}.exclude in pi-extras.json must be a list of folders, each an absolute path or one from ~/. ${what}`);
	if (!Array.isArray(listed)) throw wrong("It is no list.");
	return listed.map((entry: unknown) => {
		const path = typeof entry === "string" ? entry.trim() : "";
		const full = path === "~" || path.startsWith("~/") ? join(home, path.slice(1)) : path;
		if (!isAbsolute(full)) throw wrong(`This entry is not: ${JSON.stringify(entry)}.`);
		return resolve(full);
	});
}

/** The folders of `exclude`, as they are written and as real paths, which a link keeps when its target is away. */
export const excludedFolders = (file = CONFIG_FILE, home = homedir()): string[] => [...new Set(excludeEntries(file, home).flatMap((folder) => [folder, realTarget(folder)]))];

/** What is in the section and does nothing, or can be a slip of the pen. */
export function configProblems(file = CONFIG_FILE, home = homedir()): string[] {
	const unknown = Object.keys(readSection(SECTION, file)).filter((key) => key !== "enabled" && key !== "exclude");
	return [...unknown.map((key) => `${JSON.stringify(key)} is no setting of ${SECTION}.`), ...excludeEntries(file, home).filter((folder) => !existsSync(folder)).map((folder) => `there is no folder ${folder}.`)];
}

export interface SessionSourceOptions {
	readonly projectTrusted?: boolean;
}

/** Pi's own choice of another folder for its sessions, by the environment or a setting, but not by `--session-dir`. */
function ownSessionDir(cwd: string, agentDir: string, projectTrusted: boolean): string | undefined {
	const named = process.env.PI_CODING_AGENT_SESSION_DIR;
	const folder = named ? named.replace(/^~(?=\/|$)/, homedir()) : SettingsManager.create(cwd, agentDir, { projectTrusted }).getSessionDir();
	return folder ? realTarget(resolve(cwd, folder)) : undefined;
}

/** Where Pi keeps the sessions, and which of them stay out. Read at each call. */
export function sessionSource(cwd: string, agentDir = getAgentDir(), file = CONFIG_FILE, options: SessionSourceOptions = {}): Source {
	const sessionDir = ownSessionDir(cwd, agentDir, options.projectTrusted === true);
	return { root: realTarget(join(agentDir, "sessions")), ...(sessionDir ? { sessionDir } : {}), exclude: excludedFolders(file) };
}
