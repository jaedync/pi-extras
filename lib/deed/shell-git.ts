/** Git: what a command reads, changes, sends and throws away. */
import { addressOf, brief, nameOf, placeOf } from "./deed.ts";
import { GREP_VALUED, search } from "./shell-files.ts";
import { always, deed, files, has, NONE, once, option, pastOptions, placesOf, plain, runs, small, type Call, type Reader, type Table } from "./words.ts";

const GIT_VALUED = "-C -c --git-dir --work-tree --namespace";
const ALL_CHANGES = ["all changes"];

/** The first line of a commit message, also of one that a here-document in it holds. */
const subject = (message: string | undefined): string | undefined => {
	const [first = "", ...others] = (message ?? "").split("\n");
	const line = (/^\$\(cat\s*<</.test(first) ? others : [first, ...others]).find((one) => one.trim() !== "");
	return line ? brief(line, 60) : undefined;
};
/** A remote or a branch by its name, an address without what can hold a key. */
const refOf = (name: string): string => (/[@:]/.test(name) ? addressOf(name) : brief(name));
const here = (paths: readonly string[]): readonly string[] => placesOf(paths).map((place) => (place === "." ? "this folder" : place));

const commit: Reader = (call) => {
	const message = subject(option(call.args, "-m", "--message"));
	return message ? deed("commit", [message]) : once(call, deed(has(call.args, "--amend") ? "amend the last commit" : "commit"));
};

const push: Reader = (call) => {
	const [to, ...refs] = plain(call.args, "-o --push-option --receive-pack --exec");
	const where = to && refOf(to);
	if (has(call.args, "-n", "--dry-run")) return once(call, deed("check", ["what to push"]));
	const gone = refs.filter((ref) => ref.startsWith(":"));
	if (has(call.args, "-d", "--delete") || (gone.length > 0 && gone.length === refs.length)) return once(call, deed("delete", refs.map((ref) => brief(ref.replace(/^:/, ""))), where && `from ${where}`));
	const forced = has(call.args, "-f", "--force", "--force-with-lease", "--mirror") || refs.some((ref) => ref.startsWith("+"));
	return once(call, deed(forced ? "force-push" : "push", [], where && `to ${where}`));
};

/** `git checkout x`: the word is a file to take back, not a branch. */
const isPath = (word: string): boolean => word === "." || word.endsWith("/") || /\.(?:[cm]?[jt]sx?|json|md|py|rs|go|java|rb|sh|toml|ya?ml|css|html?|txt|lock|sql|h|hpp|cc?|cpp|cu|hip|svelte|vue|swift|kt)$/i.test(word);
const checkout: Reader = (call) => {
	const { args, program } = call;
	const created = option(args, "-b", "-B", "-c", "-C", "--create", "--force-create", "--orphan");
	if (created) return once(call, deed("create branch", [brief(created)]));
	const split = args.indexOf("--");
	const words = plain(split < 0 ? args : args.slice(0, split));
	const [first, ...others] = words;
	const paths = split >= 0 ? args.slice(split + 1) : program === "switch" ? [] : first !== undefined && isPath(first) ? words : others;
	const from = split >= 0 ? first : paths === words ? undefined : first;
	if (paths.length > 0) return once(call, from ? deed("restore", here(paths), `from ${brief(from)}`) : deed("discard changes in", here(paths)));
	const throws = has(args, "-f", "--force", "--discard-changes");
	if (!first) return throws ? once(call, deed("discard all changes")) : NONE;
	const goes = deed("switch to", [first === "-" ? "the last branch" : brief(first)]);
	return once(call, throws ? [...deed("discard all changes"), ...goes] : goes);
};
const restore: Reader = (call) => {
	const paths = here(plain(call.args, "-s --source"));
	if (paths.length === 0) return NONE;
	return once(call, deed(has(call.args, "--staged", "-S") && !has(call.args, "--worktree", "-W") ? "unstage" : "discard changes in", paths));
};
const reset: Reader = (call) => {
	const [to] = plain(call.args);
	return once(call, has(call.args, "--hard") ? deed("reset all files", [], to && `to ${brief(to)}`) : runs("git reset"));
};
const show: Reader = (call) => {
	const [what] = plain(call.args, "-U --format --pretty");
	const [rev = "", path] = what?.split(/:(.*)/s) ?? [];
	if (path) return deed("read", [placeOf(path)], `at ${brief(rev || "the index", 24)}`);
	return what ? deed("read", [`commit ${brief(rev, 24)}`]) : once(call, deed("read", ["the last commit"]));
};
/** `git branch -D x`, `git tag -d x`; anything else is named. */
const kept = (thing: string): Reader => (call) => {
	const gone = has(call.args, "-d", "-D", "--delete") ? plain(call.args) : [];
	return gone.length > 0 ? once(call, deed(`delete ${thing}`, gone.map((name) => brief(name)))) : once(call, runs("git", thing));
};

const COMMANDS: Table = {
	status: always("check", "git status"),
	diff: always("read", "the git diff"),
	log: always("read", "the git log"),
	reflog: (call) => (/^(?:expire|delete)$/.test(call.args[0] ?? "") ? runs("git reflog", call.args[0] ?? "") : once(call, deed("read", ["the git log"]))),
	blame: files("read", "-L"),
	grep: search(GREP_VALUED),
	show, commit, push, checkout, switch: checkout, restore, reset,
	add: (call) => (has(call.args, "-A", "--all", "-u", ".") ? deed("stage", ALL_CHANGES) : files("stage")(call)),
	rm: (call) => once(call, files(has(call.args, "--cached") ? "untrack" : "delete")(call)),
	clean: (call) => once(call, deed(has(call.args, "-n", "--dry-run") ? "check" : "delete", ["untracked files"])),
	branch: kept("branch"), tag: kept("tag"),
	fetch: always("fetch from git"),
	pull: always("pull from git"),
	clone: (call) => { const [from] = plain(call.args, "-b -c -j -o --branch --depth --config --origin --reference --filter"); return from ? deed("clone", [nameOf(addressOf(from)).replace(/\.git$/, "")]) : NONE; },
	"rev-parse": small(1, "check", "a git commit"),
	merge: (call) => { const [from] = plain(call.args, "-m -s -X -F"); return once(call, from ? deed("merge", [refOf(from)]) : runs("git merge")); },
	rebase: (call) => { const [onto] = plain(call.args, "-x -s -X --exec"); return once(call, onto ? deed("rebase", [], `onto ${brief(option(call.args, "--onto") ?? onto)}`) : runs("git rebase")); },
};
const PAIRS = new Set(["worktree", "stash", "remote", "submodule", "bisect", "notes"]);

export const git: Reader = (call: Call) => {
	const [name, ...args] = pastOptions(call.args, GIT_VALUED);
	if (!name) return NONE;
	const known = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
	if (known) return known({ ...call, program: name, args });
	const [next = ""] = PAIRS.has(name) && /^[a-z][a-z-]*$/.test(args[0] ?? "") ? args : [];
	return runs("git", name, next);
};
