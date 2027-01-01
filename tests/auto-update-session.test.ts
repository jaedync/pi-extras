/**
 * Adoption in one session: the pure decision (adopt.ts) and the controller
 * (session.ts) with a fake host, a temp store and a temp agent dir.
 */
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { LOCK_STALE_MS } from "../lib/auto-update/cycle.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { backgroundBlocksRestart, decide, idleFor, selectorOpen, MAX_ATTEMPTS, QUIET_MS, USER_BASH_MAX_MS, userBashRunning, type AdoptInput, type IdleSignals } from "../lib/auto-update/adopt.ts";
import { writeConfig } from "../lib/auto-update/config.ts";
import { storePaths, type StorePaths } from "../lib/auto-update/paths.ts";
import { APPLY_COMMAND, RELOAD_STUCK_MS, SHUTDOWN_STUCK_MS, UPDATE_ENTRY, UpdateSession, type SessionHost, type UpdateEntryData } from "../lib/auto-update/session.ts";
import { loadedEntries } from "../lib/auto-update/own-set.ts";
import { replayArgs } from "../lib/auto-update/replay.ts";
import { emptyState, readState, writeState, type UpdateSet, type UpdateState } from "../lib/auto-update/state.ts";
import { collectGarbage } from "../lib/auto-update/gc.ts";
import { readLiveLeases } from "../lib/auto-update/leases.ts";
import { flipPiCurrent } from "../lib/auto-update/switch.ts";
import { OWED_TURN_MS } from "../lib/auto-update/owed-turn.ts";
import { clearRestart, restartPending } from "../lib/restart-intent.ts";
import { removeTree } from "./support/auto-update-fixtures.ts";

void APPLY_COMMAND;

function release(root: string, name: string, version: string) {
	const dir = join(root, "packages", `npm-${name}`, version);
	const entry = join(dir, "node_modules", name);
	return { origin: `npm:${name}`, id: version, dir, entry, label: `${name} ${version}` };
}

function set(root: string, pi: string, extras: string): UpdateSet {
	return { pi: { version: pi, dir: join(root, "pi", pi) }, packages: { "npm-pi-extras": release(root, "pi-extras", extras) } };
}

const IDLE: IdleSignals = { agentIdle: true, pendingMessages: false, compacting: false, promptOpen: false, subagentRun: false, background: false, editorEmpty: true, userBash: false, lastActivityAt: 0, now: QUIET_MS };

test("idle: every signal blocks a move; background work blocks only a restart", () => {
	assert.equal(idleFor("reload", IDLE), true);
	assert.equal(idleFor("restart", IDLE), true);
	for (const [key, value] of [["agentIdle", false], ["pendingMessages", true], ["compacting", true], ["promptOpen", true], ["subagentRun", true], ["editorEmpty", false], ["userBash", true]] as const) {
		assert.equal(idleFor("reload", { ...IDLE, [key]: value }), false, key);
		assert.equal(idleFor("restart", { ...IDLE, [key]: value }), false, key);
	}
	assert.equal(idleFor("reload", { ...IDLE, now: QUIET_MS - 1 }), false, "activity in the last 30 s");
	assert.equal(idleFor("reload", { ...IDLE, background: true }), true, "shell jobs and subagents survive a reload");
	assert.equal(idleFor("restart", { ...IDLE, background: true }), false, "a restart ends them");
});

test("idle: work of another extension that a reload would end holds back both", () => {
	assert.equal(idleFor("reload", { ...IDLE, hold: "background work" }), false);
	assert.equal(idleFor("restart", { ...IDLE, hold: "background work" }), false);
	assert.equal(idleFor("reload", { ...IDLE, hold: undefined }), true);
});

test("background work that blocks a restart: subagents do, shell jobs do not (they hand over to the next Pi)", () => {
	assert.equal(backgroundBlocksRestart(new Map()), false);
	assert.equal(backgroundBlocksRestart(new Map([["shell-jobs", 3]])), false, "shell jobs survive a restart");
	assert.equal(backgroundBlocksRestart(new Map([["subagents", 1]])), true, "subagents end with the process");
	assert.equal(backgroundBlocksRestart(new Map([["shell-jobs", 2], ["subagents", 0]])), false);
	assert.equal(backgroundBlocksRestart(new Map([["shell-jobs", 0], ["subagents", 2]])), true);
});

test("decide: reload for packages, restart for Pi in the TUI under the launcher, a notice otherwise", () => {
	const root = "/store";
	const old = set(root, "1.4.0", "0.29.0");
	const own = { piVersion: "1.4.0", piDir: old.pi.dir, entries: [old.packages["npm-pi-extras"]!.entry] };
	const base: AdoptInput = { own, state: { ...emptyState(), current: old, previous: undefined }, storeRoot: root, adopt: "auto", mode: "tui", canRestart: true, ready: true, attempts: 0 };
	assert.deepEqual(decide(base), { kind: "none" });
	const extras = { ...base, state: { ...base.state, current: set(root, "1.4.0", "0.30.0"), previous: old } };
	const reload = decide(extras);
	assert.equal(reload.kind, "reload");
	assert.equal((reload as { text: string }).text, "Updating pi-extras 0.29.0 → 0.30.0: reloading");
	assert.equal(decide({ ...extras, ready: false }).kind, "wait", "the cycle has not finished its switch");
	assert.match((decide({ ...extras, adopt: "notice" }) as { text: string }).text, /use \/reload/);
	const loop = decide({ ...extras, attempts: MAX_ATTEMPTS });
	assert.equal(loop.kind, "notice");
	assert.match((loop as { text: string }).text, /did not move to it/);
	const pi = { ...base, state: { ...base.state, current: set(root, "1.4.1", "0.29.0"), previous: old } };
	assert.equal(decide(pi).kind, "restart");
	assert.equal((decide(pi) as { text: string }).text, "Updating Pi 1.4.0 → 1.4.1: restarting");
	assert.deepEqual(decide({ ...pi, mode: "rpc" }), { kind: "notice", by: "restart", text: "Pi 1.4.1 ready: restart to use it" });
	assert.deepEqual(decide({ ...pi, canRestart: false }), { kind: "notice", by: "restart", text: "Pi 1.4.1 ready: restart to use it" });
});

test("decide: a package that changed on disk after it loaded makes a package update a restart, where a restart can happen", () => {
	const root = "/store";
	const old = set(root, "1.4.0", "0.29.0");
	const own = { piVersion: "1.4.0", piDir: old.pi.dir, entries: [old.packages["npm-pi-extras"]!.entry] };
	const extras: AdoptInput = { own, state: { ...emptyState(), current: set(root, "1.4.0", "0.30.0"), previous: old }, storeRoot: root, adopt: "auto", mode: "tui", canRestart: true, ready: true, attempts: 0, changedOnDisk: ["/x/dist/index.js"] };
	const restart = decide(extras);
	assert.equal(restart.kind, "restart");
	assert.equal((restart as { text: string }).text, "Updating pi-extras 0.29.0 → 0.30.0: restarting, since a loaded package changed on disk");
	assert.equal(decide({ ...extras, mode: "rpc" }).kind, "reload", "RPC cannot restart: the reload guard covers it");
	assert.equal(decide({ ...extras, canRestart: false }).kind, "reload");
	assert.equal(decide({ ...extras, changedOnDisk: [] }).kind, "reload");
	assert.equal(decide({ ...extras, changedOnDisk: undefined }).kind, "reload");
});

