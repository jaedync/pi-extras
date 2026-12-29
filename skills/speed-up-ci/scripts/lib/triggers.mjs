/**
 * Inputs that reach tests through no import edge: an import-graph selector (vitest --changed, nx affected,
 * turbo --affected) cannot see a change to them, so a change to any of them runs the full suite.
 */
export const DEFAULT_TRIGGERS = [
	// Dependency versions can change any test.
	"**/package-lock.json", "**/pnpm-lock.yaml", "**/yarn.lock", "**/bun.lock", "**/bun.lockb", "**/npm-shrinkwrap.json",
	"**/uv.lock", "**/poetry.lock", "**/Pipfile.lock", "**/requirements*.txt", "**/Cargo.lock", "**/go.sum", "**/Gemfile.lock",
	"**/package.json", "**/pnpm-workspace.yaml", "**/pyproject.toml", "**/go.mod", "**/Cargo.toml",
	"**/patches/**", "**/.npmrc", "**/.yarnrc*", "**/bunfig.toml",
	// Tool and runtime config that every test reads.
	"**/tsconfig*.json", "**/{vite,vitest,jest,playwright,babel,webpack,rollup,turbo,nx}.config.*", "**/vitest.workspace.*",
	"**/.babelrc*", "**/.swcrc", "**/setup-tests.*", "**/test-setup.*", "**/vitest.setup.*", "**/jest.setup.*",
	"**/global{-setup,Setup,setup,-teardown,Teardown,teardown}.*", "**/__mocks__/**",
	"**/conftest.py", "**/pytest.ini", "**/setup.cfg", "**/tox.ini", "**/nx.json", "**/turbo.json",
	".nvmrc", ".node-version", ".tool-versions", ".python-version", "**/.env*",
	// The CI definition and this selector with its own trigger list, the containers, and data that tests read from disk.
	".github/**", ".ci/**", "**/Dockerfile*", "**/{docker-compose,compose}*.{yml,yaml}", "**/__snapshots__/**", "**/*.snap", "**/fixtures/**", "**/__fixtures__/**", "**/testdata/**",
	"**/migrations/**", "**/*.sql", "**/schema.prisma", "**/openapi.{json,yaml,yml}", "**/*.graphql",
];

export const MAX_GLOB_LENGTH = 512;
export const MAX_DOUBLE_STARS = 2;
export const MAX_SEGMENT_STARS = 2;
export const MAX_WILDCARDS = 3;
export const MAX_BRACE_GROUPS = 4;
export const MAX_BRACE_ALTERNATIVES = 20;
export const MAX_BRACE_PRODUCT = 32;
export const MAX_TRIGGER_LINES = 500;
export const MAX_TRIGGER_BYTES = 64 * 1024;

/** @param {string} text */
function escape(text) {
	return text.replace(/[.+^$()|[\]\\}]/g, "\\$&");
}

/**
 * @typedef {{ kind: "lit", char: string }
 *   | { kind: "any" }
 *   | { kind: "star" }
 *   | { kind: "doubleStar" }
 *   | { kind: "doubleStarSlash" }
 *   | { kind: "braces", alts: string[] }} GlobToken
 */

/**
 * Validate and tokenize a glob pattern with strict ReDoS bounds.
 * Double-star (`**`) is allowed only as a full path segment and never adjacent to another `**`.
 * @param {string} glob
 * @returns {GlobToken[]}
 */
