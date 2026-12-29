import { test } from "node:test";
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { acquireParent, LeaseHeld, takeOverParent } from "../lib/subagents/ownership.ts";

const posixOnly = { skip: process.platform === "win32" };

/** A lease as an earlier parent wrote it, owned by `pid`. */
function lease(dir: string, owner: Record<string, unknown>): string {
	const lock = join(dir, ".owner");
	mkdirSync(lock, { recursive: true });
	writeFileSync(join(lock, "owner.json"), JSON.stringify({ token: "earlier", host: hostname(), ...owner }));
	return lock;
}
const stat = (pid: number) => { try { return execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim(); } catch { return ""; } };
async function until(condition: () => boolean, what: string, ms = 5_000): Promise<void> {
	for (const start = Date.now(); !condition(); await new Promise((resolve) => setTimeout(resolve, 20))) {
		if (Date.now() - start > ms) assert.fail(`timed out waiting for ${what}`);
	}
}
const exited = (child: ChildProcess) => new Promise<string | null>((resolve) => {
	if (child.exitCode !== null || child.signalCode !== null) resolve(child.signalCode);
	else child.once("exit", (_code, signal) => resolve(signal));
});

test("a suspended owner still holds the lease, and the error names its state and the commands that free it", posixOnly, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "lease-suspended-"));
	const owner = spawn("sleep", ["60"], { stdio: "ignore" });
	t.after(() => { owner.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); });
	const pid = owner.pid!;
	lease(dir, { pid });
	process.kill(pid, "SIGSTOP");
	await until(() => stat(pid).startsWith("T"), "the owner to stop");
	assert.throws(() => acquireParent(dir), (error: unknown) => {
		assert.ok(error instanceof LeaseHeld);
		assert.equal(error.pid, pid);
		assert.equal(error.state, "suspended");
		assert.match(error.message, new RegExp(`already owned by process ${pid}, which is suspended \\(Ctrl-Z\\)`));
		assert.ok(error.message.includes(`kill -TERM ${pid}; kill -CONT ${pid}`), error.message);
		assert.ok(error.message.includes("/subagents takeover"), error.message);
		return true;
	});
	process.kill(pid, "SIGCONT");
	await until(() => !stat(pid).startsWith("T"), "the owner to continue");
	assert.throws(() => acquireParent(dir), (error: unknown) => error instanceof LeaseHeld && error.state === "running" && /which is still running/.test(error.message));
});

test("takeover ends a suspended owner on this host, and the lease is then free", posixOnly, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "lease-takeover-"));
	const owner = spawn("sleep", ["60"], { stdio: "ignore" });
	t.after(() => { owner.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); });
	const pid = owner.pid!;
	lease(dir, { pid });
	process.kill(pid, "SIGSTOP");
	await until(() => stat(pid).startsWith("T"), "the owner to stop");
	const gone = exited(owner);
	assert.deepEqual(await takeOverParent(dir), { ok: true, pid });
	// SIGCONT after SIGTERM: a stopped process acts on the pending SIGTERM only once it runs again.
	assert.equal(await gone, "SIGTERM");
	acquireParent(dir)();
});

test("takeover refuses another host's lease and this process's own, and reports an owner that does not quit", posixOnly, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "lease-refused-"));
	const stubborn = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000);"], { stdio: ["ignore", "pipe", "ignore"] });
	t.after(() => { stubborn.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); });

	const lock = lease(dir, { pid: process.pid, host: "other-host.example" });
	const other = await takeOverParent(dir);
	assert.equal(other.ok, false);
	assert.match(other.ok ? "" : other.error, /on other-host\.example.*Quit it there/);
	assert.equal(JSON.parse(readFileSync(join(lock, "owner.json"), "utf8")).token, "earlier", "the lease is left as it was");

	rmSync(lock, { recursive: true });
	lease(dir, { pid: process.pid });
	const own = await takeOverParent(dir);
	assert.match(own.ok ? "" : own.error, /this Pi process/);

	await new Promise((resolve) => stubborn.stdout!.once("data", resolve));
	rmSync(lock, { recursive: true });
	lease(dir, { pid: stubborn.pid });
	const slow = await takeOverParent(dir, { waitMs: 300 });
	assert.match(slow.ok ? "" : slow.error, new RegExp(`Process ${stubborn.pid} did not quit`));
	assert.equal(stubborn.exitCode, null, "takeover never escalates past SIGTERM");
	assert.throws(() => acquireParent(dir), LeaseHeld);
});

