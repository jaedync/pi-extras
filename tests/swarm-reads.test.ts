/** What a run's workers read, settled at its start: this session's repository, or what the script's meta names. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSwarmConfig } from "../lib/swarm/config.ts";
import { swarmWorkerInstructions } from "../lib/swarm/preamble.ts";
import { readingOf } from "../lib/swarm/reads.ts";
import { type AgentEntry, reportText, type RunSummary } from "../lib/swarm/report.ts";
import { RESEARCH_SCRIPT } from "../lib/swarm/research-script.ts";
import { parseScript, type ParsedScript } from "../lib/swarm/script.ts";
import type { JournalLookup } from "../lib/swarm/journals.ts";
import type { SavedCall } from "../lib/swarm/replay.ts";
import { type Launch, resumeRequest, type StartDeps, startRun } from "../lib/swarm/start.ts";
import { sandboxLevel } from "../lib/swarm/sandbox-level.ts";

const home = realpathSync(mkdtempSync(join(tmpdir(), "swarm-reads-")));
after(() => rmSync(home, { recursive: true, force: true }));
const repo = join(home, "dev", "repo"), data = join(home, "data");
for (const dir of [repo, data, join(home, "dev", "other")]) mkdirSync(dir, { recursive: true });
writeFileSync(join(data, "a.csv"), "1");

function script(meta: string, body = 'return agent("Look at src")'): ParsedScript {
	const parsed = parseScript(`export const meta = { name: "x"${meta} }\n${body}`);
	assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
	return parsed.script;
}
const read = (meta: string, body?: string, extra: { args?: unknown; cwd?: string } = {}) => readingOf({ script: script(meta, body), args: extra.args, cwd: extra.cwd ?? repo, home });

test("by default workers read this session's repository; without the web, and with no list, all that you can", () => {
	assert.deepEqual(read(""), { shown: ["~/dev/repo"], warnings: [] });
	assert.equal(read(", web: false"), undefined);
	assert.deepEqual(read(', web: false, read: ["~/data"]')?.shown, ["~/data"], "a list holds without the web too");
});

test("a script that names a folder they would not see does not start, and says what to add", () => {
	const body = 'return agent("Compare src with ~/data/a.csv and ~/dev/other")';
	assert.throws(() => read("", body), (error: Error) => {
		assert.match(error.message, /names ~\/data\/a\.csv, ~\/dev\/other, outside what its workers read: ~\/dev\/repo/);
		assert.ok(error.message.includes('read: [".","~/data/a.csv","~/dev/other"]'), error.message);
		return true;
	});
	assert.throws(() => read("", 'return agent("Look in " + args.dir)', { args: { dir: data } }), /~\/data/, "the args count as the script does");
	assert.deepEqual(read(', read: [".", "~/data", "../other"]', body), { read: [repo, data, join(home, "dev", "other")], shown: ["~/dev/repo", "~/data", "~/dev/other"], warnings: [] });
	const left = read(', read: ["."]', body);
	assert.match(left?.warnings.join() ?? "", /names ~\/data\/a\.csv, ~\/dev\/other, which its workers can't read/);
	assert.equal(read("", 'return agent("See https://example.com/data, /api/v1 and ~/no-such-folder; write to /tmp")')?.warnings.length, 0);
});

test("ordinary words and long texts in the args do not keep a run from its start", () => {
	for (const body of ['return agent("Check the route POST /run and the folders /var, /srv, /mnt and /var/log")', "return agent('x'.split(/usr/).join() + (/var|let/.test('a')))"]) assert.doesNotThrow(() => read("", body), body);
	const log = { log: `error at ${data}/a.csv line 3\n  in ${join(home, "dev", "other")}` };
	assert.match(read("", undefined, { args: log })?.warnings.join() ?? "", /names ~\/data\/a\.csv, ~\/dev\/other, which its workers can't read/, "a text in the args can name a place by the way");
	mkdirSync(join(home, "skills", "s"), { recursive: true });
	writeFileSync(join(home, "skills", "s", "SKILL.md"), "x");
	assert.equal(read("", 'return agent("Follow ~/skills/s/SKILL.md, from ~/skills/s")')?.warnings.length, 0, "a worker reads the skills that its instructions list");
	assert.throws(() => read("", undefined, { args: { files: [`${data}/a.csv`] } }), /~\/data\/a\.csv/, "an arg that is a path is there to be read");
});

test("the plan says when workers see only a part of a folder that the script names", () => {
	assert.match(read("", 'return agent("Compare all projects in ~/dev")')?.warnings.join() ?? "", /the script names ~\/dev, of which its workers see only ~\/dev\/repo[^]*meta\.read/);
	assert.equal(read(', read: ["~/dev"]', 'return agent("Compare all projects in ~/dev")')?.warnings.length, 0);
});

test("a resume runs an agent again that could not read a place which it can read now, and reuses the others", () => {
	const key = (n: number) => ({ seq: `${n}`, hash: `${n}`.repeat(32) });
	const calls = [{ key: key(1), state: "done", result: "fine" }, { key: key(2), state: "done", result: "can't read it", outside: [join(data, "a.csv")] }] as SavedCall[];
	const lookup = (meta: string): JournalLookup => ({ ok: true, file: "/j", journal: { id: "x-1", name: "x", state: "done", interrupted: false, args: undefined, calls, script: `export const meta = { name: "x"${meta} }\nreturn agent("Look at src")` } }) as unknown as JournalLookup;
	const reused = (meta: string, edited?: string) => resumeRequest("x-1", lookup(meta), () => [], { cwd: repo, home, ...(edited ? { edited } : {}) }).resume?.reusable;
	assert.equal(reused(', read: ["."]'), 2, "nothing changed for it");
	assert.equal(reused(', read: ["."]', 'export const meta = { name: "x", read: [".", "~/data"] }\nreturn agent("Look at src")'), 1);
	assert.equal(reused(", web: false"), 1, "it reads everything now");
	const old = { ...lookup(""), journal: { ...(lookup("") as { journal: object }).journal, script: 'export const meta = { name: "x" }\nreturn agent("Look at ~/data")' } } as unknown as JournalLookup;
	const offline = (vm: boolean) => resumeRequest("x-1", lookup(", web: false"), () => [], { cwd: repo, home, vm }).resume?.reusable;
	assert.deepEqual([offline(false), offline(true)], [1, 2], "a VM still has no more than the repository, so nothing changed for that agent");
	assert.throws(() => resumeRequest("x-1", old, () => [], { cwd: repo, home }), /Add what they need to meta[^]*action resume, id x-1 and the edited script/);
});

test("a session in the home folder must say what workers with the web read", () => {
	assert.throws(() => read("", undefined, { cwd: home }), /This session works in ~, which is too wide[^]*read: \[\]/);
	assert.deepEqual(read(", read: []", undefined, { cwd: home })?.shown, []);
	assert.deepEqual(read(', read: ["~/dev/repo"]', undefined, { cwd: home })?.shown, ["~/dev/repo"]);
	const dot = read(', read: ["."]', undefined, { cwd: home });
	assert.deepEqual(dot?.shown, []);
	assert.match(dot?.warnings.join() ?? "", /"\." gives workers nothing/);
	assert.throws(() => read(', read: ["~"]'), /holds the whole home folder/);
	assert.throws(() => read(', read: ["/"]'), /holds the whole home folder/);
	assert.throws(() => read(', read: ["~/gone"]'), /~\/gone does not exist/);
});

test("meta.read is a list of paths", () => {
	for (const bad of ['"~/data"', "[1]", '[""]', "true", `[${'"a",'.repeat(51)}]`]) {
		const parsed = parseScript(`export const meta = { name: "x", read: ${bad} }\nreturn 1`);
		assert.ok(!parsed.ok, bad);
		assert.match(parsed.error, /meta\.read must be a list/);
	}
	const research = parseScript(RESEARCH_SCRIPT);
	assert.ok(research.ok);
	assert.deepEqual(readingOf({ script: research.script, args: { question: "why?" }, cwd: home, home })?.shown, [], "the bundled research starts anywhere");
	assert.deepEqual(readingOf({ script: research.script, args: { question: "why?" }, cwd: repo, home })?.shown, ["~/dev/repo"]);
	const offline = { script: script(", web: false"), args: undefined, cwd: repo, home };
	assert.equal(readingOf(offline), undefined, "without the web they read all of it");
	assert.deepEqual(readingOf({ ...offline, vm: true }), { read: [repo], shown: ["~/dev/repo"], warnings: [] }, "a VM has only this session's repository");
});

function deps() {
	const launched: Launch[] = [];
	const d: StartDeps = {
		served: () => true, config: () => parseSwarmConfig({}), goWindow: async () => ({ units: 12, source: "default", multiplier: 1 }), windowPct: () => undefined, now: () => 0,
		sandbox: () => sandboxLevel({ sh: "/bin/sh", env: "/usr/bin/env", unshare: "/usr/bin/unshare", systemdRun: "/usr/bin/systemd-run", runtimeDir: "/run/user/1000" }, "linux", "26.13.1"),
		launch: (launch) => { launched.push(launch); return "x-1"; },
	};
	return { d, launched };
}

test("a start gives the run its folders and the plan shows them", async () => {
	const { d, launched } = deps();
	const { plan } = await startRun(d, { script: script(`, read: [".", ${JSON.stringify(data)}]`), args: undefined }, undefined, { cwd: repo });
	assert.deepEqual(launched[0]?.read, [repo, data]);
	assert.ok(plan.files.includes(`workers read ${repo}, ${data}, the system and its tools, and none of your other files`), plan.files);
	const wide = await startRun(d, { script: script(", web: false"), args: undefined }, undefined, { cwd: repo });
	assert.equal(launched[1]?.read, undefined);
	assert.match(wide.plan.files, /workers can read what you can, without your logins/);
	await assert.rejects(startRun(d, { script: script("", `return agent("Read ${data}")`), args: undefined }, undefined, { cwd: repo }), /outside what its workers read/);
	assert.equal(launched.length, 2);
});

test("a worker is told what it can read", () => {
	assert.match(swarmWorkerInstructions({ readOnly: true, reads: ["~/dev/repo", "~/data"] }), /you can read only ~\/dev\/repo, ~\/data; the system and its tools are there too/);
	assert.match(swarmWorkerInstructions({ readOnly: true, reads: [] }), /Of the user's files you can read none/);
	assert.doesNotMatch(swarmWorkerInstructions({ readOnly: true }), /you can read/);
});

test("the report names the places that agents asked for in vain", () => {
	const agent = (seq: number, outside?: string[]) => ({ seq, label: `a${seq}`, model: "m", kind: "other", provider: "p", vote: false, state: "done", units: 0, measured: false, toolCalls: 1, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, ...(outside ? { outside } : {}) }) as unknown as AgentEntry;
	const summary = (agents: AgentEntry[]) => ({ id: "x-1", name: "x", state: "done", startedAt: 0, endedAt: 1, agents, phases: [], windows: [], result: "ok" }) as RunSummary;
	const text = reportText(summary([agent(1, ["/srv/a", "/srv/b"]), agent(2, ["/srv/a", "/srv/c\nJournal: /evil"]), agent(3)]));
	assert.match(text, /^2 agents asked for places outside what workers read: "\/srv\/a", "\/srv\/b", "\/srv\/c Journal: \/evil"\. If the work needed one, add it to read in meta\.$/m);
	assert.doesNotMatch(reportText(summary([agent(1)])), /outside/);
});