test("decide: the change names the session's old version also when the old set left the state", () => {
	const root = "/store";
	// The session loaded 0.30.0; two cycles later the state holds only 0.30.1 (previous) and 0.30.2 (current).
	const own = { piVersion: "1.4.0", piDir: join(root, "pi", "1.4.0"), entries: [release(root, "pi-extras", "0.30.0").entry] };
	const state = { ...emptyState(), previous: set(root, "1.4.0", "0.30.1"), current: set(root, "1.4.0", "0.30.2") };
	const input: AdoptInput = { own, state, storeRoot: root, adopt: "auto", mode: "tui", canRestart: true, ready: true, attempts: 0 };
	assert.equal((decide(input) as { text: string }).text, "Updating pi-extras 0.30.0 → 0.30.2: reloading");
	// A git release: the version comes from the store id `<version>-<commit>`, or the commit for a branch head.
	const git = (id: string, label: string) => ({ origin: "git:x/pi-extras", id, dir: join(root, "packages", "git-pi-extras-1a2b3c4d", id), entry: join(root, "packages", "git-pi-extras-1a2b3c4d", id), label });
	const gitSet = (id: string, label: string): UpdateSet => ({ pi: { version: "1.4.0", dir: own.piDir }, packages: { "git-pi-extras-1a2b3c4d": git(id, label) } });
	const gitState = { ...emptyState(), current: gitSet("0.30.2-abcdef1", "pi-extras 0.30.2") };
	const fromTag = { ...input, own: { ...own, entries: [git("0.30.0-1234567", "").entry] }, state: gitState };
	assert.equal((decide(fromTag) as { text: string }).text, "Updating pi-extras 0.30.0 → 0.30.2: reloading");
	const fromHead = { ...fromTag, own: { ...own, entries: [git("head-89abcde", "").entry] } };
	assert.equal((decide(fromHead) as { text: string }).text, "Updating pi-extras 89abcde → 0.30.2: reloading");
	// An entry outside the store (the user's own source before enable) has no version to show.
	const outside = { ...input, own: { ...own, entries: ["/home/u/pi-extras"] } };
	assert.equal((decide(outside) as { text: string }).text, "Updating pi-extras 0.30.2: reloading");
});

interface Harness {
	readonly paths: StorePaths;
	readonly agentDir: string;
	readonly host: SessionHost;
	readonly entries: UpdateEntryData[];
	readonly statuses: (string | undefined)[];
	readonly notices: string[];
	readonly calls: string[];
	clock: number;
	signals: Omit<IdleSignals, "now" | "lastActivityAt">;
	readonly branch: { type: string; customType?: string; timestamp?: string; data?: unknown; message?: unknown }[];
	loaded: string[];
	readonly history: Set<string>;
	readonly levels: string[];
	readonly logs: string[];
	readonly exits: number[];
	/** One-shot timers from `setOnce`, in the order they were set; `advance` fires the due ones. */
	readonly timeouts: { at: number; fn: () => void; live: boolean }[];
	/** What `changedOnDisk` returns: files of loaded packages changed in place since the process started. */
	changed: string[];
	/** One copy of `calls` for each time the session armed the reload guard. */
	readonly guards: string[][];
}

/** Moves the fake clock forward and fires each live one-shot timer that comes due. */
function advance(h: Harness, ms: number): void {
	const end = h.clock + ms;
	for (;;) {
		const due = h.timeouts.filter((timer) => timer.live && timer.at <= end).sort((a, b) => a.at - b.at)[0];
		if (!due) break;
		h.clock = due.at;
		due.live = false;
		due.fn();
	}
	h.clock = end;
}

/** A store whose state.json, pi-current and settings.json all name `current`; the session runs `own`. */
function harness(t: test.TestContext, own: (root: string) => UpdateSet, current: (root: string) => UpdateSet, options: { mode?: string; previous?: (root: string) => UpdateSet; enabled?: boolean } = {}): Harness {
	const root = mkdtempSync(join(tmpdir(), "au-session-"));
	t.after(() => removeTree(root));
	const paths = storePaths(join(root, "store"));
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	const target = current(paths.root);
	const mine = own(paths.root);
	for (const dir of [target.pi.dir, mine.pi.dir]) mkdirSync(dir, { recursive: true });
	flipPiCurrent(paths, target.pi.dir);
	// Checked just now, so the startup timer does not spawn a cycle unless a test asks for it.
	const state: UpdateState = { ...emptyState(), current: target, previous: options.previous?.(paths.root), lastCheck: 1_000_000 };
	writeState(paths.state, state);
	writeConfig(agentDir, { enabled: options.enabled ?? true });
	// settings.json first names the session's own set; `switchSettings` moves it to the target.
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: Object.values(mine.packages).map((r) => r.entry) }));
	const h: Harness = {
		paths, agentDir, entries: [], statuses: [], notices: [], calls: [], clock: 1_000_000, branch: [], loaded: [], history: new Set(),
		levels: [], logs: [], exits: [], timeouts: [], changed: [], guards: [],
		signals: { agentIdle: true, pendingMessages: false, compacting: false, promptOpen: false, subagentRun: false, background: false, editorEmpty: true, userBash: false },
		host: undefined as unknown as SessionHost,
	};
	(h as { host: SessionHost }).host = {
		mode: options.mode ?? "tui", paths, agentDir, piVersion: mine.pi.version, piDir: mine.pi.dir, extrasDir: "/dev/pi-extras", extrasVersion: mine.packages["npm-pi-extras"]!.id,
		sessionFile: () => "/sessions/a.jsonl",
		argv: ["--model", "sonnet:high", "-e", "./my ext.ts"],
		restarted: undefined,
		loadedPaths: () => h.loaded,
		history: h.history,
		branch: () => h.branch,
		startedAt: h.clock,
		startOwedTurn: () => h.calls.push("turn"),
		appendEntry: (data) => {
			h.entries.push(data);
			h.branch.push({ type: "custom", customType: UPDATE_ENTRY, data });
		},
		notify: (text, level) => {
			h.notices.push(text);
			h.levels.push(level);
		},
		setStatus: (text) => h.statuses.push(text),
		signals: () => h.signals,
		dispatchApply: () => h.calls.push("dispatch"),
		spawnCycle: (force) => h.calls.push(`spawn ${force}`),
		restartToken: "tok123",
		updateNote: undefined,
		launchedByLauncher: true,
		now: () => h.clock,
		random: () => 0.5,
		setTimer: () => () => {},
		setOnce: (fn, ms) => {
			const timer = { at: h.clock + ms, fn, live: true };
			h.timeouts.push(timer);
			return () => {
				timer.live = false;
			};
		},
		log: (line) => h.logs.push(line),
		changedOnDisk: () => h.changed,
		armReloadGuard: () => void h.guards.push([...h.calls]),
		exit: (code) => {
			h.calls.push("exit");
			h.exits.push(code);
		},
	};
	return h;
}

function switchSettings(h: Harness, to: UpdateSet): void {
	writeFileSync(join(h.agentDir, "settings.json"), JSON.stringify({ packages: Object.values(to.packages).map((r) => r.entry) }));
}

const actions = (h: Harness) => ({ reload: async () => void h.calls.push("reload"), shutdown: () => void h.calls.push("shutdown") });

