// The verification record (fv.json): which spec, which checks, what each check
// expects, and which code the spec describes. Pure functions, so tests can run
// them without Java or Quint.

/** @typedef {{ from: string, to: string }} Replacement */
/** @typedef {{ name: string, base?: string, why?: string, mirrors?: string, replace?: Replacement[], invariants?: string[], expect: "pass" | { violates: string } }} Check */
/** @typedef {{ path: string, what?: string }} Cover */
/** @typedef {{ spec: string, quint?: string, invariants: string[], checks: Check[], covers: Cover[], syncCommit: string, traces?: { check?: string, out: string, n?: number, steps?: number, seed?: string, witnesses?: string[] } }} Manifest */

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const SEED = /^(?:0x[0-9a-fA-F]{1,16}|[0-9]{1,20})$/;
export const MAX_TRACES_N = 100_000;
export const MAX_TRACES_STEPS = 10_000;

/**
 * Check that a manifest path is a safe relative POSIX path with no traversal, drive prefix, or leading dash segments.
 * @param {unknown} value
 * @returns {value is string}
 */
export function isSafeRelativePath(value) {
	if (typeof value !== "string" || value.length === 0) return false;
	if (value.includes("\0") || value.includes("\\")) return false;
	if (value.startsWith("/") || value.startsWith("~") || /^[A-Za-z]:/.test(value)) return false;
	const segments = value.split("/");
	return segments.every((seg) => seg.length > 0 && seg !== "." && seg !== ".." && !seg.startsWith("-"));
}

/**
 * Check that a numeric option is a positive integer within the allowed maximum.
 * @param {unknown} value
 * @param {number} max
 * @returns {value is number}
 */
export function isValidPositiveInt(value, max) {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= max;
}

/**
 * Check the shape of a parsed fv.json. Returns a list of problems, empty when it is valid.
 * @param {unknown} value
 * @returns {string[]}
 */
export function manifestProblems(value) {
	const problems = [];
	if (typeof value !== "object" || value === null || Array.isArray(value)) return ["fv.json must hold an object"];
	const m = /** @type {Record<string, unknown>} */ (value);
	if (!isSafeRelativePath(m.spec) || !m.spec.endsWith(".qnt")) problems.push("spec must name a .qnt file next to fv.json");
	if (typeof m.syncCommit !== "string" || !/^[0-9a-f]{7,40}$/.test(m.syncCommit)) problems.push("syncCommit must be a git commit hash");
	if (!Array.isArray(m.invariants) || m.invariants.length === 0 || !m.invariants.every((i) => typeof i === "string" && IDENT.test(i))) {
		problems.push("invariants must be a non-empty list of Quint definition names");
	}
	if (!Array.isArray(m.covers) || m.covers.length === 0 || !m.covers.every((c) => isSafeRelativePath(c?.path))) {
		problems.push("covers must list at least one { path } of covered code");
	}
	if (!Array.isArray(m.checks) || m.checks.length === 0) {
		problems.push("checks must list at least one check");
		return problems;
	}
	const names = new Set();
	for (const [index, check] of m.checks.entries()) {
		const at = `checks[${index}]`;
		if (typeof check?.name !== "string" || !NAME.test(check.name)) { problems.push(`${at}.name must be lowercase words joined by -`); continue; }
		if (names.has(check.name)) problems.push(`${at}: the name ${check.name} is used twice`);
		names.add(check.name);
		if (check.base !== undefined && !names.has(check.base)) problems.push(`${at}.base must name an earlier check`);
		const expect = check.expect;
		const expectOk = expect === "pass" || (typeof expect?.violates === "string" && IDENT.test(expect.violates));
		if (!expectOk) problems.push(`${at}.expect must be "pass" or { "violates": "<invariant>" }`);
		if (check.invariants !== undefined) {
			if (!Array.isArray(check.invariants) || check.invariants.length === 0 || !check.invariants.every((i) => typeof i === "string" && IDENT.test(i))) {
				problems.push(`${at}.invariants must be a non-empty list of Quint definition names`);
			}
		}
		if (check.replace !== undefined) {
			if (!Array.isArray(check.replace) || !check.replace.every((r) => typeof r?.from === "string" && r.from.length > 0 && typeof r?.to === "string")) {
				problems.push(`${at}.replace must be a list of { from, to } strings`);
			}
		}
		if (check.name.startsWith("mutant-") && typeof check.mirrors !== "string") {
			problems.push(`${at}: a mutant must say which code change it mirrors (mirrors)`);
		}
	}
	if (m.traces !== undefined) {
		if (typeof m.traces !== "object" || m.traces === null || Array.isArray(m.traces)) {
			problems.push("traces must be an object");
		} else {
			const t = /** @type {Record<string, unknown>} */ (m.traces);
			if (!isSafeRelativePath(t.out) || !t.out.endsWith(".itf.jsonl.gz")) {
				problems.push("traces.out must be a safe relative .itf.jsonl.gz path");
			}
			if (t.check !== undefined && (typeof t.check !== "string" || !names.has(t.check))) {
				problems.push("traces.check must name a declared check");
			}
			if (t.n !== undefined && !isValidPositiveInt(t.n, MAX_TRACES_N)) {
				problems.push(`traces.n must be an integer between 1 and ${MAX_TRACES_N}`);
			}
			if (t.steps !== undefined && !isValidPositiveInt(t.steps, MAX_TRACES_STEPS)) {
				problems.push(`traces.steps must be an integer between 1 and ${MAX_TRACES_STEPS}`);
			}
			if (t.seed !== undefined && (typeof t.seed !== "string" || !SEED.test(t.seed))) {
				problems.push("traces.seed must be a hex (0x...) or decimal seed");
			}
			if (t.witnesses !== undefined) {
				if (!Array.isArray(t.witnesses) || !t.witnesses.every((w) => typeof w === "string" && IDENT.test(w))) {
					problems.push("traces.witnesses must be a list of Quint definition names");
				}
			}
		}
	}
	return problems;
}

