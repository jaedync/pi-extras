/**
 * A shell command as the simple commands in it, each a list of words, for
 * saying what it does. It reads any text without failing: what the shell
 * would refuse, or what is not all there yet, gives the words that are. It
 * decides nothing about how a command runs (chain/split.ts does).
 */

export interface Simple {
	readonly words: readonly string[];
	/** The commands inside its words: `$(…)`, `` `…` `` and `<(…)`. */
	readonly inner: readonly string[];
	/** The file its output goes to. */
	readonly out?: string;
	/** Its input is written in the command itself. */
	readonly doc: boolean;
	/** It reads what the command before it prints. */
	readonly piped: boolean;
	/** More of it may still come. */
	readonly open: boolean;
}

/** Characters read outside of here-documents; a longer command has said enough by then. */
const READ_MAX = 20_000;
const COMMANDS_MAX = 40;
const BLANK = /[ \t\r]/;

/** Parts inside each other that are followed; text nested deeper is no command anyone wrote. */
const NESTED_MAX = 50;

/** Commands in one word that are read. */
const INNER_MAX = 8;

/** Where the part that starts with an opening quote or `$(` at `at` ends, or the text's end. */
function skip(text: string, at: number, depth = 0): number {
	if (depth > NESTED_MAX) return text.length + 1;
	if (isSum(text, at)) return skipSum(text, at);
	const open = text[at];
	if (open === "'") return end(text, text.indexOf("'", at + 1));
	if (open === "`") return end(text, text.indexOf("`", at + 1));
	let i = at + 1;
	if (open === '"') {
		for (; i < text.length; i++) {
			if (text[i] === "\\") i++;
			else if (text[i] === '"') return i + 1;
			else if (text[i] === "$" && text[i + 1] === "(") i = skip(text, i + 1, depth + 1) - 1;
		}
		return text.length + 1;
	}
	// A `(`: up to its own `)`, past quotes and here-documents.
	const docs: string[] = [];
	for (; i < text.length; i++) {
		const char = text[i];
		if (char === "\\") i++;
		else if (char === ")") return i + 1;
		else if (char === "(" || char === "'" || char === '"' || char === "`") i = skip(text, i, depth + 1) - 1;
		else if (char === "<" && text[i + 1] === "<" && text[i + 2] !== "<") {
			const mark = DOC.exec(text.slice(i, i + 80));
			if (mark) { docs.push(mark[1] ?? mark[2] ?? mark[3] ?? ""); i += mark[0].length - 1; }
		} else if (char === "\n" && docs.length > 0) i = pastDocs(text, i + 1, docs.splice(0)) - 1;
	}
	return text.length + 1;
}
/** Past `((…))`, a sum: nothing in it is a command, and `<<` in it is no here-document. */
function skipSum(text: string, at: number): number {
	let depth = 0;
	for (let i = at; i < text.length; i++) {
		if (text[i] === "(") depth++;
		else if (text[i] === ")" && --depth === 0) return i + 1;
	}
	return text.length + 1;
}
const isSum = (text: string, at: number): boolean => text[at] === "(" && text[at + 1] === "(";

/** The commands in a part of a word: all of `$(…)` or `` `…` ``, and those a double-quoted text holds. */
function innerOf(part: string): readonly string[] {
	const found: string[] = [];
	for (let i = 0; i < part.length && found.length < INNER_MAX; i++) {
		if (part[i] === "\\") i++;
		else if (part[i] === "`" || (part[i] === "$" && part[i + 1] === "(")) {
			const from = part[i] === "`" ? i : i + 1;
			const to = isSum(part, from) ? skipSum(part, from) : skip(part, from);
			if (!isSum(part, from)) found.push(part.slice(from + 1, to - 1));
			i = to - 1;
		}
	}
	return found;
}
const end = (text: string, found: number): number => (found < 0 ? text.length + 1 : found + 1);

const DOC = /^<<-?[ \t]*(?:'([^']*)'|"([^"]*)"|\\?([^\s;&|<>()'"]+))/;

/** Past the bodies of the here-documents that start at `at`, one after the other. */
function pastDocs(text: string, at: number, marks: readonly string[]): number {
	return marks.reduce((from, mark) => {
		for (let line = from; line < text.length;) {
			const stop = text.indexOf("\n", line);
			const last = stop < 0 ? text.length : stop;
			if (last - line < mark.length + 40 && text.slice(line, last).trim() === mark) return stop < 0 ? text.length : stop + 1;
			line = last + 1;
		}
		return text.length;
	}, at);
}

