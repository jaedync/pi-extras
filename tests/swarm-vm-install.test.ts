/** /swarm vm: the download of the image, the install around it, the setting and the command. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { zstdCompressSync } from "node:zlib";
import { runCommand, type Runner } from "../lib/auto-update/run.ts";
import { tryLock } from "../lib/file-lock.ts";
import { parseSwarmConfig } from "../lib/swarm/config.ts";
import { swarmCompletions } from "../lib/swarm/commands.ts";
import { VmCommand, type VmCommandDeps, type VmContext } from "../lib/swarm/vm-command.ts";
import { download } from "../lib/swarm-vm/download.ts";
import { engineFor, engineHint, type Host } from "../lib/swarm-vm/engine.ts";
import { removeVm, setupVm, type SetupInput } from "../lib/swarm-vm/install.ts";
import { gondolinIn, IMAGES, imageUrl, installedVm } from "../lib/swarm-vm/release.ts";

const top = mkdtempSync(join(tmpdir(), "swarm-vm-install-"));
after(() => rmSync(top, { recursive: true, force: true }));
let count = 0;
const fresh = (): string => { const folder = join(top, String(++count)); mkdirSync(folder); return folder; };
const sha256 = (data: Buffer): string => createHash("sha256").update(data).digest("hex");
const never = new AbortController().signal;
const isRunning = (pid: number): boolean => { try { return process.kill(pid, 0); } catch (error) { assert.equal((error as NodeJS.ErrnoException).code, "ESRCH"); return false; } };

/** A web server that gives each request to the next of `answers`, and the last one again. */
async function serve(t: { after(work: () => void): void }, ...answers: ((request: IncomingMessage, answer: ServerResponse) => void)[]): Promise<{ url: string; ranges: (string | undefined)[] }> {
	const ranges: (string | undefined)[] = [];
	const server = createServer((request, answer) => { ranges.push(request.headers.range); (answers.length > 1 ? answers.shift() : answers[0])?.(request, answer); });
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => { server.closeAllConnections(); server.close(); });
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/image.tar.zst`, ranges };
}
const startOf = (request: IncomingMessage): number => Number(/^bytes=(\d+)-$/.exec(request.headers.range ?? "")?.[1] ?? 0);
const whole = (data: Buffer) => (request: IncomingMessage, answer: ServerResponse): void => {
	const from = startOf(request);
	answer.writeHead(from ? 206 : 200, from ? { "content-range": `bytes ${from}-${data.length - 1}/${data.length}` } : {}).end(data.subarray(from));
};
/** Sends `length` bytes and breaks the connection, once some of them are in `file`: a break can drop those still on their way there. */
const cut = (data: Buffer, length: number, file: string) => (request: IncomingMessage, answer: ServerResponse): void => {
	const from = startOf(request);
	answer.writeHead(from ? 206 : 200, { "content-length": data.length - from, ...(from ? { "content-range": `bytes ${from}-${data.length - 1}/${data.length}` } : {}) });
	// The end of the stream, and no reset: a reset can also drop the bytes that were sent.
	const end = (): void => { if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) > from) answer.socket?.end(); else if (!answer.destroyed) setImmediate(end); };
	answer.write(data.subarray(from, from + length), end);
};
const status = (code: number) => (_request: IncomingMessage, answer: ServerResponse): void => { answer.writeHead(code).end("no"); };

const data = Buffer.from(Array.from({ length: 300_000 }, (_, index) => (index * 7919) % 251));
const file = { sha256: sha256(data), bytes: data.length };

test("a download that breaks goes on where it was, also one of an earlier session", async (t) => {
	const to = join(fresh(), "part");
	const { url, ranges } = await serve(t, cut(data, 100_000, to), status(503), cut(data, 100_000, to), whole(data));
	await download({ url, to, ...file, signal: never, pauseMs: 1 });
	assert.deepEqual(readFileSync(to), data);
	assert.equal(ranges[0], undefined);
	assert.match(ranges.at(-1) ?? "", /^bytes=[1-9]\d*-$/);
	writeFileSync(to, data.subarray(0, 1234));
	await download({ url, to, ...file, signal: never });
	assert.equal(ranges.at(-1), "bytes=1234-");
	assert.deepEqual(readFileSync(to), data);
	const asked = ranges.length;
	await download({ url, to, ...file, signal: never });
	assert.equal(ranges.length, asked, "a whole file is only checked");
});

test("a server that can't go on in the middle sends the file from its start", async (t) => {
	const { url } = await serve(t, (_request, answer) => { answer.writeHead(200).end(data); });
	const to = join(fresh(), "part");
	writeFileSync(to, "an old start");
	await download({ url, to, ...file, signal: never });
	assert.deepEqual(readFileSync(to), data);
});

test("a wrong file is deleted, and one that is too large stops at once", async (t) => {
	const wrong = Buffer.from(data);
	wrong[5] = 255;
	const to = join(fresh(), "part");
	await assert.rejects(download({ url: (await serve(t, whole(wrong))).url, to, ...file, signal: never }), /not the one that this version of pi-extras expects/);
	assert.equal(existsSync(to), false);
	await assert.rejects(download({ url: (await serve(t, whole(Buffer.concat([data, data])))).url, to, ...file, signal: never }), /larger than the 300000 bytes/);
});

test("a download ends with its reason: refused, down, quiet or stopped", async (t) => {
	const to = join(fresh(), "part");
	const gone = await serve(t, status(404));
	await assert.rejects(download({ url: gone.url, to, ...file, signal: never }), /answered 404/);
	assert.equal(gone.ranges.length, 1, "no second try");
	const down = await serve(t, status(503));
	await assert.rejects(download({ url: down.url, to, ...file, signal: never, pauseMs: 1 }), /does not go on: .*answered 503/);
	assert.equal(down.ranges.length, 4);
	for (const page of [(answer: ServerResponse) => answer.writeHead(200).end("<html>login</html>"), (answer: ServerResponse) => answer.writeHead(200, { "content-length": 18 }).end("<html>login</html>")]) {
		const login = await serve(t, (_request, answer) => { page(answer); });
		await assert.rejects(download({ url: login.url, to, ...file, signal: never, pauseMs: 1 }), /ended too early|with 18 bytes, not the 300000 of the file\. A login page/);
		assert.ok(login.ranges.length <= 5, String(login.ranges.length));
	}
	const quiet = await serve(t, (_request, answer) => { answer.writeHead(200).write("x"); });
	await assert.rejects(download({ url: quiet.url, to, ...file, signal: never, quietMs: 50, pauseMs: 1 }), /does not go on: nothing came/);
	const stop = new AbortController();
	const stopped = download({ url: quiet.url, to, ...file, signal: stop.signal, onBytes: () => stop.abort(new Error("enough")) });
	await assert.rejects(stopped, /enough/);
});

/** An image's archive with one file, and an npm that only makes the package's folder. */
function parts() {
	const folder = fresh();
	writeFileSync(join(folder, "manifest.json"), "the image");
	const packed = zstdCompressSync(execFileSync("tar", ["-C", folder, "-cf", "-", "manifest.json"]));
	const calls: string[][] = [];
	const runner: Runner = async (command, args, { cwd }) => {
		calls.push([command, ...args]);
		mkdirSync(gondolinIn(cwd ?? ""), { recursive: true });
		return { code: 0, stdout: "", stderr: "", timedOut: false };
	};
	return { packed, calls, runner, images: { x64: { sha256: sha256(packed), bytes: packed.length, disk: 9 } } };
}
const base = (more: Partial<SetupInput>): SetupInput => ({ signal: never, say: () => undefined, cpu: "x64", platform: "linux", tryOut: async () => undefined, free: async () => 1e12, ...more });

test("the setup installs both parts once, tries a VM, and clears what an older version left", async (t) => {
	const { packed, calls, runner, images } = parts();
	const { url, ranges } = await serve(t, whole(packed));
	const store = join(fresh(), "store"), steps: string[] = [], tried: string[] = [];
	for (const name of ["swarm-image-0-x64", "new-swarm-image-1-x64-a1", "gondolin-0.15.0-darwin-arm64", "photos", "gondolin-fork", "downloads/mine"]) mkdirSync(join(store, name), { recursive: true });
	const input = base({ store, url, images, runner, say: (step) => steps.push(step), tryOut: async (vm) => { tried.push(vm.image); } });
	const vm = await setupVm(input);
	assert.equal(readFileSync(join(vm.image, "manifest.json"), "utf8"), "the image");
	assert.deepEqual(vm, installedVm(store, "x64", "linux"));
	assert.deepEqual(tried, [vm.image]);
	assert.deepEqual(readdirSync(store).sort(), ["downloads", "gondolin-0.15.0-darwin-arm64", "gondolin-0.15.0-linux-x64", "gondolin-fork", "photos", "swarm-image-1-x64"], "what another machine or the user has there stays");
	assert.deepEqual(readdirSync(join(store, "downloads")), ["mine"], "the archive is gone");
	assert.ok(calls[0]?.includes("--ignore-scripts"));
	assert.ok(steps.some((step) => /^downloads its image, 0 of 0 MB$/.test(step)), steps.join("; "));
	await setupVm(input);
	assert.deepEqual([calls.length, ranges.length, tried.length], [1, 1, 2], "a second setup only tries the VM");
	assert.equal(await removeVm(store), true);
	assert.deepEqual([readdirSync(store).sort(), readdirSync(join(store, "downloads"))], [["downloads", "gondolin-fork", "photos"], ["mine"]]);
});

test("a tar that has the whole archive may close its input before the last bytes", async (t) => {
	const folder = fresh(), bin = fresh(), store = join(fresh(), "store"), path = process.env.PATH ?? "";
	writeFileSync(join(folder, "manifest.json"), "the image");
	const archive = execFileSync("tar", ["-C", folder, "-cf", "-", "manifest.json"]);
	// More zeros after the end mark than a pipe holds, and a tar that ends at the mark: writing the rest then fails.
	const packed = zstdCompressSync(Buffer.concat([archive, Buffer.alloc(4_000_000)]));
	writeFileSync(join(bin, "tar"), `#!/bin/sh\nPATH='${path}'\nhead -c ${archive.length} | tar "$@"\n`, { mode: 0o755 });
	t.after(() => { process.env.PATH = path; });
	process.env.PATH = `${bin}:${path}`;
	const { runner } = parts();
	const vm = await setupVm(base({ store, url: (await serve(t, whole(packed))).url, images: { x64: { sha256: sha256(packed), bytes: packed.length, disk: 9 } }, runner }));
	assert.equal(readFileSync(join(vm.image, "manifest.json"), "utf8"), "the image");
});

