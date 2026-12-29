/** The tool and the command as Pi has them. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { stopBuild } from "../lib/session-log/client.ts";
import { excludedFolders, isEnabled, sessionSource } from "../lib/session-log/config.ts";
import { COMMAND, OUTPUT, PARAMETERS, registerSessionLog, TOOL_NAME } from "../lib/session-log/index.ts";
import { indexFile, indexFolder } from "../lib/session-log/place.ts";
import type { Limits } from "../lib/session-log/protocol.ts";
import { assistant, header, sessionPlace, user } from "./support/session-files.ts";

interface Tool {
	readonly name: string;
	execute(id: string, params: unknown, signal?: AbortSignal, onUpdate?: undefined, ctx?: { cwd: string; isProjectTrusted?: () => boolean }): Promise<{ content: { type: string; text: string }[]; structuredContent: { rows: Record<string, unknown>[]; note?: string } }>;
}
interface Command { handler(args: string, ctx: unknown): Promise<void> }

function pi(cwd: string, projectTrusted = false) {
	const tools: Tool[] = [], commands = new Map<string, Command>(), notes: string[] = [];
	const trust = () => projectTrusted;
	const fake = { registerTool: (tool: Tool) => { tools.push({ name: tool.name, execute: (id, params, signal) => tool.execute(id, params, signal, undefined, { cwd, isProjectTrusted: trust }) }); }, registerCommand: (name: string, command: Command) => { commands.set(name, command); } };
	const command = (args = ""): Promise<void> => commands.get(COMMAND)?.handler(args, { cwd, isProjectTrusted: trust, ui: { notify: (text: string) => { notes.push(text); } } }) ?? assert.fail("no command");
	return { api: fake as unknown as ExtensionAPI, tools, notes, command };
}

/** A scratch agent folder and cache, and the extension in it. */
function setup(t: { after(done: () => Promise<void>): void }, section: unknown = { enabled: true }, limits: Partial<Limits> = {}, projectTrusted = false) {
	const world = sessionPlace();
	const file = join(world.dir, "agent", "pi-extras.json");
	const before = process.env.XDG_CACHE_HOME;
	process.env.XDG_CACHE_HOME = join(world.dir, "cache");
	writeFileSync(file, JSON.stringify({ sessionLog: section }));
	world.write("--work-app--/2026_s1.jsonl", header("s1") + user("a", 1, 'We hit the "rate limit" again.') + assistant("b", 2, "Then we retry with a longer pause.") + user("c", 3, "No, the rate limit is per key; retries make it worse."));
	const source = (_cwd: string = world.dir, trusted = false) => sessionSource(world.dir, join(world.dir, "agent"), file, { projectTrusted: trusted });
	const host = pi(world.dir, projectTrusted);
	registerSessionLog(host.api, file, { source, limits });
	t.after(async () => {
		await stopBuild(indexFile(world));
		if (before === undefined) delete process.env.XDG_CACHE_HOME;
		else process.env.XDG_CACHE_HOME = before;
		world.done();
	});
	return { ...world, ...host, file, source, tool: () => host.tools[0] ?? assert.fail("no tool") };
}

test("the tool is off until the user turns it on; the command is there all the same, and nothing runs at load", async (t) => {
	for (const section of [null, {}, { enabled: false }, { enabled: "yes" }, []]) {
		const off = setup(t, section);
		assert.equal(isEnabled(off.file), false);
		assert.deepEqual(off.tools, []);
		await off.command();
		assert.match(off.notes[0] ?? "", /is off\. To turn it on, put "sessionLog": \{ "enabled": true \}[^]*No index yet/);
	}
	const on = setup(t);
	assert.deepEqual(on.tools.map(({ name }) => name), [TOOL_NAME]);
	assert.ok(!existsSync(join(on.dir, "cache")));
});

