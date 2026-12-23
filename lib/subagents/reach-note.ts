/**
 * A worker's shell with narrow reads (reach.ts), where a path outside them
 * does not exist: the result of a command that names one says so, because
 * "No such file" would become a finding about a file that is there.
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { withLine } from "./bash-guard.ts";
import type { HiddenPaths } from "./hidden.ts";
import { shownPath } from "./reach.ts";
import { namedOutside } from "./reach-names.ts";

const MAX_SHOWN = 5;

/** The line for a command that names existing places outside, or undefined. */
export function outsideNote(command: unknown, hidden: HiddenPaths, cwd: string): string | undefined {
	if (!hidden.only || typeof command !== "string") return undefined;
	const paths = namedOutside(command, hidden.only, { cwd });
	if (paths.length === 0) return undefined;
	for (const path of paths) hidden.outside?.(path);
	const shown = paths.slice(0, MAX_SHOWN).map((path) => shownPath(path)).join(", ");
	return `${shown}${paths.length > MAX_SHOWN ? ` and ${paths.length - MAX_SHOWN} more` : ""} ${paths.length === 1 ? "is" : "are"} there, but outside the folders that this swarm's workers read, so your sandbox does not show ${paths.length === 1 ? "it" : "them"}. If your task needs ${paths.length === 1 ? "it" : "one"}, say so in your reply; don't call it missing.`;
}

export function withOutsideNotes(definition: ToolDefinition, hidden: HiddenPaths, cwd: string): ToolDefinition {
	if (!hidden.only) return definition;
	return {
		...definition,
		async execute(id, params, signal, onUpdate, ctx) {
			const note = () => outsideNote((params as { command?: unknown }).command, hidden, cwd);
			try {
				const result = await definition.execute(id, params, signal, onUpdate, ctx);
				const line = note();
				return line ? withLine(result, line) : result;
			} catch (error) {
				const line = signal?.aborted ? undefined : note();
				throw line ? new Error(`${error instanceof Error ? error.message : String(error)}\n${line}`, { cause: error }) : error;
			}
		},
	};
}
