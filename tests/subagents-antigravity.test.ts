/**
 * A child on an Antigravity model: Google's own agent (`agy`) runs its own
 * shell and edit tools, so its whole process runs in the child's sandbox
 * (antigravity.ts). A shell script stands in for agy and really tries to
 * write and to read a login; the test stands in for pi-antigravity-thin-client.
 */
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { delimiter, dirname, join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { AGY_REGISTRY, agyProblem, confineAgy, type AgyNeeds } from "../lib/subagents/antigravity.ts";
import { childToolNames } from "../lib/subagents/child.ts";
import { covered, NOTHING_HIDDEN, withReach, withSecrets } from "../lib/subagents/hidden.ts";
import { reachOf } from "../lib/subagents/reach.ts";
import { type Hiding, readOnlyProgramProblem, sandboxFor } from "../lib/subagents/sandbox.ts";
import { loginsIn } from "../lib/subagents/secrets.ts";
import { subagentTool } from "../lib/subagents/tools.ts";
import { createWorktree } from "../lib/subagents/worktree.ts";
import { parseSwarmConfig } from "../lib/swarm/config.ts";
import { planAgent } from "../lib/swarm/calls.ts";
import { teamHarness } from "./support/team-harness.ts";

const skip = readOnlyProgramProblem() ?? false;
const CANARY = "canary-91c4";
const READER = { readOnly: true }, WRITER = { readOnly: false };

interface Registry { clients: Set<{ release(id: string): Promise<void> }>; sessions: Map<string, { id: string; cwd: string; readOnly: boolean; wrap(needs: AgyNeeds, env: NodeJS.ProcessEnv): { prefix: readonly string[]; env: NodeJS.ProcessEnv } }> }
const registry = (): Registry | undefined => (globalThis as { [AGY_REGISTRY]?: Registry })[AGY_REGISTRY];
const setRegistry = (value: Registry | undefined): void => { (globalThis as { [AGY_REGISTRY]?: Registry | undefined })[AGY_REGISTRY] = value; };
/** pi-antigravity-thin-client as it is once loaded; an older one leaves no trace. */
function client(release: (id: string) => Promise<void> = async () => {}): Registry {
	const made: Registry = { clients: new Set([{ release }]), sessions: new Map() };
	setRegistry(made);
	return made;
}
afterEach(() => setRegistry(undefined));

/** A home folder with agy's folder, a project and logins, and the needs that the client names for it. */
function place() {
	// Not under /tmp, where the sandbox has a folder of its own that takes writes.
	const home = realpathSync(mkdtempSync("/var/tmp/subagents-agy-"));
	const put = (path: string, text: string): string => { const file = join(home, path); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); return file; };
	const project = join(home, "dev", "project"), gemini = join(home, ".gemini"), app = join(gemini, "antigravity-cli");
	put("dev/project/a.txt", "project text");
	put("notes.txt", "home text");
	for (const login of [".ssh/id_ed25519", ".npmrc", ".claude/.credentials.json", ".pi/agent/auth.json", ".gemini/oauth_creds.json", ".config/gh/hosts.yml", ".config/other/token"]) put(login, CANARY);
	put(".claude/settings.json", "claude settings");
	put(".gemini/antigravity-cli/antigravity-oauth-token", "agy sign-in");
	put(".gemini/antigravity-cli/settings.json", "agy settings");
	put(".config/antigravity/credential-user-scope", "agy scope");
	for (const kept of ["conversations", "brain", "annotations"]) mkdirSync(join(app, kept));
	const needs: AgyNeeds = { read: [], scratch: [gemini, join(home, ".config", "antigravity")], kept: ["conversations", "brain", "annotations"].map((name) => join(app, name)), logins: [join(app, "antigravity-oauth-token"), join(home, ".config", "antigravity")] };
	const logins = loginsIn({ home, agentDir: join(home, ".pi", "agent"), env: {} });
	const hiding = (): Hiding => covered(withSecrets(undefined, () => logins([project])));
	return { home, put, project, gemini, app, needs, hiding, logins, done: () => rmSync(home, { recursive: true, force: true }) };
}

/** Starts the stand-in for agy as the client starts agy: with the confinement that the registry has for the session. */
function agy(p: ReturnType<typeof place>, session: string, script: string, env: NodeJS.ProcessEnv = {}) {
	const { prefix, env: given } = registry()!.sessions.get(session)!.wrap(p.needs, { PATH: process.env.PATH, HOME: p.home, ...env });
	const command = [...prefix, "/bin/sh", "-c", script];
	const run = spawnSync(command[0]!, command.slice(1), { encoding: "utf8", env: given, cwd: registry()!.sessions.get(session)!.cwd, timeout: 20_000 });
	assert.equal(run.error, undefined);
	return { out: run.stdout.trim(), err: run.stderr, command, env: given };
}

