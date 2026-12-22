/** Programs that find, read, change, copy and delete files. */
import { brief, isAddress, placeOf, type Deed } from "./deed.ts";
import { aside, always, deed, files, has, NONE, once, option, places, placesOf, plain, runs, small, THEM, thingsOf, type Call, type Reader, type Table } from "./words.ts";

// ── Search ──

const RG_VALUED = "-A -B -C -e -f -g -j -m -M -r -t -T -E --glob --iglob --type --type-not --max-count --max-columns --replace --sort --threads --context --after-context --before-context --regexp --file --encoding --max-depth --colors --color";
export const GREP_VALUED = "-A -B -C -e -f -m --include --exclude --exclude-dir --max-count --context --color";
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
export const search = (valued: string): Reader => ({ args }) => {
	const words = plain(args, valued);
	if (has(args, "--files")) return deed("list", words.length > 0 ? words.map(placeOf) : ["the files"]);
	const given = option(args, "-e", "--regexp");
	const [pattern, ...paths] = given === undefined ? words : [given, ...words];
	return pattern ? deed("search for", [soughtIn(pattern)], places(paths)) : NONE;
};

/** What `find` found, and what it does with it. */
const found = (sought: readonly string[], paths: readonly string[], then: readonly Deed[]): readonly Deed[] =>
	[...(sought.length > 0 ? deed("find", sought.map((name) => brief(name)), places(paths)) : deed("find files", [], places(paths))), ...then];

const ACTIONS = /^-(?:delete|exec|execdir|ok|okdir)$/;
/** What the actions of `find` do: `-delete`, `-exec rm {} \;`. */
function actionsOf(call: Call, args: readonly string[]): readonly Deed[] {
	const at = args.findIndex((arg) => ACTIONS.test(arg));
	if (at < 0) return NONE;
	if (args[at] === "-delete") return [...deed("delete", [THEM]), ...actionsOf(call, args.slice(at + 1))];
	const words = args.slice(at + 1);
	const end = words.findIndex((word) => word === ";" || word === "+");
	return [...call.run(end < 0 ? words : words.slice(0, end)), ...(end < 0 ? NONE : actionsOf(call, words.slice(end + 1)))];
}
/** The names `find` looks for: not those it leaves out (`! -name x`, `-path x -prune`), and paths only when there is no name. */
function soughtBy(tests: readonly string[]): readonly string[] {
	const args = tests.slice(tests.lastIndexOf("-prune") + 1);
	const named: string[] = [], within: string[] = [];
	/** For each open bracket, whether it is left out. */
	const out: boolean[] = [];
	for (const [at, arg] of args.entries()) {
		const not = args[at - 1] === "!" || args[at - 1] === "-not";
		if (arg === "(") out.push(not || (out.at(-1) ?? false));
		else if (arg === ")") out.pop();
		else if (/^-(?:i?name|i?path|i?wholename|i?regex)$/.test(arg) && !not && !out.at(-1)) (arg.endsWith("name") && !arg.endsWith("wholename") ? named : within).push(args[at + 1] ?? "");
	}
	return named.length > 0 ? named : within;
}
const find: Reader = (call) => {
	const at = call.args.findIndex((arg) => arg.startsWith("-") && arg.length > 2 || arg === "(" || arg === "!");
	const action = call.args.findIndex((arg) => ACTIONS.test(arg));
	const tests = action < 0 ? call.args : call.args.slice(0, action);
	return once(call, found(soughtBy(tests), plain(at < 0 ? call.args : call.args.slice(0, at)), action < 0 ? NONE : actionsOf(call, call.args.slice(action))));
};
const FD_VALUED = "-e -t -d -E -c -S -o -j --extension --type --max-depth --min-depth --exclude --changed-within --changed-before --color --size --owner --threads";
const fd: Reader = (call) => {
	const action = call.args.findIndex((arg) => /^(?:-[xX]|--exec|--exec-batch)$/.test(arg));
	const args = action < 0 ? call.args : call.args.slice(0, action);
	const [pattern, ...paths] = plain(args, FD_VALUED);
	const extension = option(args, "-e", "--extension");
	const name = pattern && pattern !== "." ? pattern : extension && `*.${extension}`;
	return once(call, found(name ? [name] : [], paths, action < 0 ? NONE : call.run(call.args.slice(action + 1))));
};

const list: Reader = (call) => {
	const named = placesOf(plain(call.args, "-I -w")).map((place) => (place === "." ? "this folder" : place));
	return named.length > 0 ? deed("list", named) : once(call, deed("list", ["this folder"]));
};

// ── Read and edit ──

