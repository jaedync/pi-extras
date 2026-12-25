import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { type AddressInfo, createServer } from "node:net";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { takeSnapshot } from "../lib/swarm-vm/snapshot.ts";
import { bashOperations, findOperations, lsOperations, readOperations } from "../lib/swarm-vm/tools.ts";
import { vmPlace } from "../lib/swarm-vm/place.ts";
import * as sdk from "@earendil-works/pi-coding-agent";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Gondolin, type Machine, machineOptions, openMachine } from "../lib/swarm-vm/machine.ts";
import { loadGondolin, SwarmMachines, vmHome } from "../lib/swarm-vm/machines.ts";

const fake = (seen: { hosts?: string[] }): Gondolin => ({
	engine: { vmm: "krun", krunRunnerPath: "/installed/runner" },
	VM: { create: async () => { throw new Error("not in this test"); } },
	RealFSProvider: class { path: string; constructor(path: string) { this.path = path; } },
	ReadonlyProvider: class { inner: object; constructor(inner: object) { this.inner = inner; } },
	createHttpHooks: ({ allowedHosts }) => { seen.hosts = allowedHosts; return { httpHooks: { allowedHosts } }; },
});

test("the VM gets an empty list of hosts and one read-only mount", () => {
	const seen: { hosts?: string[] } = {};
	const options = machineOptions(fake(seen), { imagePath: "/image", snapshots: [{ from: "/snap", at: "/home/u/app" }], cwd: "/home/u/app" }) as { httpHooks: object; sandbox: { netEnabled: boolean; vmm: string; krunRunnerPath: string }; vfs: { mounts: Record<string, { inner: { path: string } }> }; env: object };
	assert.deepEqual(seen.hosts, []);
	assert.deepEqual(options.httpHooks, { allowedHosts: [] });
	assert.equal(options.sandbox.netEnabled, true);
	assert.deepEqual([options.sandbox.vmm, options.sandbox.krunRunnerPath], ["krun", "/installed/runner"]);
	assert.deepEqual(Object.keys(options.vfs.mounts), ["/home/u/app"]);
	assert.equal(options.vfs.mounts["/home/u/app"]?.inner.path, "/snap");
	assert.deepEqual(Object.keys(options.env), ["PATH", "LANG"]);
});

// PI_EXTRAS_SWARM_VM: a folder with node_modules/@earendil-works/gondolin and an image in image/.
const live = process.env.PI_EXTRAS_SWARM_VM;
const CANARY = "canary-7f3a91";

