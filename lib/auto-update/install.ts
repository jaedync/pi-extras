/**
 * Installs one release into the store: into `<final>.staging-<random>`,
 * verified, then renamed to its final name, so a half install never has a
 * final name. A final folder is never changed again: it is made read-only,
 * so a manual in-place `pi update` fails loudly instead of changing a tree a
 * running process loads from.
 *
 * Commands follow Pi's own: Pi itself with `npm install -g --ignore-scripts
 * --prefix`, npm packages with `npm install <spec> --prefix
 * --legacy-peer-deps`, git packages with a clone and `npm install
 * --omit=dev --legacy-peer-deps` (pi-coding-agent core/package-manager.js).
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { RELEASE_MARKER, STAGING_TAG } from "./gc.ts";
import type { StorePaths } from "./paths.ts";
import { describeFailure, SAFE_GIT_FLAGS, sanitizedInstallEnv, withScratchHome, type Runner } from "./run.ts";
import { isSafeGitRef, isSafeGitUrl, isSafeNpmName, isSafeNpmVersion, type Origin } from "./sources.ts";
import type { PackageRelease, PiRelease } from "./state.ts";
import type { GitRelease } from "./versions.ts";

export const INSTALL_TIMEOUT_MS = 5 * 60_000;

export interface InstallDeps {
	readonly runner: Runner;
	readonly now: () => number;
	readonly timeoutMs?: number;
	/** User's npm min-release-age in days (from ~/.npmrc or env), preserved in isolated package installs. */
	readonly npmMinReleaseAgeDays?: number;
}

type NpmOrigin = Extract<Origin, { kind: "npm" }>;
type GitOrigin = Extract<Origin, { kind: "git" }>;