test("a setup that fails says why and leaves no half install", async (t) => {
	const { packed, runner, images } = parts();
	const { url } = await serve(t, whole(packed));
	const store = join(fresh(), "store");
	const failing = (more: Partial<SetupInput>) => setupVm(base({ store, url, images, runner, ...more }));
	await assert.rejects(failing({ runner: async () => ({ code: 1, stdout: "", stderr: "npm error 404 not found", timedOut: false }) }), /npm could not install Gondolin: npm error 404/);
	assert.equal(existsSync(join(store, "gondolin-0.15.0-linux-x64")), false);
	await assert.rejects(failing({ runner: async () => ({ code: null, stdout: "", stderr: "", timedOut: false, error: "ENOENT: spawn npm ENOENT" }) }), /needs npm/);
	await assert.rejects(failing({ url: "mirror/x.tar.zst" }), /PI_EXTRAS_SWARM_VM_URL must be/);
	await assert.rejects(failing({ free: async () => 5e6 }), /needs 300 MB of free space in .*, and there are 5 MB/);
	await assert.rejects(failing({ url: (await serve(t, status(404))).url }), /answered 404/);
	const junk = Buffer.from("no archive");
	await assert.rejects(failing({ store: join(fresh(), "store"), url: (await serve(t, whole(junk))).url, images: { x64: { sha256: sha256(junk), bytes: junk.length, disk: 9 } } }));
	assert.equal(installedVm(store, "x64", "linux"), undefined);
	assert.deepEqual(readdirSync(store).filter((name) => name.startsWith("new-") || name.endsWith(".lock")), []);
	await assert.rejects(failing({ tryOut: async () => { throw new Error("no engine"); } }), /files are installed, but a VM does not start here: no engine[^]*\/swarm vm remove and then/);
	assert.ok(installedVm(store, "x64", "linux"), "the next setup needs no download");
	await assert.rejects(failing({ cpu: "riscv64" }), /no swarm VM for linux on riscv64/);
	await assert.rejects(failing({ platform: "win32" }), /no swarm VM for win32/);
});

