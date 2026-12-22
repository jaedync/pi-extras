/**
 * What a shell command does: "Search for kv_pool in engine, check git
 * status". Each simple command gives a deed, by a table of the programs
 * agents run most; one that is not in it is named ("Run rex capture"). A
 * phrase says only what the words of the command say, so a wrong guess is a
 * program's name at worst.
 */
import { addressOf, brief, nameOf, placeOf, tidy, type Deed } from "./deed.ts";
import { simpleCommands, type Simple } from "./shell-words.ts";

/** The words after the program, and the command they are in. */
interface Call {
	readonly program: string;
	readonly args: readonly string[];
	readonly from: Simple;
	readonly depth: number;
}
type Reader = (call: Call) => readonly Deed[];

/** A command inside a command inside a command says enough. */
const DEPTH_MAX = 3;
const NONE: readonly Deed[] = [];
const deed = (verb: string, things: readonly string[] = [], where?: string): readonly Deed[] => [{ verb, ...(things.length > 0 ? { things } : {}), ...(where ? { where } : {}) }];
const small = (rank: 1 | 2, verb: string, ...things: string[]): Reader => () => aside(rank, deed(verb, things));
const aside = (rank: 1 | 2, deeds: readonly Deed[]): readonly Deed[] => deeds.map((one) => ({ ...one, small: rank }));
/** Said once the command is all there: until then its object may still come. */
const once = (call: Call, deeds: readonly Deed[]): readonly Deed[] => (call.from.open ? NONE : deeds);
const always = (verb: string, ...things: string[]): Reader => () => deed(verb, things);

/** The words that are no option and no option's value; `valued`: the options that take one. */
function plain(args: readonly string[], valued = ""): readonly string[] {
	const takes = new Set(valued.split(" ").filter(Boolean));
	const out: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		if (arg === "--") return [...out, ...args.slice(i + 1)];
		if (!arg.startsWith("-") || arg === "-") out.push(arg);
		// `-nA 3`: the last letter of a cluster can take a value too.
		else if (takes.has(arg) || (/^-[A-Za-z]{2,}$/.test(arg) && takes.has(`-${arg.at(-1)}`))) i++;
	}
	return out;
}
/** The value of the first of `names` among the options: `-m x`, `--message=x`. */
function option(args: readonly string[], ...names: string[]): string | undefined {
	for (const [index, arg] of args.entries()) {
		const name = names.find((one) => arg === one || arg.startsWith(`${one}=`) || (!one.startsWith("--") && /^-[a-zA-Z]+$/.test(arg) && arg.endsWith(one.slice(1))));
		if (name) return arg.startsWith(`${name}=`) ? arg.slice(name.length + 1) : args[index + 1];
	}
	return undefined;
}
const has = (args: readonly string[], ...names: string[]): boolean => args.some((arg) => names.includes(arg));

// ── Files ──

