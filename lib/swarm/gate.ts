/**
 * Who may start a swarm: the main session, in any mode (terminal, print,
 * JSON, RPC). There is no approval prompt (owner decision, 2026-12-16): a
 * session that runs overnight must never block on one. The trust root is
 * the caps and the sandbox (start.ts, caps.ts, sandbox.ts). Every subagent
 * at any depth gets a refusal that says why, before anything reads its
 * script; children never get the swarm tool either (subagents/serve.ts).
 */
import { isChildSession } from "../child-session.ts";

export interface GateContext {
	readonly sessionManager?: unknown;
}

/** Why this session may not start a swarm, or undefined when it may. */
export function gateRefusal(ctx: GateContext): string | undefined {
	if (isChildSession(ctx.sessionManager)) return "A subagent cannot start a swarm. Only the main session may start one. Report what you would run to your parent instead.";
	return undefined;
}
