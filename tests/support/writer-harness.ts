/** A swarm run whose writers work in real worktrees of a small repository, with checks that the test answers. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CheckRun } from "../../lib/subagents/types.ts";
import { clocked, type SetupOptions } from "./swarm-run-harness.ts";

export const PASS: CheckRun = { exitCode: 0, output: "ok 5" };
export const FAIL: CheckRun = { exitCode: 1, output: "not ok 3 - parses dates" };

/** A check that runs: `end` gives its result, as an abort does, which kills the real one. */
export interface Running { readonly name: string; readonly command: string; readonly timeoutMs: number; readonly signal: AbortSignal; end(result: CheckRun): void }

export function writers(source: string, options: SetupOptions = {}) {
	const top = realpathSync(mkdtempSync(join(tmpdir(), "swarm-writers-")));
	const repo = join(top, "repo");
	mkdirSync(repo);
	writeFileSync(join(repo, "a.txt"), "one\n");
	const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
	git("init", "-q");
	// In the repository: making a worktree commits too.
	git("config", "user.name", "t");
	git("config", "user.email", "t@example.com");
	// Each worktree is a commit, and a test waits for no disk.
	git("config", "core.fsync", "none");
	git("add", ".");
	git("commit", "-qm", "first");
	/** The checks that run now, by worker. */
	const checks = new Map<string, Running>();
	/** Each check that began, in order. */
	const begun: Running[] = [];
	const check = ({ name }: { name: string }, command: string, { timeoutMs, signal }: { timeoutMs: number; signal: AbortSignal }) => new Promise<CheckRun>((resolve) => {
		const running: Running = { name, command, timeoutMs, signal, end: (result) => { if (checks.get(name) === running) checks.delete(name); resolve(result); } };
		signal.addEventListener("abort", () => running.end({ exitCode: null, output: "Command aborted" }), { once: true });
		begun.push(running);
		checks.set(name, running);
	});
	const s = clocked(source, { ...options, team: { cwd: repo, check, ...options.team }, deps: { noSandbox: () => undefined, ...options.deps } });
	/** The worker calls a tool that changes files, as its session tells the team (subagents/child.ts). */
	const edits = (name: string) => s.h.hooks.get(name)?.toolCalled?.("edit");
	const cleanup = async () => { await s.cleanup(); rmSync(top, { recursive: true, force: true }); };
	return { ...s, repo, checks, begun, edits, cleanup };
}
