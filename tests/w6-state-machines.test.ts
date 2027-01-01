/**
 * Wave 6 implicit state machine regression and randomized event-order property tests
 * covering PE-001, PE-002, PE-003, PE-004, PE-005, and PE-006.
 *
 * Strictly deterministic: zero fixed sleeps and zero wall-clock bounds.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import autoUpdate from "../extensions/auto-update.ts";
import { QUIET_MS, type IdleSignals } from "../lib/auto-update/adopt.ts";
import { writeConfig } from "../lib/auto-update/config.ts";
import { storePaths, type StorePaths } from "../lib/auto-update/paths.ts";
import { RELOAD_STUCK_MS, SHUTDOWN_STUCK_MS, UPDATE_ENTRY, UpdateSession, type SessionHost, type UpdateEntryData } from "../lib/auto-update/session.ts";
import { emptyState, writeState, type UpdateSet, type UpdateState } from "../lib/auto-update/state.ts";
import { flipPiCurrent } from "../lib/auto-update/switch.ts";
import { clearRestart } from "../lib/restart-intent.ts";
import usageGuard, { saveGuardConfig } from "../extensions/usage-guard.ts";
import { createLimitStore } from "../lib/limit-store.ts";
import { bindResetKeys, DEFAULT_GUARD_CONFIG, pendingWarnings, rearmableKeys } from "../lib/usage-guard-core.ts";
import { Sheet, type SheetSource, type SheetTui } from "../lib/band/sheet.ts";
import { END_ENTRY } from "../lib/cc-phase.ts";
import { factsOf, jobOutcome } from "../lib/shell-jobs-band.ts";
import { jobsFromHandover, toHandoverJob, watchAdopted } from "../lib/shell-jobs-adopt.ts";
import { parseHandover } from "../lib/shell-jobs-handover.ts";
import { stopJob } from "../lib/shell-jobs-manage.ts";
import {
	createRuntime,
	parkForReload,
	recordResidual,
	registry,
	rememberScope,
	scopeOf,
	takeReload,
	workOf,
	type Job,
} from "../lib/shell-jobs-process.ts";
import { agentRoot } from "./support/pi-runtime.mjs";
import { quiet } from "./support/quiet-theme.ts";
import { frameSubscribers } from "./support/fullscreen.ts";

const { createJiti } = createRequire(join(agentRoot, "package.json"))("jiti");
const phaseJiti = createJiti(import.meta.url, {
	alias: {
		"../lib/extras-config.ts": fileURLToPath(new URL("./fixtures/phase-config.mjs", import.meta.url)),
		[fileURLToPath(new URL("../lib/extras-config.ts", import.meta.url))]: fileURLToPath(new URL("./fixtures/phase-config.mjs", import.meta.url)),
		"@earendil-works/pi-coding-agent": fileURLToPath(new URL("./fixtures/phase-editor-api.mjs", import.meta.url)),
		"@earendil-works/pi-tui": createRequire(join(agentRoot, "package.json")).resolve("@earendil-works/pi-tui"),
	},
});
const phaseSpinner = (await phaseJiti.import("../extensions/phase-spinner.ts", { default: true })) as (pi: unknown) => void;
const { TopBorderLink } = (await phaseJiti.import("../lib/top-border.ts")) as typeof import("../lib/top-border.ts");
const { RUN_PHASE_EVENT, WORKING_STATUS_EVENT } = (await phaseJiti.import("../lib/extras-config.ts")) as typeof import("../lib/extras-config.ts");

function removeDir(dir: string): void {
	rmSync(dir, { recursive: true, force: true });
}

function makeRelease(root: string, name: string, version: string) {
	const dir = join(root, "packages", `npm-${name}`, version);
	const entry = join(dir, "node_modules", name);
	return { origin: `npm:${name}`, id: version, dir, entry, label: `${name} ${version}` };
}

function makeSet(root: string, pi: string, extras: string): UpdateSet {
	return { pi: { version: pi, dir: join(root, "pi", pi) }, packages: { "npm-pi-extras": makeRelease(root, "pi-extras", extras) } };
}

interface AutoUpdateHarness {
	readonly paths: StorePaths;
	readonly agentDir: string;
	readonly host: SessionHost;
	readonly entries: UpdateEntryData[];
	readonly calls: string[];
	readonly exits: number[];
	readonly branch: { type: string; customType?: string; data?: unknown }[];
	readonly timeouts: { at: number; fn: () => void; live: boolean }[];
	readonly intervals: { ms: number; fn: () => void; live: boolean }[];
	clock: number;
	signals: Omit<IdleSignals, "now" | "lastActivityAt">;
	sessionFileFn: () => string | undefined;
}

function advanceTimeouts(h: AutoUpdateHarness, ms: number): void {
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

function createAutoUpdateHarness(
	t: test.TestContext,
	ownFn: (root: string) => UpdateSet,
	currentFn: (root: string) => UpdateSet,
): AutoUpdateHarness {
	const root = mkdtempSync(join(tmpdir(), "w6-au-"));
	t.after(() => {
		clearRestart();
		removeDir(root);
	});
	const paths = storePaths(join(root, "store"));
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	const mine = ownFn(paths.root);
	const target = currentFn(paths.root);
	for (const dir of [mine.pi.dir, target.pi.dir]) mkdirSync(dir, { recursive: true });
	flipPiCurrent(paths, target.pi.dir);
	const state: UpdateState = { ...emptyState(), current: target, previous: mine, lastCheck: 1_000_000 };
	writeState(paths.state, state);
	writeConfig(agentDir, { enabled: true });
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: Object.values(mine.packages).map((r) => r.entry) }));

	const entries: UpdateEntryData[] = [];
	const calls: string[] = [];
	const exits: number[] = [];
	const branch: { type: string; customType?: string; data?: unknown }[] = [];
	const timeouts: { at: number; fn: () => void; live: boolean }[] = [];
	const intervals: { ms: number; fn: () => void; live: boolean }[] = [];
	const h: AutoUpdateHarness = {
		paths,
		agentDir,
		entries,
		calls,
		exits,
		branch,
		timeouts,
		intervals,
		clock: 1_000_000,
		signals: { agentIdle: true, pendingMessages: false, compacting: false, promptOpen: false, subagentRun: false, background: false, editorEmpty: true, userBash: false },
		sessionFileFn: () => "/sessions/w6-au.jsonl",
		host: {
			mode: "tui",
			paths,
			agentDir,
			piVersion: mine.pi.version,
			piDir: mine.pi.dir,
			extrasDir: "/dev/pi-extras",
			extrasVersion: mine.packages["npm-pi-extras"]?.id ?? "0.29.0",
			sessionFile: () => h.sessionFileFn(),
			argv: ["--model", "sonnet:high"],
			restarted: undefined,
			loadedPaths: () => [],
			history: new Set(),
			branch: () => branch,
			startedAt: 0,
			startOwedTurn: () => {},
			appendEntry: (data) => {
				entries.push(data);
				branch.push({ type: "custom", customType: UPDATE_ENTRY, data });
			},
			notify: () => {},
			setStatus: () => {},
			signals: () => h.signals,
			dispatchApply: () => { calls.push("dispatch"); },
			spawnCycle: () => {},
			restartToken: "w6tok",
			updateNote: undefined,
			launchedByLauncher: true,
			now: () => h.clock,
			random: () => 0.5,
			setTimer: (fn, ms) => {
				const entry = { ms, fn, live: true };
				intervals.push(entry);
				return () => { entry.live = false; };
			},
			setOnce: (fn, ms) => {
				const timer = { at: h.clock + ms, fn, live: true };
				timeouts.push(timer);
				return () => { timer.live = false; };
			},
			log: () => {},
			exit: (code) => {
				calls.push("exit");
				exits.push(code);
			},
			changedOnDisk: () => [],
			armReloadGuard: () => {},
		},
	};
	return h;
}

test("PE-002 C1: auto-update startup failure cleans up focus widget instead of leaking it", (t) => {
	const root = mkdtempSync(join(tmpdir(), "w6-au-ext-"));
	const savedAgent = process.env.PI_CODING_AGENT_DIR;
	const savedStore = process.env.PI_EXTRAS_UPDATE_STORE;
	const savedSmoke = process.env.PI_EXTRAS_UPDATE_SMOKE;
	const agentDir = join(root, "agent");
	const storeDir = join(root, "store");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(storeDir, { recursive: true });
	const paths = storePaths(storeDir);
	writeState(paths.state, { ...emptyState(), current: { pi: { version: "1.4.0", dir: join(storeDir, "pi", "1.4.0") }, packages: {} }, lastCheck: Date.now() });
	writeConfig(agentDir, { enabled: true });
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_EXTRAS_UPDATE_STORE = storeDir;
	delete process.env.PI_EXTRAS_UPDATE_SMOKE;
	t.after(() => {
		if (savedAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = savedAgent;
		if (savedStore === undefined) delete process.env.PI_EXTRAS_UPDATE_STORE; else process.env.PI_EXTRAS_UPDATE_STORE = savedStore;
		if (savedSmoke === undefined) delete process.env.PI_EXTRAS_UPDATE_SMOKE; else process.env.PI_EXTRAS_UPDATE_SMOKE = savedSmoke;
		removeDir(root);
	});

	const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
	const widgets = new Map<string, unknown>();
	const ctx = {
		mode: "tui",
		sessionManager: {
			getSessionId: () => "s1",
			getSessionFile: () => { throw new Error("boom during startup"); },
			getBranch: () => [],
		},
		isIdle: () => true,
		hasPendingMessages: () => false,
		ui: {
			notify: () => {},
			setStatus: () => {},
			getEditorText: () => "",
			setWidget: (key: string, value: unknown) => {
				if (value === undefined) {
					widgets.delete(key);
				} else {
					widgets.set(key, value);
					if (typeof value === "function") value({ hasOverlay: () => false, getFocusedComponent: () => null });
				}
			},
		},
	};
	const pi = {
		on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		},
		registerCommand: () => {},
		registerEntryRenderer: () => {},
		appendEntry: () => {},
		sendUserMessage: () => {},
		getAllTools: () => [],
		getCommands: () => [],
		events: { on: () => {}, emit: () => {} },
	};
	Reflect.apply(autoUpdate, undefined, [pi]);
	for (const h of handlers.get("session_start") ?? []) h({ type: "session_start", reason: "startup" }, ctx);
	for (const h of handlers.get("session_shutdown") ?? []) h({ type: "session_shutdown", reason: "quit" }, ctx);
	assert.equal(widgets.size, 0, "FOCUS_WIDGET must be removed even when startup fails");
});

test("PE-002 C2: poll() and apply() must not re-dispatch or double-start while reload apply is in flight", async (t) => {
	const old = (root: string) => makeSet(root, "1.4.0", "0.29.0");
	const next = (root: string) => makeSet(root, "1.4.0", "0.30.0");
	const h = createAutoUpdateHarness(t, old, next);
	const session = new UpdateSession(h.host);
	session.start("startup");
	writeFileSync(join(h.agentDir, "settings.json"), JSON.stringify({ packages: Object.values(next(h.paths.root).packages).map((r) => r.entry) }));
	h.clock += QUIET_MS;

	let finishReload: (() => void) | undefined;
	const reloadPromise = new Promise<void>((resolve) => { finishReload = resolve; });
	let reloadCalls = 0;
	const applying = session.apply({
		reload: () => {
			reloadCalls += 1;
			return reloadPromise;
		},
		shutdown: () => { h.calls.push("shutdown"); },
	});

	// While reload is stalled in an earlier extension's session_shutdown, stop() has not run yet.
	session.poll();
	session.poll();
	await session.apply({ reload: async () => { reloadCalls += 1; }, shutdown: () => {} });

	assert.deepEqual(h.calls, [], "poll() must not dispatchApply while apply() is in flight");
	assert.equal(reloadCalls, 1, "concurrent apply() must not start a second reload");
	assert.equal(h.entries.filter((e) => e.phase === "start").length, 1, "must append only one phase:start entry");

	finishReload?.();
	await applying;
});

test("PE-002 C3: reloaded session aborts handoff when stuck-reload restart is already committed", async (t) => {
	const old = (root: string) => makeSet(root, "1.4.0", "0.29.0");
	const next = (root: string) => makeSet(root, "1.4.0", "0.30.0");
	const h = createAutoUpdateHarness(t, old, next);
	const session1 = new UpdateSession(h.host);
	session1.start("startup");
	writeFileSync(join(h.agentDir, "settings.json"), JSON.stringify({ packages: Object.values(next(h.paths.root).packages).map((r) => r.entry) }));
	h.clock += QUIET_MS;

	let finishReload: (() => void) | undefined;
	const reloadPromise = new Promise<void>((resolve) => { finishReload = resolve; });
	const applying = session1.apply({
		reload: () => reloadPromise,
		shutdown: () => { h.calls.push("shutdown"); },
	});

	// Watchdog fires: writes restart request, calls shutdown(), arms hard-exit timer.
	advanceTimeouts(h, RELOAD_STUCK_MS);
	assert.deepEqual(h.calls, ["shutdown"]);
	assert.equal(existsSync(join(h.paths.restart, "w6tok")), true);

	// Reload resolves anyway before Pi exits and loads the new module's UpdateSession.
	finishReload?.();
	await applying;

	const reloadedTarget = next(h.paths.root);
	const reloadedHost: SessionHost = {
		...h.host,
		piVersion: reloadedTarget.pi.version,
		piDir: reloadedTarget.pi.dir,
		extrasVersion: reloadedTarget.packages["npm-pi-extras"]?.id ?? "0.30.0",
	};
	const intervalsBefore = h.intervals.filter((i) => i.live).length;
	const session2 = new UpdateSession(reloadedHost);
	session2.start("reload");

	// Reloaded session must NOT prematurely append phase:"done" or start new timers while stuck restart is active.
	assert.equal(h.entries.filter((e) => e.phase === "done").length, 0, "reloaded session during committed stuck restart must not append premature done entry");
	assert.equal(h.intervals.filter((i) => i.live).length, intervalsBefore, "reloaded session during committed stuck restart must not arm poll/cycle timers");

	// Hard exit timer still fires to hand off to launcher.
	advanceTimeouts(h, SHUTDOWN_STUCK_MS);
	assert.deepEqual(h.exits, [0]);
});

test("PE-002 C4: apply() must not append phase:start if requestRestart returns undefined", async (t) => {
	const old = (root: string) => makeSet(root, "1.4.0", "0.29.0");
	const next = (root: string) => makeSet(root, "1.4.1", "0.29.0");
	const h = createAutoUpdateHarness(t, old, next);
	const session = new UpdateSession(h.host);
	session.start("startup");
	h.clock += QUIET_MS;

	// First sessionFile() call during decision() returns a valid path; second call during requestRestart() returns undefined.
	let reads = 0;
	h.sessionFileFn = () => {
		reads += 1;
		return reads <= 1 ? "/sessions/w6-au.jsonl" : undefined;
	};

	await session.apply({ reload: async () => {}, shutdown: () => { h.calls.push("shutdown"); } });
	assert.deepEqual(h.calls, []);
	assert.equal(h.entries.length, 0, "failed requestRestart must not leave an unclosed phase:start entry that burns MAX_ATTEMPTS");
});

interface UsageHarness {
	clock: { now: number };
	store: ReturnType<typeof createLimitStore>;
	sent: Array<{ content: string; details?: Record<string, unknown> }>;
	entries: Array<{ type: string; customType: string; data: unknown }>;
	ctx: {
		model: { provider: string; id: string };
		isIdle: () => boolean;
		sessionManager: { getEntries: () => unknown[] };
		ui: { notify: () => void };
	};
	fire: (name: string, event?: unknown) => Promise<unknown>;
	request: () => Promise<Array<{ content: string; details?: Record<string, unknown> }>>;
}

function createUsageHarness(
	t: test.TestContext,
	options: {
		refresher?: (provider: string, force: boolean, store: ReturnType<typeof createLimitStore>, now: number) => Promise<void> | void;
		pollBudgetMs?: number;
	} = {},
): UsageHarness {
	const dir = mkdtempSync(join(tmpdir(), "w6-ug-"));
	t.after(() => removeDir(dir));
	const configFile = join(dir, "pi-extras.json");
	saveGuardConfig({ enabled: true, bands: [90, 95] }, configFile);
	const clock = { now: 1_800_000_000_000 };
	const store = createLimitStore();
	if (options.refresher) {
		const ref = options.refresher;
		store.setRefresher(async (provider, force) => {
			await ref(provider, force, store, clock.now);
		});
	}
	const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown> | unknown>();
	const sent: Array<{ content: string; details?: Record<string, unknown> }> = [];
	const entries: Array<{ type: string; customType: string; data: unknown }> = [];
	const pi = {
		on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<unknown> | unknown) => handlers.set(name, handler),
		sendMessage: (message: { content: string; details?: Record<string, unknown> }) => { sent.push(message); },
		appendEntry: (customType: string, data: unknown) => { entries.push({ type: "custom", customType, data }); },
		registerTool: () => {},
		registerCommand: () => {},
	};
	Reflect.apply(usageGuard, undefined, [pi, { store, configFile, now: () => clock.now, pollBudgetMs: options.pollBudgetMs ?? 500 }]);
	const ctx = {
		model: { provider: "anthropic", id: "claude-sonnet-4" },
		isIdle: () => false,
		sessionManager: { getEntries: () => entries },
		ui: { notify: () => {} },
	};
	return {
		clock,
		store,
		sent,
		entries,
		ctx,
		fire: async (name: string, event: unknown = {}) => handlers.get(name)?.(event, ctx),
		request: async () => {
			const res = (await handlers.get("context")?.({ messages: [] }, ctx)) as { messages?: Array<{ content: string; details?: Record<string, unknown> }> } | undefined;
			return res?.messages ?? [];
		},
	};
}

test("PE-003 C1: cleared approximate exhausted block must not silence later band warnings in the same cycle", async (t) => {
	const h = createUsageHarness(t);
	const resetMs = h.clock.now + 3_600_000;
	await h.fire("session_start");

	// 1. Approximate reading reports exhausted: true at 60%.
	h.store.set("anthropic", {
		entries: [{ label: "5h", key: "five_hour", usedPct: 60, exhausted: true, approximate: true, resetMs, sampledMs: h.clock.now }],
		atMs: h.clock.now,
		source: "poll",
	});
	const req1 = await h.request();
	assert.equal(req1[0]?.details?.reason, "exhausted");
	await h.fire("message_end", { message: { role: "assistant", provider: "anthropic", model: h.ctx.model.id, stopReason: "error", errorMessage: "rate limit" } });
	await h.fire("turn_end", { toolResults: [] });
	assert.equal(h.sent.length, 1);

	// 2. Provider clears exhausted to false; exact reading reaches 90% (with bands [90, 95]).
	h.clock.now += 60_000;
	h.store.set("anthropic", {
		entries: [{ label: "5h", key: "five_hour", usedPct: 90, exhausted: false, resetMs, sampledMs: h.clock.now }],
		atMs: h.clock.now,
		source: "poll",
	});
	const req2 = await h.request();
	assert.equal(req2.length, 1, "cleared approximate block must allow 90% band warning to fire");
	assert.equal(req2[0]?.details?.reason, "band");
	assert.equal(req2[0]?.details?.threshold, 90);

	// Also verify pure rearmableKeys re-arms the exhausted key on exact non-exhausted reading.
	const firedMap = new Map<string, number | undefined>([[`anthropic|five_hour|x|${resetMs}`, 60]]);
	const rearmed = rearmableKeys(
		[["anthropic", { entries: [{ label: "5h", key: "five_hour", usedPct: 90, exhausted: false, resetMs }], atMs: h.clock.now, source: "poll" }]],
		h.ctx.model,
		firedMap,
		h.clock.now,
	);
	assert.deepEqual(rearmed, [`anthropic|five_hour|x|${resetMs}`]);
});

test("PE-003 C2: async showRejected poll overlapping steered turn context must not flush next turn notices", async (t) => {
	let resolvePoll: (() => void) | undefined;
	const pollStarted = new Promise<void>((resolve) => {
		resolvePoll = resolve;
	});
	let finishPoll: (() => void) | undefined;
	const pollGate = new Promise<void>((resolve) => {
		finishPoll = resolve;
	});
	const h = createUsageHarness(t, {
		refresher: async () => {
			resolvePoll?.();
			await pollGate;
		},
		pollBudgetMs: 10_000,
	});
	const resetMs = h.clock.now + 3_600_000;
	await h.fire("session_start");

	// Turn 1 gets a quota rejection so turn_end enters showRejected() and awaits withinBudget().
	await h.fire("message_end", {
		message: { role: "assistant", provider: "anthropic", model: h.ctx.model.id, stopReason: "error", errorMessage: '{"error":{"type":"rate_limit_error","retry_after":7200}}' },
	});
	const turn1End = h.fire("turn_end", { toolResults: [] });
	await pollStarted;

	// While showRejected() is pending, a steered Turn 2 runs context and queues a 90% band notice.
	h.store.set("anthropic", {
		entries: [{ label: "5h", key: "five_hour", usedPct: 91, exhausted: false, resetMs, sampledMs: h.clock.now }],
		atMs: h.clock.now,
		source: "poll",
	});
	const turn2Notices = await h.request();
	assert.equal(turn2Notices.length, 1);
	assert.equal(turn2Notices[0]?.details?.threshold, 90);
	assert.equal(h.sent.length, 0, "Turn 2 notice should stay queued until Turn 2 ends");

	// Now Turn 1's showRejected() finishes: it must NOT flush Turn 2's queued band notice.
	finishPoll?.();
	await turn1End;
	assert.equal(h.sent.length, 0, "showRejected() must not prematurely flush notices queued by an overlapping turn");

	// Turn 2 ends and flushes its own notice cleanly.
	await h.fire("turn_end", { toolResults: [] });
	assert.equal(h.sent.length, 1);
	assert.equal(h.sent[0]?.details?.threshold, 90);
});

test("PE-003 C3: warning fired with missing resetMs does not fire twice once resetMs arrives, and re-fires next cycle", async (t) => {
	const now = 1_800_000_000_000;
	const reset1 = now + 3_600_000;
	const cfg = { ...DEFAULT_GUARD_CONFIG, enabled: true, bands: [90, 95] };
	const model = { provider: "anthropic", id: "claude-sonnet-4" };

	// Pure check: bindResetKeys upgrades |none in place so pendingWarnings does not duplicate once resetMs arrives.
	const fired = new Set<string>();
	const first = pendingWarnings(
		[["anthropic", { entries: [{ label: "5h", key: "five_hour", usedPct: 91 }], atMs: now, source: "poll" }]],
		model,
		cfg,
		undefined,
		fired,
		now,
	);
	assert.equal(first.length, 1);
	fired.add(first[0].key);
	assert.match(first[0].key, /\|none$/);

	const nextSnapshots: Array<[string, { entries: Array<{ label: string; key: string; usedPct: number; resetMs: number }>; atMs: number; source: "poll" }]> = [
		["anthropic", { entries: [{ label: "5h", key: "five_hour", usedPct: 91, resetMs: reset1 }], atMs: now + 1000, source: "poll" }],
	];
	for (const { oldKey, newKey } of bindResetKeys(nextSnapshots, model, fired, now + 1000)) {
		fired.delete(oldKey);
		fired.add(newKey);
	}
	const second = pendingWarnings(nextSnapshots, model, cfg, undefined, fired, now + 1000);
	assert.equal(second.length, 0, "populating resetMs in the same cycle must not duplicate a |none warning");

	// Extension end-to-end: |none binds to reset1 in place, does not duplicate in cycle 1, and DOES fire in cycle 2.
	const h = createUsageHarness(t);
	await h.fire("session_start");
	h.store.set("anthropic", {
		entries: [{ label: "5h", key: "five_hour", usedPct: 91, sampledMs: h.clock.now }],
		atMs: h.clock.now,
		source: "poll",
	});
	assert.equal((await h.request()).length, 1);
	await h.fire("turn_end", { toolResults: [] });
	assert.equal(h.sent.length, 1);

	// Same cycle, reset1 arrives: must not duplicate.
	const cycle1Reset = h.clock.now + 3_600_000;
	h.clock.now += 10_000;
	h.store.set("anthropic", {
		entries: [{ label: "5h", key: "five_hour", usedPct: 92, resetMs: cycle1Reset, sampledMs: h.clock.now }],
		atMs: h.clock.now,
		source: "poll",
	});
	assert.equal((await h.request()).length, 0, "populating resetMs must not re-fire 90% warning in same cycle");
	await h.fire("turn_end", { toolResults: [] });
	assert.equal(h.sent.length, 1);

	// Next cycle (past cycle1Reset with new cycle2Reset): 90% warning MUST fire again.
	h.clock.now = cycle1Reset + 60_000;
	const cycle2Reset = h.clock.now + 5 * 3_600_000;
	h.store.set("anthropic", {
		entries: [{ label: "5h", key: "five_hour", usedPct: 91, resetMs: cycle2Reset, sampledMs: h.clock.now }],
		atMs: h.clock.now,
		source: "poll",
	});
	const cycle2Notices = await h.request();
	assert.equal(cycle2Notices.length, 1, "bound reset key must allow warning to fire again in the next reset cycle");
});

test("PE-003 C4: rejectedInRun does not retain a stale rejection across a model switch to another family", async (t) => {
	const refreshed: string[] = [];
	const h = createUsageHarness(t, {
		refresher: (provider) => { refreshed.push(provider); },
	});
	await h.fire("session_start");

	// Turn 1 gets a quota rejection on anthropic, then model switches to opencode-go before turn_end.
	await h.fire("message_end", {
		message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4", stopReason: "error", errorMessage: '{"error":{"type":"rate_limit_error","retry_after":7200}}' },
	});
	h.ctx.model = { provider: "opencode-go", id: "glm-5.3" };
	await h.fire("turn_end", { toolResults: [] });
	assert.deepEqual(refreshed, [], "turn_end on opencode-go should not poll anthropic");

	// Much later, user switches back to anthropic for an unrelated healthy turn: no stale rejection poll should fire.
	h.clock.now += 120_000;
	h.ctx.model = { provider: "anthropic", id: "claude-sonnet-4" };
	await h.fire("message_end", {
		message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4", stopReason: "stop" },
	});
	await h.fire("turn_end", { toolResults: [] });
	assert.deepEqual(refreshed, [], "stale rejection from an earlier turn must not trigger a forced poll on a later turn");
});

interface PhaseEventBus {
	on(name: string, fn: (value: unknown) => void): () => void;
	emit(name: string, value: unknown): void;
}

function createPhaseEventBus(): PhaseEventBus {
	const listeners = new Map<string, Set<(value: unknown) => void>>();
	return {
		on(name, fn) {
			const set = listeners.get(name) ?? new Set();
			set.add(fn);
			listeners.set(name, set);
			return () => { set.delete(fn); };
		},
		emit(name, value) {
			for (const fn of [...(listeners.get(name) ?? [])]) fn(value);
		},
	};
}

function createPhaseHarness(t: test.TestContext) {
	const events = createPhaseEventBus();
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	const entries: Array<{ type: string; data: unknown }> = [];
	const theme = { fg: (_tone: string, text: string) => text, borderColor: (text: string) => text };
	const state = { idle: false, pending: false };
	let editorFactory: unknown;
	let wrapped: { render(width: number): string[]; setWorkingStatusIndicator?(indicator: unknown): void } | undefined;
	const tui = { requestRender() {}, terminal: { columns: 100, rows: 30 }, children: [] };
	const ctx = {
		mode: "tui",
		model: { provider: "anthropic", id: "claude-sonnet-4" },
		isIdle: () => state.idle,
		hasPendingMessages: () => state.pending,
		sessionManager: { getSessionId: () => "ps-w6" },
		ui: {
			theme,
			setWorkingIndicator() {},
			getEditorComponent: () => editorFactory,
			setEditorComponent(factory: ((t: unknown, th: unknown, kb: unknown) => { render(width: number): string[]; setWorkingStatusIndicator?(indicator: unknown): void }) | undefined) {
				editorFactory = factory;
				if (factory) wrapped = factory(tui, { borderColor: (text: string) => text, selectList: {} }, {});
			},
		},
	};
	const pi = {
		events,
		on(name: string, fn: (event: unknown, ctx: unknown) => void) { handlers.set(name, fn); },
		registerEntryRenderer() {},
		appendEntry(type: string, data: unknown) { entries.push({ type, data }); },
	};
	phaseSpinner(pi);
	handlers.get("session_start")?.({ reason: "startup" }, ctx);
	t.after(() => { handlers.get("session_shutdown")?.({ reason: "quit" }, ctx); });
	return {
		events,
		entries,
		state,
		emit(name: string, payload: unknown = {}) { handlers.get(name)?.(payload, ctx); },
		render(width = 100): string { return wrapped?.render(width)[0] ?? ""; },
		showIndicator(indicator: { kind: string; renderInBorder(w: number): string; renderSpinnerInBorder(w: number): string } | undefined) {
			wrapped?.setWorkingStatusIndicator?.(indicator);
		},
	};
}

test("PE-004 C1: agent_end preserves continuationPending set by input or overflow compaction", (t) => {
	const h = createPhaseHarness(t);
	h.emit("agent_start");
	// Overflow compaction marks continuationPending = true during an active run.
	h.emit("session_before_compact", { reason: "overflow" });
	h.emit("message_end", { message: { role: "assistant", stopReason: "stop" } });
	h.state.pending = false;
	h.emit("agent_end");

	// Continuation run starts: must NOT prematurely finish the prompt and write END_ENTRY.
	h.emit("agent_start");
	assert.equal(h.entries.filter((e) => e.type === END_ENTRY).length, 0, "overflow continuation must not write premature END_ENTRY");

	// Same check for user input while busy (!isIdle).
	h.state.idle = false;
	h.emit("input", { text: "steer" });
	h.emit("message_end", { message: { role: "assistant", stopReason: "stop" } });
	h.state.pending = false;
	h.emit("agent_end");
	h.emit("agent_start");
	assert.equal(h.entries.filter((e) => e.type === END_ENTRY).length, 0, "busy-input continuation must not write premature END_ENTRY");
});

test("PE-004 C2: workingStatus clears on tool_execution_end, turn_end, and before_provider_request", (t) => {
	const h = createPhaseHarness(t);
	const toldPhases: Array<string | undefined> = [];
	h.events.on(RUN_PHASE_EVENT, (payload) => {
		const record = payload as { phase?: string } | undefined;
		toldPhases.push(record?.phase);
	});

	h.emit("agent_start");
	h.emit("tool_execution_start", { toolCallId: "tc-1", toolName: "bash", args: { command: "echo hi" } });
	h.events.emit(WORKING_STATUS_EVENT, { sessionId: "ps-w6", message: "Waiting for peer" });
	assert.match(h.render(), /Waiting for peer/);
	assert.equal(toldPhases.at(-1), "peer");

	// Tool ends: workingStatus must clear so prep/api phases and foldPhase are no longer stuck on "peer".
	h.emit("tool_execution_end", { toolCallId: "tc-1", toolName: "bash", isError: false });
	assert.doesNotMatch(h.render(), /Waiting for peer/, "tool_execution_end must clear peer workingStatus");
	assert.notEqual(toldPhases.at(-1), "peer", "foldPhase must leave peer after tool_execution_end");

	// Also verify before_provider_request clears any lingering workingStatus.
	h.events.emit(WORKING_STATUS_EVENT, { sessionId: "ps-w6", message: "Stale wait" });
	assert.match(h.render(), /Stale wait/);
	h.emit("before_provider_request");
	assert.doesNotMatch(h.render(), /Stale wait/, "before_provider_request must clear workingStatus");
});

test("PE-004 C3: suppressed retry indicator with active=false releases topBorder busy lock", (t) => {
	const h = createPhaseHarness(t);
	const peer = new TopBorderLink(h.events, "voice", () => {});
	peer.hello();
	t.after(() => peer.dispose());

	h.emit("agent_start");
	h.showIndicator({
		kind: "retry",
		renderInBorder: () => "⠋ Retrying (1/3) in 4s...",
		renderSpinnerInBorder: () => "⠋",
	});
	assert.equal(peer.peerActive, true);

	// Retried request starts (suppressing retry indicator), then run aborts (active = false, wave = undefined) without clearing indicator.
	h.emit("before_provider_request");
	h.emit("message_end", { message: { role: "assistant", stopReason: "aborted" } });
	h.emit("agent_end");
	h.state.idle = true;
	h.emit("agent_settled");

	assert.equal(peer.peerActive, false, "suppressed retry indicator with active=false must not keep topBorder locked busy");
});

function makeStaticSource(options: { live?: boolean } = {}): SheetSource {
	return {
		title: () => "Test sheet",
		head: () => ["head 1"],
		bodyLabel: () => "output",
		body: () => ["line 1", "line 2"],
		copies: () => [{ label: "copy", key: "c", text: () => "copied text" }],
		keys: () => [{ key: "esc", label: "close" }],
		live: () => options.live === true,
	};
}

test("PE-006 C1: evicting a static Sheet without close() releases compositeOverlays patch", () => {
	const origComposite = function (this: object, lines: string[]): string[] { return lines; };
	const tui: SheetTui & {
		compositeOverlays: (lines: string[], w: number, h: number) => string[];
		renderedOverlayLayouts: unknown[];
	} = {
		requestRender() {},
		terminal: { rows: 20, columns: 60, write() {} },
		compositeOverlays: origComposite,
		renderedOverlayLayouts: [],
	};
	let bounds: unknown = { row: 0, col: 0, width: 60, height: 20 };
	const view = new Sheet(tui, quiet(), makeStaticSource({ live: false }), () => {});
	view.attach({ getBounds: () => bounds });
	assert.notEqual(tui.compositeOverlays, origComposite, "attach should patch compositeOverlays");

	// First draw marks the sheet as drawn on screen.
	view.render(60);

	// Pi evicts the overlay without calling close() or dispose().
	bounds = undefined;
	tui.renderedOverlayLayouts = [];
	tui.compositeOverlays(["base"], 60, 20);

	assert.equal(tui.compositeOverlays, origComposite, "evicting a static Sheet must restore original compositeOverlays");
	assert.equal(view.isOpen(), false);
});

test("PE-006 C2: stepped-aside live Sheet must not self-dispose when render() returns [] and bounds shrink to nothing", (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const beforeSubs = frameSubscribers();
	const tui: SheetTui = {
		requestRender() {},
		terminal: { rows: 20, columns: 60, write() {} },
	};
	let bounds: unknown = { row: 0, col: 0, width: 60, height: 20 };
	const view = new Sheet(tui, quiet(), makeStaticSource({ live: true }), () => {});
	t.after(() => {
		view.dispose();
		t.mock.timers.reset();
	});
	view.attach({ getBounds: () => bounds });
	view.focused = true;
	assert.ok(view.render(60).length > 0);
	assert.equal(frameSubscribers(), beforeSubs + 1);

	// Another prompt takes focus: Sheet steps aside and render returns []. Pi still holds the overlay and reports bounds
	// of height 0; undefined bounds would mean it is gone (tests/band-sheet-eviction.test.ts shows both on Pi's own TUI).
	view.focused = false;
	assert.deepEqual(view.render(60), []);
	bounds = { row: 0, col: 0, width: 60, height: 0 };

	// Frame ticks run while stepped aside: Sheet must NOT dispose itself.
	t.mock.timers.tick(500);
	assert.equal(view.isOpen(), true, "stepped-aside live Sheet must remain open across frame ticks");

	// Focus returns BEFORE async render restores the full height: must not self-dispose on intermediate ticks/isOpen().
	view.focused = true;
	t.mock.timers.tick(200);
	assert.equal(view.isOpen(), true, "returning from stepped_aside must not self-dispose before render restores the full height");

	// Bounds grow back and Sheet renders its full content again.
	bounds = { row: 0, col: 0, width: 60, height: 20 };
	assert.ok(view.render(60).length > 0, "Sheet must resume rendering when focus returns");

	// Stepped aside again, and this time Pi takes the overlay away: no bounds at all.
	view.focused = false;
	bounds = undefined;
	t.mock.timers.tick(200);
	assert.equal(frameSubscribers(), beforeSubs, "a stepped-aside Sheet that Pi took away must stop its timer");
	assert.equal(view.isOpen(), false);
});

test("PE-006 C3: post-close async copy() resolution and rejection must not mutate state or request renders", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	for (const shouldReject of [false, true]) {
		let renderCalls = 0;
		const tui: SheetTui = {
			requestRender() { renderCalls += 1; },
			terminal: { rows: 20, columns: 60, write() {} },
		};
		let settleCopy: ((err?: Error) => void) | undefined;
		const view = new Sheet(tui, quiet(), makeStaticSource({ live: false }), () => {}, {
			copy: () => new Promise<void>((resolve, reject) => {
				settleCopy = (err) => {
					if (err) reject(err);
					else resolve();
				};
			}),
		});
		const beforeSubs = frameSubscribers();
		view.handleInput("c");
		view.requestClose();
		const rendersAtClose = renderCalls;

		settleCopy?.(shouldReject ? new Error("clipboard failed") : undefined);
		for (let i = 0; i < 5; i++) await Promise.resolve();

		assert.equal(renderCalls, rendersAtClose, `post-close copy (${shouldReject ? "reject" : "resolve"}) must not call requestRender`);
		assert.equal(frameSubscribers(), beforeSubs, `post-close copy (${shouldReject ? "reject" : "resolve"}) must not arm frame timer`);
	}
	t.mock.timers.reset();
});

/** Deterministic Mulberry32 PRNG for reproducible randomized event-order property tests. */
function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
}

