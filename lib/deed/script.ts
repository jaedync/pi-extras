/**
 * What a codemode script will do, from its text alone: the tools it calls by
 * name with what they work on, and the shell commands it holds as strings
 * (scripts often keep them in a list, or pass them to a helper). The text of
 * a file or a message it writes is not read for commands.
 */
import type { Deed } from "./deed.ts";
import { isCommand, shellDeeds, UNKNOWN } from "./shell.ts";

/** Characters read; a longer script has said enough by then. */
const READ_MAX = 40_000;
const DEEDS_MAX = 24;
/** A comment, a string (to the text's end when nothing closes it), the start of a tool call, or a bracket. */
const TOKEN = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|(?<quote>['"`])(?<raw>(?:\\[\s\S]|(?!\k<quote>)[^\\])*)(?<close>\k<quote>|\\?$)|\btools(?:\.(?<dotted>\w+)|\[["'](?<keyed>\w+)["']\])\s*\(|(?<bracket>[()[\]{}])/g;
/** The argument a string is the value of, or the end of: `path: dir + "/a.ts"`. */
const KEY = /(?:^|[{,\s])["']?(?<key>\w+)["']?\s*:\s*(?:\[?\s*|(?<joined>[^,:'"`]{1,40}\+\s*))$/;
/** A value in a template: what it will be is not in the text. */
const HOLE = /\$\{(?:[^{}]|\{[^{}]*\})*\}/g;
/** Right before a file's name it is the folder: `${dir}notes.md`. */
const FOLDER = /(?<=^|[\s"'=])\$\{[^{}]*\}(?=[\w-]+\.\w)/g;
/** Arguments whose text is no command, though it can hold one. */
const PROSE = new Set(["content", "oldText", "newText", "old_string", "new_string", "text", "message", "task", "prompt", "body", "payload", "title", "description", "intro", "page", "summary", "query", "pattern", "path", "url"]);
const SHELLS = new Set(["bash", "shell"]);

const ESCAPES: Readonly<Record<string, string>> = { n: "\n", t: "\t", r: "\r", "\n": "" };
const unescape = (text: string): string => text.replace(/\\([\s\S])/g, (_all, char: string) => ESCAPES[char] ?? char);

interface Call {
	readonly name: string;
	/** Its arguments that are plain strings, as far as they are whole. */
	readonly args: Readonly<Record<string, string>>;
	/** Brackets open around its arguments. */
	readonly depth: number;
}

/** `deedsOf` says what one call does; `open`: more of the script may still come. */
export function scriptDeeds(code: string, deedsOf: (name: string, args: Call["args"]) => readonly Deed[], open = false): readonly Deed[] {
	const text = code.slice(0, READ_MAX);
	const more = open || code.length > READ_MAX;
	const deeds: Deed[] = [];
	let call: Call | undefined;
	let depth = 0;
	const endCall = () => {
		// A command that is no plain string is found where the script keeps it, or not at all.
		if (call && !SHELLS.has(call.name)) deeds.push(...deedsOf(call.name, call.args));
		call = undefined;
	};
	for (const match of text.matchAll(TOKEN)) {
		if (deeds.length >= DEEDS_MAX) break;
		const { quote, raw = "", close, dotted, keyed, bracket } = match.groups ?? {};
		const name = dotted ?? keyed;
		if (name) {
			endCall();
			call = { name, args: {}, depth: ++depth };
		} else if (bracket) {
			depth += "([{".includes(bracket) ? 1 : -1;
			if (call && depth < call.depth) endCall();
		} else if (quote) {
			const value = unescape(raw).replace(FOLDER, "…/").replace(HOLE, "…");
			const { key, joined } = KEY.exec(text.slice(Math.max(0, match.index - 60), match.index))?.groups ?? {};
			const ended = close === quote;
			const goesOn = /^\s*\+/.test(text.slice(match.index + match[0].length, match.index + match[0].length + 8));
			if (key === "command" ? !call || SHELLS.has(call.name) : !PROSE.has(key ?? "") && isCommand(value)) deeds.push(...shellDeeds(value, { open: more && !ended }).filter((deed) => deed !== UNKNOWN));
			// A string that is still written is no whole path or name yet.
			else if (call && key && ended && !goesOn && !(joined && /^[._-]/.test(value)) && depth <= call.depth + 2 && call.args[key] === undefined) call = { ...call, args: { ...call.args, [key]: value } };
		}
	}
	if (!more || (call && Object.keys(call.args).length > 0)) endCall();
	return deeds;
}