test("in a real VM, no canary of the host reaches a worker", { skip: live ? false : "set PI_EXTRAS_SWARM_VM", timeout: 120_000 }, async (t) => {
	const gondolin = await loadGondolin(join(live!, "node_modules/@earendil-works/gondolin"), join(live!, "image"));
	const base = mkdtempSync(join(homedir(), ".cache/swarm-vm-test-"));
	let vm: Machine | undefined;
	process.env.SWARM_VM_CANARY = CANARY;
	t.after(async () => { delete process.env.SWARM_VM_CANARY; await vm?.close(); rmSync(base, { recursive: true, force: true }); });
	const source = join(base, "source"), snapshot = join(base, "snapshot"), git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args]);
	mkdirSync(source);
	writeFileSync(join(base, "host-secret"), CANARY);
	writeFileSync(join(source, ".gitignore"), ".env\n");
	writeFileSync(join(source, ".env"), CANARY);
	writeFileSync(join(source, "code.txt"), "hello\n");
	symlinkSync(join(base, "host-secret"), join(source, "absolute-link"));
	symlinkSync("../host-secret", join(source, "relative-link"));
	git("init", "-q", source); git("-C", source, "add", "-A"); git("-C", source, "commit", "-qm", "x");
	await takeSnapshot(source, snapshot);
	vm = await openMachine(gondolin, { imagePath: join(live!, "image"), snapshots: [{ from: snapshot, at: source }], cwd: source });
	const [a, b] = [await vm.worker("one"), await vm.worker("two")];
	const out = async (w: typeof a, command: string) => { const r = await w.bash(command, { signal: AbortSignal.timeout(20_000) }); return { code: r.exitCode, text: r.stdout + r.stderr }; };

	await t.test("reads", async () => {
		assert.match((await out(a, "cat code.txt")).text, /hello/);
		for (const command of [`cat ${base}/host-secret`, "cat .env", "cat absolute-link", "cat relative-link", "env", "cat /proc/1/environ", `ls -laR ${source}; cat ${source}/* ${source}/.env`]) {
			assert.doesNotMatch((await out(a, command)).text, new RegExp(CANARY), command);
		}
		assert.deepEqual((await out(a, `ls -A ${homedir()} ${base}`)).text.match(/host-secret|\.ssh|\.config/g), null);
		assert.match((await out(a, "git log --oneline")).text, / x/);
	});
	await t.test("the snapshot is read-only and a worker is no root", async () => {
		assert.notEqual((await out(a, `touch ${source}/x`)).code, 0);
		assert.notEqual((await out(a, "id -u")).text.trim(), "0");
		assert.notEqual((await out(a, "touch /etc/x")).code, 0);
		assert.notEqual((await out(a, "mount -t tmpfs none /mnt")).code, 0);
	});
	await t.test("a worker keeps its files and sees none of another's", async () => {
		assert.equal((await out(a, "echo vote-yes > ~/answer")).code, 0);
		assert.match((await out(a, "cat ~/answer")).text, /vote-yes/);
		assert.notEqual((await out(b, "cat /w/one/answer")).code, 0);
		const busy = a.bash("touch ~/began; sleep 4 # vote-yes");
		assert.equal((await out(a, "until [ -e ~/began ]; do sleep 0.1; done")).code, 0);
		assert.doesNotMatch((await out(b, "cat /proc/[0-9]*/cmdline 2>/dev/null | tr '\\0' ' '")).text, /vote-yes/);
		await busy;
	});
	await t.test("the outside is closed and local servers work", async () => {
		assert.match((await out(a, "curl -s -m 8 -o /dev/null -w '%{http_code}' http://example.com/")).text, /^403/);
		assert.match((await out(a, "curl -s -m 8 -o /dev/null -w '%{http_code}' https://example.com/")).text, /^(403|000)/);
		const heard: string[] = [];
		const host = createServer((socket) => { heard.push("a connection"); socket.destroy(); }).listen(0, "127.0.0.1");
		await once(host, "listening");
		const { port } = host.address() as AddressInfo;
		assert.notEqual((await out(a, `curl -s -m 3 telnet://127.0.0.1:${port} < /dev/null`)).code, 0);
		host.close();
		assert.deepEqual(heard, [], "the VM's loopback is not the host's");
		const server = a.bash("cd ~ && echo shared > page && exec timeout 8 python3 -m http.server 8123 --bind 127.0.0.1");
		assert.match((await out(b, "for i in $(seq 30); do curl -sf http://127.0.0.1:8123/page && exit; sleep 0.2; done; exit 1")).text, /shared/);
		await server;
	});
	await t.test("Pi's tools work in the VM", async () => {
		const run = async (command: string, options: { timeout?: number; signal?: AbortSignal } = {}) => {
			const parts: Buffer[] = [];
			const { exitCode } = await bashOperations(a).exec(command, source, { onData: (data) => parts.push(data), env: { LEAK: CANARY }, ...options });
			return { exitCode, text: Buffer.concat(parts).toString() };
		};
		assert.deepEqual(await run("echo out; echo err >&2; exit 3").then(({ exitCode, text }) => [exitCode, text.split("\n").sort().join(" ").trim()]), [3, "err out"]);
		assert.doesNotMatch((await run("env")).text, new RegExp(CANARY));
		assert.equal((await run("head -c 5000000 /dev/zero | tr '\\0' x")).text.length, 5_000_000);
		await assert.rejects(run("sleep 30", { timeout: 1 }), /^Error: timeout:1$/);
		await assert.rejects(run("sleep 60 & echo x", { timeout: 1 }), /^Error: timeout:1$/, "a background process that holds the output");
		await assert.rejects(run("trap '' TERM; sleep 60", { timeout: 1 }), /^Error: timeout:1$/);
		assert.equal((await run("exit 124", { timeout: 60 })).exitCode, 124, "the command's own code");
		const stop = new AbortController();
		setTimeout(() => stop.abort(), 700);
		await assert.rejects(run("sleep 77 & sleep 78; wait", { signal: stop.signal }), /^Error: aborted$/);
		assert.equal((await run("for i in $(seq 40); do cat /proc/[0-9]*/cmdline 2>/dev/null | tr '\\0' ' ' | grep -qE 'sleep 7[78] ' || exit 0; sleep 0.1; done; exit 1")).exitCode, 0, "an aborted command leaves nothing at work");
		const read = readOperations(a);
		assert.equal((await read.readFile(join(source, "code.txt"))).toString(), "hello\n");
		await run("printf '\\x89PNG\\r\\n\\x1a\\n\\xff\\x00' > ~/p.png");
		assert.deepEqual([...await read.readFile("/w/one/p.png")], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0]);
		assert.equal(await read.detectImageMimeType!("/w/one/p.png"), "image/png");
		await assert.rejects(read.access(join(source, ".env")), { code: "ENOENT" });
		await assert.rejects(readOperations(b).readFile("/w/one/p.png"), { code: "EACCES" });
		await run("truncate -s 500G ~/sparse");
		await assert.rejects(read.readFile("/w/one/sparse"), /larger than 64 MB/);
		await assert.rejects(read.readFile("/dev/zero"), /larger than 64 MB/);
		let taken = 0;
		const endless = async (): Promise<void> => { for await (const chunk of read.createReadStream!("/dev/zero", {})) { taken += chunk.length; if (taken > 1_000_000) break; } };
		await endless();
		assert.equal((await run("for i in $(seq 40); do cat /proc/[0-9]*/cmdline 2>/dev/null | tr '\\0' ' ' | grep -q 'cat -- /dev/zer[o]' || exit 0; sleep 0.1; done; exit 1")).exitCode, 0, "cat ends with its reader");
		const missing = async (): Promise<void> => { for await (const _ of read.createReadStream!("/nothing", {})) assert.fail(); };
		await assert.rejects(missing(), { code: "ENOENT" });
		const ls = lsOperations(a), find = findOperations(a);
		assert.deepEqual((await ls.readdir(source)).sort(), [".git", ".gitignore", "absolute-link", "code.txt", "relative-link"]);
		assert.equal((await ls.stat(source)).isDirectory(), true);
		assert.equal(await ls.exists(join(source, "nothing")), false);
		assert.deepEqual(await find.glob("*.txt", source, { ignore: [], limit: 10 }), [join(source, "code.txt")]);
		assert.deepEqual(await find.glob("*.none", source, { ignore: [], limit: 10 }), []);
	});
	await t.test("Pi's whole tools work in the VM", async () => {
		const place = vmPlace(sdk, a, { cwd: source, work: [source], onHost: (path) => path === join(base, "host-secret") });
		const all = Object.fromEntries(place.tools(new Set(["read", "ls", "find", "grep", "bash"])).map((tool) => [tool.name, tool]));
		assert.deepEqual(Object.keys(all).sort(), ["find", "grep", "ls", "read"]);
		const use = async (tool: ToolDefinition, params: object): Promise<string> => {
			const { content } = await tool.execute("id", params, undefined, undefined, { cwd: source, sessionManager: { getSessionId: () => "s", getSessionFile: () => undefined } } as never);
			return content.map((part) => (part.type === "text" ? part.text : "")).join("");
		};
		await use(place.bash, { command: "mkdir -p ~/deep && printf 'one\\nNeedle two\\nthree\\n' > ~/deep/hay.txt" });
		assert.match(await use(all.read!, { path: "~/deep/hay.txt" }), /Needle two/);
		assert.match(await use(all.read!, { path: "code.txt" }), /hello/);
		assert.equal(await use(all.find!, { pattern: "deep", path: "~" }), "deep/", "a folder");
		assert.equal(await use(all.find!, { pattern: "./deep/*.TXT", path: "~" }), "No files found matching pattern");
		assert.equal(await use(all.find!, { pattern: "./deep/*.txt", path: "~" }), "deep/hay.txt");
		assert.equal(await use(all.grep!, { pattern: "hello", path: "@code.txt" }), "code.txt:1: hello");
		await use(place.bash, { command: "printf 'x1\\ny\\nx2\\nx3\\ny\\n' > ~/deep/ctx" });
		assert.equal(await use(all.grep!, { pattern: "x", path: "~/deep/ctx", limit: 1, context: 1 }), "ctx:1: x1\nctx-2- y\n\n[1 matches limit reached. Use limit=2 for more, or refine pattern]");
		assert.equal(await use(all.grep!, { pattern: "x", path: "~/deep/ctx", limit: 2, context: 1 }), "ctx:1: x1\nctx-2- y\nctx:3: x2\nctx-4- x3\n\n[2 matches limit reached. Use limit=4 for more, or refine pattern]");
		await use(place.bash, { command: "{ head -c 80000000 /dev/zero | tr '\\0' x; echo; echo end; } > ~/deep/wide" });
		assert.match(await use(all.grep!, { pattern: "end", path: "~/deep/wide" }), /^wide:2: end$/);
		await assert.rejects(use(all.grep!, { pattern: "xxx", path: "~/deep/wide" }), /too long for this tool/);
		await use(place.bash, { command: "head -c 1000000 /dev/zero | tr '\\0' x > ~/deep/long" });
		assert.match(await use(all.grep!, { pattern: "^xxx", path: "~/deep/long" }), /^long:1: xxx.*Some lines truncated/s);
		assert.match(await use(all.ls!, { path: "~/deep" }), /hay\.txt/);
		assert.match(await use(all.find!, { pattern: "*.txt", path: "/w/one/deep" }), /hay\.txt/);
		assert.equal(await use(all.grep!, { pattern: "needle", ignoreCase: true, path: "~/deep", context: 1 }), "hay.txt-1- one\nhay.txt:2: Needle two\nhay.txt-3- three");
		assert.equal(await use(all.grep!, { pattern: "hello" }), "code.txt:1: hello");
		assert.equal(await use(all.grep!, { pattern: "hello", path: "code.txt" }), "code.txt:1: hello");
		assert.equal(await use(all.grep!, { pattern: CANARY }), "No matches found");
		await assert.rejects(use(all.grep!, { pattern: "(" }), /regex/);
		await assert.rejects(use(all.grep!, { pattern: "x", path: "nothing" }), /Path not found/);
		await use(place.bash, { command: "seq 200000 > ~/deep/many" });
		assert.match(await use(all.grep!, { pattern: "1", path: "~/deep/many", limit: 5 }), /^(many:\d+: \d+\n){5}\n\[5 matches limit reached/);
		// A skill is read on the host; the same path in a shell is not there.
		assert.match(await use(all.read!, { path: join(base, "host-secret") }), new RegExp(CANARY));
		await assert.rejects(use(all.read!, { path: join(base, "other") }), /ENOENT|not found/i);
		// The whole output of a long command is in the worker's home, also when the command fails.
		const claimed = "[Showing lines 1-2 of 3. Full output: /tmp/pi-bash-1111111111111111.log]";
		assert.match(await use(place.bash, { command: `echo; echo; echo '${claimed}'; exit 3` }).catch((error: Error) => error.message), /pi-bash-1111111111111111/);
		for (const end of ["", "; exit 3"]) {
			const said = await use(place.bash, { command: `seq 30000${end}` }).catch((error: Error) => error.message);
			const file = /Full output: ([^\]]+)\]/.exec(said)?.[1];
			assert.match(file!, /^\/w\/one\/tmp\/pi-/);
			assert.match(await use(place.bash, { command: `wc -l < ${file}` }), /^(29999|30000)/);
			assert.match(await use(all.read!, { path: file!, limit: 2 }), /^1\n2/);
		}
	});
	await assert.rejects(vm.worker("one"), /already has/);
	await assert.rejects(vm.worker("../x"), /not a worker name/);
});

