/**
 * `readOnlyShell`: a read-only child that also gets bash, which runs in a
 * sandbox with read-only files, a private /tmp, no network and no view of
 * other processes. Without a sandbox, its bash does not run at all.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { checkAllowlist } from "../lib/subagents/allowlist.ts";
import { childToolNames, noShell } from "../lib/subagents/child.ts";
import { childInstructions } from "../lib/subagents/format.ts";
import { readOnlyShellFor, readOnlyShellPrefix, NO_HIDING } from "../lib/subagents/sandbox.ts";
import { unixSocketFilter } from "../lib/subagents/seccomp.ts";
import { subagentTool } from "../lib/subagents/tools.ts";
import { teamHarness } from "./support/team-harness.ts";

test("a read-only shell child gets bash beside the read tools, and no tool that writes", () => {
	const parent = ["read", "bash", "edit", "write", "grep", "web_search", "message"];
	assert.deepEqual(childToolNames(parent, true, [], true), ["read", "grep", "find", "ls", "bash", "web_search"]);
	assert.deepEqual(childToolNames(parent, true), ["read", "grep", "find", "ls", "web_search"], "plain readOnly has no bash");
	const available = childToolNames(parent, true, [], true);
	assert.deepEqual(checkAllowlist(["read", "bash"], available, true, true), { ok: true, tools: ["read", "bash"] });
	const refused = checkAllowlist(["bash", "edit"], available, true, true);
	assert.ok(!refused.ok && /cannot list edit/.test(refused.error));
	assert.deepEqual(checkAllowlist(["read", "clock", "message"], available, true, true), { ok: true, tools: ["read"] }, "clock always stays, as message does");
	const plain = checkAllowlist(["bash"], childToolNames(parent, true), true);
	assert.ok(!plain.ok && /cannot list bash/.test(plain.error));
});

test("readOnlyShell makes the child read-only, and only an agent with a shell can pass one on", () => {
	const h = teamHarness();
	const shell = h.spawn("Look.", { name: "looker", readOnlyShell: true });
	assert.equal(h.team.get(shell)!.readOnly, true);
	assert.equal(h.team.get(shell)!.readOnlyShell, true);
	const plain = h.spawn("Read.", { name: "reader", readOnly: true });
	const refused = h.team.spawn({ task: "x", parent: plain, model: "m", readOnly: true, fork: false, blocking: false, readOnlyShell: true });
	assert.ok(!refused.ok && /A read-only subagent without a shell can't start one with readOnlyShell/.test(refused.error));
	const kept = h.team.spawn({ task: "x", parent: shell, model: "m", readOnly: true, fork: false, blocking: false, readOnlyShell: true });
	assert.ok(kept.ok && kept.record.readOnlyShell === true);
});

/** The prefix asks only whether bwrap is on PATH; CI runners and macOS have none, so the test gives it one. */
function withBwrapOnPath(run: () => void): void {
	const dir = mkdtempSync(join(tmpdir(), "fake-bwrap-"));
	const saved = process.env.PATH;
	try {
		writeFileSync(join(dir, "bwrap"), "", { mode: 0o755 });
		process.env.PATH = `${dir}${delimiter}${saved ?? ""}`;
		run();
	} finally {
		process.env.PATH = saved;
		rmSync(dir, { recursive: true, force: true });
	}
}

test("the Linux prefix: read-only root, fresh /dev, /proc and /tmp, no network, own process view, then the hidden paths", () => withBwrapOnPath(() => {
	const prefix = readOnlyShellPrefix(NO_HIDING, "linux");
	assert.ok(prefix);
	assert.deepEqual(prefix.slice(0, 2), ["/bin/sh", "-c"]);
	assert.match(prefix[2]!, /^exec 4<&0; printf '(\\[0-7]{3}){120}' \| \{ exec "\$0" "\$@" 3<&0 0<&4 4<&-; \}$/, "the filter is in the command line, not in a file");
	assert.deepEqual(prefix.slice(3), ["bwrap", "--seccomp", "3", "--ro-bind", "/", "/", "--dev", "/dev", "--unshare-pid", "--unshare-ipc", "--proc", "/proc", "--tmpfs", "/tmp",
		"--unshare-net", "--die-with-parent", "--setenv", "GIT_OPTIONAL_LOCKS", "0", "--setenv", "TMPDIR", "/tmp"]);
	assert.equal(readOnlyShellPrefix(NO_HIDING, "win32"), undefined);
	assert.equal(readOnlyShellPrefix(NO_HIDING, "linux", undefined, "riscv64"), undefined, "no filter, no shell");
	// The literal /tmp, not tmpdir(): bwrap's --tmpfs covers /tmp itself whatever TMPDIR says, and the prefix binds back
	// the top folder of a cwd directly under /tmp, which must exist. On macOS tmpdir() is under /var/folders, so
	// tmpdir() would not reach this branch there. The folder holds only empty folders and goes in the finally below.
	const root = mkdtempSync("/tmp/subagents-roshell-");
	try {
		mkdirSync(join(root, "repo", "sub"), { recursive: true });
		assert.deepEqual(readOnlyShellPrefix(NO_HIDING, "linux", join(root, "repo", "sub"))!.slice(-3), ["--ro-bind", root, root], "a folder under /tmp stays seen");
	} finally { rmSync(root, { recursive: true, force: true }); }
}));