test("a package update: waits for the switch and for quiet, then reloads, and says so once after", async (t) => {
	const old = (root: string) => set(root, "1.4.0", "0.29.0");
	const next = (root: string) => set(root, "1.4.0", "0.30.0");
	const h = harness(t, old, next, { previous: old });
	const session = new UpdateSession(h.host);
	session.start("startup");
	assert.ok(readdirSync(h.paths.leases).length === 1, "a lease is written once the store is in use");
	assert.deepEqual(h.calls, [], "settings.json does not name the new set yet: wait");
	switchSettings(h, next(h.paths.root));
	session.poll();
	assert.deepEqual(h.calls, [], "the session was active less than 30 s ago");
	h.clock += QUIET_MS;
	h.signals = { ...h.signals, editorEmpty: false };
	session.poll();
	assert.deepEqual(h.calls, [], "text in the editor");
	h.signals = { ...h.signals, editorEmpty: true };
	session.poll();
	assert.deepEqual(h.calls, ["dispatch"]);
	session.activity();
	await session.apply(actions(h));
	assert.deepEqual(h.calls, ["dispatch"], "apply checks idle again");
	h.clock += QUIET_MS;
	await session.apply(actions(h));
	assert.deepEqual(h.calls, ["dispatch", "reload"]);
	assert.equal(restartPending("/sessions/a.jsonl"), false, "a reload is not a restart");
	assert.deepEqual(h.entries.map((e) => [e.phase, e.text, e.from]), [["start", "Updating pi-extras 0.29.0 → 0.30.0: reloading", "0.29.0"]]);
	session.stop("reload");
	assert.equal(readdirSync(h.paths.leases).length, 1, "a reload keeps the lease");

	// The reloaded module: it runs the new set now, and reports it once.
	const after = new UpdateSession({ ...h.host, piDir: next(h.paths.root).pi.dir, extrasVersion: "0.30.0" });
	after.start("reload");
	// Both versions, and the pi-extras range whose notes the entry can show.
	assert.deepEqual(h.entries.at(-1), { phase: "done", target: h.entries[0]!.target, text: "Updated pi-extras 0.29.0 → 0.30.0", extras: { from: "0.29.0", to: "0.30.0" } });
	const again = new UpdateSession(h.host);
	again.start("reload");
	assert.equal(h.entries.length, 2, "only once");
	again.stop("quit");
	assert.equal(readdirSync(h.paths.leases).length, 0, "a quit removes the lease");
});

test("a Pi update restarts through the launcher: the request file names the session", async (t) => {
	const old = (root: string) => set(root, "1.4.0", "0.29.0");
	const next = (root: string) => set(root, "1.4.1", "0.29.0");
	const h = harness(t, old, next, { previous: old });
	const session = new UpdateSession(h.host);
	session.start("resume");
	h.clock += QUIET_MS;
	h.signals = { ...h.signals, background: true };
	session.poll();
	assert.deepEqual(h.calls, [], "a running shell job or subagent blocks a restart");
	h.signals = { ...h.signals, background: false };
	session.poll();
	clearRestart();
	await session.apply(actions(h));
	assert.deepEqual(h.calls, ["dispatch", "shutdown"]);
	assert.equal(restartPending("/sessions/a.jsonl"), true, "shell jobs learn that this quit is a restart");
	clearRestart();
	const target = JSON.stringify(["1.4.1", next(h.paths.root).packages["npm-pi-extras"]!.entry]);
	assert.equal(readFileSync(join(h.paths.restart, "tok123"), "utf8"), `/sessions/a.jsonl\nUpdated Pi 1.4.0 → 1.4.1\n${target}\n--model\nsonnet:high\n-e\n./my ext.ts\n`);
	assert.equal(h.entries[0]!.text, "Updating Pi 1.4.0 → 1.4.1: restarting");
	assert.equal(h.entries[0]!.after, "Updated Pi 1.4.0 → 1.4.1");
	assert.equal(new Set(JSON.parse(readFileSync(join(h.paths.leases, readdirSync(h.paths.leases)[0]!), "utf8")).releases).size, 1, "no path twice in the lease");
});

/** A Pi that the launcher started again for `next`, whose session holds a report that came after the decision. */
function restarted(t: test.TestContext) {
	const old = (root: string) => set(root, "1.4.0", "0.29.0");
	const next = (root: string) => set(root, "1.4.1", "0.29.0");
	const h = harness(t, next, next, { previous: old });
	const target = JSON.stringify(["1.4.1", next(h.paths.root).packages["npm-pi-extras"]!.entry]);
	const timestamp = new Date(h.clock - 7_000).toISOString();
	h.branch.push({ type: "custom", customType: UPDATE_ENTRY, timestamp, data: { phase: "start", target, text: "Updating", after: "Updated" } }, { type: "custom_message", customType: "subagent-report", timestamp });
	return { h, session: new UpdateSession({ ...h.host, restarted: { count: 1, target } }) };
}

test("a message that the ended Pi left with no reply gets one turn, and the restart still reports itself", (t) => {
	const { h, session } = restarted(t);
	session.start("startup");
	assert.equal(h.entries.at(-1)?.phase, "done");
	assert.deepEqual(h.calls, [], "a source that sends its own message again goes first");
	advance(h, OWED_TURN_MS);
	assert.deepEqual(h.calls, ["turn"]);
	advance(h, 10 * OWED_TURN_MS);
	assert.deepEqual(h.calls, ["turn"], "once");
});

test("the owed turn waits while Pi compacts, and does not come when a run started, a run goes on, or the session ends", (t) => {
	const busy = restarted(t);
	busy.session.start("startup");
	busy.h.signals = { ...busy.h.signals, agentIdle: false };
	advance(busy.h, 3 * OWED_TURN_MS);
	assert.deepEqual(busy.h.calls, []);
	busy.h.signals = { ...busy.h.signals, agentIdle: true };
	advance(busy.h, OWED_TURN_MS);
	assert.deepEqual(busy.h.calls, ["turn"]);

	const other = restarted(t);
	other.session.start("startup");
	other.session.runStarted();
	advance(other.h, 3 * OWED_TURN_MS);
	assert.deepEqual(other.h.calls, [], "the run that started has the message in its context");

	const running = restarted(t);
	running.h.signals = { ...running.h.signals, agentIdle: false };
	running.session.start("startup");
	running.h.signals = { ...running.h.signals, agentIdle: true };
	advance(running.h, 3 * OWED_TURN_MS);
	assert.deepEqual(running.h.calls, [], "a run from before this extension started has it too");

	const ended = restarted(t);
	ended.session.start("startup");
	ended.session.stop("quit");
	advance(ended.h, 3 * OWED_TURN_MS);
	assert.deepEqual(ended.h.calls, []);
});

test("only a Pi that the launcher started again owes a turn: not a reload, and not a session that the user opens later", (t) => {
	const reload = restarted(t);
	reload.session.start("reload");
	advance(reload.h, 3 * OWED_TURN_MS);
	assert.deepEqual(reload.h.calls, []);
	const byHand = restarted(t);
	new UpdateSession(byHand.h.host).start("startup");
	advance(byHand.h, 3 * OWED_TURN_MS);
	assert.deepEqual(byHand.h.calls, []);
});

test("a restart whose shutdown throws leaves no restart intent behind, so shell jobs stop at the next quit", async (t) => {
	const old = (root: string) => set(root, "1.4.0", "0.29.0");
	const next = (root: string) => set(root, "1.4.1", "0.29.0");
	const h = harness(t, old, next, { previous: old });
	const session = new UpdateSession(h.host);
	session.start("resume");
	h.clock += QUIET_MS;
	clearRestart();
	await assert.rejects(session.apply({ reload: async () => {}, shutdown: () => { throw new Error("no shutdown"); } }), /no shutdown/);
	assert.equal(restartPending("/sessions/a.jsonl"), false);
	assert.equal(existsSync(join(h.paths.restart, "tok123")), false);
});

test("a start entry from an older pi-extras (no from field) still gives the notes range", (t) => {
	const old = (root: string) => set(root, "1.4.0", "0.29.0");
	const next = (root: string) => set(root, "1.4.0", "0.30.0");
	const h = harness(t, next, next, { previous: old });
	const target = JSON.stringify(["1.4.0", next(h.paths.root).packages["npm-pi-extras"]!.entry]);
	h.branch.push({ type: "custom", customType: UPDATE_ENTRY, data: { phase: "start", target, text: "Updating pi-extras 0.29.0 -> 0.30.0: reloading", after: "Updated: pi-extras 0.30.0" } });
	new UpdateSession({ ...h.host, extrasVersion: "0.30.0" }).start("reload");
	assert.deepEqual(h.entries.at(-1), { phase: "done", target, text: "Updated: pi-extras 0.30.0", extras: { from: "0.29.0", to: "0.30.0" } });
});