test("two sessions don't set it up at the same time", async (t) => {
	const { packed, runner, images } = parts();
	const { url } = await serve(t, whole(packed));
	const store = fresh();
	const lock = tryLock(join(store, "setup.lock"));
	assert.ok(lock);
	await assert.rejects(setupVm(base({ store, url, images, runner })), /Another Pi session/);
	assert.equal(await removeVm(store), false);
	lock.release();
	await setupVm(base({ store, url, images, runner }));
});

test("a session that lost the lock, as after a long sleep, installs nothing", async (t) => {
	const { packed, runner, images } = parts();
	const { url } = await serve(t, whole(packed));
	const store = join(fresh(), "store");
	const robbed: Runner = async (...call) => { writeFileSync(join(store, "setup.lock"), `${process.pid} another`); return runner(...call); };
	await assert.rejects(setupVm(base({ store, url, images, runner: robbed })), /took over the setup/);
	assert.deepEqual(readdirSync(store).filter((name) => name.includes("gondolin")), []);
});

test("a setup that is stopped stops npm and all that it started at once", async () => {
	const folder = fresh(), stop = new AbortController();
	const done = runCommand("sh", ["-c", "sleep 30 & echo $! > pid; wait"], { cwd: folder, timeoutMs: 60_000, signal: stop.signal });
	while (!existsSync(join(folder, "pid")) || !readFileSync(join(folder, "pid"), "utf8").trim()) await new Promise((resolve) => setImmediate(resolve));
	const child = Number(readFileSync(join(folder, "pid"), "utf8"));
	stop.abort();
	assert.notEqual((await done).code, 0);
	while (isRunning(child)) await new Promise((resolve) => setImmediate(resolve));
	const { packed, images } = parts();
	const asked: boolean[] = [];
	const quits: Runner = async (_command, _args, { signal }) => { asked.push(signal?.aborted === true); return { code: 1, stdout: "", stderr: "", timedOut: false }; };
	await assert.rejects(setupVm(base({ store: join(fresh(), "store"), url: "http://127.0.0.1:9/x", images, runner: quits, signal: stop.signal })), { name: "AbortError" });
	assert.deepEqual([asked, packed.length > 0], [[true], true]);
});

