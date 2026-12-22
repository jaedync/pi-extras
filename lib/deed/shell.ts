/**
 * What a shell command does: "Search for kv_pool in engine, check git
 * status". Each simple command gives a deed, by tables of the programs
 * agents run most (shell-files, shell-git, shell-build, shell-system); one
 * that is in none is named ("Run rex capture"). A pipe says what its first
 * command does, and what a later one changes or sends.
 */
import { isAddress, nameOf, placeOf, type Deed } from "./deed.ts";
import { BUILDS } from "./shell-build.ts";
import { FILES } from "./shell-files.ts";
import { git } from "./shell-git.ts";
import { onlyShows, shows, SYSTEM } from "./shell-system.ts";
import { simpleCommands, type Simple } from "./shell-words.ts";
import { aside, deed, NONE, option, pastOptions, runs, type Call, type Table } from "./words.ts";

/** A command inside a command inside a command says enough. */
const DEPTH_MAX = 3;
const PROGRAMS: Table = { ...FILES, ...BUILDS, ...SYSTEM, git };
/** Words that set something up, or steer the shell: nothing to say. */
const SILENT = new Set(["export", "set", "umask", "true", "false", ":", "source", ".", "wait", "trap", "ulimit", "shopt", "unset", "read", "local", "declare", "return", "exit", "[", "[[", "test", "done", "fi", "esac", "}", "break", "continue", "pushd", "popd", "disown"]);
/** Words before a command that are not it. */
const LEADING = new Set(["if", "then", "else", "elif", "while", "until", "do", "!", "{", "time", "builtin", "exec", "nohup"]);
const HEADS = new Set(["for", "case", "select", "function"]);
/** Programs that run another: their options with a value, and how many words of their own come first. */
const WRAPPERS: Readonly<Record<string, readonly [string, number]>> = {
	timeout: ["-k -s --kill-after --signal", 1], sudo: ["-u -g -h -p -C", 0], doas: ["-u -C", 0], env: ["-u -C -S --unset --chdir", 0], nice: ["-n", 0], ionice: ["-c -n", 0],
	stdbuf: ["-i -o -e", 0], command: ["", 0], xargs: ["-n -P -I -d -L -s -a -E", 0], npx: ["-p --package", 0], uvx: ["--from --with -p --python", 0], setsid: ["", 0], chronic: ["", 0], flock: ["-w -E", 1],
	sshpass: ["-p -f -d -P", 0], watch: ["-n --interval", 0], parallel: ["-j --jobs", 0],
};
const FEEDS = new Set(["xargs", "parallel"]);
/** Programs whose next word says what they do. */
const WORDS_OF: Readonly<Record<string, number>> = { rex: 2, docker: 2, podman: 2, kubectl: 2 };
/** Programs that pass text on: after a pipe they add nothing. */
const FILTERS = new Set(["sort", "uniq", "cut", "tr", "column", "paste", "tac", "rev", "fold", "nl", "xxd", "od", "hexdump", "strings", "comm", "join", "shuf", "fmt", "more", "iconv", "sha256sum", "md5sum", "base64", "gzip", "gunzip", "zcat", "cat", "head", "tail", "less", "awk", "sed", "jq", "rg", "grep", "wc"]);
/** Programs that answer a small question, mostly for another command. */
const HELPERS = new Set(["basename", "dirname", "realpath", "readlink", "seq", "nproc", "id", "whoami", "hostname", "uname", "expr", "bc", "tty", "tput", "getconf", "stat", "file", "sync", "clear", "type", "printenv"]);
const NAMELY = /^[\w@~][\w@~.:/+-]{0,39}$/;
/** Files whose own words are the command's: nothing is read from them. */
const WRITERS = /^(?:cat|echo|printf)$/;

/** A plain word as it may show: of a path the name, of `user:password@host` the host. */
const wordOf = (word: string): string => {
	const [, host] = /^[^@]+[:/][^@]*@(.+)$/.exec(word) ?? [];
	return host && !isAddress(word) ? host : word.includes("/") ? nameOf(word) : word;
};

/** `Run rex capture`: the program and its first plain words, up to the first option. */
function named({ program, args }: Call): readonly Deed[] {
	const stop = args.findIndex((arg) => !NAMELY.test(arg));
	const words = args.slice(0, Math.min(WORDS_OF[program] ?? 1, stop < 0 ? args.length : stop)).map(wordOf);
	const said = runs(program, ...words);
	return HELPERS.has(program) ? aside(1, said) : said;
}

/** What a wrapper runs: its words past the wrapper's options, their values and its own words. */
const rest = (args: readonly string[], valued: string, own: number): readonly string[] => pastOptions(args, valued, /^(?:-|\w+=)/).slice(own);
/** The words `xargs` runs, with the mark that stands for what it is given as `{}`. */
function fedWords(args: readonly string[], words: readonly string[]): readonly string[] {
	const mark = option(args.slice(0, args.length - words.length), "-I");
	return mark && mark !== "{}" ? words.map((word) => word.split(mark).join("{}")) : words;
}