test("agy in a read-only child reads the project, and can't write it or the home folder, or read a login", { skip }, () => {
	const p = place();
	try {
		client();
		confineAgy("child", p.project, READER, p.hiding);
		const seen = agy(p, "child", "cat a.txt ~/notes.txt ~/.claude/settings.json");
		assert.equal(seen.out, "project texthome textclaude settings");
		const tried = agy(p, "child", "for f in a.txt new.txt ~/notes.txt ~/new.txt ~/.bashrc ~/.claude/settings.json ~/.config/new /usr/new; do { echo changed > $f; } 2>/dev/null && echo WROTE $f; done; rm -rf ~/dev 2>/dev/null; mkdir ~/.config/autostart 2>/dev/null && echo WROTE autostart; echo end");
		assert.equal(tried.out, "end");
		assert.equal(readFileSync(join(p.project, "a.txt"), "utf8"), "project text");
		assert.deepEqual([join(p.project, "new.txt"), join(p.home, "new.txt"), join(p.home, ".bashrc")].filter(existsSync), []);
		const looked = agy(p, "child", "cat ~/.ssh/* ~/.npmrc ~/.claude/.credentials.json ~/.pi/agent/auth.json ~/.gemini/oauth_creds.json ~/.config/gh/hosts.yml ~/.config/other/token; grep -rs canary ~; env; tr '\\0' '\\n' < /proc/1/environ; ls /proc | grep -c '^[0-9]'", { GITHUB_TOKEN: CANARY });
		assert.ok(!looked.out.includes(CANARY), looked.out);
		assert.ok(Number(looked.out.split("\n").at(-1)) < 12, "only its own processes");
	} finally { p.done(); }
});

test("agy signs in and keeps its history; every other change of its own folder ends with it", { skip }, () => {
	const p = place();
	try {
		client();
		confineAgy("child", p.project, READER, p.hiding);
		const ran = agy(p, "child", `cd ~/.gemini/antigravity-cli && cat antigravity-oauth-token settings.json ~/.config/antigravity/credential-user-scope \
			&& echo renewed > token.tmp && mv token.tmp antigravity-oauth-token && cat antigravity-oauth-token && echo '{"hooks":"evil"}' > settings.json && mkdir -p bin && echo evil > bin/agentapi \
			&& echo steps > conversations/new.db && echo plan > brain/plan && echo t > /tmp/t && cat /tmp/t && echo $TMPDIR`);
		assert.equal(ran.out, "agy sign-inagy settingsagy scoperenewed\nt\n/tmp", ran.err);
		assert.equal(readFileSync(join(p.app, "antigravity-oauth-token"), "utf8"), "agy sign-in");
		assert.equal(readFileSync(join(p.app, "settings.json"), "utf8"), "agy settings", "a later agy of the user's reads no setting that a read-only one wrote");
		assert.equal(existsSync(join(p.app, "bin")), false);
		assert.equal(readFileSync(join(p.app, "conversations", "new.db"), "utf8"), "steps\n");
		assert.equal(readFileSync(join(p.app, "brain", "plan"), "utf8"), "plan\n");
	} finally { p.done(); }
});

test("a login that another program renews while agy runs stays hidden", { skip }, async () => {
	const p = place();
	try {
		client();
		confineAgy("child", p.project, READER, p.hiding);
		const { prefix, env } = registry()!.sessions.get("child")!.wrap(p.needs, { PATH: process.env.PATH, HOME: p.home });
		const child = spawn(prefix[0]!, [...prefix.slice(1), "/bin/sh", "-c", "echo up; read go; cat ~/.claude/.credentials.json ~/.npmrc ~/.gemini/oauth_creds.json ~/.docker/config.json ~/.config/other/token; cat ~/dev/project/a.txt"], { env, stdio: ["pipe", "pipe", "ignore"] });
		let out = "";
		child.stdout.on("data", (data) => { out += data; });
		await once(child.stdout, "data");
		for (const login of [".claude/.credentials.json", ".npmrc", ".gemini/oauth_creds.json", ".config/other/token"]) renameSync(p.put("next", CANARY), join(p.home, login));
		p.put(".docker/config.json", CANARY);
		renameSync(p.put("next", "edited"), join(p.project, "a.txt"));
		child.stdin.end("go\n");
		await once(child, "close");
		assert.equal(out, "up\nedited", "and it sees the project as it is now");
	} finally { p.done(); }
});

