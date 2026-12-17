/**
 * Offering a run to the person at the terminal: the one path from a script
 * to a started run. The model's swarm tool, /swarm resume, /swarm run and
 * /swarm-research all come through here, so every run passes the same gate
 * and the same card (M3).
 */
import type { GoWindow } from "./allowance.ts";
import { buildCard, type Card, type CardAnswer, expectedAgents, type ResumeNote } from "./card.ts";
import type { SwarmConfig } from "./config.ts";
import { type GateContext, gateRefusal } from "./gate.ts";
import type { JournalLookup } from "./journals.ts";
import { Replay } from "./replay.ts";
import { reducedSandboxRefusal, type SandboxLevel } from "./sandbox-level.ts";
import { type ParsedScript, parseScript } from "./script.ts";

export interface Launch {
	readonly script: ParsedScript;
	readonly args: unknown;
	readonly config: SwarmConfig;
	readonly mainModel: string | undefined;
	readonly goWindow: GoWindow;
	readonly expected: number;
	readonly sessionFile: string | undefined;
	/** A resumed run's earlier journal (M3). */
	readonly replay?: Replay;
}

export interface OfferDeps {
	/** Whether this session's subagent team is open; workers are its members. */
	readonly served: () => boolean;
	readonly config: () => SwarmConfig;
	/** What keeps the script's process in on this host. */
	readonly sandbox: () => SandboxLevel;
	readonly goWindow: (config: SwarmConfig, now: number) => Promise<GoWindow>;
	readonly windowPct: (provider: string) => number | undefined;
	readonly now: () => number;
	readonly approve: (ctx: GateContext, card: Card, signal: AbortSignal | undefined) => Promise<CardAnswer>;
	/** Builds the run and starts it; returns its id. */
	readonly launch: (launch: Launch) => string;
}

export interface OfferContext extends GateContext {
	readonly model?: { readonly provider: string; readonly id: string };
	readonly sessionManager?: { getSessionFile?(): string | undefined };
}

/** A script to offer, with its args, the model's agent count, and for a resume its journal; `origin` says where a saved or bundled script came from. */
export interface Offer {
	readonly script: ParsedScript;
	readonly args: unknown;
	readonly agents?: number;
	/** Where `agents` comes from when the model did not give it. */
	readonly agentsFrom?: { readonly text: string; readonly atMost?: boolean };
	readonly replay?: Replay;
	readonly resume?: ResumeNote;
	readonly origin?: string;
}

export const sessionFileOf = (ctx: OfferContext): string | undefined => ctx.sessionManager?.getSessionFile?.();

/** Shows the card for `offer` and starts the run when the person picks Run; undefined when they cancel. Throws why a run can't be offered here. */
export async function offerRun(deps: OfferDeps, offer: Offer, signal: AbortSignal | undefined, ctx: OfferContext): Promise<string | undefined> {
	const refusal = gateRefusal(ctx);
	if (refusal) throw new Error(refusal);
	if (!deps.served()) throw new Error("This session's subagents are not open, and swarm workers are subagents. Run /subagents to see why.");
	const config = deps.config();
	const sandbox = deps.sandbox();
	// Fail closed: no card where the script's process could reach the network (M2).
	const reduced = reducedSandboxRefusal(sandbox, config.allowReducedSandbox);
	if (reduced) throw new Error(reduced);
	const now = deps.now();
	const goWindow = await deps.goWindow(config, now);
	const mainModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
	const counted = offer.agents !== undefined ? { expected: offer.agents } : {};
	const card = buildCard({ script: offer.script, config, mainModel, goWindow, ...counted, ...(offer.agentsFrom ? { expectedFrom: offer.agentsFrom } : {}), now, windowPct: deps.windowPct, sandbox,
		...(offer.resume ? { resume: offer.resume } : {}), ...(offer.origin ? { origin: offer.origin } : {}) });
	const answer = signal?.aborted ? "cancel" : await deps.approve(ctx, card, signal);
	if (answer !== "run" || signal?.aborted) return undefined;
	const expected = expectedAgents({ script: offer.script, config, ...counted });
	return deps.launch({ script: offer.script, args: offer.args, config, mainModel, goWindow, expected, sessionFile: sessionFileOf(ctx), ...(offer.replay ? { replay: offer.replay } : {}) });
}

/** What a resume of run `id` offers: its journal's script (or an edited one) and args, and a replay of its results. Throws why it can't be resumed. */
export function resumeOffer(id: string, lookup: JournalLookup, live: boolean, edited?: string): Offer {
	if (live) throw new Error(`Swarm ${id} is still running. Stop it first (/swarm stop ${id}), or wait for its report.`);
	if (!lookup.ok) throw new Error(lookup.error);
	const { journal } = lookup;
	const parsed = parseScript(edited ?? journal.script, journal.name);
	if (!parsed.ok) throw new Error(`The script of ${id} can't run: ${parsed.error}`);
	const replay = new Replay(journal.id, journal.calls);
	const resume: ResumeNote = { from: journal.id, state: journal.interrupted ? "interrupted" : journal.state, reusable: replay.reusable(), unfinished: replay.unfinished(), edited: edited !== undefined };
	const agents = journal.calls.length > 0 ? { agents: journal.calls.length, agentsFrom: { text: `as many as ${journal.id} asked for` } } : {};
	return { script: parsed.script, args: journal.args, ...agents, replay, resume };
}