function pickFrom<T>(rng: () => number, items: readonly T[]): T {
	const value = items[Math.floor(rng() * items.length)];
	if (value === undefined) throw new Error("pickFrom requires a non-empty array");
	return value;
}

test("property (PE-001 & PE-005): randomized shell-jobs park, residual scope reap, stop timeout, and handover invariants", async (t) => {
	const shellJobsMod = (await phaseJiti.import("../extensions/shell-jobs.ts")) as typeof import("../extensions/shell-jobs.ts");
	const idleWidget = () => ({
		attach() {},
		detach() {},
		update() {},
		progressOf: () => undefined,
		isQuiet: () => false,
	});
	t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] });
	t.after(() => {
		shellJobsMod.__testing.disposeAll();
		t.mock.timers.reset();
	});

	for (let seed = 1; seed <= 40; seed++) {
		const rng = mulberry32(seed * 97 + 13);
		const runtime = createRuntime(idleWidget(), `prop${seed}`);
		const sessionToken = {};
		let seq = 0;
		const workClosed = new Map<number, number>();
		const settledSnapshot = new Map<string, { code: number | null; signal: string | null; endedAt: number | null }>();
		const killRequestedIds = new Set<string>();

		for (let step = 0; step < 30; step++) {
			const op = pickFrom(rng, [
				"add_job",
				"stop_timeout",
				"finalize_race",
				"park_and_reclaim",
				"residual_scope",
				"handover_check",
				"tick",
			] as const);

			if (op === "add_job" && runtime.jobs.size < 8) {
				seq += 1;
				const id = `job-${seq}`;
				const pid = 2 ** 22 + seed * 100 + seq;
				const job: Job = {
					id,
					pid,
					pidStart: String(1000 + seq),
					command: `echo ${id}`,
					title: id,
					toolCallId: null,
					cwd: "/tmp",
					logPath: `/tmp/pi-shell-jobs-prop/${id}.log`,
					exitPath: `/tmp/pi-shell-jobs-prop/${id}.exit`,
					startedAt: 1000,
					epoch: runtime.epoch,
					state: "running",
					code: null,
					signal: null,
					endedAt: null,
					claimed: false,
					attempts: 0,
					delivered: false,
					deliveryFailed: false,
					cleanupError: null,
					runtimeId: runtime.runtimeId,
					adopted: rng() < 0.5,
					unverified: true,
				};
				runtime.jobs.set(id, job);
				let resolveFinal: ((j: Job) => void) | undefined;
				const promise = new Promise<Job>((resolve) => { resolveFinal = resolve; });
				runtime.finals.set(id, { promise, resolve: (j) => resolveFinal?.(j) });
			} else if (op === "stop_timeout") {
				const live = [...runtime.jobs.values()].filter((j) => j.state === "running" && j.adopted !== true);
				if (live.length > 0) {
					const target = pickFrom(rng, live);
					killRequestedIds.add(target.id);
					const p = stopJob(runtime, target);
					for (let i = 0; i < 6; i++) await Promise.resolve();
					t.mock.timers.tick(5_000);
					await p;
					const after = runtime.jobs.get(target.id);
					assert.ok(after);
					assert.equal(after.claimed, false, `seed=${seed} step=${step}: stopJob timeout must clear claimed`);
					assert.equal(after.killRequested, true, `seed=${seed} step=${step}: stopJob timeout must preserve killRequested`);
				}
			} else if (op === "finalize_race") {
				const candidates = [...runtime.jobs.values()];
				if (candidates.length > 0) {
					const target = pickFrom(rng, candidates);
					const prev = settledSnapshot.get(target.id);
					await shellJobsMod.__testing.finalize(runtime, target.id, 0, null, { touchGroup: false });
					const nowJob = runtime.jobs.get(target.id);
					assert.ok(nowJob);
					if (prev) {
						assert.equal(nowJob.code, prev.code, `seed=${seed} step=${step}: finalize must not overwrite done code`);
						assert.equal(nowJob.signal, prev.signal, `seed=${seed} step=${step}: finalize must not overwrite done signal`);
						assert.equal(nowJob.endedAt, prev.endedAt, `seed=${seed} step=${step}: finalize must not overwrite done endedAt`);
					} else if (nowJob.state === "done") {
						settledSnapshot.set(target.id, { code: nowJob.code, signal: nowJob.signal, endedAt: nowJob.endedAt });
					}
					if (nowJob.state === "done" && killRequestedIds.has(nowJob.id)) {
						assert.equal(jobOutcome(factsOf(nowJob)), "aborted", `seed=${seed} step=${step}: killed job must remain aborted`);
					}
				}
			} else if (op === "park_and_reclaim") {
				watchAdopted(runtime, async () => {}, () => {});
				parkForReload(sessionToken, runtime, () => {});
				assert.equal(runtime.adoptTimer, null, `seed=${seed} step=${step}: parkForReload must clear adoptTimer`);
				assert.equal(runtime.lifecycle, "parked");
				const reclaimed = takeReload(sessionToken);
				assert.equal(reclaimed, runtime);
				assert.equal(runtime.lifecycle, "active");
			} else if (op === "residual_scope") {
				const pgid = 2 ** 22 + 50_000 + seed * 100 + step;
				workClosed.set(pgid, 0);
				const fakeWork = { close() { workClosed.set(pgid, (workClosed.get(pgid) ?? 0) + 1); } };
				Reflect.apply(rememberScope, undefined, [pgid, `/sys/fs/cgroup/prop-${pgid}`, fakeWork]);
				recordResidual(runtime, pgid, false);
			} else if (op === "handover_check") {
				const savedJobs = [...runtime.jobs.values()].map(toHandoverJob);
				for (const saved of savedJobs) {
					if (saved.state !== "done") {
						assert.equal(saved.claimed, false, `seed=${seed} step=${step}: unfinished handover job must clear claimed`);
					}
				}
				const parsed = parseHandover(JSON.stringify({
					version: 1,
					writtenAt: Date.now(),
					sessionFile: "/sessions/prop.jsonl",
					sessionId: "s1",
					runtimeId: runtime.runtimeId,
					logDir: "/tmp/pi-shell-jobs-prop",
					counter: runtime.counter,
					abandoned: runtime.abandoned,
					jobs: savedJobs,
				}));
				assert.equal(typeof parsed, "object");
				if (typeof parsed !== "string") {
					const adopted = jobsFromHandover(parsed, `next${seed}`, 1);
					for (const job of adopted) {
						if (job.state !== "done") assert.equal(job.claimed, false);
						if (killRequestedIds.has(job.id)) {
							assert.equal(job.killRequested, true);
							assert.equal(jobOutcome(factsOf({ ...job, state: "done", signal: "SIGKILL", code: null })), "aborted");
						}
					}
				}
			} else {
				t.mock.timers.tick(2_000);
				for (const [pgid, count] of workClosed) {
					if (!runtime.residualClaims.has(pgid)) {
						assert.equal(scopeOf(pgid), undefined, `seed=${seed} step=${step}: dropped residual pgid must forget scope`);
						assert.equal(workOf(pgid), undefined, `seed=${seed} step=${step}: dropped residual pgid must forget WorkScope`);
						assert.equal(count, 1, `seed=${seed} step=${step}: dropped residual pgid must close WorkScope once`);
					}
				}
			}
		}

		// Clean up remaining residual timers/scopes for this seed.
		t.mock.timers.tick(3_000);
		for (const [pgid, count] of workClosed) {
			assert.equal(scopeOf(pgid), undefined);
			assert.equal(workOf(pgid), undefined);
			assert.equal(count, 1);
		}
		runtime.released = true;
		registry().runtimes.delete(runtime);
	}
});

