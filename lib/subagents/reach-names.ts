/**
 * The places that a text names and a narrow agent can't read (reach.ts): a
 * swarm script before its run starts, so main can add them, and a worker's
 * shell command, where they would only look missing. A path counts when it is
 * there; everything else that looks like one is a guess, a route or a word.
 */
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { inReach, isWide, type Reach } from "./reach.ts";
import { realTarget, within } from "./worktree.ts";

/** `/srv/x`, `~/notes`, `../other`; not `src/a`, `https://x/y`, `</p>`, `${dir}/a`. */
const PATH = /(?<![\w.:/~@<>}\]$*-])(?:~|\.\.(?:\/\.\.)*)?(?:\/[^\s"'`<>()|;,:*?$\\{}[\]&=/]+)+/g;
/** Line ends and tabs as JSON and script text write them would else be part of the path before or after. */
const ESCAPED = /\\[nrt]/g;
/** Everyone's scratch folders: naming one is no wish to read what others left there. */
const SCRATCH: readonly string[] = ["/tmp", "/var/tmp"];
/** At most this many different paths of a text are looked up, and this many given. */
const MAX_LOOKS = 5_000, MAX_NAMED = 20;

/** What stands between two quotes, which can be a path with a space in it. Both patterns read a text once: a worker chooses its commands. */
const QUOTED = /["'`]([^"'`\n]+)(?=["'`])/g;
const SPACED_PATH = /^(?:~|\.\.)?\/.* /;
const HOME_VARIABLE = /\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g;

export interface NamesInput { readonly cwd: string; readonly home?: string }

/** Places that a text names, as absolute paths that exist, each once. */
export interface NamedPlaces {
	/** Outside the reach. */
	readonly outside: readonly string[];
	/** Folders that hold a place in the reach, so an agent sees that part of them alone. */
	readonly partial: readonly string[];
}

/** What `text` names that `reach` does not hold whole. */
export function namedPlaces(text: string, reach: Reach, { cwd, home = homedir() }: NamesInput): NamedPlaces {
	const places = reach.now();
	const plain = text.replace(ESCAPED, "  ").replace(HOME_VARIABLE, "~");
	const written = new Set([...(plain.match(PATH) ?? []).map((path) => path.replace(/[.!]+$/, "")), ...[...plain.matchAll(QUOTED)].map(([, path = ""]) => path).filter((path) => SPACED_PATH.test(path))]);
	const paths = new Set([...written].slice(0, MAX_LOOKS).map((path) => resolve(cwd, path.startsWith("~") ? join(home, path.slice(1)) : path)));
	const scratch = [...SCRATCH, tmpdir()];
	const outside: string[] = [], partial: string[] = [];
	for (const path of paths) {
		if (outside.length + partial.length >= MAX_NAMED) break;
		const target = realTarget(path);
		if (inReach(places, target) || scratch.includes(path) || !existsSync(path)) continue;
		if (partsIn(reach, path).length > 0) partial.push(path);
		else if (!isWide(path, home)) outside.push(path);
	}
	return { outside, partial };
}

/** The places to work in that lie in `folder`. */
export const partsIn = (reach: Reach, folder: string): string[] => reach.work.filter((work) => within(realTarget(folder), realTarget(work)));