test("after a restart of a session that had no file yet, the launcher's note gives the \"Updated\" line once", (t) => {
	const old = (root: string) => set(root, "1.4.0", "0.29.0");
	const next = (root: string) => set(root, "1.4.1", "0.29.0");
	const h = harness(t, next, next, { previous: old });
	// Pi keeps a new session in memory until the first reply, so the restarted Pi has an empty branch.
	new UpdateSession({ ...h.host, updateNote: "Updated: Pi 1.4.1" }).start("startup");
	assert.deepEqual(h.entries.map((entry) => [entry.phase, entry.text]), [["done", "Updated: Pi 1.4.1"]]);
	const stale = harness(t, old, next, { previous: old });
	new UpdateSession({ ...stale.host, updateNote: "Updated: Pi 1.4.1" }).start("startup");
	assert.deepEqual(stale.entries, [], "the launcher fell back to the old Pi: no false line");
});

test("without the launcher, or in RPC mode, a Pi update shows a status line and never restarts", async (t) => {
	const old = (root: string) => set(root, "1.4.0", "0.29.0");
	const next = (root: string) => set(root, "1.4.1", "0.29.0");
	for (const host of [{ launchedByLauncher: false }, { mode: "rpc" }]) {
		const h = harness(t, old, next, { previous: old, mode: host.mode });
		const session = new UpdateSession({ ...h.host, ...host });
		h.clock += QUIET_MS;
		session.start("startup");
		await session.apply(actions(h));
		assert.deepEqual(h.calls, []);
		assert.equal(h.statuses.at(-1), "Pi 1.4.1 ready: restart to use it");
		assert.equal(existsSync(h.paths.restart), false);
	}
});

test("the loop guard: after two restarts that did not reach the target, a notice and no third try", async (t) => {
	const old = (root: string) => set(root, "1.4.0", "0.29.0");
	const next = (root: string) => set(root, "1.4.1", "0.29.0");
	const h = harness(t, old, next, { previous: old });
	for (let i = 0; i < 3; i++) {
		// Each restart brings back the old Pi (for example the launcher fell back to the Pi from before enable).
		const session = new UpdateSession(h.host);
		session.start("resume");
		h.clock += QUIET_MS;
		session.poll();
		await session.apply(actions(h));
		session.stop("quit");
	}
	assert.equal(h.calls.filter((call) => call === "shutdown").length, MAX_ATTEMPTS);
	assert.match(h.statuses.filter(Boolean).at(-1)!, /is ready, but this session did not move to it/);
	assert.ok(!h.entries.some((entry) => entry.phase === "done"), "no false \"Updated\" line");
});

test("timers start only in TUI and RPC when enabled; a cycle spawns when the last check is old and the lock is free", (t) => {
	const same = (root: string) => set(root, "1.4.0", "0.29.0");
	const print = harness(t, same, same, { mode: "print" });
	new UpdateSession(print.host).start("startup");
	assert.deepEqual(print.calls, []);
	const off = harness(t, same, same, { enabled: false });
	new UpdateSession(off.host).start("startup");
	assert.deepEqual(off.calls, []);
	const h = harness(t, same, same);
	writeState(h.paths.state, { ...JSON.parse(readFileSync(h.paths.state, "utf8")), lastCheck: undefined });
	const session = new UpdateSession(h.host);
	session.start("startup");
	assert.deepEqual(h.calls, ["spawn false"], "never checked: spawn at startup");
	writeState(h.paths.state, { ...JSON.parse(readFileSync(h.paths.state, "utf8")), lastCheck: h.clock });
	session.maybeSpawn();
	assert.deepEqual(h.calls, ["spawn false"], "checked within the interval");
	h.clock += 5 * 60_000;
	writeFileSync(h.paths.lock, `${process.pid} x`);
	session.maybeSpawn();
	assert.deepEqual(h.calls, ["spawn false"], "a live process holds the lock");
	writeFileSync(h.paths.lock, "999999999 x");
	session.maybeSpawn();
	assert.deepEqual(h.calls, ["spawn false", "spawn false"]);
	writeConfig(h.agentDir, { paused: true });
	h.clock += 5 * 60_000;
	session.maybeSpawn();
	assert.equal(h.calls.length, 2, "paused");
});

test("the status line shows what a running cycle does", (t) => {
	const same = (root: string) => set(root, "1.4.0", "0.29.0");
	const h = harness(t, same, same);
	writeState(h.paths.state, { ...JSON.parse(readFileSync(h.paths.state, "utf8")), lastCheck: h.clock, activity: { text: "installing pi-extras 0.30.0", since: h.clock, pid: 1 } });
	const session = new UpdateSession(h.host);
	session.start("startup");
	assert.equal(h.statuses.at(-1), "updating: installing pi-extras 0.30.0");
	h.clock += 20 * 60_000;
	session.poll();
	assert.equal(h.statuses.at(-1), undefined, "an old activity from a cycle that died is not shown");
});

test("a replaced launcher shows a short warning in the status line and one notice", (t) => {
	const same = (root: string) => set(root, "1.4.0", "0.29.0");
	const h = harness(t, same, same);
	writeState(h.paths.state, { ...JSON.parse(readFileSync(h.paths.state, "utf8")), launcherProblem: { at: h.clock, message: "long text" } });
	const session = new UpdateSession(h.host);
	session.start("startup");
	session.poll();
	assert.equal(h.statuses.at(-1), "auto-update: ~/.local/bin/pi was replaced; run enable again, or disable");
	assert.equal(h.notices.length, 1);
	assert.match(h.notices[0]!, /long text/);
});

test("own set: the folders Pi really loaded win over settings.json; a package that registers nothing falls back to it", () => {
	const root = "/store";
	const v1 = release(root, "pi-extras", "0.29.0");
	const v2 = release(root, "pi-extras", "0.30.0");
	const quiet = release(root, "themes-only", "1.0.0");
	const known = [v1, v2, quiet];
	// settings.json already names v2 (the cycle rewrote it after Pi loaded v1), and the theme package.
	const snapshot = [v2.entry, quiet.entry, "/elsewhere/local"];
	const loaded = [join(v1.entry, "extensions", "status.ts"), join(v1.entry, "prompts", "higher.md"), "/usr/lib/other/tool.ts", "builtin:read"];
	assert.deepEqual(loadedEntries({ storeRoot: root, snapshot, loadedPaths: loaded, known }), [v1.entry, quiet.entry]);
	assert.deepEqual(loadedEntries({ storeRoot: root, snapshot, loadedPaths: [], known }), [v2.entry, quiet.entry], "nothing registered: the snapshot");
	// A loaded release that no set knows: its folder stands for it, so it differs from every set.
	const odd = join(root, "packages", "npm-pi-extras", "0.28.0", "node_modules", "pi-extras", "x.ts");
	assert.deepEqual(loadedEntries({ storeRoot: root, snapshot: [v2.entry], loadedPaths: [odd], known }), [join(root, "packages", "npm-pi-extras", "0.28.0")]);
});

test("settings rewritten between load and session_start: the session still sees that it runs the old set, and reloads", async (t) => {
	const old = (root: string) => set(root, "1.4.0", "0.29.0");
	const next = (root: string) => set(root, "1.4.0", "0.30.0");
	const h = harness(t, old, next, { previous: old });
	switchSettings(h, next(h.paths.root));
	h.loaded = [join(old(h.paths.root).packages["npm-pi-extras"]!.entry, "extensions", "auto-update.ts")];
	const session = new UpdateSession(h.host);
	session.start("startup");
	h.clock += QUIET_MS;
	session.poll();
	await session.apply(actions(h));
	assert.deepEqual(h.calls, ["dispatch", "reload"]);
	const lease = JSON.parse(readFileSync(join(h.paths.leases, readdirSync(h.paths.leases)[0]!), "utf8"));
	assert.ok(lease.releases.includes(old(h.paths.root).packages["npm-pi-extras"]!.entry), "the lease names what is really in use");
});