test("property (PE-002): randomized auto-update poll/apply/watchdog/reload ordering keeps lifecycle invariants", async (t) => {
	const old = (root: string) => makeSet(root, "1.4.0", "0.29.0");
	const nextPkg = (root: string) => makeSet(root, "1.4.0", "0.30.0");
	const nextPi = (root: string) => makeSet(root, "1.4.1", "0.29.0");

	for (let seed = 1; seed <= 30; seed++) {
		const rng = mulberry32(seed * 131 + 7);
		const isPiUpdate = seed % 2 === 0;
		const h = createAutoUpdateHarness(t, old, isPiUpdate ? nextPi : nextPkg);
		const session = new UpdateSession(h.host);
		session.start("startup");
		if (!isPiUpdate) {
			writeFileSync(join(h.agentDir, "settings.json"), JSON.stringify({ packages: Object.values(nextPkg(h.paths.root).packages).map((r) => r.entry) }));
		}

		let inFlightReload: { resolve: () => void; reject: (err: Error) => void; promise: Promise<void> } | undefined;
		let inFlightPromise: Promise<void> | undefined;
		let stuckCommitted = false;

		for (let step = 0; step < 30; step++) {
			const op = pickFrom(rng, [
				"advance_quiet",
				"activity",
				"poll",
				"apply",
				"settle_reload",
				"advance_watchdog",
				"toggle_session_file",
				"reloaded_start",
			] as const);

			if (op === "advance_quiet") {
				h.clock += QUIET_MS;
			} else if (op === "activity") {
				session.activity();
			} else if (op === "poll") {
				const dispatchesBefore = h.calls.filter((c) => c === "dispatch").length;
				session.poll();
				const dispatchesAfter = h.calls.filter((c) => c === "dispatch").length;
				if (inFlightReload || stuckCommitted) {
					assert.equal(dispatchesAfter, dispatchesBefore, `seed=${seed} step=${step}: poll must not dispatch while applying or stuck`);
				}
			} else if (op === "apply") {
				const startsBefore = h.entries.filter((e) => e.phase === "start").length;
				if (!isPiUpdate) {
					const wasInFlight = inFlightReload !== undefined;
					let startedThisCall = false;
					const p = session.apply({
						reload: () => {
							startedThisCall = true;
							let resolveFn: () => void = () => {};
							let rejectFn: (err: Error) => void = () => {};
							const promise = new Promise<void>((res, rej) => { resolveFn = res; rejectFn = rej; });
							inFlightReload = { resolve: resolveFn, reject: rejectFn, promise };
							return promise;
						},
						shutdown: () => { h.calls.push("shutdown"); },
					});
					if (wasInFlight) {
						await p;
						assert.equal(startedThisCall, false, `seed=${seed} step=${step}: concurrent apply must not start a second reload`);
						assert.equal(h.entries.filter((e) => e.phase === "start").length, startsBefore);
					} else if (startedThisCall) {
						inFlightPromise = p;
					} else {
						await p;
					}
				} else {
					const hasFile = h.sessionFileFn() !== undefined;
					await session.apply({
						reload: async () => {},
						shutdown: () => { h.calls.push("shutdown"); },
					});
					if (!hasFile) {
						assert.equal(h.entries.filter((e) => e.phase === "start").length, startsBefore, `seed=${seed} step=${step}: refused restart must not append phase:start`);
					}
				}
			} else if (op === "settle_reload" && inFlightReload && inFlightPromise) {
				const shouldReject = rng() < 0.3;
				const current = inFlightReload;
				const currentPromise = inFlightPromise;
				inFlightReload = undefined;
				inFlightPromise = undefined;
				if (shouldReject) {
					current.reject(new Error("reload failed"));
					await assert.rejects(currentPromise, /reload failed/);
				} else {
					current.resolve();
					await currentPromise;
				}
			} else if (op === "advance_watchdog" && inFlightReload) {
				advanceTimeouts(h, RELOAD_STUCK_MS);
				if (h.calls.includes("shutdown")) stuckCommitted = true;
			} else if (op === "toggle_session_file") {
				const valid = rng() < 0.5;
				h.sessionFileFn = () => (valid ? "/sessions/w6-au.jsonl" : undefined);
			} else if (op === "reloaded_start" && stuckCommitted && !isPiUpdate) {
				const doneBefore = h.entries.filter((e) => e.phase === "done").length;
				const liveBefore = h.intervals.filter((i) => i.live).length;
				const target = nextPkg(h.paths.root);
				const reloaded = new UpdateSession({
					...h.host,
					piVersion: target.pi.version,
					piDir: target.pi.dir,
					extrasVersion: target.packages["npm-pi-extras"]?.id ?? "0.30.0",
				});
				reloaded.start("reload");
				assert.equal(h.entries.filter((e) => e.phase === "done").length, doneBefore, `seed=${seed} step=${step}: reloaded session during stuck restart must not append done`);
				assert.equal(h.intervals.filter((i) => i.live).length, liveBefore, `seed=${seed} step=${step}: reloaded session during stuck restart must not arm timers`);
			}
		}

		if (inFlightReload && inFlightPromise) {
			inFlightReload.resolve();
			await inFlightPromise;
		}
		session.stop("quit");
	}
});