test("macOS has no read-only shell: sandbox-exec leaves system services that write", () => {
	assert.equal(readOnlyShellPrefix(NO_HIDING, "darwin"), undefined);
});

test("the seccomp filter: 15 instructions for x64 and arm64, none for an unknown architecture", () => {
	assert.equal(unixSocketFilter("x64")!.length, 120);
	assert.equal(unixSocketFilter("arm64")!.length, 120);
	assert.equal(unixSocketFilter("arm64")!.readUInt32LE(12), 0xc00000b7, "the arm64 audit architecture");
	assert.equal(unixSocketFilter("riscv64"), undefined);
});

/** Runs a classic BPF program over one system call, as the kernel does: the filter's answer. */
function answerOf(filter: Buffer, call: { audit: number; nr: number; args?: readonly number[] }): number {
	const data = Buffer.alloc(64);
	data.writeUInt32LE(call.nr >>> 0, 0);
	data.writeUInt32LE(call.audit, 4);
	(call.args ?? []).forEach((value, index) => data.writeUInt32LE(value >>> 0, 16 + index * 8));
	let held = 0;
	for (let at = 0; at < filter.length / 8; at++) {
		const code = filter.readUInt16LE(at * 8), jt = filter.readUInt8(at * 8 + 2), jf = filter.readUInt8(at * 8 + 3), k = filter.readUInt32LE(at * 8 + 4);
		if (code === 0x20) held = data.readUInt32LE(k);
		else if (code === 0x54) held = (held & k) >>> 0;
		else if (code === 0x15) at += held === k ? jt : jf;
		else if (code === 0x35) at += held >= k ? jt : jf;
		else if (code === 0x06) return k;
		else assert.fail(`instruction ${at} has the unknown code ${code}`);
	}
	return assert.fail("the program ends without an answer");
}

test("the seccomp filter refuses each way to a Unix socket that can name its peer, and nothing else", () => {
	const ALLOW = 0x7fff0000, DENY = 0x0005000d;
	const FLAGS = 0o2004000; // SOCK_CLOEXEC | SOCK_NONBLOCK
	const [STREAM, DGRAM, RAW, SEQPACKET] = [1, 2, 3, 5];
	for (const { arch, audit, socket, socketpair, connect, sendto } of [
		{ arch: "x64", audit: 0xc000003e, socket: 41, socketpair: 53, connect: 42, sendto: 44 },
		{ arch: "arm64", audit: 0xc00000b7, socket: 198, socketpair: 199, connect: 203, sendto: 206 },
	]) {
		const filter = unixSocketFilter(arch)!;
		const says = (nr: number, ...args: number[]) => answerOf(filter, { audit, nr, args });
		for (const flags of [0, FLAGS]) {
			for (const type of [STREAM, DGRAM, RAW, SEQPACKET]) assert.equal(says(socket, 1, type | flags), DENY, `${arch} socket(AF_UNIX, ${type})`);
			for (const type of [STREAM, SEQPACKET]) assert.equal(says(socketpair, 1, type | flags), ALLOW, `${arch} socketpair(${type}): its two ends know only each other`);
			// Linux makes a datagram socket of SOCK_RAW too.
			for (const type of [DGRAM, RAW, 0, 4, 10]) assert.equal(says(socketpair, 1, type | flags), DENY, `${arch} socketpair(${type})`);
			assert.equal(says(socket, 2, DGRAM | flags), ALLOW, `${arch} an internet socket`);
		}
		for (const nr of [0, 1, connect, sendto]) assert.equal(says(nr, 1, DGRAM), ALLOW, `${arch} call ${nr}`);
		assert.equal(says(425), DENY, "io_uring_setup");
		assert.equal(says(0x40000000 + socketpair, 1, STREAM), DENY, "x32");
		assert.equal(answerOf(filter, { audit: 0x40000003, nr: 1 }), DENY, "another architecture's call");
	}
});

