/**
 * One `message` tool in a session, also when another extension takes messages
 * for other places (Postbox does, for sessions, channels and threads). The
 * subagents' tool stays the one that the agent sees, and gives the names that
 * are not of this team to that extension. Two events on Pi's bus connect them;
 * both are synchronous, so the answer is there when `emit` returns:
 *
 *   "message:route"  { routes: [], listening }   Asks who else takes messages. Each route adds itself.
 *                                                `listening: false`: no message from there can reach this run.
 *   "message:host"   { host: null }              Another extension asks if the session has a `message` tool.
 */
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { EVERYONE, MAIN } from "./subagents/names.ts";

export const ROUTE_EVENT = "message:route";
export const HOST_EVENT = "message:host";
const HOST = "pi-extras";
const MAX_TARGETS = 16;
/** Before a name: the agent of this team, also when a session elsewhere has the same name. */
const TEAM = "team:";

export interface MessageRoute {
	readonly name: string;
	/** Its targets, in words for the parameter `to`. */
	readonly to: string;
	/** The exact names of what a plain name reaches there. A subagent with the same name needs `team:` before it. */
	find?(name: string): Promise<readonly string[]>;
	/** Rejects with a text for the agent. `extra` are this team's names, for the list of near names. `details.warning` says in a few words who has no message yet. */
	send(input: { to: string | string[]; text: string }, context: { extra: readonly string[] }): Promise<{ text: string; details?: unknown }>;
}

interface Bus {
	on(channel: string, handler: (data: unknown) => void): () => void;
	emit(channel: string, data: unknown): void;
}

/** Tells an extension that takes messages to leave the tool to this one. */
export function hostMessages(events: Bus | undefined, hosts: () => boolean): void {
	events?.on(HOST_EVENT, (asked) => {
		if (asked && typeof asked === "object" && hosts()) (asked as { host: string | null }).host = HOST;
	});
}

const isRoute = (value: unknown): value is MessageRoute => {
	const route = value as Partial<MessageRoute> | null;
	return !!route && typeof route === "object" && typeof route.name === "string" && typeof route.to === "string" && typeof route.send === "function";
};

/** Who else takes messages now. Extensions answer once they have loaded. */
export function messageRoute(events: Bus | undefined, listening: boolean): MessageRoute | undefined {
	const asked: { routes: unknown[]; listening: boolean } = { routes: [], listening };
	events?.emit(ROUTE_EVENT, asked);
	return asked.routes.find(isRoute);
}

export interface RouteOptions {
	/** The names that `tool` itself takes. */
	readonly names: () => readonly string[];
	/** An answer from there reaches this session. A child and a one-shot run have no address there. */
	readonly answers: boolean;
	/** Why `tool` takes no names now; goes with an unknown name. */
	readonly blocked?: () => string;
}

type Input = Record<string, unknown> & { to: string | string[]; text: string };
type Schema = { properties?: Record<string, { description?: string }> };

/** `tool`, the team's `message`, that also takes the names that `route` knows. */
export function routeMessages(tool: ToolDefinition, route: MessageRoute | undefined, options: RouteOptions): ToolDefinition {
	if (!route) return tool;
	const { properties = {} }: Schema = tool.parameters;
	const { to, ...rest } = properties;
	const name = Type.String({ minLength: 1 });
	const own = (to?.description ?? "A subagent's name.").replace(/, or ("[^"]*")\.$/, ", $1").replace(/\.$/, "");
	return {
		...tool,
		description: `${tool.description} ${options.answers
			? "It also takes another session, a channel or a thread. An answer from there comes back to you as a message, also when you are idle, so do not wait or poll for it."
			: "It also takes a channel or a thread. No answer from there can reach this run."}`,
		parameters: Type.Object({
			to: Type.Union([name, Type.Array(name, { minItems: 1, maxItems: MAX_TARGETS })], { description: `${own}, ${route.to}.` }),
			...rest as object,
		}, { additionalProperties: false }),
		async execute(id, raw, signal, onUpdate, ctx) {
			const input = raw as Input;
			const names = options.names();
			const targets = [...new Set([input.to].flat().map((target) => target.trim()))];
			if (targets.includes("")) throw new Error('Nothing was sent: a name in "to" is empty.');
			const exact = targets.find((target) => target.startsWith(TEAM));
			const mine = exact?.slice(TEAM.length).trim() ?? targets.find((target) => names.includes(target));
			if (mine !== undefined) {
				// "main" and "all" are words of this tool. A name of a subagent can also be the name of a session.
				const others = exact !== undefined || mine === MAIN || mine === EVERYONE ? [] : await sessionsNamed(route, mine);
				if (others.length) throw new Error(`Nothing was sent: "${mine}" is an agent of your team and also the session ${others.join(", ")}. Write "${TEAM}${mine}" for the agent of your team, or "${others[0]}" for the session.`);
				if (targets.length === 1) return tool.execute(id, { ...input, to: mine }, signal, onUpdate, ctx);
				throw new Error(`Nothing was sent: "${mine}" is a name of your own team, and it needs a message of its own. A list is for other sessions, a channel or a thread.`);
			}
			if (input["check"] !== undefined) throw new Error("Nothing was sent: a check is for one of your subagents. Send this without it.");
			if (input["expectReply"] === true && !options.answers) throw new Error("Nothing was sent: no answer from there can reach this run. Send it without expectReply.");
			const sent = await toOthers(route, targets, input.text, names, options.blocked);
			const { warning } = (sent.details ?? {}) as { warning?: unknown };
			return { content: [{ type: "text", text: sent.text }], details: { to: targets, delivered: "sent", route: route.name, sent: sent.details, ...(typeof warning === "string" ? { warning } : {}) } };
		},
	} as ToolDefinition;
}

async function sessionsNamed(route: MessageRoute, name: string): Promise<readonly string[]> {
	try {
		return (await route.find?.(name)) ?? [];
	} catch {
		// Nobody there can get a message now, so the name means the team.
		return [];
	}
}

async function toOthers(route: MessageRoute, others: string[], text: string, names: readonly string[], blocked?: () => string): Promise<{ text: string; details?: unknown }> {
	try {
		const [first] = others;
		return await route.send({ to: first !== undefined && others.length === 1 ? first : others, text }, { extra: names });
	} catch (error) {
		// A subagent of this session may have the name.
		if (blocked && error instanceof Error && "code" in error && error.code === "unknown_name") throw new Error(`${error.message} ${blocked()}`);
		throw error;
	}
}