const SPREAD_MAX = 12;
/** Lists of alternatives in one path that are followed. */
const LISTS_MAX = 3;
/** `a.{h,cc}` as `a.h` and `a.cc`. */
function spread(path: string, depth = 0): readonly string[] {
	const [, before = "", list, after = ""] = depth < LISTS_MAX ? /^([^{]*)\{([^{}]*,[^{}]*)\}(.*)$/s.exec(path) ?? [] : [];
	return list === undefined ? [path] : list.split(",").slice(0, SPREAD_MAX).flatMap((part) => spread(before + part + after, depth + 1)).slice(0, SPREAD_MAX);
}
const placesOf = (paths: readonly string[]): readonly string[] => [...new Set(paths.flatMap((path) => spread(path)).map(placeOf))];
const files = (verb: string, valued = "", from = 0): Reader => (call) => {
	const named = placesOf(plain(call.args, valued).slice(from));
	return named.length > 0 ? deed(verb, named) : NONE;
};
const PLACES = 2;
function places(paths: readonly string[]): string | undefined {
	const named = placesOf(paths).filter((place) => place !== ".");
	if (named.length === 0) return undefined;
	return named.length <= PLACES ? `in ${named.join(" and ")}` : `in ${named.length} places`;
}

const RG_VALUED = "-A -B -C -e -f -g -j -m -M -r -t -T -E --glob --iglob --type --type-not --max-count --max-columns --replace --sort --threads --context --after-context --before-context --regexp --file --encoding --max-depth --colors --color";
const GREP_VALUED = "-A -B -C -e -f -m --include --exclude --exclude-dir --max-count --context --color";
/** The first things a pattern looks for: `one|two…` for `\\b(one|two|three)\\b`, without what only a regular expression needs. */
const SOUGHT_MAX = 24;
function soughtIn(pattern: string): string {
	const bare = pattern.replace(/\\[bB<>]|(?<=^|\|)\^|\$(?=\||$)/g, "").replace(/^\((?:\?:)?([^()]*)\)$/, "$1").replace(/\\([|(){}[\].*+?/"'-])/g, "$1");
	const parts = bare.split("|").filter(Boolean);
	const [first = pattern, ...others] = parts;
	const more = others.findIndex((_part, index) => [first, ...others.slice(0, index + 1)].join("|").length > SOUGHT_MAX);
	const shown = [first, ...(more < 0 ? others : others.slice(0, more))].join("|");
	const cut = brief(shown);
	return more >= 0 && !cut.endsWith("…") ? `${cut}…` : cut;
}
const search = (valued: string): Reader => ({ args }) => {
	const words = plain(args, valued);
	if (has(args, "--files")) return deed("list", words.length > 0 ? words.map(placeOf) : ["the files"]);
	const given = option(args, "-e", "--regexp");
	const [pattern, ...paths] = given === undefined ? words : [given, ...words];
	return pattern ? deed("search for", [soughtIn(pattern)], places(paths)) : NONE;
};

const find: Reader = (call) => {
	const at = call.args.findIndex((arg) => arg.startsWith("-") && arg.length > 2 || arg === "(" || arg === "!");
	const paths = plain(at < 0 ? call.args : call.args.slice(0, at));
	const name = option(call.args, "-name", "-iname", "-path");
	return name ? deed("find", [brief(name)], places(paths)) : once(call, deed("find files", [], places(paths)));
};

const list: Reader = (call) => {
	const named = placesOf(plain(call.args, "-I -w")).map((place) => (place === "." ? "this folder" : place));
	return named.length > 0 ? deed("list", named) : once(call, deed("list", ["this folder"]));
};

/** `sed -n 1,20p file` reads; `sed -i` edits. */
const sed: Reader = ({ args }) => {
	const words = plain(args, "-e -f --expression --file");
	const named = placesOf(option(args, "-e", "--expression") === undefined ? words.slice(1) : words);
	return named.length > 0 ? deed(args.some((arg) => /^-[a-zA-Z]*i/.test(arg) || arg.startsWith("--in-place")) ? "edit" : "read", named) : NONE;
};

/** `cp a b`, `scp a host:b`: what goes, and to or from which host. */
const copy = (verb: string): Reader => (call) => {
	const words = plain(call.args, "-e -P -i -o -F -J --exclude --include --rsh --filter -t");
	const [target, sources] = [words.at(-1) ?? "", words.slice(0, -1)];
	const [from] = sources;
	if (from === undefined) return NONE;
	const hostOf = (path: string) => /^(?:[^/@]+@)?([\w.-]{2,}):/.exec(path)?.[1];
	const host = hostOf(target), source = hostOf(from);
	const named = sources.map((path) => placeOf(path.replace(/^[^/:]+:/, "")));
	return once(call, deed(verb, named, host ? `to ${host}` : source ? `from ${source}` : undefined));
};

/** The words after the leading options and the values of those named in `valued`. */
function pastOptions(args: readonly string[], valued: string, isOption = /^-/): readonly string[] {
	const takes = new Set(valued.split(" "));
	let at = 0;
	for (let arg = args[at]; arg !== undefined && isOption.test(arg); arg = args[at]) at += takes.has(arg) ? 2 : 1;
	return args.slice(at);
}

// ── Git ──

const GIT_VALUED = "-C -c --git-dir --work-tree --namespace";
/** The first line of a commit message, also of one that a here-document in it holds. */
const subject = (message: string | undefined): string | undefined => {
	const [first = "", ...others] = (message ?? "").split("\n");
	const line = (/^\$\(cat\s*<</.test(first) ? others : [first, ...others]).find((one) => one.trim() !== "");
	return line ? brief(line, 60) : undefined;
};
const GIT: Readonly<Record<string, Reader>> = {
	status: always("check", "git status"),
	diff: always("read", "the git diff"),
	log: always("read", "the git log"),
	reflog: always("read", "the git log"),
	blame: files("read", "-L"),
	grep: search(GREP_VALUED),
	show: (call) => {
		const [what] = plain(call.args, "-U --format --pretty");
		const [rev = "", path] = what?.split(/:(.*)/s) ?? [];
		if (path) return deed("read", [placeOf(path)], `at ${brief(rev || "the index", 24)}`);
		return what ? deed("read", [`commit ${brief(rev, 24)}`]) : once(call, deed("read", ["the last commit"]));
	},
	add: (call) => (has(call.args, "-A", "--all", "-u", ".") ? deed("stage", ["all changes"]) : files("stage")(call)),
	commit: (call) => {
		const message = subject(option(call.args, "-m", "--message"));
		return message ? deed("commit", [message]) : once(call, deed(has(call.args, "--amend") ? "amend the last commit" : "commit"));
	},
	push: (call) => { const [to] = plain(call.args, "-o"); return to ? deed("push", [], `to ${brief(to)}`) : once(call, deed("push")); },
	fetch: always("fetch from git"),
	pull: always("pull from git"),
	clone: (call) => { const [from] = plain(call.args, "-b --branch --depth"); return from ? deed("clone", [nameOf(from).replace(/\.git$/, "")]) : NONE; },
	"rev-parse": small(1, "check", "a git commit"),
	merge: (call) => { const [from] = plain(call.args, "-m -s -X"); return from ? deed("merge", [brief(from)]) : once(call, deed("run", ["git merge"])); },
};
const GIT_PAIRS = new Set(["worktree", "stash", "remote", "submodule", "bisect", "notes", "tag", "branch"]);
const git: Reader = (call) => {
	const [name, ...args] = pastOptions(call.args, GIT_VALUED);
	if (!name) return NONE;
	const known = Object.hasOwn(GIT, name) ? GIT[name] : undefined;
	if (known) return known({ ...call, args });
	const [next] = GIT_PAIRS.has(name) && /^[a-z][a-z-]*$/.test(args[0] ?? "") ? args : [];
	return deed("run", [["git", name, next].filter(Boolean).join(" ")]);
};

// ── Tests, builds and checks ──

const RUN_TESTS = "run the tests";
const test = (paths: readonly string[], of?: string): readonly Deed[] => {
	const named = paths.filter((path) => /\.\w+$/.test(path));
	return deed(RUN_TESTS, [], of ? `of ${brief(of)}` : places(named));
};
const build = (tool: string, valued = ""): Reader => (call) => {
	const [target] = plain(call.args, valued);
	if (target && /^(?:test|check)/.test(target)) return deed(RUN_TESTS);
	return target ? deed("build", [nameOf(target)]) : once(call, deed("build", [], `with ${tool}`));
};
const check = (tool: string): Reader => always("check the code", `with ${tool}`);
const compile: Reader = ({ args }) => {
	const source = plain(args, "-o -I -L -l -x -include -isystem").filter((arg) => /\.(?:c|cc|cpp|cxx|cu|hip|m|mm|rs|s)$/i.test(arg));
	return source.length > 0 ? deed("compile", source.map(nameOf)) : NONE;
};
const cargo: Reader = (call) => {
	const [name, ...rest] = call.args.filter((arg, at) => at > 0 || !arg.startsWith("+"));
	const of = option(rest, "-p", "--package");
	switch (name) {
		case undefined: return NONE;
		case "test": case "nextest": return test([], of);
		case "build": return of ? deed("build", [brief(of)]) : once(call, deed("build", [], "with cargo"));
		case "clippy": case "check": return deed("check the code", [], `with ${name === "clippy" ? "clippy" : "cargo"}`);
		default: return deed("run", [`cargo ${brief(name)}`]);
	}
};
const cmake: Reader = (call) => {
	const target = option(call.args, "--target", "-t");
	if (has(call.args, "--build")) return target ? deed("build", [brief(target)]) : once(call, deed("build", [], "with cmake"));
	return once(call, deed("set up the build", [], "with cmake"));
};
const npm: Reader = (call) => {
	const [name, script] = plain(call.args, "-C --prefix -w --workspace");
	if (name === "test" || name === "t") return deed(RUN_TESTS);
	if (name === "install" || name === "i" || name === "ci") return deed("install", ["packages"]);
	if (name !== "run") return name ? deed("run", [`${call.program} ${brief(name)}`]) : NONE;
	if (!script) return NONE;
	if (/^test/.test(script)) return deed(RUN_TESTS);
	return /^build/.test(script) ? deed("build", [], `with ${call.program}`) : deed("run", [`${call.program} ${brief(script)}`]);
};

// ── Scripts ──

/** `python3 file`, `python3 -c …`, `python3 - <<…`; `language` names one without a file. */
const script = (language: string, inline: readonly string[], valued: string): Reader => (call) => {
	const { args, from } = call;
	const module = language === "Python" ? option(args, "-m") : undefined;
	const named = (from: string): readonly string[] => plain(args.slice(args.indexOf(from) + 1), "-k -m -n -p");
	if (module === "py_compile") return deed("check", placesOf(named(module)));
	if (module) return /^(?:pytest|unittest)$/.test(module) ? test(named(module)) : deed("run", [brief(module)]);
	if (has(args, "--test")) return once(call, test(plain(args, valued)));
	if (language === "Node" && has(args, "--check", "-c")) return deed("check", placesOf(plain(args, valued)));
	if (has(args, ...inline)) return deed(`run a ${language} script`);
	const [file] = plain(args, valued);
	return file && file !== "-" ? deed("run", [nameOf(file)]) : from.doc || file === "-" ? deed(`run a ${language} script`) : once(call, deed("start", [language]));
};
const python = script("Python", ["-c"], "-W -X");
const node = script("Node", ["-e", "-p", "--eval", "--print"], "-r --import --require --loader --test-reporter --test-name-pattern --test-concurrency");
const shell: Reader = (call) => {
	const given = call.args.findIndex((arg) => /^-[a-z]*c$/.test(arg));
	if (given >= 0) return nested(call.args[given + 1], call);
	const [file] = plain(call.args, "-o");
	return file ? deed(has(call.args, "-n") ? "check" : "run", [nameOf(file)]) : call.from.doc || has(call.args, "-s") ? deed("run a shell script") : once(call, deed("run a shell"));
};
const pytest: Reader = (call) => once(call, test(plain(call.args, "-k -m -n -p -c")));
/** The command in a command: `ssh host '…'`, `bash -c '…'`. */
const nested = (text: string | undefined, call: Call): readonly Deed[] =>
	text === undefined || call.depth >= DEPTH_MAX ? NONE : deedsIn(text, false, call.depth + 1);

const SSH_VALUED = "-b -c -D -E -e -F -I -i -J -L -l -m -O -o -p -Q -R -S -W -w";
const ssh: Reader = (call) => {
	const [target, ...words] = pastOptions(call.args, SSH_VALUED);
	if (!target) return NONE;
	const host = brief(target.replace(/^.*@/, ""));
	const remote = words.join(" ");
	const deeds = remote ? tidy(nested(remote, call)) : call.from.doc ? deed("run a shell script") : NONE;
	const last = deeds.at(-1);
	if (!last) return once(call, deed(remote ? "run a command" : "connect", [], remote ? `on ${host}` : `to ${host}`));
	return [...deeds.slice(0, -1), { ...last, host }];
};

// ── The network and the system ──

const fetch: Reader = ({ args }) => {
	const url = plain(args, "-H -d -X -o -O -w -u -A -b -c -F -T -e -m --header --data --data-raw --data-binary --request --output --write-out --user --user-agent --max-time --connect-timeout --retry --limit-rate --form --form-string --json --cookie").find((arg) => /[./:]/.test(arg));
	return url ? deed("fetch", [addressOf(url)]) : NONE;
};
const systemctl: Reader = (call) => {
	const [action, ...units] = plain(call.args, "-p -t -n -H -M --property --type");
	if (!action) return NONE;
	const named = units.map((unit) => brief(unit));
	const verb = ({ restart: "restart", start: "start", stop: "stop", enable: "enable", disable: "disable", reload: "reload" } as Readonly<Record<string, string>>)[action];
	if (verb && named.length > 0) return deed(verb, named);
	return /^(?:status|is-active|is-enabled|is-failed|show|cat)$/.test(action) && named.length > 0 ? deed("check", named) : deed("run", [`systemctl ${brief(action)}`]);
};
const journal: Reader = (call) => {
	const unit = option(call.args, "-u", "--unit", "--user-unit");
	return unit ? deed("read the log of", [brief(unit)]) : once(call, deed("read", ["the system log"]));
};
const wait: Reader = ({ args }) => {
	const [, count, unit = "s"] = /^(\d+(?:\.\d+)?)([smhd]?)$/.exec(args[0] ?? "") ?? [];
	const words: Readonly<Record<string, string>> = { m: "min", h: "h", d: "days" };
	return count ? deed("wait", [`${count} ${words[unit] ?? "s"}`]) : args.length > 0 ? deed("wait") : NONE;
};

const read = files("read", "-n -c -s -L --lines --bytes");
const PROGRAMS: Readonly<Record<string, Reader>> = {
	rg: search(RG_VALUED), grep: search(GREP_VALUED), egrep: search(GREP_VALUED), ugrep: search(GREP_VALUED), ag: search("-A -B -C -G"),
	find, fd: find, ls: list, tree: list, eza: list,
	cat: read, head: read, tail: read, less: read, bat: read, jq: files("read", "--arg --argjson --indent", 1), yq: files("read", "", 1), sed,
	wc: (call) => files(has(call.args, "-c", "-m", "--bytes") ? "measure" : "count lines in")(call), diff: files("compare", "-U"), cmp: files("compare"),
	cp: copy("copy"), scp: copy("copy"), rsync: copy("copy"), mv: copy("move"), ln: copy("link"),
	rm: files("delete"), rmdir: files("delete"), mkdir: files("make folder", "-m"), touch: files("touch"), tee: files("write"), chmod: files("set the mode of", "", 1),
	git, cargo, cmake, npm, pnpm: npm, yarn: npm, bun: npm, make: build("make", "-C -f -j -l"), ninja: build("ninja", "-C -f -j -k -l"), pytest, vitest: pytest, ctest: always(RUN_TESTS),
	gcc: compile, "g++": compile, cc: compile, "c++": compile, clang: compile, "clang++": compile, hipcc: compile, nvcc: compile, rustc: compile,
	tsc: always("check the types"), mypy: always("check the types"), pyright: always("check the types"),
	eslint: check("eslint"), ruff: check("ruff"), biome: check("biome"), shellcheck: check("shellcheck"),
	rustfmt: always("format the code"), prettier: always("format the code"), gitleaks: always("look for secrets"),
	python, python3: python, node, bash: shell, sh: shell, zsh: shell,
	ssh, curl: fetch, wget: fetch, systemctl, journalctl: journal, sleep: wait,
	df: small(1, "check", "disk space"), du: always("check", "disk space"), free: small(1, "check", "memory"), uptime: small(1, "check", "the load"),
	ps: always("check", "processes"), pgrep: always("check", "processes"), top: always("check", "processes"),
	date: small(2, "check", "the time"), pwd: small(2, "check", "the folder"), which: (call) => aside(1, files("look for")(call)),
	echo: small(2, "print a line"), printf: small(2, "print a line"), cd: (call) => aside(2, files("go to")(call)),
};
/** Words that set something up, or steer the shell: nothing to say. */
const SILENT = new Set(["export", "set", "umask", "true", "false", ":", "source", ".", "wait", "trap", "ulimit", "shopt", "unset", "read", "local", "declare", "return", "exit", "[", "[[", "test", "done", "fi", "esac", "}", "break", "continue", "pushd", "popd", "disown"]);
/** Words before a command that are not it. */
const LEADING = new Set(["if", "then", "else", "elif", "while", "until", "do", "!", "{", "time", "builtin", "exec", "nohup", "eval"]);
const HEADS = new Set(["for", "case", "select", "function"]);
/** Programs that run another: their options with a value, and how many words of their own come first. */
const WRAPPERS: Readonly<Record<string, readonly [string, number]>> = {
	timeout: ["-k -s --kill-after --signal", 1], sudo: ["-u -g -h -p -C", 0], env: ["-u -C -S --unset --chdir", 0], nice: ["-n", 0], ionice: ["-c -n", 0],
	stdbuf: ["-i -o -e", 0], command: ["", 0], xargs: ["-n -P -I -d -L -s", 0], npx: ["-p --package", 0], uvx: ["--from --with -p --python", 0], setsid: ["", 0], chronic: ["", 0], flock: ["-w -E", 1],
};
/** Programs whose next word says what they do. */
const WORDS_OF: Readonly<Record<string, number>> = { gh: 3, rex: 2, docker: 2, podman: 2, kubectl: 2 };
const NAMELY = /^[\w@~][\w@~.:/+-]{0,39}$/;

/** `Run rex capture`: the program and its first plain words, up to the first option. */
function named(call: Call): readonly Deed[] {
	const stop = call.args.findIndex((arg) => !NAMELY.test(arg));
	const words = call.args.slice(0, Math.min(WORDS_OF[call.program] ?? 1, stop < 0 ? call.args.length : stop)).map((word) => (word.includes("/") ? nameOf(word) : brief(word)));
	return deed("run", [brief([call.program, ...words].join(" "), 60)]);
}

function readWords(words: readonly string[], from: Simple, depth: number): readonly Deed[] {
	let at = 0;
	while (LEADING.has(words[at] ?? "") || /^\w+\+?=/.test(words[at] ?? "")) at++;
	const [path, ...args] = words.slice(at);
	if (path === undefined || HEADS.has(path) || SILENT.has(path)) return NONE;
	const program = path.split("/").at(-1) ?? "";
	if (program === "uv" && args[0] === "run") return readWords(rest(args.slice(1), "--with -p --python --project --directory --from", 0), from, depth);
	if (program === "command" && /^-[vV]$/.test(args[0] ?? "")) return aside(1, deed("look for", args.slice(1).map(nameOf)));
	const wraps = Object.hasOwn(WRAPPERS, program) ? WRAPPERS[program] : undefined;
	if (wraps) return depth >= DEPTH_MAX ? NONE : readWords(rest(args, ...wraps), from, depth + 1);
	const call: Call = { program, args, from, depth };
	if (from.out && !from.out.startsWith("/dev/") && /^(?:cat|echo|printf)$/.test(program)) return deed("write", [placeOf(from.out)]);
	const known = Object.hasOwn(PROGRAMS, program) ? PROGRAMS[program] : undefined;
	// A program run by its path is a file of the project's own; one still written has no whole name yet.
	return known ? known(call) : /^\$?[\w.+-]*\w$/.test(program) ? (path.includes("/") && !/^\/(?:usr|bin|opt)\b|\.(?:cargo|local|bun|npm)\//.test(path) ? deed("run", [nameOf(path)]) : named(call)) : NONE;
}
/** Programs that are common words too: a text that starts with one is a command only with an option or a path. */
const WORDS = new Set(["find", "make", "test", "diff", "date", "touch", "which", "head", "tail", "less", "top", "cat", "sleep", "node", "tree", "free", "echo", "env", "time", "command", "read", "set", "true", "source", "wait", "exit", "return", "local", "nice", "for", "if", "while", "case", "select", "do", "then", "function"]);
const GUESS_CHARS = 400;
/** Words a line of a program begins with, never a command. */
const CODE = new Set(["const", "let", "var", "import", "from", "async", "await", "use", "pub", "fn", "def", "class", "struct", "public", "static", "impl"]);
/** The text is a shell command, as far as its first words can tell. */
export function isCommand(text: string): boolean {
	if (!/^[\s({]*[\w./~$]/.test(text) || !/\s/.test(text.trim())) return false;
	const commands = simpleCommands(text.slice(0, GUESS_CHARS)).slice(0, 4);
	const headOf = ({ words }: Simple) => words.findIndex((word) => !/^\w+=/.test(word));
	const programOf = (command: Simple): string => command.words[headOf(command)]?.split("/").at(-1) ?? "";
	const known = (program: string): boolean => Object.hasOwn(PROGRAMS, program) || Object.hasOwn(WRAPPERS, program) || SILENT.has(program) || HEADS.has(program) || LEADING.has(program) || program === "gh";
	const sure = (command: Simple): boolean => {
		const program = programOf(command);
		const args = command.words.slice(headOf(command) + 1);
		return known(program) && args.length > 0 && (!WORDS.has(program) || args.some((arg) => /^-\w|[/.]\w/.test(arg)));
	};
	const [first] = commands;
	return first !== undefined && !commands.some((command) => CODE.has(programOf(command))) && (headOf(first) < 0 || known(programOf(first))) && commands.some(sure);
}

/** What a wrapper runs: its words past the wrapper's options, their values and its own words. */
const rest = (args: readonly string[], valued: string, own: number): readonly string[] => pastOptions(args, valued, /^(?:-|\w+=)/).slice(own);

function deedsIn(text: string, open: boolean, depth: number): readonly Deed[] {
	const deeds: Deed[] = [];
	let told = false;
	for (const command of simpleCommands(text, open)) {
		if (!command.piped) told = false;
		// Of a pipeline, what its first command that says something does.
		if (told) continue;
		const found = readWords(command.words, command, depth);
		deeds.push(...found);
		told = found.some((one) => !one.small);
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
