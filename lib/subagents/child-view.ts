/**
 * What each child of this session can read: which paths are hidden from it
 * (hidden.ts), whether the user's logins are among them (secrets.ts), and for
 * a swarm worker with the web tools the only places that it reads (reach.ts).
 */
import type { AgentRecord } from "./types.ts";
import { type HiddenPaths, withReach, withSecrets } from "./hidden.ts";
import { type Place, type Reach, reachOf, shownPath } from "./reach.ts";
import { hidesSecrets, type Logins, workOf } from "./secrets.ts";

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
 * address can carry out what it read. By either field, so that a team from
 * before a /reload, which knows only `swarmWeb`, widens nothing.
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
			return withReach(safe, side ? { work: places.work, now: () => [...places.now(), ...side.skills()] } : places, side?.outside);
		},
		reads: (record) => (isNarrow(record) ? reach(record).work.map((path) => shownPath(path)) : undefined),
	};
}
