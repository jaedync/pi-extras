/**
 * One `message` tool in a session, also when another extension takes messages
 * for other places (Postbox does, for sessions, channels and threads). The
 * subagents' tool stays the one that the agent sees, and gives the names that
 * are not of this team to that extension. Two events on Pi's bus connect them;
 * both are synchronous, so the answer is there when `emit` returns:
 *
 *   "message:route"  { routes: [] }   Asks who else takes messages. Each route adds itself.
 *   "message:host"   { host: null }   Another extension asks if the session has a `message` tool.
 */
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

export const ROUTE_EVENT = "message:route";
export const HOST_EVENT = "message:host";
const HOST = "pi-extras";
const MAX_TARGETS = 16;

export interface MessageRoute {
	readonly name: string;
	/** Its targets, in words for the parameter `to`. */
	readonly to: string;
	/** Rejects with a text for the agent. `extra` are this team's names, for the list of near names. */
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
export function messageRoute(events: Bus | undefined): MessageRoute | undefined {
	const asked: { routes: unknown[] } = { routes: [] };
	events?.emit(ROUTE_EVENT, asked);
	return asked.routes.find(isRoute);
}

export interface RouteOptions {
	/** The names that `tool` itself takes. */
	readonly names: () => readonly string[];
	/** An answer reaches this session: main's do. A child's run can end first. */
	readonly answers: boolean;
	/** Why `tool` takes no names now; goes with an unknown name. */
	readonly blocked?: () => string;
}

type Input = Record<string, unknown> & { to: string | string[]; text: string };
type Schema = { properties?: Record<string, { description?: string }> };
type Result = Awaited<ReturnType<ToolDefinition["execute"]>>;

/** The error's text for the agent, without a stack. */
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const saidIn = (result: Result): string => result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");

/** `tool`, the team's `message`, that also takes the names that `route` knows. */
export function routeMessages(tool: ToolDefinition, route: MessageRoute | undefined, options: RouteOptions): ToolDefinition {
	if (!route) return tool;
	const { properties = {} }: Schema = tool.parameters;
	const { to, ...rest } = properties;
	const name = Type.String({ minLength: 1 });
	const own = (to?.description ?? "A subagent's name.").replace(/, or ("[^"]*")\.$/, ", $1").replace(/\.$/, "");
	return {
		...tool,
		description: [tool.description, "It also takes another session, a channel or a thread.", ...(options.answers ? ["An answer from there comes back to you as a message, also when you are idle, so do not wait or poll for it."] : [])].join(" "),
		parameters: Type.Object({
			to: Type.Union([name, Type.Array(name, { minItems: 1, maxItems: MAX_TARGETS })], { description: `${own}, ${route.to}.` }),
			...rest as object,
		}, { additionalProperties: false }),
		async execute(id, raw, signal, onUpdate, ctx) {
			const input = raw as Input;
			const names = options.names();
			const targets = [...new Set([input.to].flat())];
			const mine = targets.filter((target) => names.includes(target));
			const others = targets.filter((target) => !names.includes(target));
			const toTeam = (target: string) => tool.execute(id, { ...input, to: target }, signal, onUpdate, ctx);
			const [first] = mine;
			if (first !== undefined && targets.length === 1) return toTeam(first);
			if (others.length > 0 && input["check"] !== undefined) throw new Error("A check is for one of your subagents. Send this without it.");
			// First, since a name that nobody knows sends nothing, also not to the team.
			const sent = others.length > 0 ? await toOthers(route, others, input.text, names, options.blocked) : undefined;
			const said = sent ? [sent.text] : [];
			const delivered: unknown[] = [];
			for (const target of mine) {
				try {
					const result = await toTeam(target);
					said.push(`${target}: ${saidIn(result)}`);
					delivered.push(result.details);
				} catch (error) {
					throw new Error([...said, `Not sent to ${target}: ${messageOf(error)}`].join("\n"));
				}
			}
			return { content: [{ type: "text", text: said.join("\n") }], details: { to: targets, delivered: "sent", ...(sent ? { route: route.name, sent: sent.details } : {}), ...(delivered.length > 0 ? { team: delivered } : {}) } };
		},
	} as ToolDefinition;
}

async function toOthers(route: MessageRoute, others: string[], text: string, names: readonly string[], blocked?: () => string): Promise<{ text: string; details?: unknown }> {
	try {
		const [first] = others;
		return await route.send({ to: first !== undefined && others.length === 1 ? first : others, text }, { extra: names });
	} catch (error) {
		// A subagent of this session may have the name.
		if (blocked && (error as { code?: unknown } | undefined)?.code === "unknown_name") throw new Error(`${messageOf(error)} ${blocked()}`);
		throw error;
	}
}
