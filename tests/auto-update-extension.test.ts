/**
 * The auto-update extension with a fake Pi: what it registers, that it writes
 * nothing for a user who never enabled it, and `/pi-extras update`.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getPackageDir, VERSION } from "@earendil-works/pi-coding-agent";
import autoUpdate, { reloadFailureText } from "../extensions/auto-update.ts";
import { processReloadGuard } from "../lib/auto-update/reload-guard.ts";
import { markChildSession } from "../lib/child-session.ts";
import { writeConfig } from "../lib/auto-update/config.ts";
import { QUIET_MS } from "../lib/auto-update/adopt.ts";
import { UPDATE_HOLD_EVENT, UPDATE_HOLD_REQUEST_EVENT } from "../lib/auto-update/hold.ts";
import { flipPiCurrent } from "../lib/auto-update/switch.ts";
import { launcherEnv } from "../lib/auto-update/launcher-env.ts";
import { storePaths } from "../lib/auto-update/paths.ts";
import { APPLY_COMMAND, POLL_MS, UPDATE_ENTRY } from "../lib/auto-update/session.ts";
import { emptyState, writeState } from "../lib/auto-update/state.ts";
import { subcommand } from "../lib/pi-extras-command.ts";
import { removeTree } from "./support/auto-update-fixtures.ts";

function machine(t: test.TestContext) {
	const root = mkdtempSync(join(tmpdir(), "au-ext-"));
	const saved = { agent: process.env.PI_CODING_AGENT_DIR, store: process.env.PI_EXTRAS_UPDATE_STORE, smoke: process.env.PI_EXTRAS_UPDATE_SMOKE };
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_EXTRAS_UPDATE_STORE = join(root, "store");
	delete process.env.PI_EXTRAS_UPDATE_SMOKE;
	t.after(() => {
		for (const [key, value] of [["PI_CODING_AGENT_DIR", saved.agent], ["PI_EXTRAS_UPDATE_STORE", saved.store], ["PI_EXTRAS_UPDATE_SMOKE", saved.smoke]] as const) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		removeTree(root);
	});
	return { root, agentDir, paths: storePaths(join(root, "store")) };
}

function fakePi(options: { mode?: string; child?: boolean } = {}) {
	const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const renderers = new Map<string, unknown>();
	const notices: [string, string][] = [];
	const statuses: [string, string | undefined][] = [];
	const widgets = new Map<string, unknown>();
	const sessionManager = { getSessionId: () => "s1", getSessionFile: () => "/s/a.jsonl", getBranch: () => [] };
	if (options.child) markChildSession(sessionManager);
	const ctx = {
		mode: options.mode ?? "tui", sessionManager, isIdle: () => true, hasPendingMessages: () => false,
		ui: { notify: (text: string, level: string) => notices.push([text, level]), setStatus: (key: string, text: string | undefined) => statuses.push([key, text]), getEditorText: () => "", setWidget: (key: string, value: unknown) => (value === undefined ? widgets.delete(key) : widgets.set(key, value)) },
	};
	const pi = {
		on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
		registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) => commands.set(name, command),
		registerEntryRenderer: (type: string, renderer: unknown) => renderers.set(type, renderer),
		appendEntry: () => {},
		sendUserMessage: () => {},
		getAllTools: () => [],
		getCommands: () => [],
		events: { on: () => {}, emit: () => {} },
	};
	return {
		pi, ctx, commands, renderers, notices, statuses, handlers, widgets,
		emit: (name: string, event: Record<string, unknown>) => (handlers.get(name) ?? []).forEach((handler) => handler({ type: name, ...event }, ctx)),
	};
}

test("in the smoke test's Pi the extension only checks folded mode: no command, lease or store", (t) => {
	const m = machine(t);
	process.env.PI_EXTRAS_UPDATE_SMOKE = "1";
	const fake = fakePi();
	autoUpdate(fake.pi as never);
	assert.deepEqual([...fake.handlers.keys()], ["session_start"]);
	assert.equal(fake.commands.size, 0);
	fake.emit("session_start", { reason: "startup" });
	assert.equal(existsSync(m.paths.root), false, "no store, no lease");
	assert.deepEqual(fake.notices, []);
});

test("a user who never enabled it gets no files; /pi-extras update says how to turn it on", async (t) => {
	const m = machine(t);
	const fake = fakePi();
	autoUpdate(fake.pi as never);
	assert.ok(fake.commands.has(APPLY_COMMAND));
	assert.ok(fake.renderers.has(UPDATE_ENTRY));
	fake.emit("session_start", { reason: "startup" });
	assert.equal(existsSync(m.paths.root), false, "no store, no lease");
	await subcommand("update")!.handler("", fake.ctx as never);
	assert.match(fake.notices.at(-1)![0], /Auto-update: off\nTo turn it on, run: node .*\/lib\/auto-update\/cli\.ts enable$/);
	await subcommand("update")!.handler("now", fake.ctx as never);
	assert.match(fake.notices.at(-1)![0], /^Auto-update is off\./);
	assert.equal(fake.notices.at(-1)![1], "warning");
	await subcommand("update")!.handler("enable", fake.ctx as never);
	assert.match(fake.notices.at(-1)![0], /^Run this command in a shell: node .*cli\.ts enable$/);
	fake.emit("session_shutdown", { reason: "quit" });
	assert.equal(subcommand("update"), undefined, "a shutdown removes the subcommand; the next load adds it again");
});

test("with the store in use, a main session leases and a subagent session does not; pause and resume", async (t) => {
	const m = machine(t);
	const set = { pi: { version: "1.4.0", dir: join(m.paths.root, "pi", "1.4.0") }, packages: {} };
	mkdirSync(m.paths.root, { recursive: true });
	writeState(m.paths.state, { ...emptyState(), current: set, lastCheck: Date.now() });
	writeConfig(m.agentDir, { enabled: true });
	const fake = fakePi({ mode: "print" });
	autoUpdate(fake.pi as never);
	fake.emit("session_start", { reason: "startup" });
	assert.equal(readdirSync(m.paths.leases).length, 1, "print mode leases too, but runs no timers");
	const before = subcommand("update");
	const child = fakePi({ child: true });
	autoUpdate(child.pi as never);
	child.emit("session_start", { reason: "startup" });
	assert.equal(readdirSync(m.paths.leases).length, 1, "a subagent shares its parent's process and lease");
	child.emit("session_shutdown", { reason: "quit" });
	assert.equal(subcommand("update"), before, "a subagent's runtime neither takes nor removes main's /pi-extras update");
	assert.equal(readdirSync(m.paths.leases).length, 1, "the subagent's quit keeps main's lease");
	await subcommand("update")!.handler("pause", fake.ctx as never);
	assert.equal(JSON.parse(readFileSync(join(m.agentDir, "pi-extras.json"), "utf8")).autoUpdate.paused, true);
	await subcommand("update")!.handler("", fake.ctx as never);
	assert.match(fake.notices.at(-1)![0], /^Auto-update: on, paused/);
	await subcommand("update")!.handler("resume", fake.ctx as never);
	assert.equal(JSON.parse(readFileSync(join(m.agentDir, "pi-extras.json"), "utf8")).autoUpdate.paused, false);
	await subcommand("update")!.handler("rollback", fake.ctx as never);
	assert.match(fake.notices.at(-1)![0], /no previous set/);
	fake.emit("session_shutdown", { reason: "quit" });
	assert.equal(readdirSync(m.paths.leases).length, 0);
});

test("in the TUI a zero-row widget gives the session the terminal UI, to see open selectors; it goes at shutdown", (t) => {
	const m = machine(t);
	mkdirSync(m.paths.root, { recursive: true });
	writeState(m.paths.state, { ...emptyState(), current: { pi: { version: "1.4.0", dir: join(m.paths.root, "pi", "1.4.0") }, packages: {} }, lastCheck: Date.now() });
	writeConfig(m.agentDir, { enabled: true });
	const fake = fakePi();
	autoUpdate(fake.pi as never);
	fake.emit("session_start", { reason: "startup" });
	const factory = [...fake.widgets.values()][0] as (tui: unknown) => { render: (width: number) => string[] };
	assert.equal(typeof factory, "function");
	assert.deepEqual(factory({ hasOverlay: () => false, getFocusedComponent: () => null }).render(80), []);
	fake.emit("session_shutdown", { reason: "quit" });
	assert.equal(fake.widgets.size, 0);
	const rpc = fakePi({ mode: "rpc" });
	autoUpdate(rpc.pi as never);
	rpc.emit("session_start", { reason: "startup" });
	assert.equal(rpc.widgets.size, 0, "no terminal UI in RPC mode");
	rpc.emit("session_shutdown", { reason: "quit" });
});

test("the launcher's variables leave process.env at load, so no child of Pi inherits the restart token; a reload still has them", (t) => {
	machine(t);
	const slot = Symbol.for("pi-extras.auto-update.launcher-env.v1");
	delete (globalThis as Record<symbol, unknown>)[slot];
	t.after(() => delete (globalThis as Record<symbol, unknown>)[slot]);
	const vars = { PI_EXTRAS_RESTART_TOKEN: "tok9", PI_EXTRAS_LAUNCHER_PID: String(process.ppid), PI_EXTRAS_RESTART_COUNT: "2", PI_EXTRAS_RESTART_TARGET: "T1" };
	Object.assign(process.env, vars);
	t.after(() => {
		for (const key of Object.keys(vars)) delete process.env[key];
	});
	autoUpdate(fakePi().pi as never);
	for (const key of Object.keys(vars)) assert.equal(process.env[key], undefined, key);
	const seen = execFileSync("sh", ["-c", 'printf "%s %s %s %s" "${PI_EXTRAS_RESTART_TOKEN-unset}" "${PI_EXTRAS_LAUNCHER_PID-unset}" "${PI_EXTRAS_RESTART_COUNT-unset}" "${PI_EXTRAS_RESTART_TARGET-unset}"'], { encoding: "utf8" });
	assert.equal(seen, "unset unset unset unset", "a bash tool, an MCP server or a shell job started by Pi");
	// A reload loads the module again with the variables gone: the values come from the process slot.
	autoUpdate(fakePi().pi as never);
	assert.deepEqual(launcherEnv(process.env), { token: "tok9", launchedByLauncher: true, restarted: { count: 2, target: "T1" } });
});

test("an error that the reload guard caught reaches the main session as a warning; a subagent's session does not take the notices over", (t) => {
	const m = machine(t);
	const guard = processReloadGuard();
	// node:test fails a test on each unhandled rejection: its listeners stay off while this test emits fake ones.
	const runner = process.listeners("unhandledRejection");
	process.removeAllListeners("unhandledRejection");
	t.after(() => {
		guard.setReporter(undefined);
		guard.disarm();
		for (const listener of runner) process.on("unhandledRejection", listener);
	});
	// Caught during the reload, before the new module's session started.
	guard.arm(60_000, () => {});
	process.emit("unhandledRejection", new TypeError("(0 , _config.b) is not a function"), Promise.resolve());
	const main = fakePi();
	autoUpdate(main.pi as never);
	main.emit("session_start", { reason: "reload" });
	const warning = reloadFailureText("TypeError: (0 , _config.b) is not a function");
	assert.deepEqual(main.notices, [[warning, "warning"]]);
	assert.match(readFileSync(join(m.agentDir, "pi-extras.log"), "utf8"), /extension error after the update reload: TypeError/);
	const child = fakePi({ child: true });
	autoUpdate(child.pi as never);
	child.emit("session_start", { reason: "startup" });
	child.emit("session_shutdown", { reason: "quit" });
	process.emit("unhandledRejection", new Error("later"), Promise.resolve());
	assert.equal(main.notices.length, 2, "the main session still reports after a subagent's session ended");
	assert.equal(child.notices.length, 0);
	main.emit("session_shutdown", { reason: "reload" });
	process.emit("unhandledRejection", new Error("after shutdown"), Promise.resolve());
	assert.equal(main.notices.length, 2, "a stale context gets nothing");
});

test("a hold from another extension keeps the session where it is; the quiet time starts when it ends", (t) => {
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_800_000_000_000 });
	const m = machine(t);
	mkdirSync(m.paths.root, { recursive: true });
	// Resolved, as the updater's CLI has it: macOS has its temp folder behind a link.
	const store = storePaths(realpathSync(m.paths.root));
	const dir = store.releaseDir("npm-pi-extras", "99.0.0");
	const entry = join(dir, "node_modules", "pi-extras");
	const current = { pi: { version: VERSION, dir: realpathSync(getPackageDir()) }, packages: { "npm-pi-extras": { origin: "npm:pi-extras", id: "99.0.0", dir, entry, label: "pi-extras 99.0.0" } } };
	mkdirSync(entry, { recursive: true });
	flipPiCurrent(store, current.pi.dir);
	writeState(store.state, { ...emptyState(), current, lastCheck: Date.now() });
	// A check that comes due would start a real updater process.
	writeConfig(m.agentDir, { enabled: true, intervalMinutes: 24 * 60 });
	const settings = join(m.agentDir, "settings.json");
	writeFileSync(settings, JSON.stringify({ packages: [] }));
	const fake = fakePi();
	const handlers = new Map<string, (data: unknown) => void>();
	const requests: unknown[] = [];
	const commands: string[] = [];
	const hold = (waitsFor?: string) => handlers.get(UPDATE_HOLD_EVENT)!({ sessionId: "s1", source: "agy", waitsFor });
	const events = {
		on: (name: string, handler: (data: unknown) => void) => handlers.set(name, handler),
		// The other extension is busy already: it answers the request.
		emit: (name: string, data: unknown) => {
			if (name !== UPDATE_HOLD_REQUEST_EVENT) return;
			requests.push(data);
			hold("Antigravity's work");
		},
	};
	autoUpdate({ ...fake.pi, events, sendUserMessage: (text: string) => commands.push(text) } as never);
	fake.emit("session_start", { reason: "startup" });
	writeFileSync(settings, JSON.stringify({ packages: [entry] }));
	assert.deepEqual(requests, [{ sessionId: "s1" }]);
	t.mock.timers.tick(5 * 60_000);
	assert.deepEqual(commands, [], "held");
	hold();
	t.mock.timers.tick(QUIET_MS - 1_000);
	assert.deepEqual(commands, [], "the session was quiet for less than 30 s");
	t.mock.timers.tick(20_000);
	assert.equal(commands[0], `/${APPLY_COMMAND}`);
	// Here, not in t.after: it writes to the folder that machine() removes there.
	fake.emit("session_shutdown", { reason: "quit" });
});

test("cancelled compaction without session_compact clears via idle transition, signal abort, agent_start, input, and watchdog", (t) => {
	const COMPACT_MAX_MS = 10 * 60_000;
	for (const mode of ["idle-transition", "signal-abort", "agent-start", "input", "watchdog"] as const) {
		t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_800_000_000_000 });
		const m = machine(t);
		mkdirSync(m.paths.root, { recursive: true });
		const store = storePaths(realpathSync(m.paths.root));
		const dir = store.releaseDir("npm-pi-extras", "99.0.0");
		const entry = join(dir, "node_modules", "pi-extras");
		const current = { pi: { version: VERSION, dir: realpathSync(getPackageDir()) }, packages: { "npm-pi-extras": { origin: "npm:pi-extras", id: "99.0.0", dir, entry, label: "pi-extras 99.0.0" } } };
		mkdirSync(entry, { recursive: true });
		flipPiCurrent(store, current.pi.dir);
		writeState(store.state, { ...emptyState(), current, lastCheck: Date.now() });
		writeConfig(m.agentDir, { enabled: true, intervalMinutes: 24 * 60 });
		const settings = join(m.agentDir, "settings.json");
		writeFileSync(settings, JSON.stringify({ packages: [] }));
		let idle = mode !== "idle-transition";
		const fake = fakePi();
		fake.ctx.isIdle = () => idle;
		const commands: string[] = [];
		autoUpdate({ ...fake.pi, sendUserMessage: (text: string) => commands.push(text) } as never);
		fake.emit("session_start", { reason: "startup" });
		writeFileSync(settings, JSON.stringify({ packages: [entry] }));
		const ac = new AbortController();
		fake.emit("session_before_compact", { reason: "threshold", signal: ac.signal });
		// Still compacting: reload must wait.
		t.mock.timers.tick(QUIET_MS + 20_000);
		assert.deepEqual(commands, [], `${mode}: blocked while compacting`);
		if (mode === "idle-transition") {
			idle = true;
			t.mock.timers.tick(QUIET_MS + 20_000);
		} else if (mode === "signal-abort") {
			ac.abort();
			t.mock.timers.tick(QUIET_MS + 20_000);
		} else if (mode === "agent-start") {
			fake.emit("agent_start", {});
			t.mock.timers.tick(QUIET_MS + 20_000);
		} else if (mode === "input") {
			fake.emit("input", { text: "hi", source: "interactive" });
			t.mock.timers.tick(QUIET_MS + 20_000);
		} else {
			t.mock.timers.tick(COMPACT_MAX_MS + QUIET_MS + 20_000);
		}
		assert.equal(commands[0], `/${APPLY_COMMAND}`, `${mode}: pending reload must dispatch after cancelled compaction recovers`);
		fake.emit("session_shutdown", { reason: "quit" });
		t.mock.timers.reset();
	}
});

test("non-queued input while busy (isIdle() === false) keeps active compaction", (t) => {
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_800_000_000_000 });
	const m = machine(t);
	mkdirSync(m.paths.root, { recursive: true });
	const store = storePaths(realpathSync(m.paths.root));
	const dir = store.releaseDir("npm-pi-extras", "99.0.0");
	const entry = join(dir, "node_modules", "pi-extras");
	const current = { pi: { version: VERSION, dir: realpathSync(getPackageDir()) }, packages: { "npm-pi-extras": { origin: "npm:pi-extras", id: "99.0.0", dir, entry, label: "pi-extras 99.0.0" } } };
	mkdirSync(entry, { recursive: true });
	flipPiCurrent(store, current.pi.dir);
	writeState(store.state, { ...emptyState(), current, lastCheck: Date.now() });
	writeConfig(m.agentDir, { enabled: true, intervalMinutes: 24 * 60 });
	const settings = join(m.agentDir, "settings.json");
	writeFileSync(settings, JSON.stringify({ packages: [] }));
	let idle = true;
	const fake = fakePi();
	fake.ctx.isIdle = () => idle;
	const commands: string[] = [];
	autoUpdate({ ...fake.pi, sendUserMessage: (text: string) => commands.push(text) } as never);
	fake.emit("session_start", { reason: "startup" });
	writeFileSync(settings, JSON.stringify({ packages: [entry] }));
	fake.emit("session_before_compact", { reason: "manual", signal: new AbortController().signal });
	idle = false;
	fake.emit("input", { text: "/usage", source: "interactive" });
	idle = true;
	t.mock.timers.tick(QUIET_MS + 20_000);
	assert.deepEqual(commands, [], "busy input without streamingBehavior must keep active compaction");
	fake.emit("session_compact", {});
	t.mock.timers.tick(QUIET_MS + 20_000);
	assert.equal(commands[0], `/${APPLY_COMMAND}`);
	fake.emit("session_shutdown", { reason: "quit" });
});

test("a session start that fails leaves no timer polling its context", (t) => {
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_800_000_000_000 });
	const m = machine(t);
	mkdirSync(m.paths.root, { recursive: true });
	writeState(m.paths.state, { ...emptyState(), launcherProblem: { at: 1, message: "launcher overwritten" }, lastCheck: Date.now() });
	writeConfig(m.agentDir, { enabled: true });
	const fake = fakePi();
	fake.ctx.ui.notify = () => { throw new Error("display gone"); };
	autoUpdate(fake.pi as never);
	fake.emit("session_start", { reason: "startup" });
	t.mock.timers.tick(POLL_MS);
	assert.deepEqual(fake.statuses, [], "no orphaned poll writes the status");
	assert.equal(readdirSync(m.paths.leases).length, 1, "Pi still runs this code, so cleanup must keep it");
	assert.deepEqual(fake.notices, []);
});
