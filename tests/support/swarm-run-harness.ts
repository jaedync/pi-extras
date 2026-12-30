/**
 * A swarm run end to end, with the real script sandbox and a team behind a
 * fake launcher: workers answer when the test says so.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick, setTimeout as sleep } from "node:timers/promises";
import { type AgentRecord, NO_USAGE } from "../../lib/subagents/types.ts";
import { lowerCaps, parseSwarmConfig, type SwarmConfig } from "../../lib/swarm/config.ts";
import { LOCAL_RETRY_MS, SwarmRun, type RunDeps, type Timers } from "../../lib/swarm/run.ts";
import { parseScript } from "../../lib/swarm/script.ts";
import { teamHarness } from "./team-harness.ts";

/** Polls `check` until it holds; a poll, not a guess at how long the script's process takes. */
export async function until(check: () => boolean, what: string): Promise<void> {
	for (let attempt = 0; attempt < 2_000; attempt++) {
		if (check()) return;
		await sleep(5);
	}
	throw new Error(`timed out waiting for ${what}`);
}

/** Timers the test fires by hand, by their delay. */
export function manualTimers(): Timers & { fire(ms: number): number; has(ms: number): boolean; delays(): number[] } {
	const pending = new Map<number, { fn: () => void; ms: number }>();
	let next = 0;
	return {
		set: (fn, ms) => { pending.set(++next, { fn, ms }); return next; },
		clear: (handle) => { pending.delete(handle as number); },
		fire: (ms) => {
			const due = [...pending].filter(([, timer]) => timer.ms === ms);
			for (const [id] of due) pending.delete(id);
			for (const [, timer] of due) timer.fn();
			return due.length;
		},
		has: (ms) => [...pending.values()].some((timer) => timer.ms === ms),
		delays: () => [...pending.values()].map(({ ms }) => ms),
	};
}

export interface SetupOptions {
	config?: Partial<Record<string, unknown>>;
	args?: unknown;
	windowPct?: (provider: string) => number | undefined;
	maxConcurrent?: number;
	goUnits?: number;
	/** Other options of the team, such as its fallback models. */
	team?: Parameters<typeof teamHarness>[0];
	/** Other run deps, such as the machine's local slots. */
	deps?: Partial<RunDeps>;
}

export function setup(source: string, options: SetupOptions = {}) {
	const h = teamHarness({ maxConcurrent: options.maxConcurrent ?? 4, warn: () => undefined, ...options.team });
	const parsed = parseScript(source, "test-run");
	assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
	const dir = mkdtempSync(join(tmpdir(), "swarm-run-"));
	const delivered: Array<{ record: AgentRecord; text: string }> = [];
	const timers = manualTimers();
	const config: SwarmConfig = lowerCaps(parseSwarmConfig(options.config ?? {}), parsed.script.caps);
	const run = new SwarmRun({
		id: "swarm-test", script: parsed.script, args: options.args, config, mainModel: "anthropic/claude-opus-5-5",
		team: () => h.team, goWindow: { units: options.goUnits ?? 12, source: "default", multiplier: 1 }, windowPct: options.windowPct ?? (() => undefined),
		now: Date.now, timers, deliver: (report) => delivered.push(report), journalFile: join(dir, "swarm-test.json"), ...options.deps,
	});
	const workers = () => h.team.list().filter((record) => record.swarm === "swarm-test");
	const running = () => workers().filter((record) => record.state === "running");
	const cleanup = async () => {
		await run.stop("the test ended");
		rmSync(dir, { recursive: true, force: true });
	};
	return { h, run, delivered, timers, workers, running, cleanup, dir };
}

/** A run whose clock the test moves: `pass` lets the line be asked again after `ms`. */
export function clocked(source: string, options: SetupOptions = {}) {
	const time = { now: 1_000_000 };
	const s = setup(source, { ...options, deps: { now: () => time.now, ...options.deps } });
	const ended = new Set<unknown>();
	const call = (name: string | undefined) => {
		const last = s.h.lastCall(name ?? "");
		const end = (how: () => void) => { ended.add(last); how(); };
		return { text: last.text, finish: (text: string) => end(() => last.finish(text)), end: (message: unknown) => end(() => last.end(message)), fail: (error: Error) => end(() => last.fail(error)) };
	};
	/** Workers whose model still owes them a reply. */
	const live = () => s.running().map((record) => record.name).filter((name) => s.h.calls.has(name) && !ended.has(s.h.lastCall(name)));
	const pass = (ms: number) => { time.now += ms; s.timers.fire(LOCAL_RETRY_MS); };
	/** Lets every start that is under way happen, so that a test can say that none came. */
	const settled = async () => { for (let turn = 0; turn < 50; turn++) await tick(); };
	/** One more reply of a worker that goes on with its task. */
	const replies = (name: string | undefined, times = 1) => {
		for (let time = 0; time < times; time++) {
			const { turns = 0, usage } = s.h.team.get(name ?? "") ?? {};
			s.h.hooks.get(name ?? "")?.update({ turns: turns + 1, usage: { ...NO_USAGE, ...usage, output: (usage?.output ?? 0) + 10 } });
		}
	};
	/** A request of a worker that its provider refuses; some providers count a token (`tokens`) for it all the same. */
	const refuse = async (name: string | undefined, error: Error, tokens = 0) => {
		const entry = s.run.agents.find((agent) => agent.name === name);
		const usage = s.h.team.get(name ?? "")?.usage ?? NO_USAGE;
		s.h.hooks.get(name ?? "")?.update({ usage: { ...usage, output: usage.output + tokens } });
		call(name).fail(error);
		await until(() => entry?.state !== "live", `the end of ${name}`);
	};
	/** Every worker that asks gets its answer, until the run ended. */
	const finishAll = async (text = "fine") => {
		await until(() => { for (const name of live()) call(name).finish(text); return s.run.endedAt !== undefined; }, "the run's end");
	};
	return { ...s, time, live, pass, settled, call, replies, refuse, finishAll };
}