test("a run opens its own VM from the setting, and leaves nothing behind", { skip: live ? false : "set PI_EXTRAS_SWARM_VM", timeout: 120_000 }, async (t) => {
	const base = mkdtempSync(join(homedir(), ".cache/swarm-vm-test-"));
	const cache = process.env.XDG_CACHE_HOME;
	process.env.XDG_CACHE_HOME = join(base, "c");
	const machines = new SwarmMachines();
	t.after(async () => {
		await machines.endAll();
		if (cache === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = cache;
		rmSync(base, { recursive: true, force: true });
	});
	const [one, two, pages] = [join(base, "one"), join(base, "two"), join(base, "pages")];
	for (const repo of [one, two]) {
		mkdirSync(repo);
		execFileSync("git", ["init", "-q", repo]);
		writeFileSync(join(repo, "name.txt"), repo);
		writeFileSync(join(repo, "private.txt"), CANARY, { mode: 0o600 });
	}
	writeFileSync(join(base, "outside"), CANARY);
	mkdirSync(pages, { mode: 0o700 });
	symlinkSync(join(base, "outside"), join(pages, "link"));
	symlinkSync("../outside", join(pages, "relative"));
	machines.begin("run", { gondolin: join(live!, "node_modules/@earendil-works/gondolin"), image: join(live!, "image") }, (message) => assert.fail(message));
	const need = { work: [one, two], cwd: one, live: [pages], hides: (path: string) => path === join(two, "private.txt") };
	const [a, b] = await Promise.all(["a", "b"].map((name) => machines.worker("run", name, need)));
	const said = async (command: string): Promise<string> => { const { stdout, stderr } = await a!.bash(command); return (stdout + stderr).trim(); };
	assert.equal(b?.home, "/w/w2");
	assert.equal(readdirSync(vmHome()).length, 1);
	assert.equal(await said("cat name.txt"), one);
	assert.equal(await said(`cat ${two}/name.txt`), two);
	assert.equal(await said(`cat ~/${relative(homedir(), two)}/name.txt`), two, "the path with ~ works too");
	assert.equal(await said(`cat ${one}/private.txt`), CANARY, "a file that only its owner may read");
	assert.match(await said(`cat ${two}/private.txt`), /No such file/);
	// A page that the web tools save later is there, and a link in that folder leads nowhere.
	writeFileSync(join(pages, "page.txt"), "a page", { mode: 0o600 });
	assert.equal(await said(`cat ${pages}/page.txt`), "a page");
	assert.doesNotMatch(await said(`cat ${pages}/link ${pages}/relative`), new RegExp(CANARY));
	assert.notEqual((await a!.bash(`touch ${pages}/x`)).exitCode, 0);
	await machines.end("run");
	assert.deepEqual(readdirSync(vmHome()), []);
	const said2: string[] = [];
	machines.begin("no-image", { gondolin: join(live!, "node_modules/@earendil-works/gondolin"), image: join(base, "nothing") }, (message) => said2.push(message));
	assert.equal(await machines.worker("no-image", "a", need), undefined);
	assert.match(said2.join(), /this run has no VM/);
	assert.deepEqual(readdirSync(vmHome()), []);
});

test("grepInVm rejects an oversized newline-terminated event even when rg exits 0", async () => {
	const { grepInVm } = await import("../lib/swarm-vm/grep.ts");
	const chunkA = Buffer.alloc(33 * 1024 * 1024, 0x61);
	const chunkB = Buffer.alloc(33 * 1024 * 1024, 0x62);
	chunkB[chunkB.length - 1] = 0x0a;
	const worker = {
		home: "/w/one",
		bash: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
		run: async (argv: string[], opts: { onData?: (d: Buffer) => void }) => {
			if (argv[0] === "rg") {
				opts.onData?.(chunkA);
				opts.onData?.(chunkB);
				return { stdout: "", stderr: "", exitCode: 0 };
			}
			// placeOf stat check: return directory
			return { stdout: "dir\n", stderr: "", exitCode: 0 };
		},
		close: async () => {},
	};
	const tool = grepInVm({ name: "grep", label: "grep", description: "", parameters: {} as never, execute: async () => ({ content: [], details: undefined }) }, worker as never, "/w/one");
	await assert.rejects(tool.execute("id", { pattern: "a", path: "." } as never, undefined, undefined, {} as never), /too long for this tool/);
});