function readJson(file: string): Record<string, unknown> | undefined {
	try {
		const value: unknown = JSON.parse(readFileSync(file, "utf8"));
		return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

/** Removes write permission everywhere under `dir`, without following symlinks. */
export function makeReadOnly(dir: string): void {
	const stat = lstatSync(dir);
	if (stat.isSymbolicLink()) return;
	if (stat.isDirectory()) for (const entry of readdirSync(dir)) makeReadOnly(join(dir, entry));
	chmodSync(dir, stat.mode & 0o7555);
}

function removeStaging(dir: string): void {
	if (!existsSync(dir)) return;
	const writable = (path: string): void => {
		const stat = lstatSync(path);
		if (stat.isSymbolicLink()) return;
		chmodSync(path, (stat.mode & 0o777) | 0o200);
		if (stat.isDirectory()) for (const entry of readdirSync(path)) writable(join(path, entry));
	};
	writable(dir);
	rmSync(dir, { recursive: true, force: true });
}

const GIT_COMMIT = /^[0-9a-f]{40,64}$/;
const POSITIVE_DAYS = /^\d+(?:\.\d+)?$/;

function resolveMinAgeDays(explicitDays: number | undefined): number | undefined {
	if (explicitDays !== undefined) return Number.isFinite(explicitDays) && explicitDays > 0 ? explicitDays : undefined;
	const raw = process.env.npm_config_min_release_age?.trim();
	if (!raw || !POSITIVE_DAYS.test(raw)) return undefined;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

const HARDENED_NPM_FLAGS = ["--no-workspaces", "--global=false", "--allow-git=none", "--globalconfig=/dev/null"] as const;

/** Runs one install step in an isolated environment; `step` names it in the error ("git clone"). */
async function run(
	deps: InstallDeps,
	step: string,
	command: string,
	args: readonly string[],
	env: Readonly<Record<string, string>>,
	cwd?: string,
): Promise<void> {
	const result = await deps.runner(command, args, { cwd, timeoutMs: deps.timeoutMs ?? INSTALL_TIMEOUT_MS, env, isolateEnv: true });
	if (result.code !== 0) throw new Error(`${step} failed: ${describeFailure(result)}`);
}

/**
 * Builds `final` with `build(staging)`, which throws when the result is
 * wrong. Reuses a final folder that already exists: it was verified before
 * it got its name.
 */
async function staged(final: string, deps: InstallDeps, build: (staging: string) => Promise<void>): Promise<void> {
	if (existsSync(join(final, RELEASE_MARKER))) return;
	if (existsSync(final)) removeStaging(final);
	mkdirSync(dirname(final), { recursive: true });
	const staging = `${final}${STAGING_TAG}${randomBytes(4).toString("hex")}`;
	try {
		mkdirSync(staging);
		await build(staging);
		const markerPath = join(staging, RELEASE_MARKER);
		if (lstatSync(markerPath, { throwIfNoEntry: false })) {
			throw new Error(`refusing pre-existing ${RELEASE_MARKER} in staging`);
		}
		writeFileSync(markerPath, `${JSON.stringify({ installedAt: deps.now() })}\n`, { mode: 0o600, flag: "wx" });
		renameSync(staging, final);
	} catch (error) {
		removeStaging(staging);
		throw error;
	}
	makeReadOnly(final);
}

/**
 * The Pi install turns npm's own `min-release-age` off, the same as
 * `pi update` does. Package installs keep it: the lookup picks a version
 * that passes it (plan.ts), and the package's dependencies keep the
 * user's rule.
 */
const NO_NPM_AGE = "--min-release-age=0";

export async function installPi(paths: StorePaths, name: string, version: string, deps: InstallDeps): Promise<PiRelease> {
	if (!isSafeNpmName(name)) throw new Error("unsafe npm package name");
	if (!isSafeNpmVersion(version)) throw new Error("unsafe npm package version");
	const dir = paths.piDir(version);
	await staged(dir, deps, async (staging) => {
		await withScratchHome(async (scratchHome) => {
			const env = sanitizedInstallEnv(scratchHome, process.env, { npmMinReleaseAgeDays: 0 });
			await run(deps, "npm install", "npm", [
				"install", "-g", "--prefix", staging, "--ignore-scripts", "--no-audit", "--no-fund", "--allow-git=none", "--globalconfig=/dev/null", NO_NPM_AGE, "--", `${name}@${version}`,
			], env);
		});
		const manifest = readJson(join(staging, "lib", "node_modules", name, "package.json"));
		if (manifest?.version !== version) throw new Error(`npm installed ${String(manifest?.version)} of ${name}, not ${version}`);
		if (!existsSync(join(staging, "bin", "pi"))) throw new Error(`the ${name} install has no bin/pi`);
	});
	return { version, dir };
}

export async function installNpmRelease(paths: StorePaths, origin: NpmOrigin, version: string, deps: InstallDeps): Promise<PackageRelease> {
	if (!isSafeNpmName(origin.name)) throw new Error("unsafe npm package name");
	if (!isSafeNpmVersion(version)) throw new Error("unsafe npm package version");
	const dir = paths.releaseDir(origin.key, version);
	const entry = join(dir, "node_modules", origin.name);
	const minAgeDays = resolveMinAgeDays(deps.npmMinReleaseAgeDays);
	const minAgeArgs = minAgeDays !== undefined ? [`--min-release-age=${minAgeDays}`] : [];
	await staged(dir, deps, async (staging) => {
		// npm installs into the prefix only when it holds a package.json.
		writeFileSync(join(staging, "package.json"), `${JSON.stringify({ name: "pi-extras-release", private: true })}\n`);
		await withScratchHome(async (scratchHome) => {
			const env = sanitizedInstallEnv(scratchHome, process.env, { npmMinReleaseAgeDays: minAgeDays });
			await run(deps, "npm install", "npm", [
				"install", "--ignore-scripts", "--no-audit", "--no-fund", "--prefix", staging, ...HARDENED_NPM_FLAGS, "--legacy-peer-deps", ...minAgeArgs, "--", `${origin.name}@${version}`,
			], env);
		});
		const manifest = readJson(join(staging, "node_modules", origin.name, "package.json"));
		if (manifest?.version !== version) throw new Error(`npm installed ${String(manifest?.version)} of ${origin.name}, not ${version}`);
	});
	return { origin: origin.source, id: version, dir, entry, label: `${origin.label} ${version}` };
}

async function headCommit(deps: InstallDeps, dir: string, env: Readonly<Record<string, string>>): Promise<string> {
	const result = await deps.runner("git", [...SAFE_GIT_FLAGS, "-C", dir, "rev-parse", "HEAD"], { timeoutMs: 30_000, env, isolateEnv: true });
	if (result.code !== 0) throw new Error(`git rev-parse failed: ${describeFailure(result)}`);
	return result.stdout.trim();
}

export async function installGitRelease(paths: StorePaths, origin: GitOrigin, release: GitRelease, deps: InstallDeps): Promise<PackageRelease> {
	if (!isSafeGitUrl(origin.url)) throw new Error("unsafe git URL");
	if (!isSafeGitRef(release.ref)) throw new Error("unsafe git ref");
	if (!GIT_COMMIT.test(release.commit)) throw new Error("unsafe git commit");
	const dir = paths.releaseDir(origin.key, release.id);
	const minAgeDays = resolveMinAgeDays(deps.npmMinReleaseAgeDays);
	const minAgeArgs = minAgeDays !== undefined ? [`--min-release-age=${minAgeDays}`] : [];
	await staged(dir, deps, async (staging) => {
		await withScratchHome(async (scratchHome) => {
			const gitEnv = sanitizedInstallEnv(scratchHome);
			const branch = release.ref === "HEAD" ? [] : ["--branch", release.ref];
			await run(deps, "git clone", "git", [
				...SAFE_GIT_FLAGS, "-c", "advice.detachedHead=false", "clone", "--quiet", "--no-checkout", "--depth", "1", "--single-branch", ...branch, "--", origin.url, staging,
			], gitEnv);
			const commit = await headCommit(deps, staging, gitEnv);
			// The tag or branch moved after the lookup: abort before checking out any files.
			if (commit !== release.commit) throw new Error(`${release.ref} moved during the install`);
			await run(deps, "git checkout", "git", [...SAFE_GIT_FLAGS, "-c", "advice.detachedHead=false", "-C", staging, "checkout", "--quiet", "HEAD"], gitEnv);
			if (lstatSync(join(staging, ".npmrc"), { throwIfNoEntry: false })) {
				throw new Error("refusing .npmrc in git release");
			}
			const pkgStat = lstatSync(join(staging, "package.json"), { throwIfNoEntry: false });
			if (pkgStat?.isSymbolicLink()) throw new Error("refusing symlinked package.json in git release");
			if (pkgStat && !pkgStat.isFile()) throw new Error("refusing non-file package.json in git release");
			if (pkgStat) {
				const npmEnv = sanitizedInstallEnv(scratchHome, process.env, { npmMinReleaseAgeDays: minAgeDays });
				await run(deps, "npm install", "npm", [
					"install", "--omit=dev", "--legacy-peer-deps", "--ignore-scripts", "--no-audit", "--no-fund",
					"--prefix", staging, ...HARDENED_NPM_FLAGS, ...minAgeArgs,
				], npmEnv, staging);
			}
		});
	});
	const manifest = readJson(join(dir, "package.json"));
	const name = typeof manifest?.name === "string" ? manifest.name : origin.label;
	const shown = release.version ?? release.commit.slice(0, 7);
	return { origin: origin.source, id: release.id, dir, entry: dir, label: `${name} ${shown}` };
}