test("property (PE-003): randomized usage-guard warnings, resets, overlapping polls, and model switches keep invariants", async (t) => {
	for (let seed = 1; seed <= 30; seed++) {
		const rng = mulberry32(seed * 193 + 29);
		let pendingRefresh: (() => void) | undefined;
		let refreshCalls = 0;
		const h = createUsageHarness(t, {
			refresher: async () => {
				refreshCalls += 1;
				if (rng() < 0.5) {
					await new Promise<void>((resolve) => { pendingRefresh = resolve; });
				}
			},
			pollBudgetMs: 10_000,
		});
		await h.fire("session_start");
		let cycleReset: number | undefined = rng() < 0.5 ? undefined : h.clock.now + 3_600_000;
		let cycleId = 1;
		const band90ByCycle = new Map<number, number>();
		let overlapTurnEnd: Promise<unknown> | undefined;

		for (let step = 0; step < 35; step++) {
			const op = pickFrom(rng, [
				"approx_exhausted",
				"exact_reading",
				"populate_reset",
				"new_cycle",
				"context_request",
				"reject_and_turn_end",
				"steered_overlap",
				"switch_and_end_run",
			] as const);

			if (op === "approx_exhausted") {
				h.store.set("anthropic", {
					entries: [{ label: "5h", key: "five_hour", usedPct: 60, exhausted: true, approximate: true, ...(cycleReset !== undefined ? { resetMs: cycleReset } : {}), sampledMs: h.clock.now }],
					atMs: h.clock.now,
					source: "poll",
				});
			} else if (op === "exact_reading") {
				const pct = pickFrom(rng, [20, 85, 91, 96] as const);
				h.store.set("anthropic", {
					entries: [{ label: "5h", key: "five_hour", usedPct: pct, exhausted: false, ...(cycleReset !== undefined ? { resetMs: cycleReset } : {}), sampledMs: h.clock.now }],
					atMs: h.clock.now,
					source: "poll",
				});
			} else if (op === "populate_reset" && cycleReset === undefined) {
				cycleReset = h.clock.now + 3_600_000;
				const prev = h.store.get("anthropic")?.entries[0];
				if (prev) {
					h.store.set("anthropic", {
						entries: [{ ...prev, resetMs: cycleReset, sampledMs: h.clock.now }],
						atMs: h.clock.now,
						source: "poll",
					});
				}
			} else if (op === "new_cycle") {
				if (overlapTurnEnd && pendingRefresh) {
					const release = pendingRefresh;
					pendingRefresh = undefined;
					release();
					await overlapTurnEnd;
					overlapTurnEnd = undefined;
				}
				const base = cycleReset ?? h.clock.now + 3_600_000;
				h.clock.now = base + 60_000;
				cycleId += 1;
				cycleReset = h.clock.now + 5 * 3_600_000;
				h.store.set("anthropic", {
					entries: [{ label: "5h", key: "five_hour", usedPct: 10, exhausted: false, resetMs: cycleReset, sampledMs: h.clock.now }],
					atMs: h.clock.now,
					source: "poll",
				});
			} else if (op === "context_request") {
				h.ctx.model = { provider: "anthropic", id: "claude-sonnet-4" };
				const notices = await h.request();
				const entry = h.store.get("anthropic")?.entries[0];
				for (const n of notices) {
					if (n.details?.reason === "band" && n.details?.threshold === 90) {
						band90ByCycle.set(cycleId, (band90ByCycle.get(cycleId) ?? 0) + 1);
						// In the same cycle without a granted reset, 90% must not fire twice simply because resetMs appeared.
						if ((entry?.usedPct ?? 0) >= 90 && !overlapTurnEnd) {
							assert.ok((band90ByCycle.get(cycleId) ?? 0) <= 3);
						}
					}
				}
			} else if (op === "reject_and_turn_end" && !overlapTurnEnd) {
				h.ctx.model = { provider: "anthropic", id: "claude-sonnet-4" };
				await h.fire("message_end", {
					message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4", stopReason: "error", errorMessage: '{"error":{"type":"rate_limit_error","retry_after":7200}}' },
				});
				overlapTurnEnd = h.fire("turn_end", { toolResults: [] });
				for (let i = 0; i < 4; i++) await Promise.resolve();
				if (!pendingRefresh) {
					await overlapTurnEnd;
					overlapTurnEnd = undefined;
				}
			} else if (op === "steered_overlap" && overlapTurnEnd && pendingRefresh) {
				const sentBefore = h.sent.length;
				h.store.set("anthropic", {
					entries: [{ label: "5h", key: "five_hour", usedPct: 92, exhausted: false, ...(cycleReset !== undefined ? { resetMs: cycleReset } : {}), sampledMs: h.clock.now }],
					atMs: h.clock.now,
					source: "poll",
				});
				const steered = await h.request();
				const release = pendingRefresh;
				pendingRefresh = undefined;
				release();
				await overlapTurnEnd;
				overlapTurnEnd = undefined;
				// If steered turn queued a band notice, overlapping showRejected must NOT have flushed it.
				if (steered.some((n) => n.details?.reason === "band")) {
					const newlyFlushedBands = h.sent.slice(sentBefore).filter((m) => m.details?.reason === "band");
					assert.equal(newlyFlushedBands.length, 0, `seed=${seed} step=${step}: showRejected must not flush steered turn's band notice`);
				}
				await h.fire("turn_end", { toolResults: [] });
			} else if (op === "switch_and_end_run" && !overlapTurnEnd) {
				h.ctx.model = { provider: "anthropic", id: "claude-sonnet-4" };
				await h.fire("message_end", {
					message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4", stopReason: "error", errorMessage: '{"error":{"type":"rate_limit_error","retry_after":7200}}' },
				});
				h.ctx.model = { provider: "opencode-go", id: "glm-5.3" };
				await h.fire("agent_end", { messages: [] });
				const pollsBefore = refreshCalls;
				h.ctx.model = { provider: "anthropic", id: "claude-sonnet-4" };
				await h.fire("message_end", {
					message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4", stopReason: "stop" },
				});
				await h.fire("turn_end", { toolResults: [] });
				assert.equal(refreshCalls, pollsBefore, `seed=${seed} step=${step}: cleared run rejection must not poll on later healthy turn`);
			}
		}

		if (overlapTurnEnd && pendingRefresh) {
			const release = pendingRefresh;
			pendingRefresh = undefined;
			release();
			await overlapTurnEnd;
		}
	}
});

