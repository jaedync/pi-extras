/**
 * Children on Antigravity models. The provider `antigravity` of
 * pi-antigravity-thin-client starts Google's own agent, `agy`, which has its
 * own shell and edit tools. The tools that a child does not get, and the
 * sandbox of its bash, do not hold agy back, and the client knows only main's
 * folder. So each child gets an agy process of its own, in its folder and as a
 * whole in the sandbox that its bash has: for a read-only child that of a
 * read-only shell, with what a program needs (sandbox.ts).
 *
 * The two packages share a registry on `globalThis` (the client's
 * src/acp/confinement.ts describes it): the client is in `clients` while it is
 * loaded, and before each start of agy for a session in `sessions` it asks
 * `wrap` for the command to run agy under. A client that is too old for this is
 * not there, so a child that depends on the sandbox is then refused.
 */
import { randomUUID } from "node:crypto";
import { isVirtualModel } from "../routed-model.ts";
import { hidingNow, type HidingSource, type Prefix, type ProgramNeeds, readOnlyProgramPrefix, readOnlyProgramProblem } from "./sandbox.ts";
import { withoutSecrets } from "./secrets.ts";
import { realTarget, within } from "./worktree.ts";

export const AGY_PROVIDER = "antigravity";
export const AGY_REGISTRY = Symbol.for("pi-antigravity-thin-client.confinement.v1");

/** What the client says agy needs, all as absolute paths. */
export interface AgyNeeds extends ProgramNeeds {
	/** Its own sign-in, which stays readable for it. */
	readonly logins: readonly string[];
}

interface Confinement {
	/** Of this launch alone: a child that is launched again gets a new process. */
	readonly id: string;
	readonly cwd: string;
	/** The client then leaves agy's MCP servers off, and starts nothing for an empty prefix. */
	readonly readOnly: boolean;
	wrap(needs: AgyNeeds, env: NodeJS.ProcessEnv): { readonly prefix: readonly string[]; readonly env: NodeJS.ProcessEnv };
}

interface Registry {
	readonly clients: Set<{ release(id: string): Promise<void> }>;
	/** By the id of the Pi session. */
	readonly sessions: Map<string, Confinement>;
}

function registry(): Registry {
	const shared = globalThis as { [AGY_REGISTRY]?: Registry };
	return shared[AGY_REGISTRY] ??= { clients: new Set(), sessions: new Map() };
}

const ADVICE = "Choose another model, or leave out readOnly to let it change files.";

/** What a child was given, as its record has it. */
export interface AgyChild {
	readonly readOnly: boolean;
	/** Set for a child that works in a worktree. */
	readonly worktree?: unknown;
	readonly tools?: readonly string[];
	/** Set for a swarm worker. */
	readonly swarm?: unknown;
}

const RUNS = "runs Antigravity's own shell and edit tools";
/** A tools list without any of these says that the child must not change files. */
const WRITING_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell", "edit", "write"]);

/** The limit of a child that may write which agy would not keep, whatever its sandbox. */
function limitProblem({ readOnly, swarm, tools }: AgyChild): string | undefined {
	if (readOnly) return undefined;
	if (swarm !== undefined) return "but a swarm worker that writes has no shell, or one with no network. Make the worker read-only, or choose another model.";
	if (tools && !tools.some((name) => WRITING_TOOLS.has(name))) return "so its tools list, which has no tool that writes, would not keep it from changing files. Use readOnly: true, or choose another model.";
	return undefined;
}

/**
 * Why `child` can't run on `model`, or undefined when it can. A virtual model
 * can pick an Antigravity model at any request, so where `agyListed` finds one,
 * it needs a client that asks for the sandbox too.
 */
export function agyProblem(model: { readonly provider: string; readonly id: string; readonly api?: string }, child: AgyChild, agyListed: () => boolean): string | undefined {
	const virtual = isVirtualModel(model) && agyListed();
	if (model.provider !== AGY_PROVIDER && !virtual) return undefined;
	const ref = `${model.provider}/${model.id}`;
	const why = `${ref} ${virtual ? "can pick an Antigravity model, which " : ""}${RUNS}`;
	const limit = limitProblem(child);
	// A virtual model may never pick one: `wrap` refuses when it does.
	if (limit && !virtual) return `${why}, ${limit}`;
	if (registry().clients.size === 0 && (child.readOnly || child.worktree || limit)) {
		const [kept, advice] = child.readOnly ? ["read-only", `${ADVICE} Or`] : [child.worktree ? "inside its worktree" : "to its tools list", "Choose another model, or"];
		return `${why}, and this version of pi-antigravity-thin-client can't keep them ${kept}. ${advice} update pi-antigravity-thin-client.`;
	}
	const problem = virtual || !child.readOnly ? undefined : readOnlyProgramProblem();
	return problem && `${why}, and no sandbox runs here to keep them read-only. ${problem} ${ADVICE}`;
}

/** The narrow view leaves out /run, where the file that this names often is; without it, no name is found. */
const NAME_SERVERS = "/etc/resolv.conf";

const readOnlyWrap = (cwd: string, hiding: HidingSource): Confinement["wrap"] => (needs, env) => {
	const problem = readOnlyProgramProblem();
	if (problem) throw new Error(`A read-only subagent on Antigravity needs a sandbox. ${problem} ${ADVICE}`);
	const { dirs, files, ...rest } = hidingNow(hiding);
	const others = (path: string): boolean => !needs.logins.some((login) => within(realTarget(login), path));
	const prefix = readOnlyProgramPrefix({ ...needs, read: [...needs.read, NAME_SERVERS] }, { ...rest, dirs: dirs.filter(others), files: files.filter(others) }, cwd);
	return { prefix, env: withoutSecrets(env) };
};

/**
 * From now on, each agy process of the session `sessionId` is the child's own
 * and runs in `cwd`: read-only without the paths of `hiding`, or for a child
 * that may write, under `sandbox` where it has one. The returned call ends
 * them. The entry stays, so that a late request starts no agy in main's folder.
 */
export function confineAgy(sessionId: string, cwd: string, child: AgyChild, hiding: HidingSource, sandbox?: Prefix): () => Promise<void> {
	const id = randomUUID();
	let wrap: Confinement["wrap"] | undefined = child.readOnly ? readOnlyWrap(cwd, hiding) : (_needs, env) => {
		const limit = limitProblem(child);
		if (limit) throw new Error(`Antigravity ${RUNS}, ${limit}`);
		return { prefix: sandbox?.() ?? [], env };
	};
	registry().sessions.set(sessionId, {
		id, cwd, readOnly: child.readOnly,
		wrap(needs, env) {
			if (!wrap) throw new Error("This subagent has ended, so Antigravity does not start for it.");
			return wrap(needs, env);
		},
	});
	return async () => {
		wrap = undefined;
		await Promise.allSettled([...registry().clients].map((client) => client.release(id)));
	};
}
