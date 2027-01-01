/**
 * One Pi of the restart fuzz (auto-update-restart-fuzz.test.mts), in a process of its own, so that SIGKILL ends it as it
 * ends a real one. It plays what its seed says, with new jobs and subagents and the jobs that the Pi before it left, and
 * writes each fact to the ledger before it goes on; the test reads the ledger and the session file.
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { seeded } from "./virtual-loop.ts";

/** How the Pi ends: a restart as it should be, SIGKILL after the decision to restart, or SIGKILL soon after the start. */
export type Fate = "restarts" | "killed" | "killed early";

export interface Life {
	readonly seed: number;
	readonly n: number;
	readonly fate: Fate;
	/** The last Pi with work: all of it ends, and main hears it. The one after it gets no work at all. */
	readonly work: "some" | "ends" | "none";
	readonly ledger: string;
	/** The session, from the second Pi on. */
	readonly file?: string;
	/** How far this Pi's clock is ahead: more than the Pi before it, when the user opens the session much later. */
	readonly clockMs: number;
	readonly late: boolean;
}

export type Fact =
	/** `told`: what the session tells of before this Pi does anything. */
	| { readonly start: number; readonly fate: Fate; readonly late: boolean; readonly file: string; readonly told: readonly string[] }
	/** What Pi lists, and how many more it has that the list has no room for. */
	| { readonly jobs: readonly string[]; readonly more: number }
	| { readonly started: string } | { readonly ends: string }
	/** Pi has known for some time that this job or subagent ended: what it tells main must survive. */
	| { readonly known: string }
	/** Main is asked; `has` is what its context tells of jobs and subagents that ended, and `others` says that a prompt or another package's message waits there too. */
	| { readonly request: string; readonly has: readonly string[]; readonly others: boolean }
	/** The user stops the run of this request. */
	| { readonly stopped: string }
	/** Nothing goes on and nothing waits, so main has heard all that is known. */
	| { readonly settled: true }
	/** A write that failed; `of`: what the session does not tell of because of it. */
	| { readonly fails: "index" | "hand-over" } | { readonly fails: "session"; readonly of: readonly string[] }
	| { readonly decided: true } | { readonly killed: true } | { readonly quit: true }
	/** Written by the test, between two Pis. */
	| { readonly branch: string };

/** What a text tells of: `job-<life>-<n>` and `worker-<life>-<n>` that ended. */
export const toldIn = (text: string): string[] => [...new Set([...text.matchAll(/Job (job-\d+-\d+) (?:finished|ended)|(worker-\d+-\d+) done/g)].map((match) => match[1] ?? match[2]!))];

const OTHERS = "News from outside.";

/** Checks of a state this far apart, and this many of them, make "for some time": both follow Pi's own event loop, so a slow machine slows them too. */
const LOOK_MS = 25, LOOKS = 20;