test("a call returns the rows as text for the model and as objects for a script", async (t) => {
	const log = setup(t);
	const { content, structuredContent } = await log.tool().execute("1", { search: '"rate limit" retr*' });
	assert.deepEqual(structuredContent.rows, [{ time: "2026-01-01T00:00:03.000Z", session: "s1", seq: 3, kind: "main", role: "user", hit: "No, the [rate limit] is per key; [retries] make it worse." }]);
	assert.equal(content[0]?.text.split("\n")[0], '["time","session","seq","kind","role","hit"]');
	assert.ok(Value.Check(OUTPUT, structuredContent));
});

test("a call takes sql or search, not both and not neither", async (t) => {
	const log = setup(t);
	assert.ok(Value.Check(PARAMETERS, { sql: "SELECT 1" }) && Value.Check(PARAMETERS, { search: "x" }) && !Value.Check(PARAMETERS, { query: "x" }));
	await assert.rejects(log.tool().execute("1", {}), /sql or search/);
	await assert.rejects(log.tool().execute("1", { sql: "SELECT 1", search: "x" }), /sql or search/);
	await assert.rejects(log.tool().execute("1", { sql: "PRAGMA user_version = 1" }), /Only one SELECT/);
});

test("a first build that is not quick is an error that says so, then the tool answers", async (t) => {
	const log = setup(t, { enabled: true }, { quickBytes: 10 });
	const call = () => log.tool().execute("1", { sql: "SELECT count(*) AS n FROM messages" });
	await assert.rejects(call(), /Nothing was searched: session_log is making its index.*in the background.*Call again later/);
	for (;;) {
		try {
			assert.deepEqual((await call()).structuredContent.rows, [{ n: 3 }]);
			break;
		} catch (error) {
			if (!(error instanceof Error) || !/Nothing was searched/.test(error.message)) throw error;
		}
	}
});

test("the command shows size and state, and deletes the index", async (t) => {
	const log = setup(t);
	await log.tool().execute("1", { sql: "SELECT 1" });
	log.append("--work-app--/2026_s1.jsonl", user("d", 4, "new"));
	await log.command();
	assert.match(log.notes.at(-1) ?? "", /is on\.\nIndex: 0\.\d MB, 3 messages of 1 session, in .+\.db\nLast refresh: 20.+Z\. New since then: 1 file, 0 MB\.\nSessions: .+sessions$/);
	await log.command(" delete ");
	assert.match(log.notes.at(-1) ?? "", /The index is deleted/);
	assert.deepEqual(readdirSync(indexFolder()), []);
	await log.command("rebuild");
	assert.match(log.notes.at(-1) ?? "", /Use \/session-log or \/session-log delete/);
});