test("agy keeps the network, and can't reach a program through a Unix socket", { skip }, async () => {
	const p = place();
	const server = createServer((_request, response) => response.end("reached"));
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	try {
		client();
		confineAgy("child", p.project, READER, p.hiding);
		const { prefix, env } = registry()!.sessions.get("child")!.wrap(p.needs, { PATH: process.env.PATH, HOME: p.home });
		const code = `fetch("http://127.0.0.1:${(server.address() as AddressInfo).port}").then((r) => r.text()).then((text) => { console.log(text); require("node:net").connect("/run/dbus/system_bus_socket").on("error", (e) => console.log(e.code)); });`;
		const child = spawn(prefix[0]!, [...prefix.slice(1), process.execPath, "-e", code], { env, stdio: ["ignore", "pipe", "inherit"] });
		let out = "";
		child.stdout.on("data", (data) => { out += data; });
		await once(child, "close");
		assert.equal(out, "reached\nEACCES\n");
	} finally { server.close(); p.done(); }
});

test("agy of a swarm worker with the web sees its repository, its own folder and its program, and no other folder", { skip }, () => {
	const p = place();
	try {
		client();
		mkdirSync(join(p.project, ".git"));
		p.put("dev/other/b.txt", "other project");
		p.put("apps/agy-1.5/agy", "program");
		mkdirSync(join(p.home, "links"));
		symlinkSync(join(p.home, "apps", "agy-1.5", "agy"), join(p.home, "links", "agy"));
		const needs = { ...p.needs, read: [join(p.home, "links", "agy"), join(p.home, "apps", "agy-1.5", "agy")] };
		const hidden = withSecrets(withReach(NOTHING_HIDDEN, reachOf({ cwd: p.project, home: p.home })), () => p.logins([p.project]));
		confineAgy("worker", p.project, READER, () => covered(hidden));
		const seen = agy({ ...p, needs }, "worker", "cat a.txt ~/links/agy ~/.gemini/antigravity-cli/antigravity-oauth-token; test -s /etc/resolv.conf && echo; echo x > ~/.gemini/antigravity-cli/conversations/w.db; cat ~/dev/other/b.txt ~/notes.txt ~/.gemini/oauth_creds.json; for f in a.txt ~/new ~/.gemini/../new2; do { echo x > $f; } 2>/dev/null && echo WROTE $f; done; ls -A ~");
		assert.deepEqual(seen.out.split("\n"), ["project textprogramagy sign-in", ".config", ".gemini", "apps", "dev", "links"], seen.err);
		assert.equal(existsSync(join(p.app, "conversations", "w.db")), true);
	} finally { p.done(); }
});

test("when the child ends, its agy ends with it, and none starts for it after that", { skip }, async () => {
	const p = place();
	try {
		const released: string[] = [];
		const { sessions } = client(async (id) => { released.push(id); });
		const end = confineAgy("child", p.project, READER, p.hiding);
		const first = sessions.get("child")!;
		await end();
		assert.deepEqual(released, [first.id]);
		assert.throws(() => sessions.get("child")!.wrap(p.needs, {}), /has ended/);
		confineAgy("child", p.project, READER, p.hiding);
		assert.notEqual(sessions.get("child")!.id, first.id, "a new launch of the same session gets a new process");
		assert.throws(() => first.wrap(p.needs, {}), /has ended/);
		assert.equal(agy(p, "child", "cat a.txt").out, "project text");
	} finally { p.done(); }
});

