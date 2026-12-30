/**
 * The one tool that a swarm worker on a board gets beside the clock (board.ts):
 * `message`, as every agent has it, with the board as its place. Its
 * definition is the same for every worker, so the prompt cache holds.
 */
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AgentRecord } from "../subagents/types.ts";
import { boardOf } from "./board.ts";
import { MAX_POST_CHARS } from "./posts.ts";

const params = Type.Object({
	text: Type.String({ description: `What a teammate can use, and where to look; at most ${MAX_POST_CHARS} characters.` }),
	to: Type.Optional(Type.String({ description: "The name of the one teammate it is for. Leave it out for the whole board." })),
});

export function postTool({ name, swarmBoard }: Pick<AgentRecord, "name" | "swarmBoard">): ToolDefinition {
	return {
		name: "message",
		label: "Message",
		description: "Posts to your team's message board, or to one teammate. Teammates at work read it after their current tool call, and those that start later read it first.",
		promptSnippet: "Tell your teammates what changes their work",
		parameters: params,
		async execute(_id, raw) {
			const board = boardOf(swarmBoard);
			if (!board) throw new Error("Your swarm run has ended, so its board takes no more posts. Put it in your reply.");
			return { content: [{ type: "text", text: board.post(name, raw as { text: string; to?: string }) }], details: {} };
		},
	} as ToolDefinition;
}
