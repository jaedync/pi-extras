import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { IDENT, invariantsFor, isSafeRelativePath, isValidPositiveInt, manifestProblems, SEED } from "../skills/formal-verification/scripts/lib/manifest.mjs";

const CLI = new URL("../skills/formal-verification/scripts/fv.mjs", import.meta.url).pathname;
const temps = [];
after(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });

function tempDir(prefix = "fv-sec-") {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	temps.push(dir);
	return dir;
}

function baseManifest(overrides = {}) {
	return {
		spec: "m.qnt",
		invariants: ["safe"],
		syncCommit: "abc1234",
		covers: [{ path: "src/a.ts" }],
		checks: [{ name: "base", expect: "pass" }],
		...overrides,
	};
}

function runFv(args, cacheDir) {
	return spawnSync(process.execPath, [CLI, ...args], {
		encoding: "utf8",
		timeout: 15_000,
		env: { ...process.env, XDG_CACHE_HOME: cacheDir },
	});
}

test("manifest validators enforce safe relative paths, positive integers, identifiers, and seeds", () => {
	assert.equal(isSafeRelativePath("m.qnt"), true);
	assert.equal(isSafeRelativePath("lib/rate-limit-recovery/controller.ts"), true);
	for (const bad of ["", "../a", "a/../b", "./a", "/abs", "~/home", "C:drive", "a\\b", "a\0b", "-flag", "sub/-flag", "a//b", "a/"]) {
		assert.equal(isSafeRelativePath(bad), false, bad);
	}
	assert.equal(isValidPositiveInt(1, 10), true);
	assert.equal(isValidPositiveInt(10, 10), true);
	for (const bad of [0, -1, 1.5, 11, Number.NaN, "5"]) {
		assert.equal(isValidPositiveInt(bad, 10), false, String(bad));
	}
	assert.equal(IDENT.test("valid_Name1"), true);
	assert.equal(IDENT.test("--flag"), false);
	assert.equal(SEED.test("0x5eed"), true);
	assert.equal(SEED.test("12345"), true);
	assert.equal(SEED.test("0x1 --flag"), false);
});

test("manifestProblems accepts all four real formal/*/fv.json records", () => {
	const records = [
		"../formal/rate-limit-recovery/fv.json",
		"../formal/shell-jobs-delivery/fv.json",
		"../formal/subagents-lifecycle/fv.json",
		"../formal/subagents-mail/fv.json",
	];
	for (const rel of records) {
		const data = JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8"));
		assert.deepEqual(manifestProblems(data), [], rel);
	}
});

test("manifestProblems rejects unsafe paths and CLI flag injection fields", () => {
	// Unsafe spec paths
	for (const spec of ["../x.qnt", "/etc/x.qnt", "-flag.qnt", "a/../b.qnt", "./x.qnt", "a\\b.qnt", "~/x.qnt", "C:/x.qnt"]) {
		const problems = manifestProblems(baseManifest({ spec }));
		assert.ok(problems.some((p) => p.includes("spec must name a .qnt")), `spec ${spec}: ${problems.join("; ")}`);
	}

	// Unsafe covers[].path
	for (const path of ["../secret.ts", "/etc/passwd", "-flag.ts", "a\\b.ts", "./a.ts"]) {
		const problems = manifestProblems(baseManifest({ covers: [{ path }] }));
		assert.ok(problems.some((p) => p.includes("covers must list")), `cover ${path}: ${problems.join("; ")}`);
	}

	// Invalid check.invariants
	for (const invariants of [["ok,--foo=bar"], [], ["1bad"], ["a b"]]) {
		const problems = manifestProblems(baseManifest({ checks: [{ name: "base", expect: "pass", invariants }] }));
		assert.ok(problems.some((p) => p.includes("checks[0].invariants")), `invariants ${JSON.stringify(invariants)}: ${problems.join("; ")}`);
	}

	// Unsafe traces object and fields
	assert.ok(manifestProblems(baseManifest({ traces: null })).some((p) => p.includes("traces")));
	assert.ok(manifestProblems(baseManifest({ traces: [] })).some((p) => p.includes("traces")));

	for (const out of ["../out.itf.jsonl.gz", "/tmp/out.itf.jsonl.gz", "-out.itf.jsonl.gz", "out.json", "a\\b.itf.jsonl.gz"]) {
		const problems = manifestProblems(baseManifest({ traces: { out } }));
		assert.ok(problems.some((p) => p.includes("traces.out")), `traces.out ${out}: ${problems.join("; ")}`);
	}

	for (const witness of ["../pwn", "--backend=tlc", "a/b", "1bad"]) {
		const problems = manifestProblems(baseManifest({ traces: { out: "t.itf.jsonl.gz", witnesses: [witness] } }));
		assert.ok(problems.some((p) => p.includes("traces.witnesses")), `witness ${witness}: ${problems.join("; ")}`);
	}

	for (const seed of ["0x1 --out-itf=/tmp/x", "-1", "0x", "0x1234567890abcdef1", "abc"]) {
		const problems = manifestProblems(baseManifest({ traces: { out: "t.itf.jsonl.gz", seed } }));
		assert.ok(problems.some((p) => p.includes("traces.seed")), `seed ${seed}: ${problems.join("; ")}`);
	}

	for (const bad of [0, -5, 1.5, 1e9, "20"]) {
		const pn = manifestProblems(baseManifest({ traces: { out: "t.itf.jsonl.gz", n: bad } }));
		assert.ok(pn.some((p) => p.includes("traces.n")), `n ${String(bad)}: ${pn.join("; ")}`);
		const ps = manifestProblems(baseManifest({ traces: { out: "t.itf.jsonl.gz", steps: bad } }));
		assert.ok(ps.some((p) => p.includes("traces.steps")), `steps ${String(bad)}: ${ps.join("; ")}`);
	}

	const badCheck = manifestProblems(baseManifest({ traces: { out: "t.itf.jsonl.gz", check: "nonexistent" } }));
	assert.ok(badCheck.some((p) => p.includes("traces.check")));

	// Valid traces passes cleanly
	assert.deepEqual(manifestProblems(baseManifest({
		traces: { check: "base", out: "out/traces.itf.jsonl.gz", n: 20, steps: 30, seed: "0x5eed", witnesses: ["wOne"] },
	})), []);
});

