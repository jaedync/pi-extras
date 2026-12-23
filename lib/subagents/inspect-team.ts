/**
 * What the agent inspector shows and does for one member of a team
 * (inspector.ts): its record, its chat, and the two things a person can do
 * there: write to it, and stop it. A swarm worker hears only from its run, so
 * its chat has no message box, and its run stops it.
 */
import type { HostTeam } from "./contract.ts";
import type { InspectorSource } from "./inspector.ts";
import { USER } from "./names.ts";
import { userSendWords } from "./tools.ts";

/** How a swarm's run shows one of its workers. */
export interface WorkerPlace {
	/** Where it belongs, such as its swarm and phase. */
	readonly place: string;
	/** Resolves to why it could not stop it, if so. */
	readonly stop: () => Promise<string | undefined>;
}

type TeamSource = Pick<InspectorSource, "record" | "messages" | "streaming" | "tool" | "send" | "stop" | "place">;

/** `team` is read at each call: once an adopted team is quiet after a /reload, a new one takes its place. */
export function teamSource(team: () => HostTeam, name: string, worker?: WorkerPlace): TeamSource {
	const send = async (text: string) => {
		const result = await team().send(USER, name, text);
		if (!result.ok) throw new Error(result.error);
		return userSendWords(result);
	};
	return {
		record: () => team().get(name),
		messages: () => team().messages(name),
		streaming: () => team().streaming(name),
		tool: (toolName) => team().tool(name, toolName),
		stop: worker?.stop ?? (async () => { await team().stop(name); }),
		...(team().get(name)?.swarm === undefined ? { send } : {}),
		...(worker ? { place: worker.place } : {}),
	};
}