/** `sed -n 1,20p file` reads; `sed -i` edits. */
const sed: Reader = (call) => {
	const { args } = call;
	const words = plain(args, "-e -f --expression --file");
	const named = thingsOf(call, option(args, "-e", "--expression", "-f", "--file") === undefined ? words.slice(1) : words);
	const edits = args.some((arg) => /^-[nErsuz]*i/.test(arg) || arg.startsWith("--in-place"));
	return named.length > 0 ? deed(edits ? "edit" : "read", named) : NONE;
};
const awk: Reader = (call) => {
	const words = plain(call.args, "-F -v -f -i --field-separator --assign --file --include");
	const named = thingsOf(call, (option(call.args, "-f", "--file") === undefined ? words.slice(1) : words).filter((word) => !/^\w+=/.test(word)));
	return named.length > 0 ? deed(option(call.args, "-i", "--include") === "inplace" ? "edit" : "read", named) : NONE;
};
const perl: Reader = (call) => {
	const { args } = call;
	const inline = args.findIndex((arg) => /^-[a-zA-Z0-9]*[eE]$/.test(arg));
	const words = plain(args, "-e -E -I");
	if (args.some((arg) => /^-[pnlawsW0-9]*i/.test(arg))) return files("edit", "-e -E -I")(call);
	return inline >= 0 || words.length === 0 ? once(call, deed("run a Perl script")) : deed("run", [placeOf(words[0] ?? "")]);
};
/** The options of `jq` that take a name and a value. */
const JQ_PAIRS = /^--(?:arg|argjson|slurpfile|rawfile)$/;
const jq: Reader = (call) => {
	const words: string[] = [];
	const { args } = call;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		// What follows these are values, not files.
		if (arg === "--args" || arg === "--jsonargs") break;
		if (JQ_PAIRS.test(arg)) i += 2;
		else if (/^(?:--indent|--from-file|-f|-L)$/.test(arg)) i++;
		else if (!arg.startsWith("-")) words.push(arg);
	}
	const named = thingsOf(call, has(args, "-f", "--from-file") ? words : words.slice(1));
	return named.length > 0 ? deed("read", named) : NONE;
};
const yq: Reader = (call) => files(has(call.args, "-i", "--inplace", "--in-place") ? "edit" : "read", "-o -p --output-format --input-format --arg", 1)(call);
const read = files("read", "-n -c -s -L --lines --bytes");

// ── Copy, move and delete ──

const hostOf = (path: string): string | undefined => (isAddress(path) ? undefined : /^(?:[^/@]+@)?([\w.-]{2,}):/.exec(path)?.[1]);
const pathOf = (path: string): string => (isAddress(path) ? path : path.replace(/^[^/:]+:/, ""));
/** `cp a b`, `scp a host:b`: what goes, and to or from which host. */
function copied(call: Call, verb: string, valued: string): readonly Deed[] {
	const words = plain(call.args, valued);
	const into = option(call.args, "--target-directory") ?? (/^(?:cp|mv|ln)$/.test(call.program) ? option(call.args, "-t") : undefined);
	const [target, sources] = into === undefined ? [words.at(-1) ?? "", words.slice(0, -1)] : [into, words];
	const [from = ""] = sources;
	const things = thingsOf(call, sources.map(pathOf));
	const host = hostOf(target), source = hostOf(from);
	return things.length > 0 ? once(call, deed(verb, things, host ? `to ${host}` : source ? `from ${source}` : undefined)) : NONE;
}
const copy = (verb: string, valued = "-t -S --suffix --target-directory"): Reader => (call) => copied(call, verb, valued);
const RSYNC_VALUED = "-e -f -T -M -B --exclude --include --rsh --filter --files-from --exclude-from --include-from --out-format --bwlimit --port --timeout --contimeout --log-file --max-size --min-size --chmod --chown --rsync-path --backup-dir --suffix --partial-dir --temp-dir --compare-dest --copy-dest --link-dest --password-file --info --debug";
const rsync: Reader = (call) => {
	const { args } = call;
	if (args.some((arg) => arg === "--dry-run" || /^-[a-zA-Z]*n/.test(arg))) return once(call, deed("check", ["what to copy"]));
	const goes = copied(call, has(args, "--remove-source-files") ? "move" : "copy", RSYNC_VALUED);
	return goes.length > 0 && args.some((arg) => /^--(?:del$|delete)/.test(arg)) ? [...goes, ...deed("delete what is not in it")] : goes;
};
const dd: Reader = ({ args }) => {
	const to = args.find((arg) => arg.startsWith("of="));
	return to ? deed("write", [placeOf(to.slice(3))]) : runs("dd");
};

export const FILES: Table = {
	rg: search(RG_VALUED), grep: search(GREP_VALUED), egrep: search(GREP_VALUED), fgrep: search(GREP_VALUED), ugrep: search(GREP_VALUED), ag: search("-A -B -C -G"),
	find, fd, ls: list, tree: list, eza: list,
	cat: read, head: read, tail: read, less: read, bat: read, jq, yq, sed, awk, gawk: awk, perl,
	wc: (call) => files(has(call.args, "-c", "-m", "--bytes") ? "measure" : "count lines in")(call), diff: files("compare", "-U"), cmp: files("compare"),
	cp: copy("copy"), scp: copy("copy", "-c -F -i -J -l -o -P -S -D -X"), rsync, mv: copy("move"), ln: copy("link"), dd,
	rm: files("delete"), rmdir: files("delete"), unlink: files("delete"), shred: files("delete", "-n -s"), truncate: files("cut", "-s -r --size --reference"),
	mkdir: files("make folder", "-m"), touch: files("touch", "-d -t -r"), tee: files("write"), sponge: files("write"), chmod: files("set the mode of", "", 1), chown: files("set the owner of", "", 1),
	du: always("check", "disk space"), mktemp: small(1, "make a temporary file"), which: (call) => aside(1, files("look for")(call)), cd: (call) => aside(2, files("go to")(call)),
};
