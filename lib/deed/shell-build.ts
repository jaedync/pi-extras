/** Tests, builds, checks, and the programs that run a script. */
import { brief, nameOf, type Deed } from "./deed.ts";
import { always, deed, has, names, NONE, once, option, pastOptions, places, placesOf, plain, runs, type Call, type Reader, type Table } from "./words.ts";

const RUN_TESTS = "run the tests";
const test = (paths: readonly string[], of?: string): readonly Deed[] => {
	const named = paths.filter((path) => /\.\w+$/.test(path));
	return deed(RUN_TESTS, [], of ? `of ${brief(of)}` : places(named));
};

// ── Builds ──

/** `test`, `test:unit`, `check-all`, and not `test-clean`. */
const TEST_TARGET = /^(?:tests?|check)(?!.*(?:clean|reset|deploy|publish))/;
/** `make`, `make all`: the build itself. Another target can do anything, so it is named. */
const make: Reader = (call) => {
	const args = call.args.filter((arg, at) => !(/^\d+$/.test(arg) && /^-[jl]$/.test(call.args[at - 1] ?? "")));
	const targets = plain(args, "-C -f -I -o -W --directory --file").filter((word) => !word.includes("="));
	const [target] = targets;
	if (target && TEST_TARGET.test(target)) return deed(RUN_TESTS);
	return target && !/^(?:all|build)$/.test(target) ? runs("make", ...targets) : once(call, deed("build", [], "with make"));
};
const ninja: Reader = (call) => {
	const [target] = plain(call.args, "-C -f -j -k -l -d -w");
	if (has(call.args, "-t")) return runs("ninja");
	if (!target) return once(call, deed("build", [], "with ninja"));
	if (TEST_TARGET.test(target)) return deed(RUN_TESTS);
	return /^(?:clean|install|uninstall|deploy|publish)/.test(target) ? runs("ninja", target) : deed("build", [nameOf(target)]);
};
const cmake: Reader = (call) => {
	const target = option(call.args, "--target", "-t");
	if (has(call.args, "-E", "-P", "--install")) return once(call, runs("cmake"));
	if (!has(call.args, "--build")) return once(call, deed("set up the build", [], "with cmake"));
	if (target && /^(?:clean|install)/.test(target)) return runs("cmake", target);
	return target ? deed("build", [brief(target)]) : once(call, deed("build", [], "with cmake"));
};
const compile: Reader = ({ args }) => {
	const source = plain(args, "-o -I -L -l -x -include -isystem").filter((arg) => /\.(?:c|cc|cpp|cxx|cu|hip|m|mm|rs|s)$/i.test(arg));
	return source.length > 0 ? deed("compile", names(source)) : NONE;
};
const npm: Reader = (call) => {
	const [name, script] = plain(call.args, "-C --prefix -w --workspace");
	if (name === "test" || name === "t") return deed(RUN_TESTS);
	if (name === "install" || name === "i" || name === "ci") return deed("install", ["packages"]);
	if (name !== "run") return name ? runs(call.program, name) : NONE;
	if (!script) return NONE;
	if (script.startsWith("test") && TEST_TARGET.test(script)) return deed(RUN_TESTS);
	return /^build/.test(script) ? deed("build", [], `with ${call.program}`) : runs(call.program, script);
};

// ── Checks ──

/** A tool that checks the code, or changes it when one of `fixes` is given. */
const checks = (call: Call, tool: string, ...fixes: string[]): readonly Deed[] => once(call, deed(has(call.args, ...fixes) ? "fix the code" : "check the code", [], `with ${tool}`));
/** A tool that rewrites the files, or only checks them when one of `dry` is given. */
const formats = (call: Call, ...dry: string[]): readonly Deed[] => once(call, deed(has(call.args, ...dry) ? "check the format" : "format the code"));
const ruff: Reader = (call) => (call.args[0] === "format" ? formats(call, "--check", "--diff") : checks(call, "ruff", "--fix", "--fix-only"));
const biome: Reader = (call) => {
	const writes = has(call.args, "--write", "--fix", "--apply", "--apply-unsafe");
	return call.args[0] === "format" ? once(call, deed(writes ? "format the code" : "check the format")) : checks(call, "biome", "--write", "--fix", "--apply", "--apply-unsafe");
};
const cargo: Reader = (call) => {
	const [name, ...rest] = call.args.filter((arg, at) => at > 0 || !arg.startsWith("+"));
	const of = option(rest, "-p", "--package");
	switch (name) {
		case undefined: return NONE;
		case "test": case "nextest": return test([], of);
		case "build": return of ? deed("build", [brief(of)]) : once(call, deed("build", [], "with cargo"));
		case "clippy": case "check": return checks(call, name === "clippy" ? "clippy" : "cargo", "--fix");
		case "fmt": return formats(call, "--check");
		default: return runs("cargo", name);
	}
};