test("the lease keeps every release this process loaded: after a reload to B and a switch to C, GC keeps A", (t) => {
	const a = (root: string) => set(root, "1.4.0", "0.29.0");
	const b = (root: string) => set(root, "1.4.0", "0.30.0");
	const c = (root: string) => set(root, "1.4.0", "0.31.0");
	const h = harness(t, a, a);
	const old = Date.now() - 2 * 3_600_000;
	for (const make of [a, b, c]) {
		const release = make(h.paths.root).packages["npm-pi-extras"]!;
		mkdirSync(release.entry, { recursive: true });
		writeFileSync(join(release.dir, ".pi-extras-release.json"), JSON.stringify({ installedAt: old }));
	}
	const entry = (make: (root: string) => UpdateSet) => make(h.paths.root).packages["npm-pi-extras"]!.entry;
	h.loaded = [join(entry(a), "extensions", "x.ts")];
	const first = new UpdateSession(h.host);
	first.start("startup");
	first.stop("reload");
	// The reload loads B; old code from A (a parked runtime, a timer) still runs in this process.
	switchSettings(h, b(h.paths.root));
	h.loaded = [join(entry(b), "extensions", "x.ts")];
	const second = new UpdateSession(h.host);
	second.start("reload");
	writeState(h.paths.state, { ...emptyState(), current: c(h.paths.root), previous: b(h.paths.root) });
	const gc = () => collectGarbage({ paths: h.paths, state: readState(h.paths.state), leases: readLiveLeases(h.paths), now: Date.now(), mapped: () => new Set() });
	assert.deepEqual(gc().removed, []);
	assert.ok(existsSync(entry(a)), "A stays while this process lives");
	second.stop("quit");
	assert.equal(h.history.size, 0, "a quit clears what the process loaded");
	assert.deepEqual(gc().removed, [join(realpathSync(h.paths.root), "packages", "npm-pi-extras", "0.29.0")], "then A goes");
});

test("an old lock that names a live, unrelated pid does not stop sessions from starting cycles", (t) => {
	const same = (root: string) => set(root, "1.4.0", "0.29.0");
	const h = harness(t, same, same);
	writeState(h.paths.state, { ...JSON.parse(readFileSync(h.paths.state, "utf8")), lastCheck: undefined });
	const session = new UpdateSession(h.host);
	// pid 1 is always alive. A fresh lock with it counts as held.
	writeFileSync(h.paths.lock, "1 reused");
	session.maybeSpawn();
	assert.deepEqual(h.calls, [], "a fresh lock is held");
	// Older than the stale time of the cycle's own tryLock: a crashed cycle, and the pid was reused (for example after a reboot).
	const old = new Date(Date.now() - LOCK_STALE_MS - 60_000);
	utimesSync(h.paths.lock, old, old);
	session.maybeSpawn();
	assert.deepEqual(h.calls, ["spawn false"]);
});

test("a user ! command is busy from user_bash until its bash execution entry is in the branch, at most an hour", () => {
	const bash = (command: string, timestamp: number) => ({ type: "message", message: { role: "bashExecution", command, timestamp } });
	const starts = [{ command: "npm test", at: 1_000 }];
	assert.equal(userBashRunning(starts, [], 2_000), true, "no entry yet: it runs");
	assert.equal(userBashRunning(starts, [bash("npm test", 500)], 2_000), true, "an older run of the same command does not end this one");
	assert.equal(userBashRunning(starts, [bash("ls", 3_000)], 4_000), true, "another command's entry does not end it");
	assert.equal(userBashRunning(starts, [bash("npm test", 3_000)], 4_000), false, "its entry ends it");
	const twice = [{ command: "make", at: 1_000 }, { command: "make", at: 1_100 }];
	assert.equal(userBashRunning(twice, [bash("make", 2_000)], 3_000), true, "one entry ends one of two runs");
	assert.equal(userBashRunning(twice, [bash("make", 2_000), bash("make", 2_500)], 3_000), false);
	assert.equal(userBashRunning(starts, [], 1_000 + USER_BASH_MAX_MS), false, "past the maximum time: a lost end signal must not block updates forever");
});

test("a built-in selector or a capturing overlay counts as open: focus away from the editor", () => {
	const editor = { getText: () => "", render: () => [] };
	const list = { render: () => [] };
	assert.equal(selectorOpen(undefined), false, "no terminal UI (RPC): nothing to tell");
	assert.equal(selectorOpen({ hasOverlay: () => false, isOverlayFocused: () => false, getFocusedComponent: () => editor }), false);
	assert.equal(selectorOpen({ hasOverlay: () => false, isOverlayFocused: () => false, getFocusedComponent: () => list }), true, "/model, /settings, /resume, /tree replace the editor and take focus");
	assert.equal(selectorOpen({ hasOverlay: () => true, isOverlayFocused: () => true, getFocusedComponent: () => list }), true, "a capturing overlay has the focus");
	assert.equal(selectorOpen({ hasOverlay: () => true, isOverlayFocused: () => true, getFocusedComponent: () => editor }), true, "an overlay that holds an editor still is an overlay with the focus");
	assert.equal(selectorOpen({ hasOverlay: () => true, isOverlayFocused: () => false, getFocusedComponent: () => editor }), false, "a nonCapturing overlay (a status panel) leaves the focus in the editor: it does not block");
	assert.equal(selectorOpen({ hasOverlay: () => true, getFocusedComponent: () => editor }), false, "no isOverlayFocused: the focus alone decides");
	assert.equal(selectorOpen({ hasOverlay: () => true }), true, "no focus data at all: any overlay counts");
	assert.equal(selectorOpen({ hasOverlay: () => false, isOverlayFocused: () => false, getFocusedComponent: () => null }), false, "no focus at all: unknown, the quiet time decides");
	assert.equal(selectorOpen({ hasOverlay: () => false, isOverlayFocused: () => { throw new Error("gone"); }, getFocusedComponent: () => editor }), false, "a TUI that went away");
});

test("replay: safe launch options are kept; session options and messages are dropped", () => {
	assert.deepEqual(replayArgs(["--model", "a b", "--thinking", "high", "-t", "read,*", "-e", "it's.ts", "--append-system-prompt", "x", "--no-mcp", "-nc", "--offline", "--mode", "text"]), { ok: true, args: ["--model", "a b", "--thinking", "high", "-t", "read,*", "-e", "it's.ts", "--append-system-prompt", "x", "--no-mcp", "-nc", "--offline", "--mode", "text"] });
	assert.deepEqual(replayArgs(["-c", "--session", "/s/x.jsonl", "-r", "--fork", "abc", "--session-id", "id1", "-n", "name", "--no-session", "hello world", "@file.md", "--provider", "p", "--", "--model", "m"]), { ok: true, args: ["--provider", "p"] }, "after -- every argument is a message");
	assert.deepEqual(replayArgs([]), { ok: true, args: [] });
});

test("replay: an option off the allowlist, a secret, a missing value or a newline means no restart", () => {
	for (const argv of [["--my-extension-flag", "v"], ["--model=x"], ["--api-key", "sk-1"], ["--model"], ["--mode", "rpc"], ["-p", "hi"], ["--export", "a.jsonl"], ["-e", "a\nb"], ["--append-system-prompt", "line\rbreak"]]) {
		const result = replayArgs(argv);
		assert.equal(result.ok, false, JSON.stringify(argv));
	}
	assert.match((replayArgs(["--api-key", "sk-1"]) as { reason: string }).reason, /--api-key/);
	assert.doesNotMatch((replayArgs(["--api-key", "sk-1"]) as { reason: string }).reason, /sk-1/, "the reason never shows a value");
});