test("takeover of a free or dead lease has nothing to end", posixOnly, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "lease-free-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	assert.deepEqual(await takeOverParent(dir), { ok: true });
	const dead = spawn("true", [], { stdio: "ignore" });
	await exited(dead);
	lease(dir, { pid: dead.pid });
	assert.deepEqual(await takeOverParent(dir), { ok: true });
	acquireParent(dir)();
});

test("an owner that has exited but is not yet reaped (a zombie) holds no lease", posixOnly, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "lease-zombie-"));
	// `sleep` never waits for the child the shell started before it took the shell's place. That child must
	// exit after the exec: a shell such as dash reaps a child that ends sooner.
	const reaper = spawn("sh", ["-c", "sleep 1 & echo $!; exec sleep 30"], { stdio: ["ignore", "pipe", "ignore"] });
	t.after(() => { reaper.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); });
	const pid = Number(await new Promise<string>((resolve) => reaper.stdout!.once("data", (data) => resolve(String(data).trim()))));
	await until(() => stat(pid).startsWith("Z"), "the child to become a zombie");
	lease(dir, { pid });
	acquireParent(dir)();
});

test("takeover says so when the owner lets the lease go, then stops again on its terminal restore", posixOnly, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "lease-restop-"));
	const lock = join(dir, ".owner");
	// As Pi does: session_shutdown frees the lease, then raw mode set from the background stops it (SIGTTOU).
	const owner = spawn(process.execPath, ["-e", `process.on("SIGTERM", () => { require("node:fs").rmSync(${JSON.stringify(lock)}, { recursive: true }); setTimeout(() => process.kill(process.pid, "SIGSTOP"), 200); }); console.log("ready"); setInterval(() => {}, 1000);`], { stdio: ["ignore", "pipe", "ignore"] });
	t.after(() => { owner.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); });
	await new Promise((resolve) => owner.stdout!.once("data", resolve));
	lease(dir, { pid: owner.pid });
	const result = await takeOverParent(dir);
	assert.equal(result.ok, true);
	assert.match(result.ok ? result.notice ?? "" : "", new RegExp(`Process ${owner.pid} let the subagents go but is still suspended\\. Run fg in its terminal`));
});

/** Spawns a live child that counts SIGTERM deliveries and replies to stdin pings without fixed sleeps. */
async function startSignalProbe(t: { after(fn: () => void): void }) {
	const script = [
		"let terms = 0;",
		"process.on('SIGTERM', () => { terms += 1; });",
		"process.stdin.setEncoding('utf8');",
		"process.stdin.on('data', () => process.stdout.write(`pong:${terms}\\n`));",
		"process.stdout.write('ready\\n');",
	].join(" ");
	const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "ignore"] });
	t.after(() => { child.kill("SIGKILL"); });
	const readLine = () => new Promise<string>((resolve, reject) => {
		let buf = "";
		const onData = (chunk: Buffer) => {
			buf += chunk.toString("utf8");
			const nl = buf.indexOf("\n");
			if (nl >= 0) {
				child.stdout?.off("data", onData);
				resolve(buf.slice(0, nl).trim());
			}
		};
		child.once("exit", () => reject(new Error("probe exited unexpectedly")));
		child.stdout?.on("data", onData);
	});
	assert.equal(await readLine(), "ready");
	const ping = async (): Promise<number> => {
		const reply = readLine();
		child.stdin?.write("ping\n");
		const line = await reply;
		return Number(line.split(":")[1]);
	};
	return { child, pid: child.pid ?? 0, ping };
}

