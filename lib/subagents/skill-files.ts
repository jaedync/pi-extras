/**
 * What is private in the folder of a skill. A worker with narrow reads gets
 * each of its skills whole, since a skill's text names its own files and
 * scripts. But a project can be a skill too, with SKILL.md at its top, and
 * then the folder has the `.env` and the notes that git ignores.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Hiding } from "./sandbox.ts";
import { errorCode } from "./worktree.ts";

/** Folders that git ignores and a skill's scripts need. */
const NEEDED: ReadonlySet<string> = new Set(["node_modules", ".venv", "venv", "vendor", "dist", "build", "target", "bin", "out", "__pycache__"]);
/** Files that hold logins by their names; `token-counter.py` and `.env.example` do not. */
const LOGIN = /^(?:\.env(?:\.(?!example$|sample$|template$).+)?|\.npmrc|\.netrc|\.pypirc|\.git-credentials|(?:credentials|client_secret[^/]*|token|tokens|auth|secrets?|service[-_]account[^/]*)\.json|id_(?:rsa|dsa|ecdsa|ed25519)|.+\.(?:pem|key|p12|pfx))$/i;
const MAX_DEPTH = 4;
/** One look serves the workers that a run starts together. */
const LOOK_MS = 10_000;

const NONE: Hiding = { dirs: [], files: [] };
const joined = (all: readonly Hiding[]): Hiding => ({ dirs: all.flatMap(({ dirs }) => dirs), files: all.flatMap(({ files }) => files) });

function loginFiles(folder: string, depth = 0): string[] {
	let entries;
	try { entries = readdirSync(folder, { withFileTypes: true }); } catch (error) {
		// A folder that can't be read shows a worker nothing either.
		if (["ENOENT", "EACCES", "ENOTDIR"].includes(errorCode(error) ?? "")) return [];
		throw error;
	}
	return entries.flatMap((entry) => {
		const path = join(folder, entry.name);
		if (entry.isDirectory()) return depth + 1 < MAX_DEPTH && entry.name !== ".git" && !NEEDED.has(entry.name) ? loginFiles(path, depth + 1) : [];
		return LOGIN.test(entry.name) ? [path] : [];
	});
}

/** What git ignores in a project, as git lists it: a folder ends with `/`. */
function ignoredIn(folder: string): Hiding {
	const git = join(folder, ".git");
	if (!existsSync(git)) return NONE;
	const listed = spawnSync("git", ["-C", folder, "-c", "core.fsmonitor=false", "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
	const paths = (listed.stdout ?? "").split("\0").filter((path) => path !== "" && !path.split("/").some((part) => NEEDED.has(part)));
	return { dirs: [git, ...paths.filter((path) => path.endsWith("/")).map((path) => join(folder, path.slice(0, -1)))], files: paths.filter((path) => !path.endsWith("/")).map((path) => join(folder, path)) };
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