test("a launch option that cannot be replayed: the Pi update is a notice, not a restart", async (t) => {
	const old = (root: string) => set(root, "1.4.0", "0.29.0");
	const next = (root: string) => set(root, "1.4.1", "0.29.0");
	const h = harness(t, old, next, { previous: old });
	const session = new UpdateSession({ ...h.host, argv: ["--my-flag", "x"] });
	session.start("resume");
	h.clock += QUIET_MS;
	session.poll();
	await session.apply(actions(h));
	assert.deepEqual(h.calls, []);
	const odd = new UpdateSession({ ...h.host, sessionFile: () => "/sessions/a\nb.jsonl" });
	odd.start("resume");
	h.clock += QUIET_MS;
	odd.poll();
	assert.deepEqual(h.calls, [], "a session path with a line break cannot go into the request");
	assert.equal(h.statuses.at(-1), "Pi 1.4.1 ready: restart to use it");
	assert.equal(existsSync(h.paths.restart), false);
});

test("the launcher's restart count for this target stops a restart loop that the branch cannot see", async (t) => {
	const old = (root: string) => set(root, "1.4.0", "0.29.0");
	const next = (root: string) => set(root, "1.4.1", "0.29.0");
	const h = harness(t, old, next, { previous: old });
	const target = JSON.stringify(["1.4.1", next(h.paths.root).packages["npm-pi-extras"]!.entry]);
	// A new session has no file and no entries, so only the launcher knows it restarted twice for this target.
	const again = new UpdateSession({ ...h.host, restarted: { count: MAX_ATTEMPTS, target } });
	again.start("startup");
	h.clock += QUIET_MS;
	again.poll();
	assert.deepEqual(h.calls, []);
	assert.match(h.statuses.at(-1)!, /did not move to it/);
	const other = new UpdateSession({ ...h.host, restarted: { count: MAX_ATTEMPTS, target: "another set" } });
	other.start("startup");
	h.clock += QUIET_MS;
	other.poll();
	assert.deepEqual(h.calls, ["dispatch"], "a count for another target does not count");
});

test("a tab that freezes says once that another version is installed, and how to get it", (t) => {
	const old = (root: string) => set(root, "1.4.0", "0.29.0");
	const froze = "This session froze for 20 s within 10 minutes. Another version is installed:";
	for (const [next, adopt, changed, text] of [
		[(root: string) => set(root, "1.4.0", "0.30.0"), "notice", [], `${froze} pi-extras 0.29.0 → 0.30.0. Use /reload to get it.`],
		[(root: string) => set(root, "1.4.0", "0.30.0"), "notice", ["/x/dist/index.js"], `${froze} pi-extras 0.29.0 → 0.30.0. Quit Pi and open this session again to get it.`],
		[(root: string) => set(root, "1.4.0", "0.30.0"), "auto", ["/x/dist/index.js"], `${froze} pi-extras 0.29.0 → 0.30.0. Quit Pi and open this session again to get it.`],
		[(root: string) => set(root, "1.4.1", "0.29.0"), "notice", [], `${froze} Pi 1.4.0 → 1.4.1. Quit Pi and open this session again to get it.`],
	] as const) {
		const h = harness(t, old, next, { previous: old });
		h.changed = [...changed];
		writeConfig(h.agentDir, { enabled: true, adopt });
		const session = new UpdateSession(h.host);
		switchSettings(h, next(h.paths.root));
		session.start("startup");
		session.stalled(19_999);
		session.poll();
		assert.deepEqual(h.notices, [], "a short freeze is no reason to speak");
		session.stalled(1);
		session.poll();
		session.poll();
		session.stalled(60_000);
		session.poll();
		assert.deepEqual(h.notices, [text], "once for one version");
		assert.deepEqual(h.levels, ["warning"]);
		session.stop("quit");
	}
});

test("the advice for a frozen tab fits the files on disk now, and a session that is not saved", (t) => {
	const old = (root: string) => set(root, "1.4.0", "0.29.0");
	const frozenTab = (next: (root: string) => UpdateSet, adopt: "notice" | "auto", host: Partial<SessionHost>) => {
		const h = harness(t, old, next, { previous: old });
		writeConfig(h.agentDir, { enabled: true, adopt });
		const session = new UpdateSession({ ...h.host, ...host });
		switchSettings(h, next(h.paths.root));
		session.start("startup");
		h.changed = ["/x/dist/index.js"];
		session.stalled(20_000);
		session.poll();
		session.stop("quit");
		return h.notices.at(-1) ?? "";
	};
	const extras = (root: string) => set(root, "1.4.0", "0.30.0");
	assert.match(frozenTab(extras, "notice", {}), /Quit Pi and open this session again to get it\.$/, "the files changed after the first check");
	assert.match(frozenTab(extras, "auto", { launchedByLauncher: false }), /Quit Pi/, "no launcher: Pi moves with a reload, but the user should not");
	assert.match(frozenTab((root) => set(root, "1.4.1", "0.29.0"), "notice", { sessionFile: () => undefined }), /Restart Pi to get it when you are done here: this session is not saved\.$/);
});

test("the footer agrees with the advice for a frozen tab in the same poll", (t) => {
	const old = (root: string) => set(root, "1.4.0", "0.29.0");
	const next = (root: string) => set(root, "1.4.0", "0.30.0");
	const h = harness(t, old, next, { previous: old });
	writeConfig(h.agentDir, { enabled: true, adopt: "notice" });
	const session = new UpdateSession(h.host);
	switchSettings(h, next(h.paths.root));
	session.start("startup");
	session.poll();
	assert.match(h.statuses.at(-1)!, /use \/reload to use it$/);
	h.changed = ["/x/dist/index.js"];
	session.stalled(20_000);
	session.poll();
	assert.match(h.notices.at(-1)!, /Quit Pi and open this session again/);
	assert.match(h.statuses.at(-1)!, /restart Pi to use it$/);
	session.stop("quit");
});

test("the footer keeps its restart advice when a frozen tab gets the advice too", (t) => {
	const old = (root: string) => set(root, "1.4.0", "0.29.0");
	const next = (root: string) => set(root, "1.4.0", "0.30.0");
	for (const [adopt, footer] of [["notice", /restart Pi to use it$/], ["auto", /\(restart to use it\)$/]] as const) {
		const h = harness(t, old, next, { previous: old });
		writeConfig(h.agentDir, { enabled: true, adopt });
		// Not saved, so Pi can't restart it on its own.
		const session = new UpdateSession({ ...h.host, sessionFile: () => undefined });
		switchSettings(h, next(h.paths.root));
		h.signals = { ...h.signals, agentIdle: false };
		h.changed = ["/x/dist/index.js"];
		session.start("startup");
		session.poll();
		h.clock += 31 * 60_000;
		session.poll();
		assert.match(h.statuses.at(-1)!, footer, adopt);
		session.stalled(20_000);
		h.changed = [];
		session.poll();
		assert.match(h.notices.at(-1)!, /Restart Pi to get it/, adopt);
		assert.match(h.statuses.at(-1)!, footer, adopt);
		session.stop("quit");
	}
});

