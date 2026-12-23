/**
 * What is private in the folder of a skill. A worker with narrow reads gets
 * each of its skills whole, since a skill's text names its own files and
 * scripts. But a project can be a skill too, with SKILL.md at its top, and
 * then the folder has the `.env` and the notes that git ignores.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Hiding } from "./sandbox.ts";
import { errorCode, realTarget } from "./worktree.ts";

/** Folders that git ignores and a skill's scripts need. */
const NEEDED: ReadonlySet<string> = new Set(["node_modules", ".venv", "venv", "vendor", "dist", "build", "target", "bin", "out", "__pycache__"]);
/** Files that hold logins by their names; `token-counter.py` and `.env.example` do not. */
const LOGIN = /^(?:\.env(?:\.(?!example$|sample$|template$).+)?|\.npmrc|\.netrc|\.pypirc|\.git-credentials|(?:credentials|client_secret[^/]*|token|tokens|auth|secrets?|service[-_]account[^/]*)\.json|id_(?:rsa|dsa|ecdsa|ed25519)|.+\.(?:pem|key|p12|pfx))$/is;
const MAX_DEPTH = 6;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;
/** One look serves the workers that a run starts together. */
const LOOK_MS = 10_000;

const NONE: Hiding = { dirs: [], files: [] };
const joined = (all: readonly Hiding[]): Hiding => ({
	dirs: [...new Set(all.flatMap(({ dirs }) => dirs))],
	files: [...new Set(all.flatMap(({ files }) => files))],
});
const isDir = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

function loginFiles(folder: string, depth = 0, seen: Set<string> = new Set([realTarget(folder)])): string[] {
	let entries;
	try { entries = readdirSync(folder, { withFileTypes: true }); } catch (error) {
		// A folder that can't be read shows a worker nothing either.
		if (["ENOENT", "EACCES", "ENOTDIR", "ELOOP"].includes(errorCode(error) ?? "")) return [];
		throw error;
	}
	return entries.flatMap((entry) => {
		const path = join(folder, entry.name);
		const dir = entry.isDirectory() || (entry.isSymbolicLink() && isDir(path));
		if (dir) {
			if (depth >= MAX_DEPTH || entry.name === ".git" || NEEDED.has(entry.name)) return [];
			const real = realTarget(path);
			if (seen.has(real)) return [];
			seen.add(real);
			return loginFiles(path, depth + 1, seen);
		}
		return LOGIN.test(entry.name) ? [realTarget(path)] : [];
	});
}

/** Fail closed when git cannot list ignored files: keep SKILL.md and needed tool folders readable, hide everything else. */
function failClosed(folder: string): Hiding {
	let entries;
	try { entries = readdirSync(folder, { withFileTypes: true }); } catch (error) {
		if (["ENOENT", "EACCES", "ENOTDIR", "ELOOP"].includes(errorCode(error) ?? "")) return NONE;
		throw error;
	}
	const dirs: string[] = [];
	const files: string[] = [];
	for (const entry of entries) {
		if (entry.name === "SKILL.md" || NEEDED.has(entry.name)) continue;
		const path = join(folder, entry.name);
		const dir = entry.isDirectory() || (entry.isSymbolicLink() && isDir(path));
		(dir ? dirs : files).push(realTarget(path));
	}
	return { dirs: [...new Set(dirs)], files: [...new Set(files)] };
}

/** What git ignores in a project, as git lists it: a folder ends with `/`. */
function ignoredIn(folder: string): Hiding {
	const git = join(folder, ".git");
	if (!existsSync(git)) return NONE;
	const listed = spawnSync("git", ["-C", folder, "-c", "core.fsmonitor=false", "-c", "safe.directory=*", "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], { encoding: "utf8", maxBuffer: GIT_MAX_BUFFER, stdio: ["ignore", "pipe", "ignore"] });
	if (listed.error || listed.status !== 0) return failClosed(folder);
	const paths = (listed.stdout ?? "").split("\0").filter((path) => path !== "" && !path.split("/").some((part) => NEEDED.has(part)));
	const dirs: string[] = [realTarget(git)];
	const files: string[] = [];
	for (const path of paths) {
		if (path.endsWith("/")) dirs.push(realTarget(join(folder, path.slice(0, -1))));
		else {
			const full = join(folder, path);
			(isDir(full) ? dirs : files).push(realTarget(full));
		}
	}
	return { dirs: [...new Set(dirs)], files: [...new Set(files)] };
}

const looks = new Map<string, { at: number; hiding: Hiding }>();

/** What to hide in a skill's place: the folder with its SKILL.md, or one file. */
export function privateInSkill(place: string, now = Date.now()): Hiding {
	const last = looks.get(place);
	if (last && Math.abs(now - last.at) < LOOK_MS) return last.hiding;
	const hiding = existsSync(join(place, "SKILL.md")) ? joined([ignoredIn(place), { dirs: [], files: loginFiles(place) }]) : NONE;
	looks.set(place, { at: now, hiding });
	return hiding;
}
