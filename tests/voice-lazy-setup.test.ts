import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTiers, writeTiers, type ProvisionOptions } from "../lib/voice/provision.ts";
import type { TierId } from "../lib/voice/plan.ts";
import type { SetupOptions } from "../extensions/voice.ts";

const home = mkdtempSync(join(tmpdir(), "voice-lazy-"));
process.on("exit", () => rmSync(home, { recursive: true, force: true }));
process.env.PI_VOICE_HOME = home;
// Online, so nothing but the missing trigger keeps setup from starting.
delete process.env.PI_OFFLINE;
const { default: voice, Setup } = await import("../extensions/voice.ts");

const settle = () => new Promise((done) => setTimeout(done, 20));
// This process holds the provisioning lock until it exits, so a setup run waits as "busy" and downloads nothing.
writeFileSync(join(home, "provision.lock"), `${process.pid} test`);

function startSession() {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	let command: ((args: string, ctx: unknown) => Promise<void>) | undefined;
	voice({
		on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, handler),
		registerCommand: (_name: string, options: { handler: typeof command }) => (command = options.handler),
		events: { on: () => () => {}, emit() {} },
	} as never);
	const notes: string[] = [];
	const ui = { setStatus() {}, notify: (text: string) => notes.push(text), onTerminalInput: () => () => {}, theme: { fg: (_: string, text: string) => text } };
	const ctx = { hasUI: true, mode: "tui", ui };
	handlers.get("session_start")!({}, ctx);
	return {
		lastNote: () => notes.at(-1) ?? "",
		run: (args: string) => command!(args, ctx),
		end: () => handlers.get("session_shutdown")!({}, ctx),
	};
}

test("a session start installs nothing, also on a host that reports a microphone", async () => {
	// A fresh saved "microphone found" answer and a named sound server: up to 0.50.0 these started setup here.
	writeFileSync(join(home, "audio-input.json"), JSON.stringify({ input: true, at: Date.now() }));
	process.env.PULSE_SERVER = `unix:${join(home, "no-pulse")}`;
	const session = startSession();
	try {
		await settle();
		await session.run("status");
		assert.match(session.lastNote(), /setup\s+incomplete/);
	} finally {
		session.end();
	}
});

test("/voice setup starts the install that the session start left out", async () => {
	const session = startSession();
	try {
		await session.run("setup");
		assert.match(session.lastNote(), /Installing what is missing/);
		await session.run("status");
		assert.match(session.lastNote(), /setup\s+running/);
	} finally {
		session.end();
	}
});

test("setup reports every upgrade it did not install, with the reason", async () => {
	const reason = "CPU Parakeet v3 failed: sha256 mismatch";
	const provision = async (options: ProvisionOptions): Promise<"done" | "busy"> => {
		options.onSkip?.("cpu-large", reason);
		return "done";
	};
	const finished: Array<[string | undefined, readonly string[]]> = [];
	const setup = new Setup({
		home: mkdtempSync(join(home, "report-")),
		provision,
		onProgress() {},
		onFinish: (failure, refused) => finished.push([failure, refused]),
		onCallbackError: (error) => assert.fail(String(error)),
	});
	setup.start();
	await settle();
	assert.deepEqual(finished, [[undefined, [reason]]], "setup runs only when the user asked for voice, so every gap is news");
	assert.deepEqual([...setup.skipped.values()], [reason], "/voice status shows it too");
});

const BIG_LINUX = { platform: "linux" as const, arch: "x64", totalMemBytes: 16 * 1024 ** 3, cpus: 4 };

/** A home where dictation works (the floor is ready) and Parakeet v3 never finished. */
function floorOnlyHome(): string {
	const dir = mkdtempSync(join(home, "floor-"));
	const python = join(dir, "python");
	writeFileSync(python, "");
	writeTiers(dir, { python, vad: join(dir, "vad.onnx"), "cpu-small": { ready: true, dir } });
	return dir;
}

