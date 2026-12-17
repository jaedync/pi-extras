/**
 * Saved swarm scripts (M3). The person's are in `<agent dir>/swarms/`, a
 * project's in `<project>/.pi/swarms/`, which load only when Pi trusts the
 * project. /swarm run <name> offers one on its card; "s" in the /swarm view
 * saves a run's script to the person's folder. A save never writes through
 * a symlink: a link at the target is refused, and the write renames a new
 * file into place, which replaces a link instead of following it.
 */
import { lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, closeSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { isMissing } from "./journals.ts";
import { MAX_SCRIPT_CHARS } from "./script.ts";

/** A saved script's name: its file name without .js, as slugName() makes run names. */
export const SAVED_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** The most saved scripts read from one folder. */
const MAX_FILES = 200;

export interface SavedPlaces {
	readonly agentDir: string;
	/** The project's folder, and whether Pi trusts it: only then do its scripts load. */
	readonly cwd?: string;
	readonly trusted?: boolean;
}

export interface SavedScript {
	readonly name: string;
	readonly file: string;
	readonly scope: "personal" | "project";
}

export const personalDir = (agentDir: string): string => join(agentDir, "swarms");
export const projectDir = (cwd: string): string => join(cwd, ".pi", "swarms");

function scriptsIn(dir: string, scope: SavedScript["scope"]): SavedScript[] {
	let names: string[];
	try { names = readdirSync(dir); } catch (error) {
		// A folder that is not there holds no scripts. Any other error is the caller's to see.
		if (isMissing(error)) return [];
		throw error;
	}
	return names.filter((file) => file.endsWith(".js") && SAVED_NAME.test(file.slice(0, -3))).slice(0, MAX_FILES).map((file) => ({ name: file.slice(0, -3), file: join(dir, file), scope }));
}

/** The saved scripts Pi may run here, by name: a trusted project's win over the person's of the same name, as in Claude Code. */
export function listSaved(places: SavedPlaces): SavedScript[] {
	const byName = new Map<string, SavedScript>();
	for (const script of scriptsIn(personalDir(places.agentDir), "personal")) byName.set(script.name, script);
	if (places.trusted === true && places.cwd) for (const script of scriptsIn(projectDir(places.cwd), "project")) byName.set(script.name, script);
	return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export type ReadSaved = { ok: true; saved: SavedScript; source: string } | { ok: false; error: string };

/** The saved script `name`, read; an error names the folders Pi looked in. */
export function readSaved(places: SavedPlaces, name: string): ReadSaved {
	const saved = SAVED_NAME.test(name) ? listSaved(places).find((script) => script.name === name) : undefined;
	if (!saved) {
		const project = places.cwd ? (places.trusted === true ? ` or ${projectDir(places.cwd)}` : ` (${projectDir(places.cwd)} loads only in a trusted project)`) : "";
		return { ok: false, error: `No saved swarm ${name} in ${personalDir(places.agentDir)}${project}.` };
	}
	try {
		if (statSync(saved.file).size > MAX_SCRIPT_CHARS * 4) return { ok: false, error: `The saved swarm ${saved.file} is larger than a swarm script may be.` };
		return { ok: true, saved, source: readFileSync(saved.file, "utf8") };
	} catch (error) {
		return { ok: false, error: `Could not read ${saved.file}: ${error instanceof Error ? error.message : String(error)}` };
	}
}

export type SaveResult =
	| { ok: true; file: string; replaced: boolean; unchanged?: boolean }
	/** `exists`: another script has the name; save again with replace to put this one in its place. */
	| { ok: false; error: string; file: string; exists?: boolean };

/** The target's state: a link, a file with its text, or nothing there. */
function targetOf(file: string): { link: true } | { link: false; text: string | undefined } {
	let isLink: boolean;
	try { isLink = lstatSync(file).isSymbolicLink(); } catch (error) {
		if (isMissing(error)) return { link: false, text: undefined };
		throw error;
	}
	if (isLink) return { link: true };
	return { link: false, text: readFileSync(file, "utf8") };
}

/** Saves `source` as the person's script `name`; another file of that name stays unless `replace`. */
export function saveScript(agentDir: string, name: string, source: string, replace = false): SaveResult {
	const dir = personalDir(agentDir);
	const file = join(dir, `${name}.js`);
	if (!SAVED_NAME.test(name)) return { ok: false, error: `${name} is not a name a saved swarm can have (lowercase letters, digits and dashes).`, file };
	try {
		mkdirSync(dir, { recursive: true });
		const target = targetOf(file);
		if (target.link) return { ok: false, error: `${file} is a symlink; a swarm is never saved through one.`, file };
		if (target.text === source) return { ok: true, file, replaced: false, unchanged: true };
		if (target.text !== undefined && !replace) return { ok: false, error: `Another script is saved as ${file}.`, file, exists: true };
		writeNew(file, source);
		return { ok: true, file, replaced: target.text !== undefined };
	} catch (error) {
		return { ok: false, error: `Could not save ${file}: ${error instanceof Error ? error.message : String(error)}`, file };
	}
}

/** Writes a new file beside `file` and renames it into place: a link that appears at `file` meanwhile is replaced, never followed. */
function writeNew(file: string, text: string): void {
	const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		const fd = openSync(temp, "wx", 0o644);
		try { writeFileSync(fd, text); } finally { closeSync(fd); }
		renameSync(temp, file);
	} catch (error) {
		rmSync(temp, { force: true });
		throw error;
	}
}