test("property (PE-004): randomized phase-spinner event orders maintain continuation, peer override, and topBorder invariants", async (t) => {
	for (let seed = 1; seed <= 35; seed++) {
		const rng = mulberry32(seed * 257 + 41);
		const h = createPhaseHarness(t);
		const peer = new TopBorderLink(h.events, "voice", () => {});
		peer.hello();
		const toldPhases: Array<string | undefined> = [];
		h.events.on(RUN_PHASE_EVENT, (payload) => {
			toldPhases.push((payload as { phase?: string } | undefined)?.phase);
		});

		let active = false;
		let reachedEnd = false;
		let mustContinue = false;
		const openToolIds: string[] = [];
		let retrySuppressed = false;
		let hasIndicator = false;
		let waveActive = false;

		for (let step = 0; step < 45; step++) {
			const op = pickFrom(rng, [
				"agent_start",
				"busy_input",
				"overflow_compact",
				"before_request",
				"tool_start",
				"tool_end",
				"peer_status",
				"show_retry",
				"clear_indicator",
				"turn_end",
				"agent_end_stop",
				"agent_end_aborted",
			] as const);

			if (op === "agent_start") {
				const endsBefore = h.entries.filter((e) => e.type === END_ENTRY).length;
				h.emit("agent_start");
				const endsAfter = h.entries.filter((e) => e.type === END_ENTRY).length;
				if (active && reachedEnd && mustContinue) {
					assert.equal(endsAfter, endsBefore, `seed=${seed} step=${step}: continuationPending must prevent premature END_ENTRY`);
				}
				active = true;
				reachedEnd = false;
				mustContinue = false;
				openToolIds.length = 0;
				waveActive = false;
			} else if (op === "busy_input" && active) {
				h.state.idle = false;
				h.emit("input", { text: "follow up" });
				mustContinue = true;
				waveActive = false;
			} else if (op === "overflow_compact" && active) {
				h.emit("session_before_compact", { reason: "overflow" });
				mustContinue = true;
			} else if (op === "before_request" && active) {
				h.emit("before_provider_request");
				if (hasIndicator) retrySuppressed = true;
				assert.doesNotMatch(h.render(), /Peer wait label/, `seed=${seed} step=${step}: before_provider_request must clear peer override`);
			} else if (op === "tool_start" && active) {
				const toolId = `tc-${step}`;
				openToolIds.push(toolId);
				h.emit("tool_execution_start", { toolCallId: toolId, toolName: "bash", args: { command: "true" } });
			} else if (op === "tool_end" && active && openToolIds.length > 0) {
				const toolId = openToolIds.pop();
				h.emit("tool_execution_end", { toolCallId: toolId, toolName: "bash", isError: false });
				if (openToolIds.length === 0) {
					assert.doesNotMatch(h.render(), /Peer wait label/, `seed=${seed} step=${step}: tool_execution_end must clear peer override`);
				}
			} else if (op === "peer_status" && active) {
				h.events.emit(WORKING_STATUS_EVENT, { sessionId: "ps-w6", message: "Peer wait label" });
			} else if (op === "show_retry") {
				h.showIndicator({
					kind: "retry",
					renderInBorder: () => "⠋ Retrying (1/3) in 4s...",
					renderSpinnerInBorder: () => "⠋",
				});
				hasIndicator = true;
				retrySuppressed = false;
				waveActive = false;
			} else if (op === "clear_indicator") {
				h.showIndicator(undefined);
				await Promise.resolve();
				hasIndicator = false;
				retrySuppressed = false;
			} else if (op === "turn_end" && active) {
				h.emit("turn_end");
				if (openToolIds.length === 0) {
					assert.doesNotMatch(h.render(), /Peer wait label/, `seed=${seed} step=${step}: turn_end must clear peer override`);
				}
			} else if (op === "agent_end_stop" && active) {
				h.state.pending = false;
				h.emit("message_end", { message: { role: "assistant", stopReason: "stop" } });
				h.emit("agent_end");
				reachedEnd = true;
			} else if (op === "agent_end_aborted" && active) {
				h.state.pending = false;
				h.emit("message_end", { message: { role: "assistant", stopReason: "aborted" } });
				h.emit("agent_end");
				active = false;
				reachedEnd = false;
				mustContinue = false;
				openToolIds.length = 0;
				waveActive = false;
				if (!hasIndicator || retrySuppressed) {
					assert.equal(peer.peerActive, false, `seed=${seed} step=${step}: aborted idle run with suppressed/absent retry must release topBorder`);
				}
			}

			if (!active && !waveActive && (!hasIndicator || retrySuppressed)) {
				assert.equal(peer.peerActive, false, `seed=${seed} step=${step}: idle state with no active indicator must not hold topBorder`);
			}
		}
		peer.dispose();
	}
});