/**
 * The full list of replacements for a check: those of its base chain first.
 * @param {Manifest} manifest
 * @param {string} name
 * @returns {Replacement[]}
 */
export function replacementsFor(manifest, name) {
	const byName = new Map(manifest.checks.map((c) => [c.name, c]));
	const chain = [];
	const seen = new Set();
	for (let current = byName.get(name); current; current = current.base ? byName.get(current.base) : undefined) {
		if (seen.has(current.name)) throw new Error(`check ${name} has a base loop`);
		seen.add(current.name);
		chain.unshift(current);
	}
	if (chain.length === 0) throw new Error(`no check named ${name}`);
	return chain.flatMap((c) => c.replace ?? []);
}

/**
 * Apply text replacements. Each `from` must occur exactly once, so that a spec
 * edit cannot turn a mutant silently into the unchanged spec.
 * @param {string} source
 * @param {Replacement[]} replacements
 * @returns {string}
 */
export function applyReplacements(source, replacements) {
	let text = source;
	for (const { from, to } of replacements) {
		const first = text.indexOf(from);
		if (first === -1) throw new Error(`replacement text not found in the spec: ${JSON.stringify(from.slice(0, 80))}`);
		if (text.indexOf(from, first + 1) !== -1) throw new Error(`replacement text occurs more than once: ${JSON.stringify(from.slice(0, 80))}`);
		text = text.slice(0, first) + to + text.slice(first + from.length);
	}
	return text;
}

/**
 * The invariants that one run checks: the expected violation alone, or all of them.
 * @param {Manifest} manifest
 * @param {Check} check
 * @returns {string[]}
 */
export function invariantsFor(manifest, check) {
	const list = check.expect !== "pass" ? [check.expect.violates] : (check.invariants ?? manifest.invariants);
	if (!Array.isArray(list) || list.length === 0 || !list.every((inv) => typeof inv === "string" && IDENT.test(inv))) {
		throw new Error(`check ${check.name} has invalid invariants`);
	}
	return list;
}