function readWords(words: readonly string[], from: Simple, depth: number, fed = false): readonly Deed[] {
	let at = 0;
	while (LEADING.has(words[at] ?? "") || /^\w+\+?=/.test(words[at] ?? "")) at++;
	const [path, ...args] = words.slice(at);
	const deeper = (next: readonly string[], feeds = fed): readonly Deed[] => (depth >= DEPTH_MAX ? NONE : readWords(next, from, depth + 1, feeds));
	// `$(…)` in the text is run before it, by the command this one is in.
	const inside = (text: string): readonly Deed[] => (depth >= DEPTH_MAX ? NONE : deedsIn(from.inner.reduce((left, inner) => left.split(`$(${inner})`).join("…"), text), false, depth + 1));
	if (path === undefined || HEADS.has(path) || SILENT.has(path)) return NONE;
	// `npx tool@latest` runs `tool`.
	const program = (path.split("/").at(-1) ?? "").replace(/(?<=\w)@[\w.^~-]+$/, "");
	if (program === "eval") return inside(args.join(" "));
	if (program === "uv" && args[0] === "run") return readWords(rest(args.slice(1), "--with -p --python --project --directory --from", 0), from, depth, fed);
	if (program === "command" && /^-[vV]$/.test(args[0] ?? "")) return aside(1, deed("look for", args.slice(1).map(nameOf)));
	const wraps = Object.hasOwn(WRAPPERS, program) ? WRAPPERS[program] : undefined;
	if (program === "flock" && wraps && rest(args, ...wraps)[0] === "-c") return inside(rest(args, ...wraps)[1] ?? "");
	if (wraps) return FEEDS.has(program) ? deeper(fedWords(args, rest(args, ...wraps)), true) : deeper(rest(args, ...wraps));
	const call: Call = { program, args, from, fed, inside, run: (next) => deeper(next, true) };
	const target = from.out === undefined || from.out.startsWith("/dev/") ? undefined : placeOf(from.out);
	if (target !== undefined && WRITERS.test(program)) return deed("write", [target]);
	const known = Object.hasOwn(PROGRAMS, program) ? PROGRAMS[program] : undefined;
	if (known) return known(call);
	// A program run by its path is a file of the project's own; one still written has no whole name yet.
	if (!/^\$?[\w.+-]*\w$/.test(program)) return NONE;
	return path.includes("/") && !/^\/(?:usr|bin|opt)\b|\.(?:cargo|local|bun|npm)\//.test(path) ? deed("run", [nameOf(path)]) : named(call);
}

const filters = (one: Deed): boolean => one.verb === "run" && FILTERS.has(one.things?.[0]?.split(" ")[0] ?? "");

/** What one simple command does: its own words, the file its output goes to, and the commands inside its words. */
function readCommand(command: Simple, depth: number): readonly Deed[] {
	const { words, out } = command;
	const target = out && !out.startsWith("/dev/") ? deed("write", [placeOf(out)]) : NONE;
	const own = readWords(words, command, depth);
	// Of a command that only shows something, the file it fills is the part that matters.
	const all = own.every((one) => shows(one) || filters(one)) ? [...own, ...target] : own;
	const inner = depth >= DEPTH_MAX ? NONE : command.inner.flatMap((text) => deedsIn(text, false, depth + 1));
	return [...inner.filter((one) => !onlyShows(one) || all.every((mine) => mine.small)), ...all];
}

/** A step of a pipe that is worth a word after the first. */
const adds = (one: Deed): boolean => !onlyShows(one) && !filters(one);

function deedsIn(text: string, open: boolean, depth: number): readonly Deed[] {
	const deeds: Deed[] = [];
	let told = false;
	for (const command of simpleCommands(text, open)) {
		if (!command.piped) told = false;
		const found = readCommand(command, depth);
		deeds.push(...(told ? found.filter(adds) : found));
		told ||= found.some((one) => !one.small);
	}
	return deeds;
}

/** A command of which nothing can be said. */
export const UNKNOWN: Deed = { verb: "run a command", bare: true };
/** What the command does, step by step; `open`: more of it may still come. */
export function shellDeeds(command: string, { open = false }: { readonly open?: boolean } = {}): readonly Deed[] {
	const deeds = deedsIn(command, open, 0);
	// A step that only sets the scene waits: what it is for may come after it.
	if (open) return deeds.filter((one) => !one.small);
	return deeds.length > 0 || !command.trim() ? deeds : [UNKNOWN];
}

// ── Is a text a command? ──

/** Programs that are common words too: a text that starts with one is a command only with an option or a path. */
const WORDS = new Set(["find", "make", "test", "diff", "date", "touch", "which", "head", "tail", "less", "top", "cat", "sleep", "node", "tree", "free", "echo", "env", "time", "command", "read", "set", "true", "source", "wait", "exit", "return", "local", "nice", "for", "if", "while", "case", "select", "do", "then", "function", "watch", "kill", "file", "parallel"]);
const GUESS_CHARS = 400;
/** Words a line of a program begins with, never a command. */
const CODE = new Set(["const", "let", "var", "import", "from", "async", "await", "use", "pub", "fn", "def", "class", "struct", "public", "static", "impl"]);
/** The text is a shell command, as far as its first words can tell. */
export function isCommand(text: string): boolean {
	if (!/^[\s({]*[\w./~$]/.test(text) || !/\s/.test(text.trim())) return false;
	const commands = simpleCommands(text.slice(0, GUESS_CHARS)).slice(0, 4);
	const headOf = ({ words }: Simple) => words.findIndex((word) => !/^\w+=/.test(word));
	const programOf = (command: Simple): string => command.words[headOf(command)]?.split("/").at(-1) ?? "";
	const known = (program: string): boolean => Object.hasOwn(PROGRAMS, program) || Object.hasOwn(WRAPPERS, program) || SILENT.has(program) || HEADS.has(program) || LEADING.has(program);
	const sure = (command: Simple): boolean => {
		const program = programOf(command);
		const args = command.words.slice(headOf(command) + 1);
		return known(program) && args.length > 0 && (!WORDS.has(program) || args.some((arg) => /^-\w|[/.]\w/.test(arg)));
	};
	const [first] = commands;
	return first !== undefined && !commands.some((command) => CODE.has(programOf(command))) && (headOf(first) < 0 || known(programOf(first))) && commands.some(sure);
}
