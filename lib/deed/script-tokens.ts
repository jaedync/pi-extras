/**
 * The parts of a script that say what it does: its strings, the tool calls
 * they are arguments of, and the function each string is given to. Comments
 * and regular expressions are stepped over, so a quote in one hides nothing.
 */

/** A comment, a regular expression, a string (to the text's end when nothing closes it), the start of a tool call, or a bracket. */
const TOKEN = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|\/(?<=(?:^|[(,=:[!&|?{};+\n>]|\breturn)\s{0,20}\/)(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[*])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])*\/[a-z]*|(?<quote>['"`])(?<raw>(?:\\[\s\S]|(?!\k<quote>)[^\\])*)(?<close>\k<quote>|\\?$)|\btools(?:\.(?<dotted>\w+)|\[["'](?<keyed>\w+)["']\])\s*\(|(?<bracket>[()[\]{}])/g;
/** What a string is put together with: `"rm -rf " + dir + "/x"`. */
const JOINED = /\s*\+\s*(?:(['"`])((?:\\[\s\S]|(?!\1)[^\\])*)\1|[\w$][\w$.]*(?:\([^()'"`]{0,60}\)|\[[^[\]'"`]{0,60}\])?)/y;
/** The argument a string is the value of, or the end of: `path: dir + "/a.ts"`. */
const KEY = /(?:^|[{,\s])["']?(?<key>\w+)["']?\s*:\s*(?:(?<list>\[)?\s*|(?<joined>(?:[^,:'"`()]|\([^()]{0,40}\)){1,40}\+\s*))$/;
/** The variable a string is kept in. */
const KEPT = /\b(?:const|let|var)\s+(?<name>\w+)(?:\s*:\s*\w+)?\s*=\s*$/;
/** Text for a reader, by the word before it. */
const SPOKEN = /\b(?:return|throw|case)\s*$/;
/** Functions whose text is for a reader. */
const SPEAKS = /(?:^|\.)(?:log|error|warn|info|debug|print|text|notify|display|describe|includes|startsWith|endsWith|indexOf|split|join|match|test|replace|replaceAll|\w*Error|assert\w*)$/;
/** A value in a template: what it will be is not in the text. */
const HOLE = /\$\{(?:[^{}]|\{[^{}]*\})*\}/g;
/** Right before a file's name it is the folder: `${dir}notes.md`. */
const FOLDER = /(?<=^|[\s"'=])\$\{[^{}]*\}(?=[\w-]+\.\w)/g;

const ESCAPES: Readonly<Record<string, string>> = { n: "\n", t: "\t", r: "\r", "\n": "" };
const plainText = (raw: string): string => raw.replace(/\\([\s\S])/g, (_all, char: string) => ESCAPES[char] ?? char).replace(FOLDER, "…/").replace(HOLE, "…");

export type Token =
	| { readonly kind: "call"; readonly name: string }
	| { readonly kind: "open" | "close" }
	| {
		readonly kind: "string";
		readonly value: string;
		/** The argument, or the variable, it is the value of. */
		readonly key?: string;
		/** It is the first of a list, or one after it. */
		readonly list: boolean;
		/** It ends a value put together from parts, or starts one. */
		readonly part: "end" | "start" | "whole";
		/** Its end is there. */
		readonly ended: boolean;
		/** A reader sees it: it is printed, thrown, returned or compared with. */
		readonly spoken: boolean;
	};

/** The rest of a value put together from parts; what is no string is `…`. */
function joinedTo(text: string, at: number): { readonly value: string; readonly end: number } {
	let value = "", end = at;
	for (let match = matchAt(text, end); match; match = matchAt(text, end)) {
		value += match[1] ? plainText(match[2] ?? "") : "…";
		end += match[0].length;
	}
	return { value, end };
}
function matchAt(text: string, at: number): RegExpExecArray | null {
	JOINED.lastIndex = at;
	return JOINED.exec(text);
}

const NEAR = 80;
/** The parts of the script, in order. */
export function* tokensOf(text: string): Generator<Token> {
	/** For each open bracket, whether the text in it is for a reader. */
	const speaking: boolean[] = [];
	let past = 0, last: { readonly end: number; readonly key?: string } | undefined;
	for (const match of text.matchAll(TOKEN)) {
		if (match.index < past) continue;
		const { quote, raw = "", close, dotted, keyed, bracket } = match.groups ?? {};
		const name = dotted ?? keyed;
		const before = text.slice(Math.max(0, match.index - NEAR), match.index);
		if (name) {
			speaking.push(false);
			yield { kind: "call", name };
		} else if (bracket && "([{".includes(bracket)) {
			const callee = bracket === "(" ? /([\w$.]+)\s*$/.exec(before)?.[1] : undefined;
			speaking.push(callee ? SPEAKS.test(callee) : speaking.at(-1) ?? false);
			yield { kind: "open" };
		} else if (bracket) {
			speaking.pop();
			yield { kind: "close" };
		} else if (quote) {
			const ended = close === quote;
			const end = match.index + match[0].length;
			const joined = ended ? joinedTo(text, end) : { value: "", end };
			past = joined.end;
			const given = KEY.exec(before)?.groups ?? {};
			const next = last && /^\s*,\s*$/.test(text.slice(last.end, match.index)) ? last.key : undefined;
			const key = given.key ?? next ?? KEPT.exec(before)?.groups?.name;
			// Only a list goes on after a comma.
			last = { end: past, ...(given.list || next ? { key } : {}) };
			yield {
				kind: "string", value: plainText(raw) + joined.value, ...(key ? { key } : {}), list: Boolean(given.list ?? next),
				part: given.joined ? "end" : joined.end > end ? "start" : "whole", ended, spoken: !given.key && ((speaking.at(-1) ?? false) || SPOKEN.test(before)),
			};
		}
	}
}