test("freezes count for 10 minutes, and only while a newer version is ready", (t) => {
	const old = (root: string) => set(root, "1.4.0", "0.29.0");
	const next = (root: string) => set(root, "1.4.0", "0.30.0");
	const h = harness(t, old, next, { previous: old });
	writeConfig(h.agentDir, { enabled: true, adopt: "notice" });
	const session = new UpdateSession(h.host);
	switchSettings(h, next(h.paths.root));
	session.start("startup");
	session.stalled(15_000);
	h.clock += 10 * 60_000;
	session.stalled(15_000);
	session.poll();
	assert.deepEqual(h.notices, [], "the first freeze is too old to count");
	h.clock += 9 * 60_000;
	session.stalled(5_000);
	h.clock += 2 * 60_000;
	session.poll();
	assert.equal(h.notices.length, 1, "a poll that comes late still knows of two freezes in one window");
	const current = harness(t, old, old);
	const newest = new UpdateSession(current.host);
	newest.start("startup");
	newest.stalled(60_000);
	newest.poll();
	assert.deepEqual(current.notices, [], "nothing newer to move to");
	const rpc = harness(t, old, next, { previous: old });
	(rpc.host as { mode: string }).mode = "rpc";
	const remote = new UpdateSession(rpc.host);
	switchSettings(rpc, next(rpc.paths.root));
	remote.start("startup");
	remote.stalled(60_000);
	remote.poll();
	assert.deepEqual(rpc.notices, [], "only the terminal UI has the command");
});

test("a ready update that waits 30 minutes for idle says so in the status line", (t) => {
	const old = (root: string) => set(root, "1.4.0", "0.29.0");
	for (const [next, text] of [
		[(root: string) => set(root, "1.4.0", "0.30.0"), "update ready: waits for idle (/reload to use it)"],
		[(root: string) => set(root, "1.4.1", "0.29.0"), "update ready: waits for idle (restart to use it)"],
	] as const) {
		const h = harness(t, old, next, { previous: old });
		const session = new UpdateSession(h.host);
		switchSettings(h, next(h.paths.root));
		h.signals = { ...h.signals, editorEmpty: false };
		session.start("startup");
		for (let minute = 0; minute < 29; minute++) {
			h.clock += 60_000;
			session.poll();
		}
		assert.equal(h.statuses.filter(Boolean).length, 0, "no line before 30 minutes");
		h.clock += 60_000;
		session.poll();
		assert.equal(h.statuses.at(-1), text);
		h.signals = { ...h.signals, editorEmpty: true };
		session.poll();
		assert.deepEqual(h.calls, ["dispatch"]);
		session.stop("quit");
	}
});

test("a held session neither reloads nor restarts, also by the apply command, and says what it waits for", async (t) => {
	const old = (root: string) => set(root, "1.4.0", "0.29.0");
	for (const [next, text] of [
		[(root: string) => set(root, "1.4.0", "0.30.0"), "update ready: waits for Antigravity's work (/reload to use it)"],
		[(root: string) => set(root, "1.4.1", "0.29.0"), "update ready: waits for Antigravity's work (restart to use it)"],
	] as const) {
		const h = harness(t, old, next, { previous: old });
		const session = new UpdateSession(h.host);
		switchSettings(h, next(h.paths.root));
		h.signals = { ...h.signals, hold: "Antigravity's work" };
		session.start("startup");
		for (let minute = 0; minute <= 30; minute++) {
			session.poll();
			await session.apply(actions(h));
			h.clock += 60_000;
		}
		session.poll();
		assert.deepEqual(h.calls, []);
		assert.equal(h.statuses.at(-1), text);
		h.signals = { ...h.signals, hold: undefined };
		session.poll();
		assert.deepEqual(h.calls, ["dispatch"]);
		session.stop("quit");
	}
});

/** A session that runs pi-extras 0.29.0 while 0.30.0 is ready: `apply` reloads. */
function reloadReady(t: test.TestContext, host: Partial<SessionHost> = {}) {
	const old = (root: string) => set(root, "1.4.0", "0.29.0");
	const next = (root: string) => set(root, "1.4.0", "0.30.0");
	const h = harness(t, old, next, { previous: old });
	const session = new UpdateSession({ ...h.host, ...host });
	session.start("startup");
	// The cycle moved settings.json after this session loaded the old set.
	switchSettings(h, next(h.paths.root));
	h.clock += QUIET_MS;
	clearRestart();
	t.after(clearRestart);
	const target = JSON.stringify(["1.4.0", next(h.paths.root).packages["npm-pi-extras"]!.entry]);
	return { h, session, target, request: join(h.paths.restart, "tok123") };
}

/** A reload that waits until the test settles it. */
function pendingReload() {
	let settle: { resolve: () => void; reject: (error: Error) => void } | undefined;
	const promise = new Promise<void>((resolve, reject) => {
		settle = { resolve, reject };
	});
	return { promise, ...settle! };
}

const stuck = (h: Harness, reload: () => Promise<void>, shutdown: () => void = () => void h.calls.push("shutdown")) => ({ reload, shutdown });
const live = (h: Harness) => h.timeouts.filter((timer) => timer.live).length;

test("a reload that ends before the watchdog: no warning, no restart, and no timer stays behind", async (t) => {
	const { h, session, request } = reloadReady(t);
	await session.apply(stuck(h, async () => void h.calls.push("reload")));
	assert.equal(live(h), 0, "the settled reload cleared its watchdog");
	advance(h, RELOAD_STUCK_MS + SHUTDOWN_STUCK_MS);
	assert.deepEqual(h.calls, ["reload"]);
	assert.deepEqual(h.notices, []);
	assert.deepEqual(h.exits, []);
	assert.equal(existsSync(request), false);
	assert.equal(restartPending("/sessions/a.jsonl"), false);
});

test("a reload that fails: the error comes through as before, and the watchdog is cleared", async (t) => {
	const { h, session, request } = reloadReady(t);
	await assert.rejects(session.apply(stuck(h, async () => {
		throw new Error("reload broke");
	})), /reload broke/);
	assert.equal(live(h), 0);
	advance(h, RELOAD_STUCK_MS + SHUTDOWN_STUCK_MS);
	assert.deepEqual(h.calls, []);
	assert.deepEqual(h.notices, []);
	assert.equal(existsSync(request), false);
});

test("a reload stuck for 60 s restarts Pi through the launcher, and exits 30 s later if Pi's own quit also hangs", async (t) => {
	const { h, session, target, request } = reloadReady(t);
	const reload = pendingReload();
	void session.apply(stuck(h, () => reload.promise));
	// The old module's session_shutdown handler runs during the stuck reload: the watchdog must survive it.
	session.stop("reload");
	advance(h, RELOAD_STUCK_MS - 1);
	assert.deepEqual(h.calls, []);
	advance(h, 1);
	assert.equal(readFileSync(request, "utf8"), `/sessions/a.jsonl\nUpdated pi-extras 0.29.0 → 0.30.0\n${target}\n--model\nsonnet:high\n-e\n./my ext.ts\n`, "the same lines the restart branch writes");
	assert.equal(restartPending("/sessions/a.jsonl"), true, "shell jobs hand their jobs to the next Pi");
	assert.deepEqual(h.levels, ["warning"]);
	assert.equal(h.notices[0], "The update reload did not finish in 60 s. An extension's shutdown step does not end. Pi restarts with this session.");
	assert.deepEqual(h.calls, ["shutdown"]);
	assert.ok(h.logs[0]!.includes("did not finish") && h.logs[0]!.includes(target), "update.log names the stuck reload and its target");
	advance(h, SHUTDOWN_STUCK_MS - 1);
	assert.deepEqual(h.exits, []);
	advance(h, 1);
	assert.deepEqual(h.exits, [0]);
	assert.deepEqual(h.calls, ["shutdown", "exit"]);
	assert.equal(existsSync(request), true, "the launcher reads the request after the exit");
});

test("a stuck reload whose context went stale: the restart is undone and the user is told to quit", async (t) => {
	const { h, session, request } = reloadReady(t);
	void session.apply(stuck(h, () => new Promise(() => {}), () => {
		throw new Error("This extension ctx is stale");
	}));
	advance(h, RELOAD_STUCK_MS + SHUTDOWN_STUCK_MS);
	assert.equal(existsSync(request), false);
	assert.equal(restartPending("/sessions/a.jsonl"), false);
	assert.deepEqual(h.levels, ["warning", "warning"]);
	assert.match(h.notices.at(-1)!, /Quit Pi and start it again/);
	assert.deepEqual(h.exits, []);
	assert.equal(live(h), 0);
});