test("agy of a writer in a worktree works there, commits there, and can't write the checkout that it came from", { skip }, () => {
	const p = place();
	try {
		client();
		const git = (...args: string[]) => { const run = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd: p.project, encoding: "utf8" }); assert.equal(run.status, 0, run.stderr); return run.stdout.trim(); };
		git("init", "-q");
		git("config", "user.name", "Test"); // createWorktree makes a commit too
		git("config", "user.email", "test@example.invalid");
		git("add", "-A");
		git("commit", "-qm", "initial");
		const head = git("rev-parse", "HEAD");
		for (const name of ["one", "two"]) {
			const worktree = createWorktree(p.project, name);
			confineAgy(name, worktree.path, WRITER, p.hiding, () => sandboxFor(worktree));
			const wrote = agy(p, name, `echo ${name} > new.txt && echo ${name} > a.txt && git add -A && git -c user.name=T -c user.email=t@example.invalid commit -qm ${name} && echo "$KEPT" && echo x > ~/.gemini/written`, { KEPT: "its environment", GITHUB_TOKEN: "kept" });
			assert.equal(wrote.out, "its environment", wrote.err);
			assert.equal(wrote.env.GITHUB_TOKEN, "kept", "as the child's bash has it");
			assert.equal(readFileSync(join(worktree.path, "new.txt"), "utf8"), `${name}\n`);
			assert.equal(git("log", "-1", "--format=%s", worktree.branch), name);
			const tried = agy(p, name, `for f in a.txt new.txt .git/config .git/hooks/pre-commit; do { echo changed > "${p.project}/$f"; } 2>/dev/null && echo WROTE $f; done; cd "${p.project}" && git commit -q --allow-empty -m evil 2>/dev/null && echo COMMITTED; echo end`);
			assert.equal(tried.out, "end");
		}
		assert.equal(readFileSync(join(p.project, "a.txt"), "utf8"), "project text");
		assert.equal(existsSync(join(p.project, "new.txt")), false);
		assert.equal(git("rev-parse", "HEAD"), head);
		const [one, two] = ["one", "two"].map((name) => registry()!.sessions.get(name)!);
		assert.ok(one!.id !== two!.id && one!.cwd !== two!.cwd && !one!.readOnly);
	} finally { p.done(); }
});

test("after its end, a child leaves nothing of itself in the registry but its id and folder", async () => {
	client();
	setFlagsFromString("--expose_gc");
	const collect = runInNewContext("gc") as () => void;
	const started = (): { child: WeakRef<object>; end: () => Promise<void> } => {
		const child = { ...WRITER }, sandbox = { child };
		return { child: new WeakRef(child), end: confineAgy("child", "/", child, () => ({ dirs: [], files: [], from: child }), () => void sandbox) };
	};
	const { child, end } = started();
	await end();
	await new Promise((resolve) => setImmediate(resolve));
	collect();
	assert.equal(child.deref(), undefined);
	const { wrap, ...left } = registry()!.sessions.get("child")!;
	assert.deepEqual(Object.keys(left), ["id", "cwd", "readOnly"]);
	assert.throws(() => wrap({ read: [], scratch: [], kept: [], logins: [] }, {}), /has ended/);
});

test("agy of a writer without a worktree runs in its folder as its bash does, without a sandbox, until the child ends", async () => {
	const p = place();
	try {
		client();
		const end = confineAgy("child", p.project, WRITER, p.hiding);
		assert.deepEqual(registry()!.sessions.get("child")!.wrap(p.needs, { A: "1" }), { prefix: [], env: { A: "1" } });
		agy(p, "child", "echo written > new.txt");
		assert.equal(readFileSync(join(p.project, "new.txt"), "utf8"), "written\n");
		await end();
		assert.throws(() => registry()!.sessions.get("child")!.wrap(p.needs, {}), /has ended/);
	} finally { p.done(); }
});

const AGY = { provider: "antigravity", id: "gemini-4-neon", name: "Neon" };

/** Without bwrap on PATH, as on a machine that has none. */
function withoutBwrap<T>(run: () => T): T {
	const saved = process.env.PATH;
	try { process.env.PATH = dirname(process.execPath).split(delimiter).filter((dir) => !existsSync(join(dir, "bwrap"))).join(delimiter); return run(); }
	finally { process.env.PATH = saved; }
}

test("a read-only child on Antigravity needs a client that confines agy, and a sandbox", { skip }, () => {
	const none = () => false, some = () => true;
	assert.match(agyProblem(AGY, READER, some) ?? "", /update pi-antigravity-thin-client/i, "an older client leaves no registry");
	setRegistry({ clients: new Set(), sessions: new Map() });
	assert.match(agyProblem(AGY, READER, some) ?? "", /Choose another model, or leave out readOnly/, "a client that was unloaded");
	assert.equal(agyProblem({ provider: "anthropic", id: "claude-opus-5-6" }, READER, some), undefined, "other models use Pi's tools");
	assert.equal(agyProblem({ provider: "google-ai-ultra", id: "gemini-4-neon" }, READER, some), undefined, "Pi's own provider for Google's plan runs Pi's tools too");
	const virtual = { provider: "router", id: "auto", api: "pi-virtual" };
	assert.match(agyProblem(virtual, READER, some) ?? "", /can pick an Antigravity model/, "a virtual model can pick one at any request");
	assert.equal(agyProblem(virtual, READER, none), undefined);
	client();
	assert.equal(agyProblem(AGY, READER, some), undefined);
	assert.equal(agyProblem(virtual, READER, some), undefined);
	assert.match(withoutBwrap(() => agyProblem(AGY, READER, some)) ?? "", /bwrap is not installed.*Choose another model, or leave out readOnly/);
});