// ── Scripts ──

interface Language {
	readonly name: string;
	/** Options that carry the program itself. */
	readonly inline: readonly string[];
	readonly valued: string;
}
/** The options before the script's own name, and what comes after them: what follows it is for the script. */
function split(args: readonly string[], valued: string): { readonly own: readonly string[]; readonly words: readonly string[] } {
	const words = pastOptions(args, valued, /^-./);
	return { own: args.slice(0, args.length - words.length), words };
}
/** `python3 file`, `python3 -c …`, `python3 - <<…`, and what a pipe gives it to run. */
const given = (call: Call, language: string, file: string | undefined): readonly Deed[] => {
	if (file && file !== "-") return deed("run", [nameOf(file)]);
	if (call.from.doc) return deed(`run a ${language} script`);
	if (call.from.piped) return deed(`run it as a ${language} script`);
	return file === "-" ? deed(`run a ${language} script`) : once(call, deed("start", [language === "shell" ? "a shell" : language]));
};
const PYTHON: Language = { name: "Python", inline: ["-c"], valued: "-W -X --check-hash-based-pycs" };
const python: Reader = (call) => {
	const { own, words } = split(call.args, PYTHON.valued);
	// `-m` and `-c` end Python's own options.
	const at = call.args.findIndex((arg) => /^-[a-zA-Z]*[mc]/.test(arg));
	if (at < 0 || at >= own.length) return given(call, PYTHON.name, words[0]);
	if (!/^-[a-zA-Z]*m/.test(call.args[at] ?? "")) return deed("run a Python script");
	const module = option(call.args.slice(at), "-m");
	if (!module) return NONE;
	const rest = call.args.slice(call.args.indexOf(module, at) + 1);
	if (module === "py_compile") return deed("check", placesOf(plain(rest)));
	return /^(?:pytest|unittest)$/.test(module) ? test(plain(rest, "-k -m -n -p -c")) : deed("run", [brief(module)]);
};
const NODE: Language = { name: "Node", inline: ["-e", "-p", "-pe", "--eval", "--print"], valued: "-r -C --import --require --loader --experimental-loader --conditions --env-file --test-reporter --test-reporter-destination --test-name-pattern --test-concurrency --test-timeout --test-shard" };
const node: Reader = (call) => {
	const { own, words } = split(call.args, NODE.valued);
	if (own.includes("--test")) return once(call, test(words));
	if (own.some((arg) => arg === "--check" || arg === "-c")) return deed("check", placesOf(words.slice(0, 1)));
	if (own.some((arg) => NODE.inline.includes(arg))) return deed("run a Node script");
	return given(call, NODE.name, words[0]);
};
const shell: Reader = (call) => {
	const { own, words } = split(call.args, "-o -O --rcfile --init-file");
	if (own.some((arg) => /^-[a-z]*c$/.test(arg))) return words[0] === undefined ? NONE : call.inside(words[0]);
	const [file] = words;
	if (file && own.some((arg) => /^-[a-z]*n[a-z]*$/.test(arg))) return deed("check", [nameOf(file)]);
	return given(call, "shell", own.some((arg) => /^-[a-z]*s$/.test(arg)) ? "-" : file);
};
const pytest: Reader = (call) => once(call, test(plain(call.args, "-k -m -n -p -c")));

export const BUILDS: Table = {
	cargo, cmake, npm, pnpm: npm, yarn: npm, bun: npm, make, ninja, pytest, vitest: pytest, ctest: always(RUN_TESTS),
	gcc: compile, "g++": compile, cc: compile, "c++": compile, clang: compile, "clang++": compile, hipcc: compile, nvcc: compile, rustc: compile,
	tsc: always("check the types"), mypy: always("check the types"), pyright: always("check the types"),
	eslint: (call) => checks(call, "eslint", "--fix"), ruff, biome, shellcheck: (call) => checks(call, "shellcheck"), gitleaks: always("look for secrets"),
	rustfmt: (call) => formats(call, "--check"), prettier: (call) => once(call, deed(has(call.args, "--write", "-w") ? "format the code" : "check the format")),
	python, python3: python, node, bash: shell, sh: shell, zsh: shell, dash: shell,
};
