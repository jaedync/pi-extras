/** The texts behind the transcript's rows: messages, thinking, tool results and what the editor holds. */

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

function* contentTexts(content: unknown): Generator<string> {
	if (typeof content === "string") yield content;
	if (!Array.isArray(content)) return;
	for (const part of content) {
		if (!isRecord(part)) continue;
		if (typeof part.text === "string") yield part.text;
		if (typeof part.thinking === "string") yield part.thinking;
	}
}

/** The texts one of Pi's rows was made from, by the fields its components keep them in. */
function* rowTexts(row: Record<string, unknown>): Generator<string> {
	if (typeof row.text === "string") yield row.text;
	for (const holder of [row.lastMessage, row.message, row.result]) if (isRecord(holder)) yield* contentTexts(holder.content);
	if (typeof row.command === "string") yield row.command;
	if (Array.isArray(row.outputLines)) yield row.outputLines.filter((line) => typeof line === "string").join("\n");
	if (isRecord(row.args)) for (const value of Object.values(row.args)) if (typeof value === "string") yield value;
}

/** Every text under `root`, the newest row first; a container's own texts before its children's. */
export function* transcriptTexts(root: unknown, depth = 4): Generator<string> {
	if (!isRecord(root)) return;
	yield* rowTexts(root);
	if (depth === 0 || !Array.isArray(root.children)) return;
	for (let index = root.children.length - 1; index >= 0; index--) yield* transcriptTexts(root.children[index], depth - 1);
}