function parseGlobTokens(glob) {
	if (glob.length > MAX_GLOB_LENGTH) throw new Error("glob is too long");
	/** @type {GlobToken[]} */
	const tokens = [];
	let doubleStars = 0;
	let segmentStars = 0;
	let segmentHasBrace = false;
	let wildcards = 0;
	let braceGroups = 0;
	let braceProduct = 1;
	let prevWasDoubleStarSlash = false;
	for (let i = 0; i < glob.length; i++) {
		const char = glob[i];
		if (char === "*" && glob[i + 1] === "*") {
			const atStart = i === 0 || glob[i - 1] === "/";
			const atEnd = i + 2 === glob.length || glob[i + 2] === "/";
			if (!atStart || !atEnd) throw new Error(`double star must be a full path segment: ${glob}`);
			if (prevWasDoubleStarSlash) throw new Error(`adjacent double stars are not supported: ${glob}`);
			if (++doubleStars > MAX_DOUBLE_STARS || ++wildcards > MAX_WILDCARDS) {
				throw new Error(`glob has too many wildcards: ${glob}`);
			}
			const slash = glob[i + 2] === "/";
			if (slash) {
				tokens.push({ kind: "doubleStarSlash" });
				segmentStars = 0;
				segmentHasBrace = false;
				prevWasDoubleStarSlash = true;
				i += 2;
			} else {
				tokens.push({ kind: "doubleStar" });
				prevWasDoubleStarSlash = false;
				i += 1;
			}
		} else if (char === "*") {
			prevWasDoubleStarSlash = false;
			segmentStars += 1;
			if (segmentStars > MAX_SEGMENT_STARS || (segmentHasBrace && segmentStars > 1) || ++wildcards > MAX_WILDCARDS) {
				throw new Error(`glob has too many wildcards: ${glob}`);
			}
			tokens.push({ kind: "star" });
		} else if (char === "?") {
			prevWasDoubleStarSlash = false;
			tokens.push({ kind: "any" });
		} else if (char === "{") {
			prevWasDoubleStarSlash = false;
			const end = glob.indexOf("}", i);
			if (end < 0) { tokens.push({ kind: "lit", char: "{" }); continue; }
			if (++braceGroups > MAX_BRACE_GROUPS) throw new Error(`glob has too many brace groups: ${glob}`);
			const body = glob.slice(i + 1, end);
			if (body.includes("{")) throw new Error(`nested braces are not supported: ${glob}`);
			const alts = body.split(",");
			if (alts.length > MAX_BRACE_ALTERNATIVES) throw new Error(`glob has too many brace alternatives: ${glob}`);
			if (alts.some((alt) => alt.includes("*") || alt.includes("?"))) {
				throw new Error(`wildcards inside braces are not supported: ${glob}`);
			}
			const uniqueAlts = [...new Set(alts)];
			braceProduct *= uniqueAlts.length;
			if (braceProduct > MAX_BRACE_PRODUCT) {
				throw new Error(`glob brace expansion is too complex: ${glob}`);
			}
			segmentHasBrace = true;
			if (segmentStars > 1) throw new Error(`glob has too many wildcards: ${glob}`);
			tokens.push({ kind: "braces", alts: uniqueAlts });
			i = end;
		} else {
			prevWasDoubleStarSlash = false;
			if (char === "/") {
				segmentStars = 0;
				segmentHasBrace = false;
			}
			tokens.push({ kind: "lit", char });
		}
	}
	return tokens;
}

/**
 * Compile validated glob tokens into a linear-time Thompson NFA matcher (O(|path| * |glob|), zero backtracking).
 * @param {GlobToken[]} tokens
 * @returns {(path: string) => boolean}
 */
function buildGlobMatcher(tokens) {
	/** @type {Array<{ eps: number[], edges: Array<{ match: "lit" | "nonSlash" | "any", char?: string, to: number }> }>} */
	const states = [];
	const addState = () => {
		states.push({ eps: [], edges: [] });
		return states.length - 1;
	};
	let cur = addState();
	for (const tok of tokens) {
		if (tok.kind === "lit") {
			const next = addState();
			states[cur].edges.push({ match: "lit", char: tok.char, to: next });
			cur = next;
		} else if (tok.kind === "any") {
			const next = addState();
			states[cur].edges.push({ match: "nonSlash", to: next });
			cur = next;
		} else if (tok.kind === "star") {
			const next = addState();
			states[cur].edges.push({ match: "nonSlash", to: cur });
			states[cur].eps.push(next);
			cur = next;
		} else if (tok.kind === "doubleStar") {
			const next = addState();
			states[cur].edges.push({ match: "any", to: cur });
			states[cur].eps.push(next);
			cur = next;
		} else if (tok.kind === "doubleStarSlash") {
			const loop = addState();
			const next = addState();
			states[cur].eps.push(next, loop);
			states[loop].edges.push({ match: "any", to: loop }, { match: "lit", char: "/", to: next });
			cur = next;
		} else if (tok.kind === "braces") {
			const next = addState();
			for (const alt of tok.alts) {
				if (alt.length === 0) {
					states[cur].eps.push(next);
					continue;
				}
				let prev = cur;
				for (let k = 0; k < alt.length; k++) {
					const target = k === alt.length - 1 ? next : addState();
					states[prev].edges.push({ match: "lit", char: alt[k], to: target });
					prev = target;
				}
			}
			cur = next;
		}
	}
	const accept = cur;
	const count = states.length;
	return (path) => {
		let active = new Uint8Array(count);
		let nextActive = new Uint8Array(count);
		/** @type {number[]} */
		const stack = [];
		/** @param {Uint8Array} set */
		const closeEpsilon = (set) => {
			stack.length = 0;
			for (let s = 0; s < count; s++) if (set[s]) stack.push(s);
			while (stack.length > 0) {
				const s = stack.pop();
				if (s === undefined) break;
				for (const target of states[s].eps) {
					if (!set[target]) {
						set[target] = 1;
						stack.push(target);
					}
				}
			}
		};
		active[0] = 1;
		closeEpsilon(active);
		for (let i = 0; i < path.length; i++) {
			const ch = path[i];
			nextActive.fill(0);
			let anyActive = false;
			for (let s = 0; s < count; s++) {
				if (!active[s]) continue;
				for (const edge of states[s].edges) {
					const hit = edge.match === "any" || (edge.match === "nonSlash" ? ch !== "/" : ch === edge.char);
					if (hit) {
						nextActive[edge.to] = 1;
						anyActive = true;
					}
				}
			}
			if (!anyActive) return false;
			closeEpsilon(nextActive);
			const swap = active;
			active = nextActive;
			nextActive = swap;
		}
		return active[accept] === 1;
	};
}

