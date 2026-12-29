/**
 * Runs code with a hook before one of its synchronous file system calls, so a
 * test can put what another process does between any two of them. The wrapped
 * functions are the named exports that every module already imported.
 */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

type Call = (...args: unknown[]) => unknown;
const table = fs as unknown as Record<string, Call>;
const STEPS = ["openSync", "closeSync", "readFileSync", "writeFileSync", "appendFileSync", "statSync", "lstatSync", "fstatSync", "renameSync", "unlinkSync", "rmSync", "linkSync", "copyFileSync"];

/** Runs `work` with `replace` in place of some of node:fs, then puts the real functions back. */
export function withFs<T>(replace: Readonly<Record<string, Call>>, work: () => T): T {
	const real = Object.fromEntries(Object.keys(replace).map((name) => [name, table[name]!]));
	Object.assign(table, replace);
	syncBuiltinESMExports();
	try {
		return work();
	} finally {
		Object.assign(table, real);
		syncBuiltinESMExports();
	}
}

/** Runs `work` as on a file system that has no hard links. */
export function withoutLinks<T>(work: () => T): T {
	return withFs({ linkSync: () => { throw Object.assign(new Error("EPERM: operation not permitted, link"), { code: "EPERM" }); } }, work);
}

/**
 * Runs `work`, and `between` once, just before its call number `step` (from 1).
 * `interrupted` is false when `work` made fewer calls than that. A test of every
 * order goes on until then: an interruption can make `work` shorter, so no
 * earlier round tells how many steps there are.
 */
export function interruptedAt<T>(step: number, between: () => void, work: () => T): { result: T; interrupted: boolean } {
	let steps = 0;
	let inside = false;
	const wrapped = Object.fromEntries(STEPS.map((name) => {
		const real = table[name]!;
		return [name, (...args: unknown[]) => {
			// Calls that a node:fs function or the hook makes itself are not steps of the code under test.
			if (!inside && ++steps === step) {
				inside = true;
				try { between(); } finally { inside = false; }
			}
			return real(...args);
		}];
	}));
	const result = withFs(wrapped, work);
	return { result, interrupted: steps >= step };
}
