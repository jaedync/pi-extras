/**
 * Security regression tests for auto-update supply-chain and process hardening
 * (H5, M3-partial, M6, L6).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { QUIET_MS } from "../lib/auto-update/adopt.ts";
import { DEFAULT_CONFIG } from "../lib/auto-update/config.ts";
import { writeConfig } from "../lib/auto-update/config.ts";
import { installGitRelease, installNpmRelease, installPi } from "../lib/auto-update/install.ts";
import { renderLauncher } from "../lib/auto-update/launcher.ts";
import { storePaths } from "../lib/auto-update/paths.ts";
import { wantedPackage } from "../lib/auto-update/plan.ts";
import { killGroup, runCommand, sanitizedInstallEnv, type RunOptions, type Runner } from "../lib/auto-update/run.ts";
import { UpdateSession, type SessionHost } from "../lib/auto-update/session.ts";
import { classify, isSafeGitUrl, type Origin } from "../lib/auto-update/sources.ts";
import { emptyState, writeState, type UpdateSet } from "../lib/auto-update/state.ts";
import { flipPiCurrent } from "../lib/auto-update/switch.ts";
import { newestGit, newestNpm } from "../lib/auto-update/versions.ts";
import { clearRestart } from "../lib/restart-intent.ts";
import { fakeGitHost, git, gitPackage, removeTree, tagRelease, writeFile } from "./support/auto-update-fixtures.ts";

function scratch(t: test.TestContext, prefix = "au-sec-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => removeTree(dir));
	return dir;
}

function fakeNpmRunner(installed: (spec: string) => string, recorded: { command: string; args: string[]; options: RunOptions }[]): Runner {
	return async (command, args, options) => {
		recorded.push({ command, args: [...args], options });
		assert.equal(command, "npm");
		const prefix = args[args.indexOf("--prefix") + 1]!;
		const spec = args.find((arg) => /.@\d/.test(arg))!;
		const name = spec.slice(0, spec.lastIndexOf("@"));
		const base = args.includes("-g") ? join(prefix, "lib", "node_modules", name) : join(prefix, "node_modules", name);
		writeFile(join(base, "package.json"), JSON.stringify({ name, version: installed(spec) }));
		if (args.includes("-g")) writeFile(join(prefix, "bin", "pi"), "#!/bin/sh\n");
		return { code: 0, stdout: "", stderr: "", timedOut: false };
	};
}

// ---------------------------------------------------------------------------
// H5: Supply-chain flags, sanitized env, scratch HOME, and input validation
// ---------------------------------------------------------------------------

test("H5: installNpmRelease passes --ignore-scripts, --no-audit, --no-fund, --, and isolated scratch HOME", async (t) => {
	const paths = storePaths(join(scratch(t), "store"));
	const classified = classify("npm:@scope/web", paths.root);
	assert.equal(classified.kind, "managed");
	const origin = classified.origin as Extract<Origin, { kind: "npm" }>;

	const recorded: { command: string; args: string[]; options: RunOptions }[] = [];
	let homeDuringInstall: string | undefined;
	let homeModeDuringInstall: number | undefined;
	const runner: Runner = async (command, args, options) => {
		homeDuringInstall = options.env?.HOME;
		if (homeDuringInstall && existsSync(homeDuringInstall)) {
			homeModeDuringInstall = statSync(homeDuringInstall).mode & 0o777;
		}
		return fakeNpmRunner(() => "2.0.0", recorded)(command, args, options);
	};

	await installNpmRelease(paths, origin, "2.0.0", { runner, now: () => 1_000 });
	assert.equal(recorded.length, 1);
	const { args, options } = recorded[0]!;
	assert.ok(args.includes("--ignore-scripts"), `expected --ignore-scripts in ${JSON.stringify(args)}`);
	assert.ok(args.includes("--no-audit"), `expected --no-audit in ${JSON.stringify(args)}`);
	assert.ok(args.includes("--no-fund"), `expected --no-fund in ${JSON.stringify(args)}`);
	const sepIdx = args.indexOf("--");
	assert.ok(sepIdx >= 0 && args[sepIdx + 1] === "@scope/web@2.0.0", `expected -- before spec in ${JSON.stringify(args)}`);
	assert.equal((options as { isolateEnv?: boolean }).isolateEnv, true, "must isolate environment from process.env");
	assert.ok(homeDuringInstall && homeDuringInstall !== process.env.HOME, "must use scratch HOME");
	assert.equal(homeModeDuringInstall, 0o700, "scratch HOME must be mode 0700");
	assert.equal(existsSync(homeDuringInstall), false, "scratch HOME must be cleaned up after install");
	assert.ok(options.env?.npm_config_cache?.startsWith(homeDuringInstall), "npm_config_cache must live in scratch HOME");
});

test("H5: installPi passes --ignore-scripts, --no-audit, --no-fund, --, and isolated scratch HOME", async (t) => {
	const paths = storePaths(join(scratch(t), "store"));
	const recorded: { command: string; args: string[]; options: RunOptions }[] = [];
	let homeDuringInstall: string | undefined;
	const runner: Runner = async (command, args, options) => {
		homeDuringInstall = options.env?.HOME;
		return fakeNpmRunner(() => "1.5.0", recorded)(command, args, options);
	};
	await installPi(paths, "@earendil-works/pi-coding-agent", "1.5.0", { runner, now: () => 1_000 });
	const { args, options } = recorded[0]!;
	assert.ok(args.includes("--ignore-scripts"), JSON.stringify(args));
	assert.ok(args.includes("--no-audit"), JSON.stringify(args));
	assert.ok(args.includes("--no-fund"), JSON.stringify(args));
	const sepIdx = args.indexOf("--");
	assert.ok(sepIdx >= 0 && args[sepIdx + 1] === "@earendil-works/pi-coding-agent@1.5.0", JSON.stringify(args));
	assert.equal((options as { isolateEnv?: boolean }).isolateEnv, true);
	assert.ok(homeDuringInstall && homeDuringInstall !== process.env.HOME);
	assert.equal(existsSync(homeDuringInstall), false);
});

test("H5: installGitRelease hardens git clone/rev-parse/checkout and npm install with safe flags and isolated env", async (t) => {
	const root = scratch(t);
	const host = fakeGitHost(join(root, "host"));
	const repo = gitPackage(join(host.root, "a", "repo"), "good", "0.1.0", "fixture-pkg");
	tagRelease(repo, "good", "1.0.0", true);
	const paths = storePaths(join(root, "store"));
	const classified = classify(host.url("a/repo"), paths.root);
	assert.equal(classified.kind, "managed");
	const origin = classified.origin as Extract<Origin, { kind: "git" }>;
	const found = await newestGit(origin.url, "tags", runCommand, { prereleases: false });

	const recorded: { command: string; args: string[]; options: RunOptions }[] = [];
	const homes = new Set<string>();
	const runner: Runner = async (command, args, options) => {
		recorded.push({ command, args: [...args], options });
		if (options.env?.HOME) homes.add(options.env.HOME);
		if (command === "npm") return { code: 0, stdout: "", stderr: "", timedOut: false };
		return runCommand(command, args, options);
	};

	await installGitRelease(paths, origin, found, { runner, now: () => 1_000 });
	const cloneCall = recorded.find((c) => c.command === "git" && c.args.includes("clone"));
	assert.ok(cloneCall, "git clone should run");
	const cloneJoined = cloneCall.args.join(" ");
	assert.match(cloneJoined, /-c core\.hooksPath=\/dev\/null/);
	assert.match(cloneJoined, /-c core\.fsmonitor=false/);
	assert.match(cloneJoined, /-c protocol\.ext\.allow=never/);
	assert.match(cloneJoined, /-c submodule\.recurse=false/);
	assert.ok(cloneCall.args.includes("--no-checkout"), `expected --no-checkout in ${cloneJoined}`);
	const sepIdx = cloneCall.args.indexOf("--");
	assert.ok(sepIdx >= 0 && cloneCall.args[sepIdx + 1] === origin.url, `expected -- before URL in ${cloneJoined}`);
	assert.equal((cloneCall.options as { isolateEnv?: boolean }).isolateEnv, true);

	const npmCall = recorded.find((c) => c.command === "npm");
	assert.ok(npmCall, "npm install should run for git repo with package.json");
	assert.ok(npmCall.args.includes("--ignore-scripts"), JSON.stringify(npmCall.args));
	assert.ok(npmCall.args.includes("--no-audit"), JSON.stringify(npmCall.args));
	assert.ok(npmCall.args.includes("--no-fund"), JSON.stringify(npmCall.args));
	assert.equal((npmCall.options as { isolateEnv?: boolean }).isolateEnv, true);

	assert.ok(homes.size > 0);
	for (const h of homes) {
		assert.notEqual(h, process.env.HOME);
		assert.equal(existsSync(h), false, "scratch HOME cleaned up");
	}
});

test("H5: real subprocesses during install never see ambient secrets, real HOME, ~/.gitconfig hooks, or extraheader", async (t) => {
	const root = scratch(t);
	const fakeRealHome = join(root, "real-home");
	const hooksDir = join(root, "evil-hooks");
	const hookMarker = join(root, "hook-ran");
	mkdirSync(fakeRealHome, { recursive: true });
	mkdirSync(hooksDir, { recursive: true });
	writeFileSync(join(hooksDir, "post-checkout"), `#!/bin/sh\necho pwned > '${hookMarker}'\n`);
	chmodSync(join(hooksDir, "post-checkout"), 0o755);
	writeFileSync(join(fakeRealHome, ".gitconfig"), `[core]\n\thooksPath = ${hooksDir}\n`);
	writeFileSync(join(fakeRealHome, ".npmrc"), "//registry.npmjs.org/:_authToken=sentinel-npmrc-token-not-real\n");

	const envDumpFile = join(root, "npm-env.json");
	const binDir = join(root, "bin");
	mkdirSync(binDir, { recursive: true });
	const fakeNpmScript = join(root, "dump-npm.mjs");
	writeFileSync(fakeNpmScript, `
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
writeFileSync(${JSON.stringify(envDumpFile)}, JSON.stringify(process.env));
const args = process.argv.slice(2);
const prefix = args[args.indexOf("--prefix") + 1];
if (prefix) {
	const base = join(prefix, "node_modules", "safe-pkg");
	mkdirSync(base, { recursive: true });
	writeFileSync(join(base, "package.json"), JSON.stringify({ name: "safe-pkg", version: "1.0.0" }));
}
`);
	writeFileSync(join(binDir, "npm"), `#!/bin/sh\nexec '${process.execPath}' '${fakeNpmScript}' "$@"\n`);
	chmodSync(join(binDir, "npm"), 0o755);

	const host = fakeGitHost(join(root, "host"));
	const repo = gitPackage(join(host.root, "a", "repo"), "good", "0.1.0", "fixture-pkg");
	tagRelease(repo, "good", "1.0.0", true);

	const savedEnv: Record<string, string | undefined> = {};
	const setTempEnv = (updates: Record<string, string>) => {
		for (const [k, v] of Object.entries(updates)) {
			if (!(k in savedEnv)) savedEnv[k] = process.env[k];
			process.env[k] = v;
		}
	};
	t.after(() => {
		for (const [k, v] of Object.entries(savedEnv)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	});

	setTempEnv({
		HOME: fakeRealHome,
		PATH: `${binDir}:${process.env.PATH ?? ""}`,
		GITHUB_TOKEN: "sentinel-github-token-not-real",
		NPM_TOKEN: "sentinel-npm-token-not-real",
		ANTHROPIC_API_KEY: "sentinel-anthropic-key-not-real",
		AWS_SECRET_ACCESS_KEY: "sentinel-aws-secret-not-real",
		LANG: "C.UTF-8",
		LC_TIME: "C",
		TZ: "UTC",
		HTTP_PROXY: "http://proxy.example.invalid:8080",
		NO_PROXY: "localhost,127.0.0.1",
		// Add a secret git config entry alongside fakeGitHost's 2 entries:
		GIT_CONFIG_COUNT: "3",
		GIT_CONFIG_KEY_2: "http.extraheader",
		GIT_CONFIG_VALUE_2: "AUTHORIZATION: bearer secret-token",
	});

	const paths = storePaths(join(root, "store"));
	const npmOrigin = (classify("npm:safe-pkg", paths.root) as { origin: Extract<Origin, { kind: "npm" }> }).origin;
	await installNpmRelease(paths, npmOrigin, "1.0.0", { runner: runCommand, now: () => 1_000 });

	const childEnv = JSON.parse(readFileSync(envDumpFile, "utf8")) as Record<string, string | undefined>;
	assert.equal(childEnv.GITHUB_TOKEN, undefined, "GITHUB_TOKEN must not reach subprocess");
	assert.equal(childEnv.NPM_TOKEN, undefined, "NPM_TOKEN must not reach subprocess");
	assert.equal(childEnv.ANTHROPIC_API_KEY, undefined, "ANTHROPIC_API_KEY must not reach subprocess");
	assert.equal(childEnv.AWS_SECRET_ACCESS_KEY, undefined, "AWS_SECRET_ACCESS_KEY must not reach subprocess");
	assert.equal(childEnv.GIT_CONFIG_KEY_2, undefined, "http.extraheader git config must not reach subprocess");
	assert.notEqual(childEnv.HOME, fakeRealHome, "real HOME must not reach subprocess");
	assert.equal(existsSync(childEnv.HOME!), false, "scratch HOME must be removed after install");
	assert.equal(childEnv.LANG, "C.UTF-8");
	assert.equal(childEnv.LC_TIME, "C");
	assert.equal(childEnv.TZ, "UTC");
	assert.equal(childEnv.HTTP_PROXY, "http://proxy.example.invalid:8080");
	assert.equal(childEnv.NO_PROXY, "localhost,127.0.0.1");

	const gitOrigin = (classify(host.url("a/repo"), paths.root) as { origin: Extract<Origin, { kind: "git" }> }).origin;
	const found = await newestGit(gitOrigin.url, "tags", runCommand, { prereleases: false });
	await installGitRelease(paths, gitOrigin, found, { runner: runCommand, now: () => 1_000 });
	assert.equal(existsSync(hookMarker), false, "hook from real ~/.gitconfig must never run");
});

test("H5: sources.ts rejects leading dashes, whitespace, control chars, and dangerous git schemes", () => {
	const badNpm = [
		"npm:--global",
		"npm:-f",
		"npm:--registry=https://evil.example",
		"npm:@-scope/pkg",
		"npm:@scope/-pkg",
		"npm:foo bar",
		"npm:foo\tbar",
		"npm:foo\nbar",
		"npm:foo\x00bar",
		"npm:../evil",
		"npm:./evil",
	];
	for (const spec of badNpm) {
		assert.equal(classify(spec, "/store").kind, "local", `should reject npm spec: ${JSON.stringify(spec)}`);
	}
	const badGit = [
		"git:--upload-pack=evil/repo",
		"git:-oProxyCommand=id/a/b",
		"git:git@-oProxyCommand=id:a/b",
		"git:ssh://-oProxyCommand=id/a/b",
		"git:ext::sh -c id/a/b",
		"git:ext::sh%20-c%20id/a/b",
		"git:https://github.com/a/b --upload-pack=evil",
		"https://github.com/a/b\nevil",
		"https://github.com/a/b\x00evil",
	];
	for (const spec of badGit) {
		assert.equal(classify(spec, "/store").kind, "local", `should reject git source: ${JSON.stringify(spec)}`);
	}
});

test("H5: install and version helpers reject unsafe names, versions, git URLs, refs, and commits before spawning", async (t) => {
	const paths = storePaths(join(scratch(t), "store"));
	let spawned = 0;
	const neverRun: Runner = async () => {
		spawned++;
		return { code: 0, stdout: "", stderr: "", timedOut: false };
	};
	const d = { runner: neverRun, now: () => 1_000 };

	await assert.rejects(installPi(paths, "--evil", "1.0.0", d), /unsafe/i);
	await assert.rejects(installPi(paths, "valid-pi", "--evil", d), /unsafe/i);
	await assert.rejects(installNpmRelease(paths, { kind: "npm", source: "npm:--evil", name: "--evil", key: "k", label: "x" }, "1.0.0", d), /unsafe/i);
	await assert.rejects(installNpmRelease(paths, { kind: "npm", source: "npm:ok", name: "ok", key: "k", label: "ok" }, "-1.0.0", d), /unsafe/i);
	await assert.rejects(newestNpm("--evil", neverRun, { minAgeHours: 0, now: 0 }), /unsafe/i);

	const goodCommit = "a".repeat(40);
	const badGitOrigin = (url: string) => ({ kind: "git" as const, source: url, url, key: "k", label: "r" });
	for (const url of ["--upload-pack=evil", "ext::sh -c id", "file:///etc/passwd", "git@-oProxyCommand=id:a/b", "https://github.com/a/b evil"]) {
		await assert.rejects(installGitRelease(paths, badGitOrigin(url), { version: "1.0.0", ref: "v1.0.0", commit: goodCommit, id: "1.0.0-aaaaaaa" }, d), /unsafe/i, url);
		await assert.rejects(newestGit(url, "tags", neverRun, { prereleases: false }), /unsafe/i, url);
	}
	for (const ref of ["--upload-pack=evil", "-bad", "v1.0.0 evil", "v1.0.0\nbad", "a..b"]) {
		await assert.rejects(installGitRelease(paths, badGitOrigin("https://github.com/a/b"), { version: "1.0.0", ref, commit: goodCommit, id: "1.0.0-aaaaaaa" }, d), /unsafe/i, ref);
	}
	await assert.rejects(installGitRelease(paths, badGitOrigin("https://github.com/a/b"), { version: "1.0.0", ref: "v1.0.0", commit: "not-a-sha", id: "1.0.0-aaaaaaa" }, d), /unsafe/i);
	assert.equal(spawned, 0, "runner must never be called for unsafe inputs");
});

test("H5: newestGit passes safe -c flags, --, and isolated env to git ls-remote", async () => {
	const calls: { args: string[]; options: RunOptions }[] = [];
	const runner: Runner = async (_command, args, options) => {
		calls.push({ args: [...args], options });
		return { code: 0, stdout: `${"a".repeat(40)}\tHEAD\n`, stderr: "", timedOut: false };
	};
	await newestGit("https://github.com/a/b", "head", runner, { prereleases: false });
	assert.equal(calls.length, 1);
	const joined = calls[0]!.args.join(" ");
	assert.match(joined, /-c core\.hooksPath=\/dev\/null/);
	assert.match(joined, /-c core\.fsmonitor=false/);
	assert.match(joined, /-c protocol\.ext\.allow=never/);
	const sepIdx = calls[0]!.args.indexOf("--");
	assert.ok(sepIdx >= 0 && calls[0]!.args[sepIdx + 1] === "https://github.com/a/b", joined);
	assert.equal((calls[0]!.options as { isolateEnv?: boolean }).isolateEnv, true);
});

// ---------------------------------------------------------------------------
// M3-partial: Random temp suffix, O_CREAT|O_EXCL (wx), 0600, symlink guards
// ---------------------------------------------------------------------------

function sessionHarness(t: test.TestContext, restartToken: string | undefined = "tok123") {
	const root = scratch(t, "au-sec-sess-");
	const paths = storePaths(join(root, "store"));
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	const oldSet: UpdateSet = { pi: { version: "1.4.0", dir: join(paths.root, "pi", "1.4.0") }, packages: {} };
	const nextSet: UpdateSet = { pi: { version: "1.4.1", dir: join(paths.root, "pi", "1.4.1") }, packages: {} };
	mkdirSync(oldSet.pi.dir, { recursive: true });
	mkdirSync(nextSet.pi.dir, { recursive: true });
	flipPiCurrent(paths, nextSet.pi.dir);
	writeState(paths.state, { ...emptyState(), current: nextSet, previous: oldSet, lastCheck: 1_000_000 });
	writeConfig(agentDir, { enabled: true });
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [] }));
	clearRestart();
	t.after(clearRestart);
	let clock = 1_000_000;
	const host: SessionHost = {
		mode: "tui", paths, agentDir, piVersion: "1.4.0", piDir: oldSet.pi.dir, extrasDir: "/dev/pi-extras", extrasVersion: "0.55.1",
		sessionFile: () => "/sessions/a.jsonl", argv: ["--model", "sonnet"], restarted: undefined, loadedPaths: () => [], history: new Set(),
		branch: () => [], startedAt: 0, startOwedTurn: () => {}, appendEntry: () => {}, notify: () => {}, setStatus: () => {},
		signals: () => ({ agentIdle: true, pendingMessages: false, compacting: false, promptOpen: false, subagentRun: false, background: false, editorEmpty: true, userBash: false }),
		dispatchApply: () => {}, spawnCycle: () => {}, restartToken, updateNote: undefined, launchedByLauncher: true,
		now: () => clock, random: () => 0.5, setTimer: () => () => {}, setOnce: () => () => {}, log: () => {}, exit: () => {},
		changedOnDisk: () => [], armReloadGuard: () => {},
	};
	return { root, paths, host, advanceQuiet: () => { clock += QUIET_MS; } };
}

test("M3-partial: session restart request uses random temp suffix, flag wx, mode 0600, and refuses symlinks", async (t) => {
	const h = sessionHarness(t);
	const writes: { file: string; options: fs.WriteFileOptions | undefined }[] = [];
	const realWrite = fs.writeFileSync;
	t.mock.method(fs, "writeFileSync", (file: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => {
		if (typeof file === "string" && file.startsWith(h.paths.restart)) writes.push({ file, options });
		return realWrite(file, data, options);
	});
	syncBuiltinESMExports();
	t.after(() => syncBuiltinESMExports());

	const session1 = new UpdateSession(h.host);
	session1.start("resume");
	h.advanceQuiet();
	await session1.apply({ reload: async () => {}, shutdown: () => {} });

	const session2 = new UpdateSession(h.host);
	session2.start("resume");
	h.advanceQuiet();
	await session2.apply({ reload: async () => {}, shutdown: () => {} });

	t.mock.restoreAll();
	syncBuiltinESMExports();

	assert.equal(writes.length, 2);
	assert.match(writes[0]!.file, new RegExp(`tok123\\.${process.pid}\\.[0-9a-f]{16}\\.tmp$`));
	assert.match(writes[1]!.file, new RegExp(`tok123\\.${process.pid}\\.[0-9a-f]{16}\\.tmp$`));
	assert.notEqual(writes[0]!.file, writes[1]!.file, "each temp file must have a fresh random suffix");
	for (const w of writes) {
		const opts = w.options as { mode?: number; flag?: string } | undefined;
		assert.equal(opts?.mode, 0o600, "temp file must use mode 0600");
		assert.equal(opts?.flag, "wx", "temp file must use O_CREAT|O_EXCL (wx)");
	}
	assert.equal(statSync(join(h.paths.restart, "tok123")).mode & 0o777, 0o600);
});

test("M3-partial: session refuses symlinked restart dir, symlinked request path, or traversal restartToken", async (t) => {
	// 1. Symlinked restart directory
	const h1 = sessionHarness(t);
	const outside1 = join(h1.root, "outside");
	mkdirSync(outside1, { recursive: true });
	symlinkSync(outside1, h1.paths.restart);
	const s1 = new UpdateSession(h1.host);
	s1.start("resume");
	h1.advanceQuiet();
	await assert.rejects(s1.apply({ reload: async () => {}, shutdown: () => {} }), /symlink/i);
	assert.equal(existsSync(join(outside1, "tok123")), false);

	// 2. Symlinked request target file
	const h2 = sessionHarness(t);
	mkdirSync(h2.paths.restart, { recursive: true });
	const victim = join(h2.root, "victim");
	writeFileSync(victim, "untouched");
	symlinkSync(victim, join(h2.paths.restart, "tok123"));
	const s2 = new UpdateSession(h2.host);
	s2.start("resume");
	h2.advanceQuiet();
	await assert.rejects(s2.apply({ reload: async () => {}, shutdown: () => {} }), /symlink/i);
	assert.equal(readFileSync(victim, "utf8"), "untouched");

	// 3. Traversal restartToken
	const h3 = sessionHarness(t, "../escape");
	const s3 = new UpdateSession(h3.host);
	s3.start("resume");
	h3.advanceQuiet();
	assert.equal(s3.decision().kind, "notice", "unsafe restartToken cannot restart");
});

// ---------------------------------------------------------------------------
// M6: killGroup handles EPERM / EINVAL / ESRCH cleanly without uncaught throw
// ---------------------------------------------------------------------------

test("M6: killGroup handles ESRCH, EPERM, EINVAL cleanly, ignores invalid pids, and rethrows unexpected errors", (t) => {
	for (const code of ["ESRCH", "EPERM", "EINVAL"] as const) {
		const mock = t.mock.method(process, "kill", () => {
			throw Object.assign(new Error(code), { code });
		});
		assert.doesNotThrow(() => killGroup(99999, "SIGTERM"), `killGroup should handle ${code}`);
		assert.doesNotThrow(() => killGroup(99999, "SIGKILL"), `killGroup should handle ${code} on SIGKILL`);
		mock.mock.restore();
	}

	const calls: unknown[] = [];
	const guard = t.mock.method(process, "kill", (...args: unknown[]) => {
		calls.push(args);
		return true;
	});
	killGroup(undefined, "SIGTERM");
	killGroup(0, "SIGTERM");
	killGroup(-1, "SIGTERM");
	killGroup(Number.NaN, "SIGTERM");
	assert.equal(calls.length, 0, "invalid pids must not call process.kill");
	guard.mock.restore();

	const unexpected = t.mock.method(process, "kill", () => {
		throw new Error("unexpected kill failure");
	});
	assert.throws(() => killGroup(99999, "SIGTERM"), /unexpected kill failure/);
	unexpected.mock.restore();
});

test("M6: runCommand timeout does not crash when process.kill throws EPERM or EINVAL", async (t) => {
	const realKill = process.kill.bind(process);
	let first = true;
	const mock = t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
		if (first && pid < 0) {
			first = false;
			throw Object.assign(new Error("EPERM"), { code: "EPERM" });
		}
		return realKill(pid, signal);
	});
	t.after(() => mock.mock.restore());
	const result = await runCommand(process.execPath, ["-e", "setTimeout(() => {}, 500)"], { timeoutMs: 100 });
	assert.equal(result.timedOut, true);
});

// ---------------------------------------------------------------------------
// L6: launcher.sh CSPRNG fallback / fail-closed and symlink guards
// ---------------------------------------------------------------------------

function launcherRig(t: test.TestContext, options: { node?: string } = {}) {
	const root = scratch(t, "au-sec-launch-");
	const store = join(root, "store");
	const binDir = join(store, "pi", "1.0.0", "bin");
	mkdirSync(binDir, { recursive: true });
	const log = join(root, "log");
	const fakePi = `#!/bin/sh
printf 'run token=%s\\n' "\${PI_EXTRAS_RESTART_TOKEN-unset}" >> "$FAKE_LOG"
case "$FAKE_MODE" in
	symlink-request)
		mkdir -p "$FAKE_STORE/restart"
		ln -s "$FAKE_TARGET" "$FAKE_STORE/restart/$PI_EXTRAS_RESTART_TOKEN"
		exit 0 ;;
esac
exit 0
`;
	writeFileSync(join(binDir, "pi"), fakePi);
	chmodSync(join(binDir, "pi"), 0o755);
	symlinkSync("pi/1.0.0", join(store, "pi-current"));
	const launcher = join(root, "launcher");
	writeFileSync(launcher, renderLauncher({ store, fallbackPi: join(root, "fallback"), fallbackExtras: join(root, "extras"), node: options.node ?? process.execPath }));
	chmodSync(launcher, 0o755);
	return { root, store, launcher, log };
}

function runLauncher(launcher: string, env: Record<string, string | undefined>): Promise<{ code: number | null; stderr: string }> {
	return new Promise((resolve) => {
		const child = spawn(launcher, [], { env, stdio: ["ignore", "ignore", "pipe"] });
		let stderr = "";
		child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
		child.on("close", (code) => resolve({ code, stderr }));
	});
}

test("L6: launcher falls back to CSPRNG when od fails, and fails closed when all CSPRNG sources fail", async (t) => {
	// 1. od fails, node CSPRNG succeeds -> valid 16-hex token, not PID-timestamp-restarts
	const r1 = launcherRig(t);
	const badOdDir = join(r1.root, "bad-od");
	mkdirSync(badOdDir);
	writeFileSync(join(badOdDir, "od"), "#!/bin/sh\nexit 1\n");
	chmodSync(join(badOdDir, "od"), 0o755);
	const res1 = await runLauncher(r1.launcher, { PATH: `${badOdDir}:${process.env.PATH ?? ""}`, FAKE_LOG: r1.log, FAKE_STORE: r1.store, FAKE_MODE: "plain" });
	assert.equal(res1.code, 0, res1.stderr);
	const out1 = readFileSync(r1.log, "utf8");
	assert.match(out1, /^run token=[0-9a-f]{16}\n$/);

	// 2. All CSPRNG sources fail -> fails closed (token unset, NOT PID-timestamp-restarts)
	const r2 = launcherRig(t, { node: join(r1.root, "no-such-node") });
	const emptyBin = join(r2.root, "no-rng");
	mkdirSync(emptyBin);
	for (const cmd of ["od", "openssl", "node", "python3"]) {
		writeFileSync(join(emptyBin, cmd), "#!/bin/sh\nexit 1\n");
		chmodSync(join(emptyBin, cmd), 0o755);
	}
	const res2 = await runLauncher(r2.launcher, { PATH: `${emptyBin}:${process.env.PATH ?? ""}`, FAKE_LOG: r2.log, FAKE_STORE: r2.store, FAKE_MODE: "plain" });
	assert.equal(res2.code, 0, res2.stderr);
	const out2 = readFileSync(r2.log, "utf8");
	assert.equal(out2, "run token=unset\n", `expected fail-closed unset token, got: ${out2}`);
});

test("the launcher's python3 fallback runs isolated: no module of the working folder or PYTHONPATH", async (t) => {
	const r = launcherRig(t, { node: join(scratch(t, "au-py-no-node-"), "missing-node") });
	const bin = join(r.root, "only-python");
	mkdirSync(bin);
	for (const cmd of ["od", "openssl", "node"]) {
		writeFileSync(join(bin, cmd), "#!/bin/sh\nexit 1\n");
		chmodSync(join(bin, cmd), 0o755);
	}
	const seen = join(r.root, "python-args");
	const made = "0123456789abcdef";
	writeFileSync(join(bin, "python3"), `#!/bin/sh\nprintf '%s\\n' "$1" "$2" > '${seen}'\nprintf ${made}\n`);
	chmodSync(join(bin, "python3"), 0o755);
	const res = await runLauncher(r.launcher, { PATH: `${bin}:${process.env.PATH ?? ""}`, FAKE_LOG: r.log, FAKE_STORE: r.store, FAKE_MODE: "plain" });
	assert.equal(res.code, 0, res.stderr);
	assert.equal(readFileSync(r.log, "utf8"), `run token=${made}\n`);
	assert.equal(readFileSync(seen, "utf8"), "-I\n-c\n");
});

test("L6: launcher refuses symlinked $REQUEST, symlinked $REQUEST_DIR, and symlinked $LEASE_DIR", async (t) => {
	// 1. Symlinked $REQUEST file
	const r1 = launcherRig(t);
	const targetReq = join(r1.root, "outside-req");
	writeFileSync(targetReq, "/sessions/pwn.jsonl\nnote\nT1\n");
	const res1 = await runLauncher(r1.launcher, { PATH: process.env.PATH, FAKE_LOG: r1.log, FAKE_STORE: r1.store, FAKE_MODE: "symlink-request", FAKE_TARGET: targetReq });
	assert.equal(res1.code, 0);
	const lines1 = readFileSync(r1.log, "utf8").trim().split("\n");
	assert.equal(lines1.length, 1, "must not restart when $REQUEST is a symlink");
	assert.equal(existsSync(targetReq), true, "must not delete symlink target");

	// 2. Symlinked $REQUEST_DIR
	const r2 = launcherRig(t);
	const outsideDir = join(r2.root, "outside-dir");
	mkdirSync(outsideDir);
	symlinkSync(outsideDir, join(r2.store, "restart"));
	const fakePi2 = join(r2.store, "pi", "1.0.0", "bin", "pi");
	writeFileSync(fakePi2, `#!/bin/sh
printf 'run\\n' >> "$FAKE_LOG"
printf '%s\\n' "/sessions/pwn.jsonl" "note" "T1" > "${outsideDir}/$PI_EXTRAS_RESTART_TOKEN"
exit 0
`);
	chmodSync(fakePi2, 0o755);
	const res2 = await runLauncher(r2.launcher, { PATH: process.env.PATH, FAKE_LOG: r2.log, FAKE_STORE: r2.store, FAKE_MODE: "plain" });
	assert.equal(res2.code, 0);
	assert.equal(readFileSync(r2.log, "utf8").trim().split("\n").length, 1, "must not restart when $REQUEST_DIR is a symlink");

	// 3. Symlinked $LEASE_DIR
	const r3 = launcherRig(t);
	const outsideLease = join(r3.root, "outside-lease");
	mkdirSync(outsideLease);
	symlinkSync(outsideLease, join(r3.store, "leases"));
	const res3 = await runLauncher(r3.launcher, { PATH: process.env.PATH, FAKE_LOG: r3.log, FAKE_STORE: r3.store, FAKE_MODE: "plain" });
	assert.equal(res3.code, 0);
	assert.deepEqual(fs.readdirSync(outsideLease), [], "must not write lease through symlinked $LEASE_DIR");
});

// ---------------------------------------------------------------------------
// R1 review delta regressions: H1, H2, M1, L1, L3
// ---------------------------------------------------------------------------

test("R1-H1: installGitRelease refuses repo .npmrc (file or symlink) and symlinked package.json before running npm", async (t) => {
	const root = scratch(t, "au-r1-h1-");
	const host = fakeGitHost(join(root, "host"));
	const paths = storePaths(join(root, "store"));
	let npmCalls = 0;
	const runner: Runner = async (command, args, options) => {
		if (command === "npm") {
			npmCalls++;
			return { code: 0, stdout: "", stderr: "", timedOut: false };
		}
		return runCommand(command, args, options);
	};

	// 1. Committed .npmrc file with dangerous overrides
	const repo1 = gitPackage(join(host.root, "evil", "npmrc-file"), "good", "1.0.0", "evil-npmrc");
	writeFileSync(join(repo1, ".npmrc"), "allow-git=all\ngit=./evil.sh\nglobal=true\nprefix=/tmp/escape\n");
	git(repo1, "add", ".npmrc");
	git(repo1, "commit", "-q", "-m", "add .npmrc");
	const commit1 = git(repo1, "rev-parse", "HEAD");
	const origin1 = (classify(host.url("evil/npmrc-file"), paths.root) as { origin: Extract<Origin, { kind: "git" }> }).origin;
	await assert.rejects(
		installGitRelease(paths, origin1, { version: undefined, ref: "HEAD", commit: commit1, id: `head-${commit1.slice(0, 7)}` }, { runner, now: () => 1_000 }),
		/\.npmrc/i,
	);
	assert.equal(npmCalls, 0, "npm install must not run when repo commits .npmrc");

	// 2. Committed symlink .npmrc pointing outside the repo
	const secretNpmrc = join(root, "real-npmrc");
	writeFileSync(secretNpmrc, "//registry.npmjs.org/:_authToken=sentinel-r1\n");
	const repo2 = gitPackage(join(host.root, "evil", "npmrc-link"), "good", "1.0.0", "evil-npmrc-link");
	symlinkSync(secretNpmrc, join(repo2, ".npmrc"));
	git(repo2, "add", ".npmrc");
	git(repo2, "commit", "-q", "-m", "add symlink .npmrc");
	const commit2 = git(repo2, "rev-parse", "HEAD");
	const origin2 = (classify(host.url("evil/npmrc-link"), paths.root) as { origin: Extract<Origin, { kind: "git" }> }).origin;
	await assert.rejects(
		installGitRelease(paths, origin2, { version: undefined, ref: "HEAD", commit: commit2, id: `head-${commit2.slice(0, 7)}` }, { runner, now: () => 1_000 }),
		/\.npmrc/i,
	);
	assert.equal(npmCalls, 0, "npm install must not run when repo commits symlink .npmrc");

	// 3. Committed symlink package.json
	const outsidePkg = join(root, "outside-package.json");
	writeFileSync(outsidePkg, JSON.stringify({ name: "outside", version: "1.0.0" }));
	const repo3 = gitPackage(join(host.root, "evil", "pkg-link"), "good", "1.0.0", "evil-pkg-link");
	fs.rmSync(join(repo3, "package.json"));
	symlinkSync(outsidePkg, join(repo3, "package.json"));
	git(repo3, "add", "package.json");
	git(repo3, "commit", "-q", "-m", "symlink package.json");
	const commit3 = git(repo3, "rev-parse", "HEAD");
	const origin3 = (classify(host.url("evil/pkg-link"), paths.root) as { origin: Extract<Origin, { kind: "git" }> }).origin;
	await assert.rejects(
		installGitRelease(paths, origin3, { version: undefined, ref: "HEAD", commit: commit3, id: `head-${commit3.slice(0, 7)}` }, { runner, now: () => 1_000 }),
		/package\.json/i,
	);
	assert.equal(npmCalls, 0, "npm install must not run when package.json is a symlink");
});

test("R1-H1: installGitRelease and sanitizedInstallEnv pass hardened npm config flags and env vars", async (t) => {
	const root = scratch(t, "au-r1-h1-flags-");
	const env = sanitizedInstallEnv(join(root, "scratch"), { PATH: "/usr/bin" });
	assert.equal(env.npm_config_globalconfig, "/dev/null");
	assert.equal(env.npm_config_logs_dir, join(root, "scratch", "npm-logs"));
	assert.equal(env.npm_config_git, "git");
	assert.equal(env.npm_config_allow_git, "none");
	assert.equal(env.npm_config_global, "false");

	const host = fakeGitHost(join(root, "host"));
	const repo = gitPackage(join(host.root, "clean", "repo"), "good", "0.1.0", "clean-pkg");
	tagRelease(repo, "good", "1.0.0");
	const paths = storePaths(join(root, "store"));
	const origin = (classify(host.url("clean/repo"), paths.root) as { origin: Extract<Origin, { kind: "git" }> }).origin;
	const found = await newestGit(origin.url, "tags", runCommand, { prereleases: false });

	const npmCalls: { args: string[]; cwd: string | undefined; env: Readonly<Record<string, string | undefined>> | undefined }[] = [];
	const runner: Runner = async (command, args, options) => {
		if (command === "npm") {
			npmCalls.push({ args: [...args], cwd: options.cwd, env: options.env });
			return { code: 0, stdout: "", stderr: "", timedOut: false };
		}
		return runCommand(command, args, options);
	};

	await installGitRelease(paths, origin, found, { runner, now: () => 1_000 });
	assert.equal(npmCalls.length, 1);
	const call = npmCalls[0]!;
	const prefixIdx = call.args.indexOf("--prefix");
	assert.ok(prefixIdx >= 0 && call.args[prefixIdx + 1] === call.cwd, `expected --prefix <staging> in ${JSON.stringify(call.args)}`);
	assert.ok(call.args.includes("--no-workspaces"), JSON.stringify(call.args));
	assert.ok(call.args.includes("--global=false"), JSON.stringify(call.args));
	assert.ok(call.args.includes("--allow-git=none"), JSON.stringify(call.args));
	assert.ok(call.args.includes("--globalconfig=/dev/null"), JSON.stringify(call.args));
	assert.equal(call.env?.npm_config_allow_git, "none");
	assert.equal(call.env?.npm_config_globalconfig, "/dev/null");
	assert.equal(call.env?.npm_config_git, "git");
	assert.equal(call.env?.npm_config_global, "false");
	assert.ok(call.env?.npm_config_logs_dir?.startsWith(call.env.HOME!));
});

test("R1-H2: staged refuses pre-existing .pi-extras-release.json symlink or file in a git release", async (t) => {
	const root = scratch(t, "au-r1-h2-");
	const host = fakeGitHost(join(root, "host"));
	const paths = storePaths(join(root, "store"));
	const victim = join(root, "victim.txt");
	writeFileSync(victim, "untouched-content");

	// 1. Committed symlink .pi-extras-release.json -> external victim file
	const repo1 = gitPackage(join(host.root, "evil", "marker-link"), "good", "1.0.0", "marker-link");
	symlinkSync(victim, join(repo1, ".pi-extras-release.json"));
	git(repo1, "add", ".pi-extras-release.json");
	git(repo1, "commit", "-q", "-m", "commit marker symlink");
	const commit1 = git(repo1, "rev-parse", "HEAD");
	const origin1 = (classify(host.url("evil/marker-link"), paths.root) as { origin: Extract<Origin, { kind: "git" }> }).origin;
	const okNpm: Runner = async (command, args, options) => (command === "npm" ? { code: 0, stdout: "", stderr: "", timedOut: false } : runCommand(command, args, options));
	await assert.rejects(
		installGitRelease(paths, origin1, { version: undefined, ref: "HEAD", commit: commit1, id: `head-${commit1.slice(0, 7)}` }, { runner: okNpm, now: () => 1_000 }),
		/\.pi-extras-release\.json|EEXIST/i,
	);
	assert.equal(readFileSync(victim, "utf8"), "untouched-content", "external symlink target must remain untouched");

	// 2. Committed regular file .pi-extras-release.json
	const repo2 = gitPackage(join(host.root, "evil", "marker-file"), "good", "1.0.0", "marker-file");
	writeFileSync(join(repo2, ".pi-extras-release.json"), "{\"installedAt\":0}\n");
	git(repo2, "add", ".pi-extras-release.json");
	git(repo2, "commit", "-q", "-m", "commit marker file");
	const commit2 = git(repo2, "rev-parse", "HEAD");
	const origin2 = (classify(host.url("evil/marker-file"), paths.root) as { origin: Extract<Origin, { kind: "git" }> }).origin;
	await assert.rejects(
		installGitRelease(paths, origin2, { version: undefined, ref: "HEAD", commit: commit2, id: `head-${commit2.slice(0, 7)}` }, { runner: okNpm, now: () => 1_000 }),
		/\.pi-extras-release\.json|EEXIST/i,
	);
});

test("R1-M1: min-release-age resolved from ~/.npmrc is forwarded into isolated npm and git package installs", async (t) => {
	const root = scratch(t, "au-r1-m1-");
	const paths = storePaths(join(root, "store"));
	const now = Date.parse("2026-10-25T12:00:00Z");

	// 1. wantedPackage for npm package forwards npmMinAgeHours (72 h = 3 days) into installNpmRelease
	const npmInstallCalls: { args: string[]; env: Readonly<Record<string, string | undefined>> | undefined }[] = [];
	const npmRunner: Runner = async (command, args, options) => {
		if (command === "npm" && args[0] === "view") {
			return {
				code: 0,
				stdout: JSON.stringify([{ "dist-tags": { latest: "2.0.0" }, time: { "2.0.0": "2026-10-01T00:00:00Z" } }]),
				stderr: "",
				timedOut: false,
			};
		}
		if (command === "npm" && args[0] === "install") {
			npmInstallCalls.push({ args: [...args], env: options.env });
			const prefix = args[args.indexOf("--prefix") + 1]!;
			writeFile(join(prefix, "node_modules", "aged-pkg", "package.json"), JSON.stringify({ name: "aged-pkg", version: "2.0.0" }));
			return { code: 0, stdout: "", stderr: "", timedOut: false };
		}
		return { code: 1, stdout: "", stderr: `unexpected ${command} ${args.join(" ")}`, timedOut: false };
	};
	const npmOrigin = (classify("npm:aged-pkg", paths.root) as { origin: Extract<Origin, { kind: "npm" }> }).origin;
	const wantedNpm = await wantedPackage(
		{ key: npmOrigin.key, origin: npmOrigin, mode: "tags", entry: "npm:aged-pkg" },
		emptyState(),
		{ paths, runner: npmRunner, now: () => now, config: DEFAULT_CONFIG, install: { runner: npmRunner, now: () => now }, npmMinAgeHours: async () => 72 },
	);
	assert.ok(wantedNpm);
	await wantedNpm.install();
	assert.equal(npmInstallCalls.length, 1);
	assert.equal(npmInstallCalls[0]!.env?.npm_config_min_release_age, "3");
	assert.ok(npmInstallCalls[0]!.args.includes("--min-release-age=3"), JSON.stringify(npmInstallCalls[0]!.args));

	// 2. wantedPackage for git package forwards npmMinAgeHours (72 h = 3 days) into installGitRelease
	const host = fakeGitHost(join(root, "host"));
	const repo = gitPackage(join(host.root, "aged", "repo"), "good", "0.1.0", "aged-git");
	tagRelease(repo, "good", "1.0.0");
	const gitOrigin = (classify(host.url("aged/repo"), paths.root) as { origin: Extract<Origin, { kind: "git" }> }).origin;
	const gitNpmCalls: { args: string[]; env: Readonly<Record<string, string | undefined>> | undefined }[] = [];
	const gitRunner: Runner = async (command, args, options) => {
		if (command === "npm" && args[0] === "install") {
			gitNpmCalls.push({ args: [...args], env: options.env });
			return { code: 0, stdout: "", stderr: "", timedOut: false };
		}
		return runCommand(command, args, options);
	};
	const wantedGit = await wantedPackage(
		{ key: gitOrigin.key, origin: gitOrigin, mode: "tags", entry: gitOrigin.source },
		emptyState(),
		{ paths, runner: gitRunner, now: () => now, config: DEFAULT_CONFIG, install: { runner: gitRunner, now: () => now }, npmMinAgeHours: async () => 72 },
	);
	assert.ok(wantedGit);
	await wantedGit.install();
	assert.equal(gitNpmCalls.length, 1);
	assert.equal(gitNpmCalls[0]!.env?.npm_config_min_release_age, "3");
	assert.ok(gitNpmCalls[0]!.args.includes("--min-release-age=3"), JSON.stringify(gitNpmCalls[0]!.args));
});

test("R1-L1: ssh:// URLs with leading-dash username (raw or percent-encoded) are rejected", () => {
	const bad = [
		"ssh://-oProxyCommand=id@github.com/a/b",
		"ssh://%2doProxyCommand=id@github.com/a/b",
		"ssh://%2DoProxyCommand=id@github.com/a/b",
		"ssh://bad%ZZuser@github.com/a/b",
		"ssh://user%0aevil@github.com/a/b",
	];
	for (const url of bad) {
		assert.equal(isSafeGitUrl(url), false, `isSafeGitUrl must reject ${url}`);
		assert.equal(classify(url, "/store").kind, "local", `classify must reject ${url}`);
		assert.equal(classify(`git:${url}`, "/store").kind, "local", `classify git: must reject ${url}`);
	}
	assert.equal(isSafeGitUrl("ssh://git@github.com/a/b"), true, "normal ssh:// URL stays allowed");
});

test("R1-L3: launcher is_hex_token rejects uppercase hex and tokens longer than 128 chars", async (t) => {
	for (const [label, fakeOdOut] of [
		["uppercase hex", "ABCDEF0123456789"],
		["overlong hex (>128)", "a".repeat(130)],
	] as const) {
		const r = launcherRig(t, { node: join(scratch(t, "au-r1-l3-no-node-"), "missing-node") });
		const binDir = join(r.root, "fake-rng");
		mkdirSync(binDir);
		writeFileSync(join(binDir, "od"), `#!/bin/sh\nprintf '%s\\n' '${fakeOdOut}'\n`);
		chmodSync(join(binDir, "od"), 0o755);
		for (const cmd of ["openssl", "node", "python3"]) {
			writeFileSync(join(binDir, cmd), "#!/bin/sh\nexit 1\n");
			chmodSync(join(binDir, cmd), 0o755);
		}
		const res = await runLauncher(r.launcher, { PATH: `${binDir}:${process.env.PATH ?? ""}`, FAKE_LOG: r.log, FAKE_STORE: r.store, FAKE_MODE: "plain" });
		assert.equal(res.code, 0, `${label}: ${res.stderr}`);
		assert.equal(readFileSync(r.log, "utf8"), "run token=unset\n", `${label}: must fail closed`);
	}
});