/**
 * Compile a validated glob into a linear-time predicate function.
 * @param {string} glob
 * @returns {(path: string) => boolean}
 */
export function compileGlob(glob) {
	return buildGlobMatcher(parseGlobTokens(glob));
}

/**
 * A glob over a whole repository-relative path: `*` and `?` stay inside one path segment, `**` crosses them, and
 * `{a,b}` is a choice.
 * @param {string} glob
 */
export function globToRegExp(glob) {
	return new RegExp(`^${globSource(glob)}$`);
}

/** @param {string} glob */
function globSource(glob) {
	const tokens = parseGlobTokens(glob);
	let out = "";
	for (const tok of tokens) {
		if (tok.kind === "lit") out += escape(tok.char);
		else if (tok.kind === "any") out += "[^/]";
		else if (tok.kind === "star") out += "[^/]*";
		else if (tok.kind === "doubleStar") out += ".*";
		else if (tok.kind === "doubleStarSlash") out += "(?:.*/)?";
		else if (tok.kind === "braces") out += `(?:${tok.alts.map(escape).join("|")})`;
	}
	return out;
}

/**
 * One glob per line; `#` starts a comment line. A line `--no-defaults` drops the built-in list. As in .gitignore, a
 * leading `./` or `/` anchors a line at the repository root, and a line with no slash matches at any depth.
 * @param {string} text
 */
export function parseTriggerFile(text) {
	if (Buffer.byteLength(text, "utf8") > MAX_TRIGGER_BYTES) {
		throw new Error(`trigger file exceeds ${MAX_TRIGGER_BYTES} bytes`);
	}
	const lines = text.split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
	if (lines.length > MAX_TRIGGER_LINES) {
		throw new Error(`trigger file has more than ${MAX_TRIGGER_LINES} lines`);
	}
	const globs = lines.filter((line) => line !== "--no-defaults").map((line) => {
		if (line.startsWith("./")) return line.slice(2);
		if (line.startsWith("/")) return line.slice(1);
		return line.includes("/") ? line : `**/${line}`;
	});
	for (const glob of globs) globToRegExp(glob);
	return { globs, defaults: !lines.includes("--no-defaults") };
}

/**
 * Full when a changed path matches a trigger, when a file was deleted (it is in no import graph, so a selector cannot
 * find the tests that imported it), when git quoted a path (it cannot match a glob), or when there is no diff to judge
 * (an unknown diff must not narrow the run). Affected otherwise.
 * @param {{ status: string, path: string }[]} changed git diff --name-status entries
 * @param {string[]} globs
 * @returns {{ mode: "full" | "affected", reasons: { file: string, glob: string }[] }}
 */
export function decide(changed, globs) {
	if (changed.length === 0) return { mode: "full", reasons: [{ file: "(no changed files)", glob: "-" }] };
	const compiled = globs.map((glob) => ({ glob, match: compileGlob(glob) }));
	const reasons = [];
	for (const { status, path } of changed) {
		if (status.startsWith("D")) {
			reasons.push({ file: path, glob: "(deleted)" });
			continue;
		}
		// Git quotes these also with core.quotePath=false, so a selector that reads git output cannot match the path.
		if (/^"|[\u0000-\u001f\u007f"\\]/.test(path)) {
			reasons.push({ file: path, glob: "(quoted path)" });
			continue;
		}
		const hit = compiled.find(({ match }) => match(path));
		if (hit) reasons.push({ file: path, glob: hit.glob });
	}
	return { mode: reasons.length > 0 ? "full" : "affected", reasons };
}