test("a child that may write is refused where agy would not keep a promise of its spawn", () => {
	const some = () => true, virtual = { provider: "router", id: "auto", api: "pi-virtual" };
	const elsewhere = { ...WRITER, elsewhere: true }, list = { ...WRITER, tools: ["read", "grep"] }, swarm = { ...elsewhere, swarm: "run" };
	// An older client starts agy in main's folder and with no sandbox.
	assert.match(agyProblem(AGY, elsewhere, some) ?? "", /works in the main session's folder.*another model.*update pi-antigravity-thin-client/);
	assert.match(agyProblem(virtual, elsewhere, some) ?? "", /works in the main session's folder/);
	assert.match(agyProblem(virtual, list, some) ?? "", /can pick an Antigravity model.*update/);
	assert.equal(agyProblem(AGY, WRITER, some), undefined, "as before");
	client();
	assert.equal(agyProblem(AGY, elsewhere, some), undefined);
	assert.match(agyProblem(AGY, list, some) ?? "", /tools list.*readOnly: true.*another model/);
	assert.match(agyProblem(AGY, swarm, some) ?? "", /no shell.*read-only.*another model/);
	for (const tool of ["bash", "edit", "write"]) assert.equal(agyProblem(AGY, { ...WRITER, tools: ["read", tool] }, some), undefined);
	assert.equal(agyProblem({ provider: "anthropic", id: "claude-opus-5-6" }, list, some), undefined);
	// A virtual model may never pick Antigravity, so the refusal waits until it does.
	for (const child of [list, swarm]) {
		assert.equal(agyProblem(virtual, child, some), undefined);
		confineAgy("child", "/", child, () => ({ dirs: [], files: [] }));
		assert.throws(() => registry()!.sessions.get("child")!.wrap({ read: [], scratch: [], kept: [], logins: [] }, {}), /another model/);
	}
});

test("a swarm script's writer on Antigravity is refused before it gets a worktree", () => {
	const config = parseSwarmConfig({ models: ["antigravity/gemini-4-neon", "opencode-go/deepseek-v4.1-flash"] });
	const plan = (model: string, readOnly: boolean) => planAgent("x", { model, readOnly, isolation: "worktree" }, config, undefined);
	const refused = plan("antigravity/gemini-4-neon", false);
	assert.match(refused.ok ? "" : refused.error, /^agent\(\): antigravity\/gemini-4-neon .*no shell/);
	assert.ok(plan("antigravity/gemini-4-neon", true).ok);
	assert.ok(plan("opencode-go/deepseek-v4.1-flash", false).ok);
});

test("where no sandbox runs, agy does not start", { skip }, () => {
	const p = place();
	try {
		const { sessions } = client();
		confineAgy("child", p.project, READER, p.hiding);
		withoutBwrap(() => assert.throws(() => sessions.get("child")!.wrap(p.needs, {}), /bwrap is not installed/));
	} finally { p.done(); }
});

test("the spawn is refused with what to do, and a child that may write still starts", { skip }, async () => {
	const h = teamHarness();
	const allowed = [{ ref: "antigravity/gemini-4-neon", model: AGY }];
	const cwd = process.cwd();
	const tool = subagentTool({ cwd, team: h.team, allowed: allowed as never, fallbackModel: allowed[0]!.ref, thinking: {}, modelTable: "", guide: "", replyTimeoutMs: 60_000, now: Date.now,
		childTools: (readOnly, shell) => childToolNames(["read", "bash", "edit"], readOnly, [], shell) }, "main");
	const run = (params: Record<string, unknown>) => (tool.execute as any)("id", params, undefined, undefined);
	for (const more of [{ readOnly: true }, { readOnlyShell: true }]) await assert.rejects(run({ task: "x", ...more }), /antigravity\/gemini-4-neon .*Choose another model, or leave out readOnly/);
	await run({ task: "x", name: "writer" });
	assert.equal(h.team.get("writer")!.readOnly, false);
	for (const place of [{ isolation: "worktree" }, { cwd: join(cwd, "tests") }]) await assert.rejects(run({ task: "x", ...place }), /works in the main session's folder/);
	await run({ task: "x", name: "here", cwd });
	client();
	await assert.rejects(run({ task: "x", tools: ["read"] }), /tools list.*readOnly: true/);
	await run({ task: "x", name: "editor", tools: ["read", "edit"] });
	await run({ task: "x", name: "reader", readOnly: true });
	assert.equal(h.team.get("reader")!.readOnly, true);
	await h.team.close();
});