function countingSetup(dir: string, over: Partial<SetupOptions> = {}) {
	const calls: Array<readonly TierId[]> = [];
	const setup = new Setup({
		home: dir,
		facts: () => BIG_LINUX,
		provision: async (options: ProvisionOptions): Promise<"done" | "busy"> => {
			calls.push(options.extraTiers ?? []);
			return "done";
		},
		onProgress() {},
		onFinish() {},
		onCallbackError: (error) => assert.fail(String(error)),
		...over,
	});
	return { setup, calls };
}

test("a dictation finishes an upgrade that an earlier session left out, once per session, in the background", async () => {
	const dir = floorOnlyHome();
	const { setup, calls } = countingSetup(dir);
	assert.equal(await setup.ready(), join(dir, "python"), "the dictation does not wait for the upgrade");
	await settle();
	assert.equal(calls.length, 1);
	await setup.ready();
	await settle();
	assert.equal(calls.length, 1, "an upgrade that failed in this session is not tried again at each dictation");
});

test("a dictation starts no upgrade offline, or when every planned tier is installed", async () => {
	const offline = countingSetup(floorOnlyHome());
	process.env.PI_OFFLINE = "1";
	try {
		await offline.setup.ready();
	} finally {
		delete process.env.PI_OFFLINE;
	}
	await settle();
	assert.equal(offline.calls.length, 0);
	const doneDir = floorOnlyHome();
	writeTiers(doneDir, { ...readTiers(doneDir), "cpu-large": { ready: true, dir: doneDir } });
	const done = countingSetup(doneDir);
	await done.setup.ready();
	await settle();
	assert.equal(done.calls.length, 0);
});

test("a model picked while setup runs is installed by a second run", async () => {
	let release!: () => void;
	const gate = new Promise<void>((done) => (release = done));
	const calls: Array<readonly TierId[]> = [];
	const { setup } = countingSetup(mkdtempSync(join(home, "queue-")), {
		provision: async (options: ProvisionOptions): Promise<"done" | "busy"> => {
			calls.push(options.extraTiers ?? []);
			if (calls.length === 1) await gate;
			return "done";
		},
	});
	setup.start();
	setup.start(["mlx"]);
	release();
	await settle();
	await settle();
	assert.deepEqual(calls, [[], ["mlx"]]);
});

test("offline, /voice setup says so and starts nothing", async () => {
	process.env.PI_OFFLINE = "1";
	const session = startSession();
	try {
		await session.run("setup");
		assert.match(session.lastNote(), /offline/i);
		await session.run("status");
		assert.doesNotMatch(session.lastNote(), /setup\s+running/);
	} finally {
		session.end();
		delete process.env.PI_OFFLINE;
	}
});

test("an upgrade that failed waits a day before a dictation tries it again in a new session", async () => {
	const dir = floorOnlyHome();
	let now = 1_000_000;
	let attempts = 0;
	let fails = true;
	const session = () => countingSetup(dir, {
		now: () => now,
		provision: async (options: ProvisionOptions): Promise<"done" | "busy"> => {
			attempts++;
			if (fails) options.onSkip?.("cpu-large", "CPU Parakeet v3 failed: HTTP 503");
			else writeTiers(dir, { ...readTiers(dir), "cpu-large": { ready: true, dir } });
			return "done";
		},
	}).setup;
	await session().ready();
	await settle();
	assert.equal(attempts, 1);
	now += 60 * 60 * 1000;
	await session().ready();
	await settle();
	assert.equal(attempts, 1, "a new session within a day does not download the failed model again");
	now += 24 * 60 * 60 * 1000;
	fails = false;
	await session().ready();
	await settle();
	assert.equal(attempts, 2, "after a day the next session tries again");
	assert.equal(readTiers(dir).upgradeFailedAt, undefined, "a run that installs everything clears the wait");
	const manual = session();
	fails = true;
	writeTiers(dir, { ...readTiers(dir), "cpu-large": undefined, upgradeFailedAt: now });
	manual.start();
	await settle();
	assert.equal(attempts, 3, "/voice setup retries at any time");
});
