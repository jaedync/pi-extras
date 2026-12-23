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

export interface NamesInput { readonly cwd: string; readonly home?: string }

/** The existing places outside `reach` that `text` names, as absolute paths, each once. */
export function namedOutside(text: string, reach: Reach, { cwd, home = homedir() }: NamesInput): string[] {
	const places = reach.now();
	const written = new Set((text.replace(ESCAPED, "  ").match(PATH) ?? []).map((path) => path.replace(/[.!]+$/, "")));
	const paths = new Set([...written].slice(0, MAX_LOOKS).map((path) => (path.startsWith("~") ? join(home, path.slice(1)) : resolve(cwd, path))));
	const found: string[] = [];
	for (const path of paths) {
		if (found.length >= MAX_NAMED) break;
		const target = realTarget(path);
		// A folder that holds what it may read is only on the way there.
		if (inReach(places, target) || !existsSync(path) || isWide(path, home) || [...SCRATCH, tmpdir()].includes(path) || reach.work.some((work) => within(target, realTarget(work)))) continue;
		found.push(path);
	}
	return found;
}