/** `open`: more of the text may still come, so its last word is left out until something ends it. */
export function simpleCommands(text: string, open = false): readonly Simple[] {
	const found: Simple[] = [];
	const docs: string[] = [];
	let words: string[] = [], word: string | undefined, out: string | undefined;
	let inner: string[] = [];
	let doc = false, piped = false, target: "out" | "none" | undefined;
	let read = 0;

	const endWord = () => {
		if (word === undefined) return;
		if (target === "out") out = word;
		else if (target === undefined) words.push(word);
		word = undefined;
		target = undefined;
	};
	const endCommand = (pipes: boolean, more = false) => {
		endWord();
		if (words.length > 0 || out !== undefined || inner.length > 0) found.push({ words, inner, ...(out !== undefined ? { out } : {}), doc, piped, open: more });
		words = [];
		inner = [];
		out = undefined;
		doc = false;
		target = undefined;
		piped = pipes;
	};

	/** `<` and `>` compare here: `[[ $a > b ]]`. */
	const compares = (): boolean => words.includes("[[") && !words.includes("]]");
	/** Only words that can stand before `((…))` came so far. */
	const mayCount = (): boolean => word === undefined && words.every((one) => /^(?:if|elif|while|until|then|do|else|for|!)$/.test(one));

	let i = 0;
	while (i < text.length && read++ < READ_MAX && found.length < COMMANDS_MAX) {
		const char = text.charAt(i), next = text[i + 1];
		if (char === "\\") {
			if (next !== "\n") word = (word ?? "") + (next ?? "");
			i += 2;
		} else if (char === "'" || char === '"' || char === "`" || (char === "$" && next === "(")) {
			const from = char === "$" ? i + 1 : i;
			const to = skip(text, from);
			if (to > text.length && open) return [...found, ...unfinished()];
			const part = char === "'" || char === '"' ? text.slice(i + 1, Math.min(to, text.length + 1) - 1) : text.slice(i, to);
			if (char !== "'") inner.push(...innerOf(part));
			word = (word ?? "") + (char === '"' ? part.replace(/\\(["\\$`])/g, "$1") : part);
			i = to;
		} else if ((char === "<" || char === ">") && !compares()) {
			// A number or `&` before it names a stream, and is no word.
			const stream = word !== undefined && /^\d+$/.test(word) ? word : undefined;
			if (stream !== undefined) word = undefined;
			else endWord();
			const mark = char === "<" && next === "<" && text[i + 2] !== "<" ? DOC.exec(text.slice(i, i + 80)) : undefined;
			if (mark) {
				docs.push(mark[1] ?? mark[2] ?? mark[3] ?? "");
				doc = true;
				i += mark[0].length;
			} else if (next === "(") {
				const to = skip(text, i + 1);
				if (to > text.length && open) return [...found, ...unfinished()];
				inner.push(text.slice(i + 2, to - 1));
				i = to;
			}
			else {
				const sign = /^(?:<<<|<>|<&|<|>>|>&|>\||>)/.exec(text.slice(i, i + 3))?.[0] ?? char;
				target = char === ">" && sign !== ">&" && (stream === undefined || stream === "1") ? "out" : "none";
				i += sign.length;
			}
		} else if (char === "\n") {
			endCommand(false);
			i = docs.length > 0 ? pastDocs(text, i + 1, docs.splice(0)) : i + 1;
		} else if (char === "&" && next === ">") {
			endWord();
			i += text[i + 2] === ">" ? 3 : 2;
			target = "none";
		} else if (char === ";" || char === "&" || char === "|" || char === ")") {
			const pipes = char === "|" && next !== "|";
			endCommand(pipes);
			i += next === char || (pipes && next === "&") ? 2 : 1;
		} else if (isSum(text, i) && mayCount()) {
			i = skipSum(text, i);
		} else if (char === "(" && word === undefined) {
			endCommand(false);
			i++;
		} else if (BLANK.test(char)) {
			endWord();
			i++;
		} else if (char === "#" && word === undefined) {
			const stop = text.indexOf("\n", i);
			i = stop < 0 ? text.length : stop;
		} else {
			word = (word ?? "") + char;
			i++;
		}
	}
	if (i < text.length || !open) {
		endCommand(false);
		return found;
	}
	return [...found, ...unfinished()];

	/** The command that is still written, without the word that is. */
	function unfinished(): readonly Simple[] {
		word = undefined;
		const before = found.length;
		endCommand(false, true);
		return found.splice(before);
	}
}
