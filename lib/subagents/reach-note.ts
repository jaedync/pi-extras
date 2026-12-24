/**
 * A worker's shell with narrow reads (reach.ts), where a path outside them
 * does not exist: the result of a command that names one says so, because
 * "No such file" would become a finding about a file that is there.
 */
import { homedir } from "node:os";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { withLine } from "./bash-guard.ts";
import type { HiddenPaths } from "./hidden.ts";
import { isWide, shownPath } from "./reach.ts";
import { namedPlaces, partsIn } from "./reach-names.ts";

const MAX_SHOWN = 5;

/** `ls ..` and `ls ~` name a folder. In a sentence they are mere signs, so only a command is read so. */
const BARE_FOLDER = /(?<=^|[\s;&|(])(\.\.|~|\$HOME)\/?(?=$|[\s;&|)])/g;

const listed = (paths: readonly string[], home: string): string => `${paths.slice(0, MAX_SHOWN).map((path) => shownPath(path, home)).join(", ")}${paths.length > MAX_SHOWN ? ` and ${paths.length - MAX_SHOWN} more` : ""}`;

/** The lines for a command that names existing places outside, or a folder that its shell has only a part of; or undefined. */
export function outsideNote(command: unknown, { only, outside: tell }: HiddenPaths, cwd: string, home = homedir(), own = home): string | undefined {
	if (!only || typeof command !== "string") return undefined;
	const { outside, partial } = namedPlaces(command.replace(BARE_FOLDER, "$1/."), only, { cwd, home: own });
	// The report suggests these for `read`, which is no place for the whole home folder.
	for (const path of [...outside, ...partial.filter((folder) => !isWide(folder, home))]) tell?.(path);
	const one = outside.length === 1;
	const lines = [
		...(outside.length > 0 ? [`${listed(outside, home)} ${one ? "is" : "are"} there, but outside the folders that this swarm's workers read, so your sandbox does not show ${one ? "it" : "them"}. If your task needs ${one ? "it" : "one"}, say so in your reply; don't call it missing.`] : []),
		...(partial.length > 0 ? [`${listed(partial, home)} ${partial.length === 1 ? "is" : "are"} shown only in part: your sandbox has ${listed([...new Set(partial.flatMap((folder) => partsIn(only, folder)))], home)} of it, and leaves out what else is there. If your task needs more of it, say so in your reply.`] : []),
	];
	return lines.length > 0 ? lines.join("\n") : undefined;
}

/** `own` is the home folder of the shell itself, when it is not the user's. */
export function withOutsideNotes(definition: ToolDefinition, hidden: HiddenPaths, cwd: string, own?: string): ToolDefinition {
	if (!hidden.only) return definition;
	return {
		...definition,
		async execute(id, params, signal, onUpdate, ctx) {
			const note = () => outsideNote((params as { command?: unknown }).command, hidden, cwd, homedir(), own);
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