test("takeover re-checks owner.json after confirm() and sends no signals when the lease freed or swapped", posixOnly, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "lease-confirm-race-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const first = await startSignalProbe(t);
	const second = await startSignalProbe(t);
	assert.ok(first.pid > 0 && second.pid > 0);

	// 1) Lease freed while confirm() is pending: returns ok: true and sends zero SIGTERM signals.
	const lock = lease(dir, { pid: first.pid, token: "tok-1" });
	const freed = await takeOverParent(dir, {
		waitMs: 250,
		confirm: async () => {
			rmSync(lock, { recursive: true, force: true });
			return true;
		},
	});
	assert.deepEqual(freed, { ok: true });
	assert.equal(await first.ping(), 0, "freed lease must not signal the previous owner");

	// 2) Lease owner swapped while confirm() is pending: refuses and sends zero SIGTERM signals.
	lease(dir, { pid: first.pid, token: "tok-1" });
	const swapped = await takeOverParent(dir, {
		waitMs: 250,
		confirm: async () => {
			writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: second.pid, token: "tok-2", host: hostname() }));
			return true;
		},
	});
	assert.equal(swapped.ok, false);
	assert.match(swapped.ok ? "" : swapped.error, /changed owner while waiting for confirmation/);
	assert.equal(await first.ping(), 0, "swapped lease must not signal the old owner");
	assert.equal(await second.ping(), 0, "swapped lease must not signal the new owner");
});

test("takeover re-verifies process birth time after confirm() so PID reuse never signals an unrelated process", posixOnly, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "lease-pid-reuse-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const victim = await startSignalProbe(t);
	assert.ok(victim.pid > 0);

	lease(dir, { pid: victim.pid, token: "tok-reuse" });
	let currentBirth = "Mon Dec 28 10:00:00 2026";
	const result = await takeOverParent(dir, {
		waitMs: 250,
		birthOf: (pid) => (pid === victim.pid ? currentBirth : undefined),
		confirm: async () => {
			// Original process exited and the OS reused its PID for an unrelated process with a newer birth time.
			currentBirth = "Mon Dec 28 10:05:00 2026";
			return true;
		},
	} as Parameters<typeof takeOverParent>[1]);
	assert.deepEqual(result, { ok: true });
	assert.equal(await victim.ping(), 0, "reused PID must never receive SIGTERM or SIGCONT");
});

