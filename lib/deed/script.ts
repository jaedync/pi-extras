/**
 * What a codemode script will do, from its text alone: the tools it calls by
 * name with what they work on, and the shell commands it holds as strings
 * (scripts often keep them in a list, or pass them to a helper). Text that a
 * script writes to a file, sends or prints is not read for commands.
 */
import type { Deed } from "./deed.ts";
import { tokensOf } from "./script-tokens.ts";
import { isCommand, shellDeeds, UNKNOWN } from "./shell.ts";

/** Characters read; a longer script has said enough by then. */
const READ_MAX = 40_000;
const DEEDS_MAX = 24;
/** Arguments and variables whose text is no command, though it can hold one. */
const PROSE = new Set(["content", "oldText", "newText", "old_string", "new_string", "text", "message", "msg", "note", "task", "prompt", "body", "payload", "title", "description", "intro", "page", "summary", "query", "pattern", "path", "url", "error", "reason", "label"]);
const SHELLS = new Set(["bash", "shell"]);

interface Call {
	readonly name: string;
	/** Its arguments that are plain strings or lists of them, as far as they are whole. */
	readonly args: Readonly<Record<string, string | readonly string[]>>;
	/** Brackets open around its arguments. */
	readonly depth: number;
	/** The command it runs was read. */
	readonly told: boolean;
}

/** `deedsOf` says what one call does; `open`: more of the script may still come. */
export function scriptDeeds(code: string, deedsOf: (name: string, args: Call["args"]) => readonly Deed[], open = false): readonly Deed[] {
	const more = open || code.length > READ_MAX;
	const deeds: Deed[] = [];
	let call: Call | undefined;
	let depth = 0;
	/** Calls of a shell whose command is not in them, and commands found outside of a call. */
	let untold = 0, loose = 0;
	const endCall = () => {
		if (call && !SHELLS.has(call.name)) deeds.push(...deedsOf(call.name, call.args));
		else if (call && !call.told) untold++;
		call = undefined;
	};
	for (const token of tokensOf(code.slice(0, READ_MAX))) {
		if (deeds.length >= DEEDS_MAX) break;
		if (token.kind === "call") {
			endCall();
			call = { name: token.name, args: {}, depth: ++depth, told: false };
		} else if (token.kind !== "string") {
			depth += token.kind === "open" ? 1 : -1;
			if (call && depth < call.depth) endCall();
		} else {
			const { value, key, ended, list } = token;
			if (key === "command" ? !call || SHELLS.has(call.name) : !token.spoken && !PROSE.has(key ?? "") && isCommand(value)) {
				const found = shellDeeds(value, { open: more && !ended }).filter((one) => one !== UNKNOWN);
				deeds.push(...found);
				if (call && key === "command") call = { ...call, told: true };
				else loose++;
				continue;
			}
			// A string that is still written, or the start of one put together, is no whole path or name.
			const whole = ended && token.part !== "start" && !(token.part === "end" && /^[._-]/.test(value));
			if (!call || !key || !whole || depth > call.depth + 2) continue;
			const known = call.args[key];
			if (known === undefined || (list && Array.isArray(known))) call = { ...call, args: { ...call.args, [key]: list ? [...(known ?? []), value] : value } };
		}
	}
	if (!more || (call && Object.keys(call.args).length > 0)) endCall();
	// A command the script keeps as a string was found there; one that it puts together in another way can only be told of.
	return untold > loose && deeds.length > 0 && !more ? [...deeds, UNKNOWN] : deeds;
}
