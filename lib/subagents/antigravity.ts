/**
 * Read-only children on Antigravity models. The provider `antigravity` of
 * pi-antigravity-thin-client starts Google's own agent, `agy`, which has its
 * own shell and edit tools. The tools that a read-only child does not get, and
 * the sandbox of its bash, do not hold agy back, so its whole process runs in
 * the sandbox of a read-only shell, with what a program needs (sandbox.ts).
 *
 * The two packages share a registry on `globalThis` (the client's
 * src/acp/confinement.ts describes it): the client is in `clients` while it is
 * loaded, and before each start of agy for a session in `sessions` it asks
 * `wrap` for the command to run agy under. A client that is too old for this is
 * not there, so a read-only child is then refused.
 */
import { randomUUID } from "node:crypto";
import { isVirtualModel } from "../routed-model.ts";
import { hidingNow, type HidingSource, type ProgramNeeds, readOnlyProgramPrefix, readOnlyProgramProblem } from "./sandbox.ts";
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

/**
 * Why a read-only child can't run on `model`, or undefined when it can. A
 * virtual model can pick an Antigravity model at any request, so where
 * `agyListed` finds one, it needs a client that asks for the sandbox too.
 */
export function agyProblem(model: { readonly provider: string; readonly id: string; readonly api?: string }, agyListed: () => boolean): string | undefined {
	const virtual = isVirtualModel(model) && agyListed();
	if (model.provider !== AGY_PROVIDER && !virtual) return undefined;
	const ref = `${model.provider}/${model.id}`;
	const why = virtual ? `${ref} can pick an Antigravity model, which` : `${ref}`;
	if (registry().clients.size === 0) return `${why} runs Antigravity's own shell and edit tools, and this version of pi-antigravity-thin-client can't keep them read-only. ${ADVICE} Or update pi-antigravity-thin-client.`;
	const problem = virtual ? undefined : readOnlyProgramProblem();
	return problem && `${why} runs Antigravity's own shell and edit tools, and no sandbox runs here to keep them read-only. ${problem} ${ADVICE}`;
}

/** The narrow view leaves out /run, where the file that this names often is; without it, no name is found. */
const NAME_SERVERS = "/etc/resolv.conf";

/**
 * Keeps each agy process of the session `sessionId` read-only from now on.
 * The returned call ends them. The entry stays, so that a late request
 * starts no agy without a sandbox.
 */
export function confineAgy(sessionId: string, cwd: string, hiding: HidingSource): () => Promise<void> {
	const id = randomUUID();
	let hidden: HidingSource | undefined = hiding;
	registry().sessions.set(sessionId, {
		id, cwd,
		wrap(needs, env) {
			if (!hidden) throw new Error("This read-only subagent has ended, so Antigravity does not start for it.");
			const problem = readOnlyProgramProblem();
			if (problem) throw new Error(`A read-only subagent on Antigravity needs a sandbox. ${problem} ${ADVICE}`);
			const { dirs, files, ...rest } = hidingNow(hidden);
			const others = (path: string): boolean => !needs.logins.some((login) => within(realTarget(login), path));
			const prefix = readOnlyProgramPrefix({ ...needs, read: [...needs.read, NAME_SERVERS] }, { ...rest, dirs: dirs.filter(others), files: files.filter(others) }, cwd);
			return { prefix, env: withoutSecrets(env) };
		},
	});
	return async () => {
		hidden = undefined;
		await Promise.allSettled([...registry().clients].map((client) => client.release(id)));
	};
}