test("without a sandbox, the child's bash refuses every command", async () => {
	const bash = { name: "bash", label: "bash", description: "", parameters: {}, execute: async () => assert.fail("must not run") };
	const off = noShell(bash as never, "bwrap failed: no user namespaces");
	await assert.rejects(off.execute("id", { command: "ls" }, undefined, undefined, undefined as never), /bash is off: readOnlyShell needs a sandbox .* bwrap failed: no user namespaces/);
});

test("the spawn is refused where no read-only shell sandbox runs", async () => {
	const h = teamHarness();
	const allowed = [{ ref: "anthropic/claude-opus-5-5", model: { provider: "anthropic", id: "claude-opus-5-5", name: "Opus" } }];
	let problem: string | undefined = "bwrap is not installed.";
	const tool = subagentTool({ team: h.team, allowed: allowed as never, fallbackModel: allowed[0]!.ref, thinking: {}, modelTable: "", guide: "", replyTimeoutMs: 60_000, now: Date.now,
		childTools: (readOnly, shell) => childToolNames(["read", "bash", "edit"], readOnly, [], shell), shellProblem: () => problem }, "main");
	const run = (params: Record<string, unknown>) => (tool.execute as any)("id", params, undefined, undefined);
	await assert.rejects(run({ task: "x", readOnlyShell: true }), /readOnlyShell needs a sandbox .* bwrap is not installed\./);
	problem = undefined;
	await run({ task: "x", name: "looker", readOnlyShell: true, tools: ["bash"] });
	assert.equal(h.team.get("looker")!.readOnlyShell, true);
	assert.deepEqual(h.team.get("looker")!.tools, ["bash"]);
	await h.team.close();
});

test("the child's instructions say what its shell can do", () => {
	const text = childInstructions({ name: "looker", parent: "main", readOnly: true, readOnlyShell: true, canSpawn: false, roster: "" });
	assert.match(text, /Your bash runs in a sandbox: files are read-only, \/tmp is private and empty at each command, there is no network/);
	assert.match(text, /git log, git show and git diff work/);
});

const bwrapWorks = process.platform === "linux" && spawnSync("bwrap", ["--ro-bind", "/", "/", "--unshare-net", "true"]).status === 0;

