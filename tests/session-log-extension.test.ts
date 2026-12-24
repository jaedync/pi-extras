/** The tool and the command as Pi has them. */
import assert from "node:assert/strict";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { stopBuild } from "../lib/session-log/client.ts";
import { excludedFolders, isEnabled, sessionSource } from "../lib/session-log/config.ts";
import { COMMAND, DESCRIPTION, OUTPUT, PARAMETERS, registerSessionLog, TOOL_NAME } from "../lib/session-log/index.ts";
import { indexFile, indexFolder } from "../lib/session-log/place.ts";
import type { Limits } from "../lib/session-log/protocol.ts";
import { assistant, header, sessionPlace, user } from "./support/session-files.ts";

interface Tool {
	readonly name: string;
	execute(id: string, params: unknown, signal?: AbortSignal): Promise<{ content: { type: string; text: string }[]; structuredContent: { rows: Record<string, unknown>[]; note?: string } }>;
}
interface Command { handler(args: string, ctx: unknown): Promise<void> }

function pi() {
	const tools: Tool[] = [], commands = new Map<string, Command>(), notes: string[] = [];
	const fake = { registerTool: (tool: Tool) => { tools.push(tool); }, registerCommand: (name: string, command: Command) => { commands.set(name, command); } };
	const command = (args = ""): Promise<void> => commands.get(COMMAND)?.handler(args, { ui: { notify: (text: string) => { notes.push(text); } } }) ?? assert.fail("no command");
	return { api: fake as unknown as ExtensionAPI, tools, notes, command };
}

/** A scratch agent folder and cache, and the extension in it. */
function setup(t: { after(done: () => Promise<void>): void }, section: unknown = { enabled: true }, limits: Partial<Limits> = {}) {
	const world = sessionPlace();
	const file = join(world.dir, "agent", "pi-extras.json");
	const before = process.env.XDG_CACHE_HOME;
	process.env.XDG_CACHE_HOME = join(world.dir, "cache");
	writeFileSync(file, JSON.stringify({ sessionLog: section }));
	world.write("--work-app--/2026_s1.jsonl", header("s1") + user("a", 1, 'We hit the "rate limit" again.') + assistant("b", 2, "Then we retry with a longer pause.") + user("c", 3, "No, the rate limit is per key; retries make it worse."));
	const source = () => sessionSource(join(world.dir, "agent"), file);
	const host = pi();
	registerSessionLog(host.api, file, { source, limits });
	t.after(async () => {
		await stopBuild(indexFile(world.root));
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

test("the examples in the description run, and their results carry time, session and role", async (t) => {
	const log = setup(t);
	const find = /^Find: (SELECT .+ LIMIT 20)$/m.exec(DESCRIPTION)?.[1] ?? assert.fail("no example");
	const around = /^Read around a hit: (SELECT .+ ORDER BY seq)$/m.exec(DESCRIPTION)?.[1] ?? assert.fail("no example");
	const found = await log.tool().execute("1", { sql: find });
	assert.deepEqual(found.structuredContent.rows, [{ time: "2026-01-01T00:00:03.000Z", session: "s1", seq: 3, role: "user", hit: "No, the [rate limit] is per key; [retries] make it worse." }]);
	assert.equal(found.content[0]?.text.split("\n")[0], '["time","session","seq","role","hit"]');
	const read = await log.tool().execute("2", { sql: around.replace("'…'", "'s1'").replace("40 AND 50", "1 AND 3") });
	assert.deepEqual(read.structuredContent.rows.map((row) => row.role), ["user", "assistant", "user"]);
	assert.ok(Value.Check(OUTPUT, found.structuredContent) && Value.Check(OUTPUT, read.structuredContent));
	const words = await log.tool().execute("3", { search: '"rate limit" retr*' });
	assert.deepEqual(words.structuredContent.rows.map((row) => row.seq), [3]);
});

test("the tables of the description are those of the index", async (t) => {
	const log = setup(t);
	for (const [, table, columns] of DESCRIPTION.matchAll(/^(messages|sessions|messages_fts)\(([^)]+)\)/gm)) {
		const { structuredContent } = await log.tool().execute("1", { sql: `SELECT name FROM pragma_table_info('${table}')` });
		assert.deepEqual(structuredContent.rows.map((row) => row.name), columns?.split(", "), table);
	}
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
	assert.deepEqual(excludedFolders(log.file, "/home/me"), ["/home/me/private", "/work/app"]);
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

test("the index is in the cache folder, one for each folder of sessions", () => {
	assert.equal(indexFolder({}, "/home/me"), "/home/me/.cache/pi-extras/session-log");
	assert.equal(indexFolder({ XDG_CACHE_HOME: "/c" }, "/home/me"), "/c/pi-extras/session-log");
	assert.notEqual(indexFile("/a/sessions", "/c"), indexFile("/b/sessions", "/c"));
	assert.match(indexFile("/a/sessions", "/c"), /^\/c\/[0-9a-f]{12}-v1\.db$/);
});