test("acquireParent writes owner.json atomically with mode 0600 and survives stale/vanishing lock races without raw ENOENT/EEXIST", posixOnly, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "lease-atomic-race-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	// 1) Atomic write leaves mode 0600 owner.json and no temp files.
	const release = acquireParent(dir);
	const lock = join(dir, ".owner");
	const entries = readdirSync(lock);
	assert.deepEqual(entries, ["owner.json"]);
	assert.equal(statSync(join(lock, "owner.json")).mode & 0o777, 0o600);
	release();

	// 2) Abandoned incomplete .owner directory older than INCOMPLETE_GRACE_MS is reaped cleanly.
	mkdirSync(lock, { recursive: true });
	const old = new Date(Date.now() - 10_000);
	utimesSync(lock, old, old);
	acquireParent(dir)();

	// 3) Stale reaping marker older than REAPER_GRACE_MS is recovered cleanly.
	const dead = spawn("true", [], { stdio: "ignore" });
	await exited(dead);
	lease(dir, { pid: dead.pid });
	const reaping = join(lock, "reaping");
	mkdirSync(reaping);
	const ancient = new Date(Date.now() - 10 * 60_000);
	utimesSync(reaping, ancient, ancient);
	acquireParent(dir)();

	// 4) Concurrent processes racing to reap a stale lock never fail with raw ENOENT/EEXIST.
	lease(dir, { pid: dead.pid });
	const ownershipUrl = new URL("../lib/subagents/ownership.ts", import.meta.url).href;
	const workerCode = [
		`import { acquireParent, LeaseHeld } from ${JSON.stringify(ownershipUrl)};`,
		`const dir = process.argv[1];`,
		`try {`,
		`  const rel = acquireParent(dir);`,
		`  process.stdout.write(JSON.stringify({ ok: true }) + "\\n");`,
		`  rel();`,
		`} catch (err) {`,
		`  const code = err && typeof err === "object" && "code" in err ? err.code : undefined;`,
		`  const msg = err instanceof Error ? err.message : String(err);`,
		`  const structured = err instanceof LeaseHeld || /already opening|recovering|contended/.test(msg);`,
		`  process.stdout.write(JSON.stringify({ ok: false, code, structured, msg }) + "\\n");`,
		`}`,
	].join("\n");
	const runWorker = () => new Promise<{ ok: boolean; code?: string; structured?: boolean; msg?: string }>((resolve, reject) => {
		const child = spawn(process.execPath, ["--input-type=module", "-e", workerCode, dir], { stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		let err = "";
		child.stdout.on("data", (c) => { out += String(c); });
		child.stderr.on("data", (c) => { err += String(c); });
		child.once("exit", (exitCode) => {
			if (exitCode !== 0) reject(new Error(`worker exited ${exitCode}: ${err}`));
			else resolve(JSON.parse(out.trim()));
		});
	});
	const outcomes = await Promise.all(Array.from({ length: 6 }, () => runWorker()));
	assert.ok(outcomes.some((o) => o.ok), `expected at least one worker to acquire lease: ${JSON.stringify(outcomes)}`);
	for (const o of outcomes) {
		if (!o.ok) {
			assert.equal(o.code, undefined, `raw fs error leaked: ${JSON.stringify(o)}`);
			assert.equal(o.structured, true, `unexpected unstructured error: ${JSON.stringify(o)}`);
		}
	}
});

test("acquireParent computes birth time before creating .owner so a racing live owner is never overwritten", posixOnly, (t) => {
	const dir = mkdtempSync(join(tmpdir(), "lease-birth-order-"));
	const binDir = mkdtempSync(join(tmpdir(), "lease-ps-shim-"));
	const live = spawn("sleep", ["60"], { stdio: "ignore" });
	const origPath = process.env.PATH ?? "";
	t.after(() => {
		process.env.PATH = origPath;
		live.kill("SIGKILL");
		rmSync(dir, { recursive: true, force: true });
		rmSync(binDir, { recursive: true, force: true });
	});
	const lock = join(dir, ".owner");
	const marker = join(dir, "lock-existed-during-birth");
	const shim = join(binDir, "ps");
	writeFileSync(shim, [
		"#!/bin/sh",
		`if [ "$1" = "-o" ] && [ "$2" = "lstart=" ] && [ "$4" = "${process.pid}" ]; then`,
		`  if [ -d ${JSON.stringify(lock)} ]; then`,
		`    printf '1' > ${JSON.stringify(marker)}`,
		`    printf '%s' ${JSON.stringify(JSON.stringify({ pid: live.pid, token: "live-owner", host: hostname() }))} > ${JSON.stringify(join(lock, "owner.json"))}`,
		`  fi`,
		`fi`,
		`exec /usr/bin/ps "$@"`,
	].join("\n"));
	chmodSync(shim, 0o755);
	process.env.PATH = `${binDir}:${origPath}`;
	const release = acquireParent(dir);
	t.after(release);
	assert.equal(existsSync(marker), false, "birth(process.pid) must run before mkdirSync(.owner)");
});

test("acquireParent claim() ENOENT on renameSync never deletes a concurrent live owner's .owner/owner.json", posixOnly, (t) => {
	const dir = mkdtempSync(join(tmpdir(), "lease-claim-enoent-"));
	const live = spawn("sleep", ["60"], { stdio: "ignore" });
	t.after(() => { live.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); });
	const ownerFile = join(dir, ".owner", "owner.json");
	const liveOwner = { pid: live.pid, token: "concurrent-live-owner", host: hostname() };
	assert.throws(() => acquireParent(dir, {
		beforeRename: (tmp) => {
			// Simulate a concurrent owner replacing the incomplete lock directory and writing its live owner.json before renameSync runs.
			rmSync(tmp, { force: true });
			writeFileSync(ownerFile, JSON.stringify(liveOwner), { mode: 0o600 });
		},
	}), (error: unknown) => {
		assert.ok(error instanceof LeaseHeld, `expected LeaseHeld, got: ${String(error)}`);
		assert.equal(error.pid, live.pid);
		return true;
	});
	assert.equal(existsSync(ownerFile), true, "concurrent owner.json must survive claim() cleanup");
	assert.deepEqual(JSON.parse(readFileSync(ownerFile, "utf8")), liveOwner);
});