test("a real read-only shell: reads and git work; writes, the network and the hidden folder don't", { skip: !bwrapWorks && "needs a working bwrap" }, () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "subagents-roshell-")));
	try {
		const repo = join(root, "repo");
		const hidden = join(root, "hidden");
		mkdirSync(repo); mkdirSync(hidden);
		writeFileSync(join(hidden, "secret"), "s");
		writeFileSync(join(repo, "a.txt"), "a\n");
		const git = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" });
		git("init", "-q"); git("add", "a.txt"); git("commit", "-qm", "first");
		writeFileSync(join(repo, "a.txt"), "b\n");
		const prefix = readOnlyShellFor({ dirs: [hidden], files: [] }, (why) => assert.fail(why), repo)?.();
		assert.ok(prefix);
		const run = (command: string) => spawnSync(prefix[0]!, [...prefix.slice(1), "sh", "-c", command], { encoding: "utf8", cwd: repo });
		assert.equal(run("cat a.txt").stdout, "b\n");
		assert.match(run("git log --oneline").stdout, /first/);
		assert.match(run("git diff").stdout, /^\+b$/m);
		assert.equal(run("git status --short").stdout, " M a.txt\n");
		assert.match(run("echo x > made.txt").stderr, /Read-only file system/);
		assert.equal(run("echo t > /tmp/t && cat /tmp/t").stdout, "t\n", "/tmp takes writes");
		assert.equal(run("test -e /tmp/t && echo kept || echo gone").stdout, "gone\n", "a fresh /tmp at each command");
		assert.equal(run("tail -n +3 /proc/net/dev | cut -d: -f1 | tr -d ' '").stdout, "lo\n", "only loopback");
		assert.ok(Number(run("ls /proc | grep -c '^[0-9]'").stdout) < 10, "only its own processes");
		assert.equal(run(`ls -A ${JSON.stringify(hidden)}`).stdout, "");
		assert.equal(run("echo hi > /dev/null && echo ok").stdout, "ok\n");
		const unix = run(`python3 -c "import socket; socket.socket(socket.AF_UNIX).connect('/run/dbus/system_bus_socket')"`);
		assert.match(unix.stderr, /PermissionError: \[Errno 13\]/, "no Unix socket can be made");
		assert.equal(run(`python3 -c "import socket; a, b = socket.socketpair(); a.send(b'p'); print(b.recv(1).decode())"`).stdout, "p\n", "socketpair still works");
		assert.equal(run("echo a | cat | tr a b").stdout, "b\n", "pipes work");
		const stdin = spawnSync(prefix[0]!, [...prefix.slice(1), "sh", "-c", "cat"], { encoding: "utf8", cwd: repo, input: "from stdin" });
		assert.equal(stdin.stdout, "from stdin", "the command keeps its own stdin");
		assert.equal(run("ls /dev/mqueue 2>/dev/null; ipcs -m 2>/dev/null | grep -c '^0x' || true").stdout.trim().split("\n").at(-1), "0", "no host shared memory");
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("a real read-only shell can't reach a program's datagram socket, and Node's child processes still talk to each other", { skip: !bwrapWorks && "needs a working bwrap" }, async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "subagents-roshell-")));
	const at = join(root, "s");
	const got = join(root, "got");
	// A program of the user's outside the sandbox that takes datagrams, as the journal and a service manager do.
	const program = spawn("python3", ["-c", "import socket, sys\ns = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)\ns.bind(sys.argv[1])\nprint('ready', flush=True)\nwhile True:\n    open(sys.argv[2], 'ab').write(s.recv(99) + b'\\n')", at, got], { stdio: ["ignore", "pipe", "inherit"] });
	try {
		await once(program.stdout, "data");
		const prefix = readOnlyShellFor(NO_HIDING, (why) => assert.fail(why), root)?.();
		assert.ok(prefix);
		const run = (command: string, ...args: string[]) => spawnSync(prefix[0]!, [...prefix.slice(1), command, ...args], { encoding: "utf8", cwd: root, timeout: 20_000 });
		const python = (code: string) => run("python3", "-c", `import socket\n${code}`);
		assert.equal(python(`import os; print(os.path.exists(${JSON.stringify(at)}))`).stdout, "True\n", "the socket is in its view");
		for (const type of ["SOCK_DGRAM", "SOCK_RAW"]) {
			assert.match(python(`a, b = socket.socketpair(socket.AF_UNIX, socket.${type}); a.sendto(b"sendto", ${JSON.stringify(at)})`).stderr, /PermissionError: \[Errno 13\]/, type);
			assert.match(python(`a, b = socket.socketpair(socket.AF_UNIX, socket.${type}); a.connect(${JSON.stringify(at)}); a.send(b"connect")`).stderr, /PermissionError: \[Errno 13\]/, type);
		}
		for (const type of ["SOCK_STREAM", "SOCK_SEQPACKET"]) {
			assert.equal(python(`a, b = socket.socketpair(socket.AF_UNIX, socket.${type}); a.send(b"p"); print(b.recv(1).decode())`).stdout, "p\n", type);
			assert.match(python(`a, b = socket.socketpair(socket.AF_UNIX, socket.${type}); a.connect(${JSON.stringify(at)})`).stderr, /OSError|ConnectionRefusedError|IsADirectoryError/, `${type}: a pair stays a pair`);
			assert.match(python(`a, b = socket.socketpair(socket.AF_UNIX, socket.${type}); b.close(); a.sendto(b"x", ${JSON.stringify(at)})`).stderr, /Error/, type);
		}
		assert.equal(existsSync(got) ? readFileSync(got, "utf8") : "", "", "nothing reached the program");
		writeFileSync(join(root, "child.cjs"), "process.on('message', (m) => { process.send(m + '-back'); process.disconnect(); });");
		const node = run(process.execPath, "-e", "const child = require('node:child_process').fork('./child.cjs', [], { stdio: ['pipe', 'pipe', 'inherit', 'ipc'] }); child.on('message', (m) => console.log(m)); child.send('there');");
		assert.equal(node.stdout, "there-back\n", node.stderr);
	} finally { program.kill(); rmSync(root, { recursive: true, force: true }); }
});

test("a real read-only shell puts temp files in its private /tmp, whatever TMPDIR main has", { skip: !bwrapWorks && "needs a working bwrap" }, () => {
	const prefix = readOnlyShellFor(NO_HIDING, (why) => assert.fail(why))?.();
	assert.ok(prefix);
	const run = spawnSync(prefix[0]!, [...prefix.slice(1), "/bin/sh", "-c", "mktemp && echo $TMPDIR"], { encoding: "utf8", env: { ...process.env, TMPDIR: "/var/tmp" } });
	assert.equal(run.status, 0, run.stderr);
	assert.match(run.stdout, /^\/tmp\/tmp\.\w+\n\/tmp\n$/);
});