test("invariantsFor refuses invalid identifiers", () => {
	assert.throws(() => invariantsFor(baseManifest(), { name: "base", expect: "pass", invariants: ["ok,--foo=bar"] }));
	assert.throws(() => invariantsFor(baseManifest(), { name: "base", expect: "pass", invariants: [] }));
	assert.throws(() => invariantsFor(baseManifest(), { name: "base", expect: { violates: "--bad" } }));
});

test("cli: fv.mjs check and traces exit 2 before setup on symlink escapes and bad flags", { skip: process.platform === "win32" }, () => {
	const cache = tempDir("fv-cache-");
	const outside = tempDir("fv-outside-");
	writeFileSync(join(outside, "outside.qnt"), "module outside {}\n");

	// Symlink spec escaping suite root
	const symSuite = tempDir("fv-sym-spec-");
	symlinkSync(join(outside, "outside.qnt"), join(symSuite, "m.qnt"));
	writeFileSync(join(symSuite, "fv.json"), JSON.stringify(baseManifest({ traces: { out: "traces.itf.jsonl.gz" } })));

	let res = runFv(["check", symSuite], cache);
	assert.equal(res.status, 2);
	assert.match(res.stderr, /spec must be a regular file|record folder/i);

	res = runFv(["traces", symSuite], cache);
	assert.equal(res.status, 2);
	assert.match(res.stderr, /spec must be a regular file|record folder/i);

	// Valid suite for CLI flag and output symlink checks
	const suite = tempDir("fv-cli-");
	writeFileSync(join(suite, "m.qnt"), "module m {}\n");
	writeFileSync(join(suite, "fv.json"), JSON.stringify(baseManifest({ traces: { out: "traces.itf.jsonl.gz" } })));

	// Bad --workers
	for (const workers of ["0", "-2", "1 --evil", "fast"]) {
		res = runFv(["check", suite, `--workers=${workers}`], cache);
		assert.equal(res.status, 2, `--workers ${workers}`);
		assert.match(res.stderr, /--workers/);
	}

	// Traversal and absolute --out
	for (const out of ["../escape.itf.jsonl.gz", "/tmp/escape.itf.jsonl.gz", "-flag.itf.jsonl.gz"]) {
		res = runFv(["traces", suite, `--out=${out}`], cache);
		assert.equal(res.status, 2, `--out ${out}`);
		assert.match(res.stderr, /traces\.out|record folder/i);
	}

	// Symlink --out target
	symlinkSync(join(outside, "target.itf.jsonl.gz"), join(suite, "link.itf.jsonl.gz"));
	res = runFv(["traces", suite, "--out=link.itf.jsonl.gz"], cache);
	assert.equal(res.status, 2);
	assert.match(res.stderr, /symbolic link|record folder/i);

	// Symlink parent folder escaping suite root
	symlinkSync(outside, join(suite, "escape-dir"));
	res = runFv(["traces", suite, "--out=escape-dir/out.itf.jsonl.gz"], cache);
	assert.equal(res.status, 2);
	assert.match(res.stderr, /record folder/i);

	// Injected --seed
	for (const seed of ["0x1 --out-itf=/tmp/x", "-1", "not-a-seed"]) {
		res = runFv(["traces", suite, `--seed=${seed}`], cache);
		assert.equal(res.status, 2, `--seed ${seed}`);
		assert.match(res.stderr, /--seed/);
	}

	// Non-integer or out-of-range --n and --steps
	for (const bad of ["0", "-5", "1.5", "1e9", "10 --evil"]) {
		res = runFv(["traces", suite, `--n=${bad}`], cache);
		assert.equal(res.status, 2, `--n ${bad}`);
		assert.match(res.stderr, /--n/);

		res = runFv(["traces", suite, `--steps=${bad}`], cache);
		assert.equal(res.status, 2, `--steps ${bad}`);
		assert.match(res.stderr, /--steps/);
	}
});