test("property (PE-006): randomized Sheet focus, eviction, frame ticks, and async copy preserve lifecycle invariants", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	t.after(() => t.mock.timers.reset());

	for (let seed = 1; seed <= 40; seed++) {
		const rng = mulberry32(seed * 311 + 53);
		const origComposite = function (this: object, lines: string[]): string[] { return lines; };
		let renderCalls = 0;
		const tui: SheetTui & {
			compositeOverlays: (lines: string[], w: number, h: number) => string[];
			renderedOverlayLayouts: unknown[];
		} = {
			requestRender() { renderCalls += 1; },
			terminal: { rows: 20, columns: 60, write() {} },
			compositeOverlays: origComposite,
			renderedOverlayLayouts: [],
		};
		const isLive = rng() < 0.5;
		let bounds: unknown = { row: 0, col: 0, width: 60, height: 20 };
		const pendingCopies: Array<(err?: Error) => void> = [];
		const beforeSubs = frameSubscribers();
		const view = new Sheet(tui, quiet(), makeStaticSource({ live: isLive }), () => {}, {
			copy: () => new Promise<void>((resolve, reject) => {
				pendingCopies.push((err) => {
					if (err) reject(err);
					else resolve();
				});
			}),
		});

		let attached = false;
		let closed = false;
		let drawn = false;
		let hadKeys = false;
		let hasKeys = false;

		for (let step = 0; step < 35; step++) {
			const op = pickFrom(rng, [
				"attach",
				"focus_on",
				"focus_off",
				"render",
				"drop_bounds",
				"restore_bounds",
				"composite",
				"tick",
				"start_copy",
				"settle_copy",
				"close",
			] as const);

			const steppedAside = !closed && hadKeys && !hasKeys;
			// Pi drops an overlay's bounds only when it takes the overlay away, whoever has the keyboard then.
			const evicted: boolean = !closed && attached && drawn && bounds === undefined;

			if (op === "attach" && !attached) {
				view.attach({ getBounds: () => bounds });
				if (!closed) attached = true;
			} else if (op === "focus_on") {
				const before = renderCalls;
				view.focused = true;
				if (closed) {
					assert.equal(renderCalls, before, `seed=${seed} step=${step}: focused=true after close must not request render`);
				} else {
					hadKeys = true;
					hasKeys = true;
				}
			} else if (op === "focus_off") {
				const before = renderCalls;
				view.focused = false;
				if (closed) {
					assert.equal(renderCalls, before, `seed=${seed} step=${step}: focused=false after close must not request render`);
				} else {
					hasKeys = false;
				}
			} else if (op === "render") {
				const lines = view.render(60);
				if (!closed) drawn = true;
				if (closed || steppedAside) {
					assert.deepEqual(lines, [], `seed=${seed} step=${step}: closed or stepped-aside sheet must render []`);
				} else {
					assert.ok(lines.length > 0);
				}
			} else if (op === "drop_bounds") {
				bounds = undefined;
			} else if (op === "restore_bounds") {
				bounds = { row: 0, col: 0, width: 60, height: 20 };
			} else if (op === "composite") {
				assert.equal(view.isEvicted(), evicted, `seed=${seed} step=${step}: evicted exactly when Pi dropped its bounds`);
				tui.compositeOverlays(["base"], 60, 20);
				if (evicted) {
					closed = true;
					assert.equal(tui.compositeOverlays, origComposite, `seed=${seed} step=${step}: composite eviction must restore compositeOverlays`);
				}
			} else if (op === "tick") {
				t.mock.timers.tick(200);
				if (evicted && isLive) assert.equal(frameSubscribers(), beforeSubs, `seed=${seed} step=${step}: a tick must stop an evicted live sheet`);
				if (evicted) {
					assert.equal(view.isOpen(), false, `seed=${seed} step=${step}: an evicted sheet, stepped aside or not, must not count as open`);
					closed = true;
					assert.equal(tui.compositeOverlays, origComposite);
				} else if (steppedAside) {
					assert.equal(view.isOpen(), true, `seed=${seed} step=${step}: stepped-aside sheet must not self-dispose on tick`);
				}
			} else if (op === "start_copy") {
				view.handleInput("c");
			} else if (op === "settle_copy" && pendingCopies.length > 0) {
				const settle = pendingCopies.shift();
				const before = renderCalls;
				settle?.(rng() < 0.5 ? new Error("no clip") : undefined);
				for (let i = 0; i < 4; i++) await Promise.resolve();
				if (closed) {
					assert.equal(renderCalls, before, `seed=${seed} step=${step}: post-close copy settlement must not request render`);
					assert.equal(frameSubscribers(), beforeSubs, `seed=${seed} step=${step}: post-close copy settlement must not arm frames`);
				}
			} else if (op === "close") {
				view.requestClose();
				closed = true;
				assert.equal(tui.compositeOverlays, origComposite, `seed=${seed} step=${step}: close must restore compositeOverlays`);
				assert.equal(frameSubscribers(), beforeSubs, `seed=${seed} step=${step}: close must stop frame timer`);
			}
		}

		// Final teardown and drain of any remaining copy promises.
		view.dispose();
		const rendersAtEnd = renderCalls;
		while (pendingCopies.length > 0) {
			pendingCopies.shift()?.();
			for (let i = 0; i < 4; i++) await Promise.resolve();
		}
		assert.equal(renderCalls, rendersAtEnd);
		assert.equal(tui.compositeOverlays, origComposite);
		assert.equal(frameSubscribers(), beforeSubs);
	}
});
