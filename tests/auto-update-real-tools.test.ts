/**
 * The version lookups and an npm install against the real registry and
 * GitHub, with the npm and git on PATH. Opt-in: set PI_EXTRAS_REAL_TOOLS=1
 * (they need the network, so `npm test` skips them; it sets PI_OFFLINE).
 * They catch output shapes that the fakes do not have, such as npm 12's
 * array output of `npm view --json`.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installGitRelease, installNpmRelease } from "../lib/auto-update/install.ts";
import { storePaths } from "../lib/auto-update/paths.ts";
import { runCommand, type Runner } from "../lib/auto-update/run.ts";
import { classify, type Origin } from "../lib/auto-update/sources.ts";
import { compareSemver, newestGit, newestNpm, npmMinAgeHours, parseSemver } from "../lib/auto-update/versions.ts";
import { removeTree } from "./support/auto-update-fixtures.ts";

const offline = ["1", "true", "yes"].includes((process.env.PI_OFFLINE ?? "").toLowerCase());
const skip = process.env.PI_EXTRAS_REAL_TOOLS !== "1" || offline ? "set PI_EXTRAS_REAL_TOOLS=1 (and no PI_OFFLINE) to run against the real registry and GitHub" : false;
const PI = "@earendil-works/pi-coding-agent";

test("newestNpm finds Pi on the real registry, with and without a minimum age", { skip }, async () => {
	const latest = await newestNpm(PI, runCommand, { minAgeHours: 0, now: Date.now() });
	assert.ok(latest && parseSemver(latest), `latest: ${latest}`);
	const aged = await newestNpm(PI, runCommand, { minAgeHours: 120, now: Date.now() });
	// Five days back there may be no release at all; a found one is never newer than latest.
	if (aged !== undefined) assert.ok(compareSemver(parseSemver(aged)!, parseSemver(latest)!) <= 0, `${aged} <= ${latest}`);
	console.log(`real npm: latest ${latest}, 120 h old ${aged ?? "none"}`);
});

test("npmMinAgeHours reads the real npm's min-release-age, unset and set", { skip }, async () => {
	const withAge = (days: string | undefined): Runner => (command, args, options) => runCommand(command, args, { ...options, env: { ...options.env, npm_config_min_release_age: days } });
	const unset = await npmMinAgeHours(withAge(undefined));
	assert.ok(unset >= 0, String(unset));
	assert.equal(await npmMinAgeHours(withAge("2")), 48);
	console.log(`real npm: min-release-age here ${unset} h`);
});

test("newestGit finds the newest v tag of pi-extras on GitHub", { skip }, async () => {
	const release = await newestGit("https://github.com/jaedync/pi-extras", "tags", runCommand, { prereleases: false });
	assert.ok(release.version && parseSemver(release.version), JSON.stringify(release));
	assert.match(release.commit, /^[0-9a-f]{40}$/);
	assert.equal(release.id, `${release.version}-${release.commit.slice(0, 7)}`);
	const head = await newestGit("https://github.com/jaedync/pi-extras", "head", runCommand, { prereleases: false });
	assert.match(head.id, /^head-[0-9a-f]{7}$/);
});

test("pi-extras v0.29.0, an annotated tag, gives commit 769297a in the lookup, the store id and the clone", { skip }, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "au-real-"));
	t.after(() => removeTree(root));
	// Real git and GitHub, but ls-remote keeps only the v0.29.0 lines, so that v0.29.0 is the newest tag.
	// The tag object is e7ea1cb; only the peeled `^{}` line names the commit.
	const runner: Runner = async (command, args, options) => {
		if (command === "npm") return { code: 0, stdout: "", stderr: "", timedOut: false };
		const result = await runCommand(command, args, options);
		if (!args.includes("ls-remote")) return result;
		assert.match(result.stdout, /^e7ea1cb[0-9a-f]+\trefs\/tags\/v0\.29\.0$/m);
		return { ...result, stdout: result.stdout.split("\n").filter((line) => /\trefs\/tags\/v0\.29\.0(\^\{\})?$/.test(line)).join("\n") };
	};
	const url = "https://github.com/jaedync/pi-extras";
	const release = await newestGit(url, "tags", runner, { prereleases: false });
	assert.equal(release.ref, "v0.29.0");
	assert.equal(release.commit.slice(0, 7), "769297a");
	assert.equal(release.id, "0.29.0-769297a");
	// The install clones the tag and checks `git rev-parse HEAD` against the commit (npm is skipped: no dependencies needed).
	const origin = (classify(`git:github.com/jaedync/pi-extras`, "/nowhere") as { origin: Origin }).origin as Extract<Origin, { kind: "git" }>;
	const installed = await installGitRelease(storePaths(root), origin, release, { runner, now: Date.now });
	assert.equal(installed.id, "0.29.0-769297a");
	assert.equal(installed.label, "pi-extras 0.29.0");
	assert.equal((await runCommand("git", ["-C", installed.dir, "rev-parse", "HEAD"], { timeoutMs: 30_000 })).stdout.trim(), release.commit);
});

test("installNpmRelease installs a small real package and checks its version", { skip }, async (t) => {
	const root = mkdtempSync(join(tmpdir(), "au-real-"));
	t.after(() => removeTree(root));
	const classified = classify("npm:is-number", "/nowhere") as { origin: Origin };
	const origin = classified.origin as Extract<Origin, { kind: "npm" }>;
	const release = await installNpmRelease(storePaths(root), origin, "7.0.0", { runner: runCommand, now: Date.now });
	assert.equal(JSON.parse(readFileSync(join(release.entry, "package.json"), "utf8")).version, "7.0.0");
});
