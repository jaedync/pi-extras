/**
 * The sandbox of a swarm writer's shell and check, with real shells: both run
 * code that the worker wrote, so they see what a read-only shell sees and
 * write only the worktree. Each view is tried: a worker with the web reads
 * some places alone, one without it all but the logins.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import * as sdk from "@earendil-works/pi-coding-agent";
import { bashCheck } from "../lib/subagents/checks.ts";
import { childBash, type LauncherDeps } from "../lib/subagents/child.ts";
import { type HiddenPaths, withReach, withSecrets } from "../lib/subagents/hidden.ts";
import { reachOf } from "../lib/subagents/reach.ts";
import { readOnlyShellProblem } from "../lib/subagents/sandbox.ts";
import { loginsIn } from "../lib/subagents/secrets.ts";
import type { AgentRecord } from "../lib/subagents/types.ts";
import { createWorktree } from "../lib/subagents/worktree.ts";

const skip = readOnlyShellProblem() ?? false;
// Not in /tmp, which is each command's own: there a write to the home folder would seem to work.
const top = realpathSync(mkdtempSync(join(existsSync("/var/tmp") ? "/var/tmp" : tmpdir(), "writer-shell-")));
after(() => rmSync(top, { recursive: true, force: true }));
let made = 0;

const put = (path: string, text: string): string => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); return path; };
const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

type View = "narrow" | "wide";
const VIEWS: readonly View[] = ["narrow", "wide"];

/** A writer of a swarm run in a worktree of a small repository, with its real bash tool. */
function writer(view: View) {
	const home = join(top, `home-${made++}`), repo = join(home, "dev", "repo");
	put(join(repo, "a.txt"), "one\n");
	put(join(repo, ".gitignore"), "node_modules\n");
	put(join(repo, "node_modules", "pkg", "index.js"), "a package");
	put(join(repo, "node_modules", ".cache", "tool", "old"), "the checkout's");
	put(join(home, ".ssh", "id_test"), "LOGIN");
	put(join(home, "notes.txt"), "the user's notes");
	git(repo, "init", "-q");
	// In the repository: making a worktree commits too.
	git(repo, "config", "user.name", "t");
	git(repo, "config", "user.email", "t@example.com");
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "first");
	const worktree = createWorktree(repo, "writer");
	const nothing: HiddenPaths = { dirs: [], files: [], readable: () => false };
	// A place that the user hides, in the folder that the writer may write.
	put(join(worktree.path, "private", "key"), "LOGIN");
	const logins = loginsIn({ agentDir: join(home, ".pi", "agent"), home, env: {}, more: [join(worktree.path, "private")] });
	const seen = view === "wide" ? nothing : withReach(nothing, reachOf({ cwd: repo, worktree: worktree.path, home }));
	const record = { name: "writer", readOnly: false, swarm: "swarm-1", worktree } as AgentRecord;
	const settings = { getShellPath: () => undefined, getShellCommandPrefix: () => undefined } as unknown as sdk.SettingsManager;
	const bash = childBash(sdk as unknown as LauncherDeps["sdk"], worktree.path, settings, record, { warn: (why: string) => assert.fail(why) } as unknown as LauncherDeps, withSecrets(seen, () => logins([repo])));
	const run = (command: string, options: { timeoutMs?: number; signal?: AbortSignal } = {}) => bashCheck(bash, command, { timeoutMs: options.timeoutMs ?? 20_000, signal: options.signal ?? new AbortController().signal, id: "check-1-1" });
	return { home, repo, worktree, run };
}

/** Whether a process that has `mark` in its command line is there, also one in a sandbox. */
const alive = (mark: string): boolean => spawnSync("pgrep", ["-f", mark]).status === 0;
async function gone(mark: string): Promise<void> {
	for (let attempt = 0; attempt < 200 && alive(mark); attempt++) await sleep(20);
	assert.ok(!alive(mark), `${mark} is still there`);
}