async function play(life: Life): Promise<void> {
	const random = seeded(life.seed * 100 + life.n);
	const upTo = (most: number) => Math.floor(random() * (most + 1));
	const shuffled = <T,>(list: readonly T[]) => list.map((item) => ({ item, at: random() })).sort((a, b) => a.at - b.at).map(({ item }) => item);
	const tell = (fact: Fact) => appendFileSync(life.ledger, `${JSON.stringify(fact)}\n`);
	const kill = () => { tell({ killed: true }); process.kill(process.pid, "SIGKILL"); };

	const Clock = Date, clock = () => Clock.now() + life.clockMs;
	globalThis.Date = class extends Clock {
		constructor(...at: []) { super(...(at.length > 0 ? at : [clock()]) as []); }
		static override now() { return clock(); }
	} as DateConstructor;

	/** The share of the writes of the subagents' index and of the jobs' hand-over that fail. */
	let failing = 0;
	const full = (path: unknown) => {
		const what = /index\.json\.[^/]*\.tmp$/.test(String(path)) ? "index" : /shell-jobs\/handover\/[^/]*\.tmp$/.test(String(path)) ? "hand-over" : undefined;
		if (!what || Math.random() >= failing) return;
		tell({ fails: what });
		throw Object.assign(new Error("ENOSPC: no space left on device, open"), { code: "ENOSPC" });
	};
	/** The next message of this type does not get into the session file. Its own numbers, so that a seed still plays what it did before. */
	const disk = seeded(life.seed * 100 + life.n + 50);
	let refuses: string | undefined;
	const append = fs.appendFileSync;
	fs.appendFileSync = ((path: string, data: string, ...rest: []) => {
		if (refuses && String(path).endsWith(".jsonl") && String(data).startsWith("{") && JSON.parse(data).customType === refuses) {
			refuses = undefined;
			tell({ fails: "session", of: toldIn(data) });
			throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
		}
		append(path, data, ...rest);
	}) as typeof append;
	const { openSync } = fs, { open } = fs.promises;
	fs.openSync = ((path: string, ...rest: [string]) => { full(path); return openSync(path, ...rest); }) as typeof openSync;
	fs.promises.open = (async (path: string, ...rest: [string]) => { full(path); return open(path, ...rest); }) as typeof open;
	syncBuiltinESMExports();

	const { agentDir, scratch, waitingInBash } = await import("./reload-harness.mts");
	const { pause, startPi } = await import("./update-restart.mts");
	// A report waits this long for others to go with it. What waits so in memory is gone with a SIGKILL, in any version.
	const long = life.work === "some" && life.fate === "restarts" && random() < 0.5;
	writeFileSync(join(agentDir, "pi-extras.json"), JSON.stringify({ subagents: long ? { batchMs: 30_000 } : { batchMs: 20, groupWaitMs: 1 }, shellMemory: { reserveGB: 0 } }));
	const replyMs = upTo(random() < 0.5 ? 40 : 400);
	// Something else can start a run first, or during the start, or after the decision: a prompt, or a message of another package.
	const others = life.work === "none" ? undefined : ([undefined, undefined, "prompt", "message"] as const)[upTo(3)];
	let comes: (after: number) => void = () => {};
	let stops = life.n > 0 && life.work !== "none" && random() < 0.25, requests = 0;
	const pi = await startPi({
		file: life.file,
		starting(session) {
			comes = (after) => {
				setTimeout(() => others === "prompt" ? session.prompt(OTHERS, { streamingBehavior: "followUp" })
					: session.sendCustomMessage({ customType: "other-package", content: OTHERS, display: true }, { triggerTurn: true, deliverAs: "steer" }), after);
			};
			const file = session.sessionManager.getSessionFile();
			tell({ start: life.n, fate: life.fate, late: life.late, file, told: life.file ? toldIn(readFileSync(file, "utf8")) : [] });
			if (life.fate === "killed early") setTimeout(kill, upTo(1_500));
			if (others && life.n > 0) comes(upTo(60));
		},
		reply: async (context) => {
			const request = `${life.n}.${++requests}`, { messages } = context as { messages: Array<{ role: string }> };
			const unread = messages.slice(messages.findLastIndex(({ role }) => role === "assistant") + 1);
			tell({ request, has: toldIn(JSON.stringify(messages)), others: JSON.stringify(unread).includes(OTHERS) });
			if (stops) setTimeout(() => { tell({ stopped: request }); void pi.session.abort(); }, upTo(replyMs));
			stops = false;
			await pause(replyMs);
			return `Reply ${request}.`;
		},
	});
	const call = (tool: string, input: object) => pi.session.agent.state.tools.find(({ name }: { name: string }) => name === tool).execute(tool, input, undefined);
	const listed = async (): Promise<{ jobs: Array<{ id: string; state: string }>; omitted: number }> => (await call("shell_job", { op: "list" })).details;
	const jobs = async () => (await listed()).jobs;
	const { jobs: before, omitted: more } = await listed();
	tell({ jobs: before.map(({ id }) => id), more });
	const workers = life.work === "none" ? [] : [0, 1].map((n) => `worker-${life.n}-${n}`);

	const seen = new Map<string, number>();
	const look = async () => {
		const ended = [...(await jobs()).filter(({ state }) => state === "done").map(({ id }) => id), ...workers.filter((name) => pi.transcript(name).includes(`${name} done`))];
		for (const name of ended) {
			seen.set(name, (seen.get(name) ?? 0) + 1);
			if (seen.get(name) === LOOKS) tell({ known: name });
		}
	};
	let watching = true;
	const watch = (async () => { while (watching) { await look(); await pause(LOOK_MS); } })();
	watch.catch((error: unknown) => { console.error(error); process.exit(1); });
	/** Waits until main is idle, and each job and subagent that should end is known, and a while longer. */
	const settled = async (all: boolean) => {
		for (let looks = 0; looks < 2 * LOOKS; looks++) {
			await pause(LOOK_MS);
			const open = (await jobs()).filter(({ id, state }) => all ? !seen.has(id) : state === "done" && !seen.has(id)).length + (all ? workers.filter((name) => !seen.has(name)).length : 0);
			if (!pi.session.isIdle || open > 0) looks = 0;
		}
		tell({ settled: true });
	};

	if (life.n === 0) await pi.session.prompt(OTHERS);
	else if (life.work !== "some" || random() < 0.6) await settled(false);
	if (life.fate === "killed early") await new Promise(() => {});
	const running = before.filter(({ state }) => state === "running").map(({ id }) => id);
	for (let n = 0; n < (life.work === "some" ? 3 : life.work === "ends" ? 1 : 0); n++) {
		const name = `job-${life.n}-${n}`;
		await call("shell_job_start", { command: `while [ -d agent ] && [ ! -e gate-${name} ]; do sleep 0.02; done`, title: name });
		tell({ started: name });
		running.push(name);
	}
	for (const name of workers) {
		await pi.spawn(name, "Wait for the flag.");
		await waitingInBash(pi, name);
	}
	const events = shuffled([
		...workers.map((name) => () => { tell({ ends: name }); pi.release(name); }),
		...shuffled(running).slice(0, life.work === "some" ? 2 : undefined).map((name) => () => { tell({ ends: name }); writeFileSync(join(scratch, `gate-${name}`), ""); }),
	]);
	const decide = async () => {
		// Auto-update restarts only an idle Pi.
		while (!pi.session.isIdle) await pause(5);
		tell({ decided: true });
		pi.decide();
		if (random() < 0.4) failing = random() < 0.5 ? 1 : 0.5;
		if (disk() < 0.5) refuses = disk() < 0.5 ? "shell-job-complete" : "subagent-report";
		if (others && random() < 0.5) comes(upTo(300));
		if (life.fate === "killed") setTimeout(kill, upTo(1_500));
	};
	const restartAt = life.work === "some" ? upTo(events.length) : -1;
	for (const [index, event] of events.entries()) {
		if (index === restartAt) await decide();
		event();
		await pause(upTo(60));
	}
	if (restartAt === events.length) await decide();
	if (life.fate === "killed") await new Promise(() => {});
	if (life.work === "some") {
		// An update does not stop a subagent that works: a restart waits for it.
		while (!workers.every((name) => (seen.get(name) ?? 0) > 3)) await pause(5);
		await pause(upTo(300));
	} else await settled(true);
	watching = false;
	await watch;
	// A Pi that ends as it should takes care of all that it knows, also of what ended just now.
	for (const [name, looks] of seen) if (looks < LOOKS) tell({ known: name });
	await pi.quit();
	tell({ quit: true });
	process.exit(0);
}

if (process.env.RESTART_LIFE) await play(JSON.parse(process.env.RESTART_LIFE) as Life);