test("the VM's engine is the one that npm installed, or QEMU, and a hint says what is missing", async () => {
	const modules = join(fresh(), "node_modules", "@earendil-works"), image = fresh(), old = fresh(), foreign = fresh();
	const gondolin = join(modules, "gondolin"), runner = join(modules, "gondolin-krun-runner-linux-x64", "bin", "gondolin-krun-runner");
	for (const folder of [gondolin, join(runner, "..")]) mkdirSync(folder, { recursive: true });
	for (const path of [join(gondolin, "package.json"), join(runner, "..", "..", "package.json")]) writeFileSync(path, "{}");
	writeFileSync(runner, "");
	writeFileSync(join(foreign, "manifest.json"), JSON.stringify({ assets: { krunKernel: "krun-kernel" }, config: { arch: "aarch64" } }));
	writeFileSync(join(image, "manifest.json"), JSON.stringify({ assets: { krunKernel: "krun-kernel" }, config: { arch: "x86_64" } }));
	const host = (more: Partial<Host> = {}): Host => ({ platform: "linux", cpu: "x64", kvm: () => true, starts: async () => true, ...more });
	assert.deepEqual(await engineFor(gondolin, image, host()), { vmm: "krun", krunRunnerPath: realpathSync(runner) });
	for (const each of await Promise.all([engineFor(gondolin, old, host()), engineFor(gondolin, foreign, host()), engineFor(gondolin, image, host({ starts: async () => false })), engineFor(gondolin, image, host({ kvm: () => false })), engineFor(gondolin, image, host({ cpu: "arm64" }))])) assert.deepEqual(each, { vmm: "qemu" });
	assert.equal(await engineHint(gondolin, host()), "");
	assert.match(await engineHint(gondolin, host({ kvm: () => false })), /can't open \/dev\/kvm.*qemu-system-x86_64/);
	assert.match(await engineHint(gondolin, host({ cpu: "arm64" })), /^\nWithout krun the VM needs the program qemu-system-aarch64/);
});

test("the release has a checked file for each processor, on GitHub or at a copy of it", () => {
	for (const [cpu, { sha256: sum, bytes, disk }] of Object.entries(IMAGES)) {
		assert.match(sum, /^[0-9a-f]{64}$/, cpu);
		assert.ok(bytes > 1e8 && disk > bytes, cpu);
	}
	assert.deepEqual(Object.keys(IMAGES).sort(), ["arm64", "x64"]);
	assert.equal(imageUrl("x64", {}), "https://github.com/jaedync/pi-extras/releases/download/swarm-image-1/swarm-image-1-x64.tar.zst");
	assert.equal(imageUrl("arm64", { PI_EXTRAS_SWARM_VM_URL: "http://mirror/x/" }), "http://mirror/x/swarm-image-1-arm64.tar.zst");
});

test("swarm.vm: true takes the installed VM, and says when there is none", () => {
	const vm = { gondolin: "/s/g", image: "/s/i" };
	assert.deepEqual(parseSwarmConfig({ vm: true }, () => vm).vm, vm);
	assert.deepEqual(parseSwarmConfig({ vm: { memoryMb: 2048 } }, () => vm).vm, { ...vm, memoryMb: 2048 });
	const none = parseSwarmConfig({ vm: true }, () => undefined);
	assert.equal(none.vm, undefined);
	assert.match(none.warnings.join(), /Run \/swarm vm setup/);
	const off = parseSwarmConfig({ vm: false }, () => assert.fail());
	assert.deepEqual([off.vm, off.warnings], [undefined, []]);
	for (const bad of ["yes", { gondolin: "/g" }, { image: "/i" }]) {
		const parsed = parseSwarmConfig({ vm: bad }, () => vm);
		assert.equal(parsed.vm, undefined);
		assert.equal(parsed.warnings.length, 1);
	}
});

function command(more: Partial<VmCommandDeps> = {}, start: Record<string, unknown> = {}, mode = "tui") {
	let section = start;
	const said: string[] = [], shown: (string | undefined)[] = [];
	const vm = new VmCommand({ busy: () => false, read: () => section, update: (change) => { section = change(section); }, installed: () => false, setup: async () => ({ gondolin: "/g", image: "/i" }), remove: async () => true, openVm: async () => undefined, ...more });
	const ctx = { mode, ui: { notify: (text: string) => { said.push(text); }, setStatus: (_key: string, text: string | undefined) => { shown.push(text); } } } as unknown as VmContext;
	return { vm, said, shown, run: (verb?: string) => vm.run(verb, ctx), section: () => section, write: (next: Record<string, unknown>) => { section = next; } };
}

test("/swarm vm setup turns the VM on only when it works, and keeps the other settings", async () => {
	const works = command({ setup: async ({ say }) => { say("unpacks its image"); return { gondolin: "/g", image: "/i" }; } }, { maxConcurrent: 4 }, "print");
	await works.run("setup");
	assert.deepEqual(works.section(), { maxConcurrent: 4, vm: true });
	assert.match(works.said.at(-1) ?? "", /The swarm VM works/);
	assert.deepEqual(works.shown, ["swarm VM: unpacks its image", undefined]);
	const fails = command({ setup: async () => { throw new Error("no room"); } }, {}, "print");
	await fails.run("setup");
	assert.deepEqual(fails.section(), {});
	assert.match(fails.said.at(-1) ?? "", /failed\. no room/);
	const memory = command({}, { vm: { memoryMb: 2048 } }, "print");
	await memory.run("setup");
	assert.deepEqual(memory.section(), { vm: { memoryMb: 2048 } });
	await memory.run("off");
	assert.deepEqual(memory.section(), { vm: { memoryMb: 2048, enabled: false } });
	assert.deepEqual(parseSwarmConfig(memory.section(), () => assert.fail()).vm, undefined);
	await memory.run();
	assert.match(memory.said.at(-1) ?? "", /^Swarm runs get no VM/);
	await memory.run("setup");
	assert.deepEqual(memory.section(), { vm: { memoryMb: 2048 } });
	const own = { gondolin: "/g", image: "/i" };
	const meanwhile = command({ setup: async () => { meanwhile.write({ vm: own }); return own; } }, {}, "print");
	await meanwhile.run("setup");
	assert.deepEqual(meanwhile.section(), { vm: own }, "folders that the user named meanwhile stay");
});

test("in a terminal the setup works in the background, and off or the session's end stops it", async () => {
	const waits: VmCommandDeps["setup"] = ({ signal }) => new Promise((_, reject) => { signal.addEventListener("abort", () => reject(signal.reason), { once: true }); });
	const busy = command({ setup: waits });
	await busy.run("setup");
	await busy.run("setup");
	assert.match(busy.said.at(-1) ?? "", /at work already/);
	await busy.run();
	assert.match(busy.said.at(-1) ?? "", /at work/);
	await busy.run("off");
	assert.match(busy.said.at(-1) ?? "", /^The setup stopped\. New swarm runs get no VM/);
	assert.deepEqual([busy.section(), busy.shown.at(-1)], [{}, undefined]);
	const left = command({ setup: waits });
	await left.run("setup");
	const before = left.said.length;
	assert.equal(await left.vm.stop(), true);
	assert.equal(left.said.length, before, "nothing is said to a session that is gone");
	assert.equal(await left.vm.stop(), false);
});

test("/swarm vm leaves folders of the user's own alone, and deletes nothing that a run uses", async () => {
	const own = command({ setup: async () => assert.fail() }, { vm: { gondolin: "/g", image: "/i" } });
	for (const verb of ["setup", "off", "remove"]) await own.run(verb);
	assert.deepEqual(own.section(), { vm: { gondolin: "/g", image: "/i" } });
	const live = command({ busy: () => true, remove: async () => assert.fail() }, { vm: true });
	await live.run("remove");
	assert.deepEqual(live.section(), { vm: true });
	const elsewhere = command({ openVm: async () => "/vm/7-1-abcd", remove: async () => assert.fail() }, { vm: true });
	await elsewhere.run("remove");
	assert.deepEqual(elsewhere.section(), { vm: true });
	assert.match(elsewhere.said.at(-1) ?? "", /another Pi session.*\/vm\/7-1-abcd/);
	const gone = command({}, { vm: true });
	await gone.run("remove");
	assert.deepEqual(gone.section(), {});
	await gone.run("delete");
	assert.match(gone.said.at(-1) ?? "", /^Usage/);
	const complete = (text: string) => swarmCompletions({ registry: { list: () => [] }, journalIds: () => [], places: () => ({ agentDir: "/" }) } as never, text)?.map(({ value }) => value);
	assert.deepEqual(complete("vm s"), ["vm setup"]);
	assert.deepEqual(complete("vm"), ["vm"]);
});