for (const view of VIEWS) {
	test(`a writer's shell writes its worktree and nothing else (${view})`, { skip }, async () => {
		const { home, repo, worktree, run } = writer(view);
		const gitData = git(worktree.path, "rev-parse", "--absolute-git-dir").trim();
		const before = readFileSync(join(gitData, "index"));
		const kept = await run("echo two > a.txt && mkdir -p out && echo made > out/new.txt && cat a.txt");
		assert.deepEqual([kept.exitCode, kept.output.trim()], [0, "two"]);
		assert.equal(readFileSync(join(worktree.path, "out", "new.txt"), "utf8"), "made\n", "what it writes there stays");
		const targets = {
			"the checkout": join(repo, "a.txt"), "a new file there": join(repo, "new.txt"), "a package": join(worktree.path, "node_modules", "pkg", "index.js"),
			"the .git file": join(worktree.path, ".git"), "the index": join(gitData, "index"), "a hook": join(repo, ".git", "hooks", "post-checkout"), "the config": join(repo, ".git", "config"),
			"the worktree's config": join(gitData, "config.worktree"), "the branch": join(repo, ".git", "refs", "heads", worktree.branch), "an object": join(repo, ".git", "objects", "x"),
			"the home folder": join(home, ".bashrc"), "/etc": "/etc/writer-shell", "beside the worktree": join(dirname(worktree.path), "other"),
		};
		for (const [what, path] of Object.entries(targets)) {
			const old = existsSync(path) ? readFileSync(path) : undefined;
			const { exitCode } = await run(`echo HACK >> '${path}'`);
			assert.notEqual(exitCode, 0, `${what} took a write`);
			assert.deepEqual(existsSync(path) ? readFileSync(path) : undefined, old, `${what} changed`);
		}
		for (const command of ["rm -f .git", "mv .git x", `rm -rf '${repo}/.git/refs'`, "git add -A", "git commit -qam x", "git checkout -q -b mine", "git config user.name x"]) assert.notEqual((await run(command)).exitCode, 0, command);
		assert.deepEqual(readFileSync(join(gitData, "index")), before);
		assert.match((await run("echo x > node_modules/pkg/index.js")).output, /Writes outside your worktree are blocked/, "it learns why");
	});

	test(`git status and diff read in a writer's shell, and a tool's cache under node_modules is its own (${view})`, { skip }, async () => {
		const { repo, run } = writer(view);
		const read = await run("echo two > a.txt; echo x > new.txt; git status --short && git diff && git log --oneline");
		assert.equal(read.exitCode, 0, read.output);
		assert.match(read.output, /^ M a\.txt$[\s\S]*^\?\? new\.txt$[\s\S]*^\+two$[\s\S]*first/m);
		const cached = await run("mkdir -p node_modules/.cache/tool && echo mine > node_modules/.cache/tool/old && cat node_modules/.cache/tool/old node_modules/pkg/index.js");
		assert.deepEqual([cached.exitCode, cached.output], [0, "mine\na package"]);
		assert.equal(readFileSync(join(repo, "node_modules", ".cache", "tool", "old"), "utf8"), "the checkout's");
	});

	test(`a writer's shell reads no login and reaches no socket (${view})`, { skip }, async () => {
		const { home, worktree, run } = writer(view);
		process.env.WRITER_TEST_API_KEY = "LOGIN";
		const server = createServer((socket) => socket.end("REACHED")).listen(0, "127.0.0.1");
		const socketPath = join(worktree.path, "s");
		const unix = createServer((socket) => socket.end("REACHED")).listen(socketPath);
		try {
			await Promise.all([once(server, "listening"), once(unix, "listening")]);
			const { port } = server.address() as AddressInfo;
			// Counted in the shell, so a failure here prints no variable of whoever runs the test.
			const looks = await run(`{ cat '${home}/.ssh/id_test' private/key; env; cat /proc/[0-9]*/environ | tr '\\0' '\\n'; } 2>/dev/null | grep -c LOGIN`);
			assert.match(looks.output, /^0$/m);
			assert.equal((await run(`cat '${home}/notes.txt'`)).exitCode === 0, view === "wide", "only a worker that reads all sees other files");
			const tcp = `import socket; print(socket.create_connection(("127.0.0.1", ${port}), 3).recv(9))`, local = `import socket; s = socket.socket(socket.AF_UNIX); s.connect("${socketPath}"); print(s.recv(9))`;
			const [noTcp, noUnix] = [await run(`python3 -c '${tcp}'`), await run(`python3 -c '${local}'`)];
			assert.match(noTcp.output, /ConnectionRefusedError|unreachable/);
			assert.match(noUnix.output, /PermissionError: \[Errno 13\]/);
		} finally {
			delete process.env.WRITER_TEST_API_KEY;
			server.close(); unix.close();
		}
	});

	test(`nothing that a writer's check starts outlives it: an end, a time limit, a stop (${view})`, { skip }, async () => {
		const { worktree, run } = writer(view);
		const mark = (n: number) => `8641${made}${n}.${view === "wide" ? 1 : 2}`;
		const start = (n: number) => `(setsid nohup sleep ${mark(n)} >/dev/null 2>&1 &) ; echo started`;
		assert.equal((await run(start(1))).exitCode, 0);
		await gone(`sleep ${mark(1)}`);
		const hung = await run(`${start(2)}; sleep ${mark(3)}`, { timeoutMs: 700 });
		assert.deepEqual([hung.exitCode, hung.timedOut], [null, true]);
		await gone(`sleep ${mark(2)}`);
		await gone(`sleep ${mark(3)}`);
		const stop = new AbortController();
		const stopped = run(`${start(4)} > ready; sleep ${mark(5)}`, { signal: stop.signal });
		for (let attempt = 0; attempt < 400 && !(existsSync(join(worktree.path, "ready")) && alive(`sleep ${mark(5)}`)); attempt++) await sleep(10);
		assert.ok(alive(`sleep ${mark(5)}`) && alive(`sleep ${mark(4)}`), "both ran before the stop");
		stop.abort();
		assert.equal((await stopped).exitCode, null);
		// At once: a stop of the worker waits for this end (subagents/checks.ts `abort`).
		assert.ok(!alive(`sleep ${mark(4)}`) && !alive(`sleep ${mark(5)}`), "none is there when the check has ended");
	});
}