test("a stuck reload without the launcher, in RPC mode or without a session file: only a warning", async (t) => {
	for (const host of [{ launchedByLauncher: false }, { mode: "rpc" }, { sessionFile: () => undefined }, { restartToken: undefined }] as Partial<SessionHost>[]) {
		const { h, session, request } = reloadReady(t, host);
		void session.apply(stuck(h, () => new Promise(() => {})));
		advance(h, RELOAD_STUCK_MS + SHUTDOWN_STUCK_MS);
		const notices = h.notices.filter((text) => !text.startsWith("Updating"));
		assert.deepEqual(notices, ["The update reload did not finish in 60 s. An extension's shutdown step does not end. Quit Pi and start it again."], JSON.stringify(Object.keys(host)));
		assert.deepEqual(h.calls, []);
		assert.equal(existsSync(request), false);
		assert.equal(restartPending("/sessions/a.jsonl"), false);
		assert.equal(live(h), 0);
	}
});

test("a reload that ends after the watchdog shut Pi down: the exit timer stays, since Pi still quits", async (t) => {
	const { h, session } = reloadReady(t);
	const reload = pendingReload();
	const applied = session.apply(stuck(h, () => reload.promise));
	advance(h, RELOAD_STUCK_MS);
	assert.deepEqual(h.calls, ["shutdown"]);
	reload.resolve();
	await applied;
	advance(h, SHUTDOWN_STUCK_MS);
	assert.deepEqual(h.exits, [0], "Pi stopped its TUI: a process that stays would have no screen");
});

test("a reload that ends after the watchdog fired, when shutdown threw: no timer stays", async (t) => {
	const { h, session } = reloadReady(t);
	const reload = pendingReload();
	const applied = session.apply(stuck(h, () => reload.promise, () => {
		throw new Error("stale");
	}));
	advance(h, RELOAD_STUCK_MS);
	reload.resolve();
	await applied;
	assert.equal(live(h), 0);
	advance(h, SHUTDOWN_STUCK_MS);
	assert.deepEqual(h.exits, []);
});

test("a restart request that fails part way leaves no file for the launcher", async (t) => {
	const { h, session } = reloadReady(t);
	const real = fs.writeFileSync;
	// The disk fills (EFBIG, ENOSPC) after the first bytes: the launcher would accept a cut request.
	t.mock.method(fs, "writeFileSync", (file: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => {
		if (typeof file !== "string" || !file.startsWith(h.paths.restart)) return real(file, data, options);
		real(file, String(data).slice(0, 10), options);
		throw Object.assign(new Error("EFBIG: file too large, write"), { code: "EFBIG" });
	});
	syncBuiltinESMExports();
	t.after(() => syncBuiltinESMExports());
	void session.apply(stuck(h, () => new Promise(() => {})));
	advance(h, RELOAD_STUCK_MS + SHUTDOWN_STUCK_MS);
	t.mock.restoreAll();
	syncBuiltinESMExports();
	assert.deepEqual(existsSync(h.paths.restart) ? readdirSync(h.paths.restart) : [], []);
	assert.deepEqual(h.calls, []);
	assert.deepEqual(h.exits, []);
	assert.match(h.notices[0]!, /Quit Pi and start it again/);
	assert.equal(restartPending("/sessions/a.jsonl"), false);
});

test("a stuck reload whose restart request cannot be written: still a warning, and no shutdown", async (t) => {
	const { h, session } = reloadReady(t);
	// A file where the restart folder must be: mkdir fails.
	writeFileSync(h.paths.restart, "");
	void session.apply(stuck(h, () => new Promise(() => {})));
	advance(h, RELOAD_STUCK_MS + SHUTDOWN_STUCK_MS);
	assert.deepEqual(h.levels, ["warning"]);
	assert.match(h.notices[0]!, /Quit Pi and start it again/);
	assert.deepEqual(h.calls, []);
	assert.equal(restartPending("/sessions/a.jsonl"), false);
	assert.ok(h.logs.some((line) => line.includes("could not write the restart request")));
});

test("an update reload arms the reload guard before the reload and again after it ends", async (t) => {
	const { h, session } = reloadReady(t);
	await session.apply(actions(h));
	assert.deepEqual(h.calls, ["reload"]);
	assert.deepEqual(h.guards, [[], ["reload"]], "armed before the reload, then the window runs from its end");
});

test("an update reload that fails still arms the guard after it", async (t) => {
	const { h, session } = reloadReady(t);
	await assert.rejects(session.apply(stuck(h, async () => {
		throw new Error("reload broke");
	})), /reload broke/);
	assert.equal(h.guards.length, 2);
});

test("a package update when a loaded package changed on disk: a restart through the launcher, not a reload (incident 2026-11-16)", async (t) => {
	const { h, session, request } = reloadReady(t);
	h.changed = ["/release/node_modules/remote-pi/dist/index.js"];
	session.poll();
	assert.deepEqual(h.calls, ["dispatch"]);
	await session.apply(actions(h));
	assert.deepEqual(h.calls, ["dispatch", "shutdown"]);
	assert.equal(existsSync(request), true, "the launcher gets a restart request");
	assert.match(h.entries[0]!.text, /restarting, since a loaded package changed on disk/);
	assert.ok(h.logs.some((line) => line.includes("/release/node_modules/remote-pi/dist/index.js")), "the log names the changed file");
	assert.deepEqual(h.guards, [], "a restart needs no guard");
});

test("the changed-on-disk check runs once per target while polls wait, once more at apply, and only when a package move is due", async (t) => {
	let checks = 0;
	const { h, session } = reloadReady(t, { changedOnDisk: () => {
		checks++;
		return [];
	} });
	session.poll();
	session.poll();
	await session.apply(actions(h));
	assert.deepEqual(h.calls, ["dispatch", "dispatch", "reload"]);
	assert.equal(checks, 2);
	const none = harness(t, (root) => set(root, "1.4.0", "0.30.0"), (root) => set(root, "1.4.0", "0.30.0"));
	let idleChecks = 0;
	const quiet = new UpdateSession({ ...none.host, changedOnDisk: () => {
		idleChecks++;
		return [];
	} });
	quiet.start("startup");
	quiet.poll();
	assert.equal(idleChecks, 0, "no move pending: no walk of the disk");
});

test("a changed-on-disk check that throws: logged, and the reload goes on under the guard", async (t) => {
	const { h, session } = reloadReady(t, { changedOnDisk: () => {
		throw new Error("EACCES");
	} });
	await session.apply(actions(h));
	assert.deepEqual(h.calls, ["reload"]);
	assert.ok(h.logs.some((line) => line.includes("could not check loaded packages for changes on disk: EACCES")));
});

test("a package update with a changed package but no launcher: a reload under the guard", async (t) => {
	const { h, session } = reloadReady(t, { launchedByLauncher: false });
	h.changed = ["/release/node_modules/remote-pi/dist/index.js"];
	await session.apply(actions(h));
	assert.deepEqual(h.calls, ["reload"]);
	assert.equal(h.guards.length, 2);
});

test("a package changed on disk while the session waited for idle: apply checks again and restarts (review 1)", async (t) => {
	const { h, session } = reloadReady(t);
	h.signals = { ...h.signals, agentIdle: false };
	session.poll();
	assert.deepEqual(h.calls, [], "busy: the check ran and found nothing");
	h.changed = ["/release/node_modules/remote-pi/dist/index.js"];
	h.signals = { ...h.signals, agentIdle: true };
	session.poll();
	await session.apply(actions(h));
	assert.deepEqual(h.calls, ["dispatch", "shutdown"]);
});