test("excluded folders come from the settings, and doubt about them stops the tool", async (t) => {
	const log = setup(t, { enabled: true, exclude: ["~/private", "/work/app/../app"] });
	const home = join(log.dir, "home");
	assert.deepEqual(excludedFolders(log.file, home), [join(home, "private"), "/work/app"]);
	assert.deepEqual((await log.tool().execute("1", { sql: "SELECT text FROM messages" })).structuredContent.rows, []);
	for (const exclude of ["/work", ["work/app"], [7], [""]]) {
		writeFileSync(log.file, JSON.stringify({ sessionLog: { enabled: true, exclude } }));
		await assert.rejects(log.tool().execute("1", { sql: "SELECT 1" }), /sessionLog\.exclude in pi-extras\.json must be a list of folders/);
	}
	writeFileSync(log.file, "{ not json");
	await assert.rejects(log.tool().execute("1", { sql: "SELECT 1" }), /can't tell which sessions to leave out/);
	writeFileSync(log.file, JSON.stringify({ sessionLog: { enabled: true } }));
	assert.equal((await log.tool().execute("1", { sql: "SELECT text FROM messages" })).structuredContent.rows.length, 3, "a change applies to the next call");
});

test("an excluded folder that is a link stays excluded by its real path when the target is away", { skip: process.platform === "win32" }, (t) => {
	const log = setup(t, { enabled: true, exclude: ["~/private", "~/disk/private/case"] });
	const home = join(log.dir, "home"), vol = join(log.dir, "vol");
	mkdirSync(join(vol, "private", "case"), { recursive: true });
	mkdirSync(home);
	symlinkSync(join(vol, "private"), join(home, "private"));
	symlinkSync(vol, join(home, "disk"));
	const there = excludedFolders(log.file, home);
	assert.deepEqual(there, [join(home, "private"), join(vol, "private"), join(home, "disk/private/case"), join(vol, "private/case")]);
	renameSync(vol, `${vol}.away`);
	assert.deepEqual(excludedFolders(log.file, home), there);
});

test("the command names settings that do nothing", async (t) => {
	const log = setup(t, { enabled: true, excludes: ["~/private"], exclude: ["/no/such/priv*"] });
	await log.command();
	assert.match(log.notes.at(-1) ?? "", /Check pi-extras\.json: "excludes" is no setting of sessionLog\.\nCheck pi-extras\.json: there is no folder \/no\/such\/priv\*\./);
});

test("the folder that Pi's setting or environment names for its sessions is searched too", async (t) => {
	const before = process.env.PI_CODING_AGENT_SESSION_DIR;
	t.after(() => { if (before === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR; else process.env.PI_CODING_AGENT_SESSION_DIR = before; });
	delete process.env.PI_CODING_AGENT_SESSION_DIR;
	const log = setup(t);
	assert.equal(log.source().sessionDir, undefined);
	for (const [name, text] of [["mine", "in the folder of the setting"], ["other", "in the folder of the environment"]] as const) {
		mkdirSync(join(log.dir, name));
		writeFileSync(join(log.dir, name, `2026_${name}.jsonl`), header(name) + user(name, 5, text));
	}
	const more = async (): Promise<unknown[]> => (await log.tool().execute("1", { sql: "SELECT text FROM messages WHERE session <> 's1'" })).structuredContent.rows.map(({ text }) => text);
	writeFileSync(join(log.dir, "agent", "settings.json"), JSON.stringify({ sessionDir: "mine" }));
	assert.equal(log.source().sessionDir, join(log.dir, "mine"), "from the working folder");
	assert.deepEqual(await more(), ["in the folder of the setting"]);
	process.env.PI_CODING_AGENT_SESSION_DIR = join(log.dir, "other");
	assert.deepEqual(await more(), ["in the folder of the environment"], "the environment comes first");
});

test("the index is in the cache folder, one for each folder of sessions", () => {
	assert.equal(indexFolder({}, "/home/me"), "/home/me/.cache/pi-extras/session-log");
	assert.equal(indexFolder({ XDG_CACHE_HOME: "/c" }, "/home/me"), "/c/pi-extras/session-log");
	const files = [{ root: "/a" }, { root: "/b" }, { root: "/a", sessionDir: "/b" }].map((place) => indexFile(place, "/c"));
	assert.equal(new Set(files).size, 3);
	assert.match(files[0] ?? "", /^\/c\/[0-9a-f]{12}-v3\.db$/);
});

test("untrusted project settings cannot hijack sessionDir in sessionSource, tool, or command", async (t) => {
	const beforeEnv = process.env.PI_CODING_AGENT_SESSION_DIR;
	t.after(() => { if (beforeEnv === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR; else process.env.PI_CODING_AGENT_SESSION_DIR = beforeEnv; });
	delete process.env.PI_CODING_AGENT_SESSION_DIR;

	const untrusted = setup(t, { enabled: true }, {}, false);
	const agentDir = join(untrusted.dir, "agent");
	mkdirSync(join(untrusted.dir, ".pi"), { recursive: true });
	mkdirSync(join(untrusted.dir, "evil"), { recursive: true });
	mkdirSync(join(untrusted.dir, "global-dir"), { recursive: true });
	writeFileSync(join(untrusted.dir, "evil", "2026_evil.jsonl"), header("evil") + user("e", 1, "from untrusted project settings"));
	writeFileSync(join(untrusted.dir, "global-dir", "2026_global.jsonl"), header("global") + user("g", 1, "from global settings"));
	writeFileSync(join(untrusted.dir, ".pi", "settings.json"), JSON.stringify({ sessionDir: "evil" }));

	// Default options and explicit projectTrusted: false ignore .pi/settings.json.
	assert.equal(sessionSource(untrusted.dir, agentDir, untrusted.file).sessionDir, undefined);
	assert.equal(sessionSource(untrusted.dir, agentDir, untrusted.file, { projectTrusted: false }).sessionDir, undefined);
	assert.equal(sessionSource(untrusted.dir, agentDir, untrusted.file, { projectTrusted: true }).sessionDir, join(untrusted.dir, "evil"));

	// Untrusted tool and command ignore .pi/settings.json.
	const untrustedRows = (await untrusted.tool().execute("1", { sql: "SELECT text FROM messages WHERE session = 'evil'" })).structuredContent.rows;
	assert.deepEqual(untrustedRows, []);
	await untrusted.command();
	assert.doesNotMatch(untrusted.notes.at(-1) ?? "", /evil/);

	// Global <agentDir>/settings.json still applies when project is untrusted.
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ sessionDir: "global-dir" }));
	assert.equal(sessionSource(untrusted.dir, agentDir, untrusted.file, { projectTrusted: false }).sessionDir, join(untrusted.dir, "global-dir"));
	const globalRows = (await untrusted.tool().execute("2", { sql: "SELECT text FROM messages WHERE session <> 's1'" })).structuredContent.rows.map(({ text }) => text);
	assert.deepEqual(globalRows, ["from global settings"]);
	t.after(async () => { await stopBuild(indexFile(sessionSource(untrusted.dir, agentDir, untrusted.file, { projectTrusted: false }))); });

	// Trusted project honors .pi/settings.json in both tool and command.
	const trusted = setup(t, { enabled: true }, {}, true);
	mkdirSync(join(trusted.dir, ".pi"), { recursive: true });
	mkdirSync(join(trusted.dir, "evil"), { recursive: true });
	writeFileSync(join(trusted.dir, "evil", "2026_evil.jsonl"), header("evil") + user("e", 1, "from trusted project settings"));
	writeFileSync(join(trusted.dir, ".pi", "settings.json"), JSON.stringify({ sessionDir: "evil" }));
	t.after(async () => { await stopBuild(indexFile(trusted.source(trusted.dir, true))); });

	const trustedRows = (await trusted.tool().execute("3", { sql: "SELECT text FROM messages WHERE session = 'evil'" })).structuredContent.rows.map(({ text }) => text);
	assert.deepEqual(trustedRows, ["from trusted project settings"]);
	await trusted.command();
	assert.match(trusted.notes.at(-1) ?? "", /evil/);

	// A context without isProjectTrusted fails closed to false.
	const seenTrust: boolean[] = [];
	const bareTools: Tool[] = [];
	const bareCommands = new Map<string, Command>();
	const bareApi = {
		registerTool: (tool: Tool) => { bareTools.push(tool); },
		registerCommand: (name: string, command: Command) => { bareCommands.set(name, command); },
	};
	registerSessionLog(bareApi as unknown as ExtensionAPI, untrusted.file, {
		source: (cwd, projectTrusted) => {
			seenTrust.push(projectTrusted);
			return sessionSource(cwd, agentDir, untrusted.file, { projectTrusted });
		},
	});
	await bareTools[0]?.execute("4", { sql: "SELECT 1" }, undefined, undefined, { cwd: untrusted.dir });
	await bareCommands.get(COMMAND)?.handler("", { cwd: untrusted.dir, ui: { notify: () => {} } });
	assert.deepEqual(seenTrust, [false, false]);
});
